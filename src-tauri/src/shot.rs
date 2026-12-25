use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize};
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
};
use windows::Win32::Graphics::Gdi::{
    ClientToScreen, EnumDisplayMonitors, GetMonitorInfoW, MonitorFromWindow, HDC, HMONITOR,
    MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetClassNameW, GetClientRect, GetWindowLongPtrW, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed,
    SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT,
};

/// 一次待确认的截图：冻结帧临时文件 + 显示器几何（物理像素）
/// 长截图期间工具栏 ✅ / ❌ 的物理屏幕矩形（覆盖层鼠标穿透后由全局钩子识别点击）
#[derive(Clone, Copy, Deserialize)]
pub struct LongRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Clone, Copy, Deserialize)]
pub struct LongButtons {
    pub confirm: LongRect,
    pub cancel: LongRect,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ShotInit {
    pub path: String,
    /// 冻结帧 JPEG 的 data URL；有值时前端直接用它渲染/解码，不再 fetch 磁盘文件。
    #[serde(default)]
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub scale: f32,
}

/// `shot-prepare` 事件负载：本次会话唯一一帧的冻结帧几何（会话恒为单帧）。
#[derive(Clone, Serialize)]
pub struct ShotPrepareEvent {
    #[serde(flatten)]
    pub init: ShotInit,
}

/// 窗口物理像素矩形（虚拟屏幕坐标，与 ShotInit 的显示器几何同一坐标系）
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ShotRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// 可截图窗口信息
///
/// 几何字段（x/y/w/h）为**物理像素**，坐标系与 [`ShotInit`] 的显示器几何一致：
/// 虚拟屏幕坐标（多屏可以是负数），原点为主显示器的左上角。
/// 前端覆盖层裁剪/高亮时应使用 `(x - init.x) / scale`、(y - init.y) / scale 换算成 CSS 像素。
/// id/title/app_name 为旧字段，保持不变以兼容已有调用方。
#[derive(Clone, Serialize)]
pub struct ShotWindowInfo {
    pub id: u32,
    pub title: String,
    pub app_name: String,
    /// 窗口左上角 X（物理像素，虚拟屏幕坐标）
    pub x: i32,
    /// 窗口左上角 Y（物理像素，虚拟屏幕坐标）
    pub y: i32,
    /// 窗口宽度（物理像素）
    pub w: u32,
    /// 窗口高度（物理像素）
    pub h: u32,
    /// 网页/应用内容区（物理像素，同一坐标系；仅浏览器 / WebView 类窗口可识别）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<ShotRect>,
}

/// 物理像素矩形（虚拟屏幕坐标，与 ShotInit/显示器几何同一坐标系）
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PhysRect {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
}

impl PhysRect {
    fn new(x: i32, y: i32, w: u32, h: u32) -> Self {
        Self { x, y, w, h }
    }

    /// 右边界（半开区间），用 i64 避免负坐标/极端值溢出
    #[cfg(test)]
    fn right(&self) -> i64 {
        self.x as i64 + self.w as i64
    }

    /// 下边界（半开区间）
    #[cfg(test)]
    fn bottom(&self) -> i64 {
        self.y as i64 + self.h as i64
    }

    /// 是否与另一矩形有正面积交集（紧贴边界不算）
    #[cfg(test)]
    fn intersects(&self, other: &Self) -> bool {
        (self.x as i64) < other.right()
            && (other.x as i64) < self.right()
            && (self.y as i64) < other.bottom()
            && (other.y as i64) < self.bottom()
    }
}

static PENDING: OnceLock<Mutex<Option<ShotInit>>> = OnceLock::new();
/// 长截图采集是否进行中（覆盖层穿透 + 轮询抓帧）
static LONG_ACTIVE: AtomicBool = AtomicBool::new(false);
/// 是否有截图流程正在等待覆盖窗
static BUSY: AtomicBool = AtomicBool::new(false);
/// 覆盖窗是否已经显示（握手/兜底只允许生效一次）
static SHOWN: AtomicBool = AtomicBool::new(false);
/// 已显示后只允许补发一次 prepare，避免 late-ready 与 same-path prepare 相互触发死循环
static LATE_PREPARED: AtomicBool = AtomicBool::new(false);

fn pending() -> &'static Mutex<Option<ShotInit>> {
    PENDING.get_or_init(|| Mutex::new(None))
}

/// 取 pending 锁（审计 B5 同源加固）：截图状态锁一旦被 panic 毒化，
/// `lock().unwrap()` 会让之后每次截图都直接 panic；这里复用内部数据继续工作。
fn lock_pending() -> std::sync::MutexGuard<'static, Option<ShotInit>> {
    pending().lock().unwrap_or_else(|e| e.into_inner())
}

/// 捕获截图命令内部 panic，转成可展示的错误（审计 B5：捕获线程/命令 panic 不能
/// 让状态机永久卡死，也不能让 Tauri 任务直接死掉）。
///
/// 调用方约定：拿到 `Err` 后仍必须执行 `finalize_shot`/`reset_state` 收尾。
fn catch_result<T>(label: &str, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(result) => result,
        Err(payload) => {
            let detail = payload
                .downcast_ref::<&str>()
                .map(|s| (*s).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "未知 panic".to_string());
            crate::log::log(&format!("[shot] panic in {label}: {detail}"));
            Err(format!("截图内部异常（{label}）: {detail}"))
        }
    }
}

fn cursor_point() -> (i32, i32) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT { x: 0, y: 0 };
    unsafe {
        let _ = GetCursorPos(&mut p);
    }
    (p.x, p.y)
}

/// 截图临时文件 TTL（审计 D5）：启动时只清理超过该时长的残留，绝不无差别删别人的文件。
/// 24h 足够覆盖进程崩溃/断电后的残留，也不会误删另一个实例正在使用的冻结帧。
const SHOT_TMP_TTL: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// 临时文件名里的原子计数器，避免同一毫秒内两次截图文件名碰撞（审计 D13）。
static TMP_NONCE: AtomicU64 = AtomicU64::new(0);
/// 截图覆盖层自身的 HWND，枚举候选窗口时排除，避免把覆盖层当成可截窗口。
pub(crate) static SHOT_HWND: AtomicIsize = AtomicIsize::new(0);

#[link(name = "user32")]
unsafe extern "system" {
    fn SetWindowDisplayAffinity(hwnd: isize, affinity: u32) -> i32;
}

/// 截图期间主窗原本是否置顶；截图结束后恢复，避免改变用户习惯。
static MAIN_WAS_TOPMOST_SHOT: AtomicBool = AtomicBool::new(false);

/// 浮动截图窗口（贴图 pin）的窗口标题（commands.rs::show_pin 创建，静态 pin 同标题）
const PIN_WINDOW_TITLE: &str = "InfoCard 贴图";
/// 覆盖层显示期间被设为“鼠标穿透”的 pin 窗口 → 原始 exstyle（覆盖层隐藏时恢复）
static PIN_ORIG_STYLES: OnceLock<Mutex<Vec<(isize, isize)>>> = OnceLock::new();
/// 覆盖层显示期间是否把 pin 窗口设为了鼠标穿透（隐藏覆盖层时恢复交互）
static OVERLAY_LOWERED_FOR_PINS: AtomicBool = AtomicBool::new(false);

/// 枚举本进程的浮动截图窗口（pin / pin-<n>）。
fn own_pin_hwnds() -> Vec<HWND> {
    let self_pid = std::process::id();
    let mut hwnds: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_window_proc), LPARAM(&mut hwnds as *mut _ as isize));
    }
    let mut out = Vec::new();
    for hwnd in hwnds {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid != self_pid {
            continue;
        }
        let mut buf = [0u16; 256];
        let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
        if n <= 0 {
            continue;
        }
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        if title == PIN_WINDOW_TITLE {
            out.push(hwnd);
        }
    }
    out
}

/// 显示/隐藏 pin 窗口的鼠标穿透。
/// 覆盖层打开时设为穿透：pin 视觉上仍在覆盖层之上（旧截图可见），但鼠标点击会落到
/// 覆盖层里，由前端做“点旧窗口回到编辑”的命中；覆盖层隐藏后恢复 pin 的原交互。
fn set_pins_click_through(on: bool) {
    let store = PIN_ORIG_STYLES.get_or_init(|| Mutex::new(Vec::new()));
    let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
    if on {
        for hwnd in own_pin_hwnds() {
            if !unsafe { IsWindowVisible(hwnd).as_bool() } {
                continue;
            }
            if guard.iter().any(|(h, _)| *h == hwnd.0 as isize) {
                continue;
            }
            let ex = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
            guard.push((hwnd.0 as isize, ex));
            let new_ex = ex
                | (WS_EX_TRANSPARENT.0 as isize)
                | (WS_EX_LAYERED.0 as isize)
                | (WS_EX_NOACTIVATE.0 as isize);
            unsafe {
                let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_ex);
            }
        }
    } else {
        for (h, ex) in guard.drain(..) {
            unsafe {
                let _ = SetWindowLongPtrW(HWND(h as *mut core::ffi::c_void), GWL_EXSTYLE, ex);
            }
        }
    }
}

/// 长截图采集期间把截图覆盖层自身排除出抓屏。
/// 否则工具栏会被拍进长图，还会被位移算法误当成滚动内容。
fn set_long_windows_excluded(app: &AppHandle, on: bool) {
    let affinity = if on { 0x00000011u32 } else { 0x00000000u32 };
    for label in ["shot"] {
        if let Some(win) = app.get_webview_window(label) {
            if let Ok(hwnd) = win.hwnd() {
                unsafe {
                    let _ = SetWindowDisplayAffinity(hwnd.0 as isize, affinity);
                }
            }
        }
    }
}

fn visible_pin_count() -> usize {
    own_pin_hwnds()
        .into_iter()
        .filter(|h| unsafe { IsWindowVisible(*h).as_bool() })
        .count()
}

/// 截图覆盖层是否正在使用（主窗失焦自动隐藏需要暂停）。
pub fn is_capturing() -> bool {
    BUSY.load(Ordering::SeqCst)
}

/// 截图期间把主窗从置顶状态临时降下，保证覆盖层能接收鼠标；结束后恢复。
fn suspend_main_topmost(app: &AppHandle) {
    use tauri::Manager;
    if let Some(main) = app.get_webview_window("main") {
        MAIN_WAS_TOPMOST_SHOT.store(
            main.is_always_on_top().unwrap_or(false),
            Ordering::SeqCst,
        );
        let _ = main.set_always_on_top(false);
    }
}

fn restore_main_topmost_after_shot(app: &AppHandle) {
    use tauri::Manager;
    if MAIN_WAS_TOPMOST_SHOT.swap(false, Ordering::SeqCst) {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_always_on_top(true);
        }
    }
}

/// 临时目录探测结果（首次使用时确定，之后复用）
static TMP_DIR: OnceLock<PathBuf> = OnceLock::new();

fn dir_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".ic_shot_probe_{}", std::process::id()));
    match std::fs::write(&probe, b"1") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 截图临时文件目录：固定为数据根 `cache\shot`（不写 AppData / 系统 TEMP）。
fn shot_temp_dir(_app: &AppHandle) -> PathBuf {
    TMP_DIR
        .get_or_init(|| {
            let dir = crate::paths::cache_dir().join("shot");
            if dir_writable(&dir) {
                crate::log::log(&format!("[shot] temp dir = {}", dir.display()));
            } else {
                crate::log::log(&format!("[shot] temp dir 不可写: {}", dir.display()));
            }
            dir
        })
        .clone()
}

fn temp_path(app: &AppHandle, tag: &str) -> PathBuf {
    let ts = chrono::Utc::now().timestamp_millis();
    let nonce = TMP_NONCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    shot_temp_dir(app).join(format!("infocard_shot_{tag}_{pid}_{ts}_{nonce}.png"))
}

/// 已解码冻结帧缓存：抓屏时顺手留一份在内存，完成截图时按路径命中，
/// 省掉「整张 1920x1080 PNG 解码 + 临时文件往返」这两笔主要延迟。
static FRAME_CACHE: OnceLock<Mutex<Option<(String, std::sync::Arc<image::RgbaImage>)>>> =
    OnceLock::new();

fn frame_cache() -> &'static Mutex<Option<(String, std::sync::Arc<image::RgbaImage>)>> {
    FRAME_CACHE.get_or_init(|| Mutex::new(None))
}

fn cache_frame(path: &str, img: std::sync::Arc<image::RgbaImage>) {
    if let Ok(mut g) = frame_cache().lock() {
        *g = Some((path.to_string(), img));
    }
}

fn cached_frame(path: &str) -> Option<std::sync::Arc<image::RgbaImage>> {
    frame_cache()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().filter(|(p, _)| p == path).map(|(_, img)| img.clone()))
}

fn clear_frame_cache() {
    if let Ok(mut g) = frame_cache().lock() {
        *g = None;
    }
}

/// 冻结帧用高质量 JPEG 编码（内存直传前端，不经磁盘）。
fn encode_jpeg_fast(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    encode_jpeg_quality(img, 92)
}

/// 长截图轮询帧：仅用于行指纹位移检测与长图拼接，82 质量足够且比 92 快。
/// RGBA→RGB 用一次性预分配循环，避免 `flat_map` 逐像素构造临时数组。
fn encode_jpeg_long(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    encode_jpeg_quality(img, 82)
}

fn encode_jpeg_quality(img: &image::RgbaImage, quality: u8) -> Result<Vec<u8>, String> {
    use image::codecs::jpeg::JpegEncoder;
    use image::ImageEncoder;

    let w = img.width() as usize;
    let h = img.height() as usize;
    let mut buf = Vec::with_capacity(w * h / 6);
    let mut rgb = Vec::with_capacity(w * h * 3);
    for px in img.as_raw().chunks_exact(4) {
        rgb.push(px[0]);
        rgb.push(px[1]);
        rgb.push(px[2]);
    }
    JpegEncoder::new_with_quality(&mut buf, quality)
        .write_image(
            &rgb,
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("编码截图帧失败: {e}"))?;
    Ok(buf)
}

/// 仍写盘的抓屏（全屏截图快捷键 / 单窗口抓屏）：编码成 JPEG 再由剪贴板层转真 PNG。
fn save_temp_png(app: &AppHandle, img: &image::RgbaImage) -> Result<PathBuf, String> {
    let bytes = encode_jpeg_fast(img)?;
    let mut path = temp_path(app, "cap");
    path.set_extension("jpg");
    std::fs::write(&path, bytes).map_err(|e| format!("写入临时截图失败: {e}"))?;
    Ok(path)
}

/// 把 RGBA 图编码成 PNG 字节（Fast + RGB，供冻结帧与剪贴板共用）
fn encode_png_fast(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::ImageEncoder;

    let mut buf = Vec::with_capacity((img.width() * img.height() * 3) as usize);
    {
        // Adaptive 会对每行试 5 种 filter；冻结帧只要短暂展示，NoFilter + Fast 更快。
        let encoder = PngEncoder::new_with_quality(&mut buf, CompressionType::Fast, FilterType::NoFilter);
        // 抓屏结果恒为不透明；丢掉 alpha 通道可少写 25% 像素数据。
        let rgb: Vec<u8> = img
            .as_raw()
            .chunks_exact(4)
            .flat_map(|p| [p[0], p[1], p[2]])
            .collect();
        encoder
            .write_image(
                &rgb,
                img.width(),
                img.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("编码截图失败: {e}"))?;
    }
    Ok(buf)
}

/// 百分比选区 → 像素矩形（钳制在图像范围内，最小 1x1）
pub fn crop_rect(iw: u32, ih: u32, xp: f64, yp: f64, wp: f64, hp: f64) -> (u32, u32, u32, u32) {
    let pct = |v: f64| v.clamp(0.0, 100.0) / 100.0;
    let iw64 = iw.max(1) as f64;
    let ih64 = ih.max(1) as f64;
    let x = (pct(xp) * iw64).round() as u32;
    let y = (pct(yp) * ih64).round() as u32;
    let w = (pct(wp) * iw64).round() as u32;
    let h = (pct(hp) * ih64).round() as u32;
    let x = x.min(iw.saturating_sub(1));
    let y = y.min(ih.saturating_sub(1));
    let w = w.max(1).min(iw.saturating_sub(x));
    let h = h.max(1).min(ih.saturating_sub(y));
    (x, y, w, h)
}

fn hide_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("shot") {
        let _ = win.hide();
    }
    // 恢复被设为鼠标穿透的浮动贴图（pin）；覆盖层保持置顶直到隐藏
    if OVERLAY_LOWERED_FOR_PINS.swap(false, Ordering::SeqCst) {
        set_pins_click_through(false);
    }
}

fn reset_state() {
    BUSY.store(false, Ordering::SeqCst);
    SHOWN.store(false, Ordering::SeqCst);
    LATE_PREPARED.store(false, Ordering::SeqCst);
}

/// 统一收尾（审计 D1）：隐藏覆盖层 + 删除本次会话唯一的冻结帧 + 清 pending +
/// 复位 BUSY/SHOWN。
///
/// 成功 / 失败 / 取消 都必须走这里，避免磁盘残留。
fn finalize_shot(app: &AppHandle) {
    // 长截图采集若仍在进行，先停轮询并恢复覆盖层鼠标交互
    stop_long(app);
    // 先隐藏窗口，再删除临时图：避免隐藏前任何重绘读到已删除文件
    hide_overlay(app);
    clear_frame_cache();
    if let Some(stale) = lock_pending().take() {
        let _ = std::fs::remove_file(&stale.path);
    }
    restore_main_topmost_after_shot(app);
    reset_state();
    // R4：会话结束 → 销毁空闲预热池（已贴出的窗口不受影响）
    crate::commands::end_pin_pool(app);
}

fn show_overlay(app: &AppHandle, forced: bool) -> Result<(), String> {
    if !BUSY.load(Ordering::SeqCst) || SHOWN.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let init = lock_pending().clone().ok_or("没有待处理截图")?;
    // 右键菜单窗也置顶，截图启动时必须先收起，否则会盖在覆盖层上。
    crate::commands::hide_pin_menu(app);
    let win = app.get_webview_window("shot").ok_or("截图窗口不存在")?;
    win.set_position(PhysicalPosition::new(init.x, init.y))
        .map_err(|e| e.to_string())?;
    win.set_size(PhysicalSize::new(init.width, init.height))
        .map_err(|e| e.to_string())?;
    win.show().map_err(|e| e.to_string())?;
    // 截图覆盖层始终置顶于所有窗口（含贴图）：用户要求截图一旦启动就在最顶层。
    let _ = win.set_always_on_top(true);
    // 有浮动贴图（pin）时：把贴图设为鼠标穿透，避免误触贴图；覆盖层本身保持置顶盖住贴图。
    // 隐藏覆盖层时恢复贴图交互。
    if visible_pin_count() > 0 {
        OVERLAY_LOWERED_FOR_PINS.store(true, Ordering::SeqCst);
        set_pins_click_through(true);
    } else {
        OVERLAY_LOWERED_FOR_PINS.store(false, Ordering::SeqCst);
    }
    crate::nudge_repaint(&win);
    // 前台激活/窗口样式标记不参与首帧路径：先让覆盖层可见，再后台补焦点。
    let win_bg = win.clone();
    std::thread::spawn(move || {
        let _ = win_bg.set_focus();
        // 审计 D11：部分系统前台激活限制会让 set_focus 失败，补一次强制前台兜底
        #[cfg(windows)]
        if let Ok(hwnd) = win_bg.hwnd() {
            unsafe {
                crate::force_foreground(hwnd.0 as isize as *mut std::ffi::c_void);
            }
        }
        // 覆盖层也不该出现在 Alt+Tab/任务栏：show/置顶会重算样式，显示后再标一次
        crate::mark_tool_window(&win_bg);
    });
    let _ = app.emit_to("shot", "shot-shown", ());
    // 只有强制显示路径需要补发 prepare；正常由前端 ready 触发时冻结帧已就绪，
    // 再补发会形成 same-path prepare → shotReady 的空转。
    if forced {
        if let Some(init) = lock_pending().clone() {
            let _ = app.emit_to("shot", "shot-prepare", &ShotPrepareEvent { init });
        }
    }
    crate::log::log(&format!(
        "[shot] show {}x{}+{},{} scale={}",
        init.width, init.height, init.x, init.y, init.scale
    ));
    Ok(())
}

/// 长截图轮询抓帧的选区（冻结帧物理像素坐标 x/y/w/h）
static LONG_RECT: OnceLock<Mutex<Option<(u32, u32, u32, u32)>>> = OnceLock::new();

fn long_rect() -> &'static Mutex<Option<(u32, u32, u32, u32)>> {
    LONG_RECT.get_or_init(|| Mutex::new(None))
}

/// 两帧是否发生了可见变化：降采样比较 RGB，平均通道差超过阈值才算滚动。
/// 避免用户没滚时反复 emit 同一帧，浪费前端解码/拼接开销。
fn frame_changed(a: &image::RgbaImage, b: &image::RgbaImage) -> bool {
    if a.dimensions() != b.dimensions() {
        return true;
    }
    let (w, h) = a.dimensions();
    let step = 8u32;
    let mut n = 0u64;
    let mut sum = 0u64;
    for yy in (0..h).step_by(step as usize) {
        for xx in (0..w).step_by(step as usize) {
            let pa = a.get_pixel(xx, yy);
            let pb = b.get_pixel(xx, yy);
            sum += (pa[0] as i64 - pb[0] as i64).unsigned_abs() as u64;
            sum += (pa[1] as i64 - pb[1] as i64).unsigned_abs() as u64;
            sum += (pa[2] as i64 - pb[2] as i64).unsigned_abs() as u64;
            n += 3;
        }
    }
    // 阈值调低：小幅度滚动也要推帧，静态帧由前端位移检测兜底拒绝。
    n > 0 && sum / n > 4
}

/// 长截图采集开始：
/// 1) 让覆盖层**真正穿透鼠标**（Tauri set_ignore_cursor_events），用户的滚轮直接
///    落到底层窗口，底层真实滚动——这是之前 SendInput/PostMessage 转发始终失败的根因：
///    覆盖层持有鼠标捕获，补发的滚轮又回到自己身上。
/// 2) 前端同步隐藏冻结帧 img，抓屏不再拍到静止冻结帧，而是拍到滚动中的真实画面。
/// 3) 启动轮询线程抓帧，检测到画面变化就 emit `long-frame` 给前端拼接。
#[tauri::command]
pub fn long_scroll_begin(
    app: AppHandle,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    buttons: LongButtons,
) -> Result<(), String> {
    if !BUSY.load(Ordering::SeqCst) || !SHOWN.load(Ordering::SeqCst) {
        return Err("截图会话已结束".into());
    }
    let Some(init) = lock_pending().clone() else {
        return Err("没有待处理截图".into());
    };
    if let Some(win) = app.get_webview_window("shot") {
        win.set_ignore_cursor_events(true)
            .map_err(|e| format!("覆盖层穿透失败: {e}"))?;
    }
    // 覆盖层工具栏和预览窗都不能出现在真实帧里，否则长图会混入 UI，
    // 位移检测也会把这些静止/跳变的 UI 当成滚动内容。
    set_long_windows_excluded(&app, true);
    crate::hotkey::set_long_buttons(
        Some((buttons.confirm.x, buttons.confirm.y, buttons.confirm.w, buttons.confirm.h)),
        Some((buttons.cancel.x, buttons.cancel.y, buttons.cancel.w, buttons.cancel.h)),
    );
    *long_rect().lock().unwrap_or_else(|e| e.into_inner()) = Some((x, y, w, h));
    LONG_ACTIVE.store(true, Ordering::SeqCst);
    crate::log::log(&format!("[long-scroll] begin rect={x},{y},{w},{h}"));
    let app2 = app.clone();
    std::thread::spawn(move || long_poll_loop(app2, init));
    Ok(())
}

/// 轮询抓帧：只抓选区相交的显示器区域；抓帧与 JPEG 编码分线程流水线，
/// 编码跟不上时只保留最新一帧，把有效帧率从 ~3fps 提到 ~5fps。
fn long_poll_loop(app: AppHandle, init: ShotInit) {
    use base64::Engine as _;
    use std::sync::{Arc, Condvar, Mutex};
    use tauri::Emitter as _;

    let slot: Arc<(Mutex<Option<image::RgbaImage>>, Condvar)> =
        Arc::new((Mutex::new(None), Condvar::new()));
    let enc_slot = slot.clone();
    let enc_app = app.clone();
    let encoder = std::thread::spawn(move || {
        loop {
            let frame = {
                let (lock, cvar) = &*enc_slot;
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                while guard.is_none() && LONG_ACTIVE.load(Ordering::SeqCst) {
                    let (g, _) = cvar
                        .wait_timeout(guard, std::time::Duration::from_millis(100))
                        .unwrap_or_else(|e| e.into_inner());
                    guard = g;
                }
                match guard.take() {
                    Some(f) => f,
                    None => break,
                }
            };
            if !LONG_ACTIVE.load(Ordering::SeqCst) {
                break;
            }
            let t_enc = std::time::Instant::now();
            let jpeg = match encode_jpeg_long(&frame) {
                Ok(j) => j,
                Err(e) => {
                    crate::log::log(&format!("[long-scroll] jpeg fail: {e}"));
                    continue;
                }
            };
            let data = format!(
                "data:image/jpeg;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&jpeg)
            );
            if enc_app.emit_to("shot", "long-frame", data).is_err() {
                break;
            }
            crate::log::log(&format!(
                "[long-scroll] frame pushed (encode={}ms)",
                t_enc.elapsed().as_millis()
            ));
        }
    });

    let mut prev: Option<image::RgbaImage> = None;
    let mut first = true;
    while LONG_ACTIVE.load(Ordering::SeqCst) {
        if !first {
            std::thread::sleep(std::time::Duration::from_millis(16));
        }
        first = false;
        if !LONG_ACTIVE.load(Ordering::SeqCst) {
            break;
        }
        let rect = *long_rect().lock().unwrap_or_else(|e| e.into_inner());
        let Some((rx, ry, rw, rh)) = rect else { break };
        let x = rx.min(init.width.saturating_sub(1));
        let y = ry.min(init.height.saturating_sub(1));
        let w = rw.max(1).min(init.width - x);
        let h = rh.max(1).min(init.height - y);
        let t0 = std::time::Instant::now();
        let frame = match capture_long_rect(&init, x, y, w, h) {
            Ok(f) => f,
            Err(e) => {
                crate::log::log(&format!("[long-scroll] capture fail: {e}"));
                continue;
            }
        };
        let capture_ms = t0.elapsed().as_millis();
        if let Some(ref p) = prev {
            if !frame_changed(p, &frame) {
                continue;
            }
        }
        prev = Some(frame.clone());
        {
            let (lock, cvar) = &*slot;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(frame); // 覆盖未编码的旧帧，只送最新画面
            cvar.notify_one();
        }
        crate::log::log(&format!("[long-scroll] captured in {capture_ms}ms"));
    }
    {
        let (lock, cvar) = &*slot;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        cvar.notify_all();
    }
    let _ = encoder.join();
    crate::log::log("[long-scroll] poll loop exit");
}

/// 结束长截图采集：停轮询 + 恢复覆盖层鼠标交互。
pub fn stop_long(app: &AppHandle) {
    if !LONG_ACTIVE.swap(false, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("shot") {
        let _ = win.set_ignore_cursor_events(false);
    }
    set_long_windows_excluded(app, false);
    crate::hotkey::set_long_buttons(None, None);
    *long_rect().lock().unwrap_or_else(|e| e.into_inner()) = None;
    crate::log::log("[long-scroll] end");
}

#[tauri::command]
pub fn long_scroll_end(app: AppHandle) -> Result<(), String> {
    stop_long(&app);
    Ok(())
}

/// 长截图期间只抓选区与显示器相交的那一块（GDI BitBlt 区域抓屏）。
///
/// 覆盖层已在 long_scroll_begin 里用 WDA_EXCLUDEFROMCAPTURE 排除，
/// 因此抓屏抓到的就是滚动中的真实下层画面，不会混入工具栏自身；
/// 贴图不参与排除，桌面上可见的贴图照常入帧。
///
/// 相比「全显示器抓图 → 拼整块虚拟桌面 → 再裁剪选区」，
/// 区域抓屏少做了 2~4 倍像素拷贝，是长截图帧率从 ~1fps 提上来的关键。
fn capture_long_rect(
    init: &ShotInit,
    rx: u32,
    ry: u32,
    rw: u32,
    rh: u32,
) -> Result<image::RgbaImage, String> {
    let abs_x = init.x + rx as i32;
    let abs_y = init.y + ry as i32;
    let abs_x1 = abs_x + rw as i32;
    let abs_y1 = abs_y + rh as i32;
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    let mut canvas = image::RgbaImage::new(rw, rh);
    let mut matched = false;
    for m in &monitors {
        let mx = m.x().map_err(|e| e.to_string())?;
        let my = m.y().map_err(|e| e.to_string())?;
        let mw = m.width().map_err(|e| e.to_string())?;
        let mh = m.height().map_err(|e| e.to_string())?;
        let ix0 = abs_x.max(mx);
        let iy0 = abs_y.max(my);
        let ix1 = abs_x1.min(mx + mw as i32);
        let iy1 = abs_y1.min(my + mh as i32);
        if ix1 <= ix0 || iy1 <= iy0 {
            continue;
        }
        matched = true;
        let lx = (ix0 - mx) as u32;
        let ly = (iy0 - my) as u32;
        let iw = (ix1 - ix0) as u32;
        let ih = (iy1 - iy0) as u32;
        let img = match m.capture_region(lx, ly, iw, ih) {
            Ok(img) => img,
            Err(e) => {
                crate::log::log(&format!("[long-scroll] region capture skipped: {e}"));
                continue;
            }
        };
        image::imageops::overlay(&mut canvas, &img, (ix0 - abs_x) as i64, (iy0 - abs_y) as i64);
    }
    if !matched {
        return Err("选区不在任何显示器内".into());
    }
    Ok(canvas)
}

/// 采集整个虚拟桌面（所有显示器拼成一张物理像素图）。
/// 说明：这是保留的 GDI 抓屏实现（首屏/其它流程使用 inline 版本）。
#[allow(dead_code)]
fn capture_virtual_desktop() -> Result<(image::RgbaImage, i32, i32, u32, u32), String> {
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    if monitors.is_empty() {
        return Err("没有可用显示器".into());
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for m in &monitors {
        let x = m.x().map_err(|e| e.to_string())?;
        let y = m.y().map_err(|e| e.to_string())?;
        let w = m.width().map_err(|e| e.to_string())? as i32;
        let h = m.height().map_err(|e| e.to_string())? as i32;
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x + w);
        max_y = max_y.max(y + h);
    }
    let vw = (max_x - min_x).max(1) as u32;
    let vh = (max_y - min_y).max(1) as u32;
    let mut canvas = image::RgbaImage::new(vw, vh);
    let mut captured = 0usize;
    // 贴图保留在截图帧内（不隐藏），覆盖层自身仍由 long_windows_excluded 排除。
    for m in &monitors {
        let x = m.x().map_err(|e| e.to_string())?;
        let y = m.y().map_err(|e| e.to_string())?;
        match m.capture_image() {
            Ok(img) => {
                image::imageops::overlay(
                    &mut canvas,
                    &img,
                    (x - min_x) as i64,
                    (y - min_y) as i64,
                );
                captured += 1;
            }
            Err(e) => crate::log::log(&format!("[shot] monitor capture skipped: {e}")),
        }
    }
    if captured == 0 {
        return Err("截屏失败：所有显示器抓取失败".into());
    }
    Ok((canvas, min_x, min_y, vw, vh))
}

/// 抓取屏幕上一小块区域并缩小保存成 PNG（给 toast 当「真玻璃」底图）。
///
/// 透明独立窗口的 backdrop-filter 采不到桌面像素，只能先抓真实背景再模糊，
/// 所以这里按物理像素取一块，缩到 ~180px 宽（模糊后肉眼看不出差别，文件也只有几十 KB）。
pub(crate) fn capture_region_png(
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    out: &std::path::Path,
) -> Result<(), String> {
    if w == 0 || h == 0 {
        return Err("抓取区域为空".into());
    }
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    let cx = x + w as i32 / 2;
    let cy = y + h as i32 / 2;
    for m in &monitors {
        let (mx, my) = (m.x().map_err(|e| e.to_string())?, m.y().map_err(|e| e.to_string())?);
        let (mw, mh) = (
            m.width().map_err(|e| e.to_string())? as i32,
            m.height().map_err(|e| e.to_string())? as i32,
        );
        if cx < mx || cx >= mx + mw || cy < my || cy >= my + mh {
            continue;
        }
        let img = m.capture_image().map_err(|e| format!("抓取屏幕失败: {e}"))?;
        let rx = (x - mx).max(0) as u32;
        let ry = (y - my).max(0) as u32;
        let rw = w.min((mw as u32).saturating_sub(rx)).max(1);
        let rh = h.min((mh as u32).saturating_sub(ry)).max(1);
        let sub = image::imageops::crop_imm(&img, rx, ry, rw, rh).to_image();
        let scale = (180.0 / rw as f32).min(1.0);
        let tw = ((rw as f32 * scale).round() as u32).max(1);
        let th = ((rh as f32 * scale).round() as u32).max(1);
        let small = if scale < 1.0 {
            image::imageops::resize(&sub, tw, th, image::imageops::FilterType::Triangle)
        } else {
            sub
        };
        if let Some(dir) = out.parent() {
            std::fs::create_dir_all(dir).ok();
        }
        small
            .save(out)
            .map_err(|e| format!("保存底图失败: {e}"))?;
        return Ok(());
    }
    Err("抓取区域不在任何显示器内".into())
}

/// 采集光标所在显示器并生成冻结帧，通知覆盖窗预加载
fn start_region(app: &AppHandle) -> Result<(), String> {
    if BUSY.swap(true, Ordering::SeqCst) {
        // 会话恒为单帧：覆盖层已经打开时再抓一帧只会让用户困惑（多图层已移除），
        // 这里静默忽略（日志留痕），不做任何状态变更、也不报错。
        if SHOWN.load(Ordering::SeqCst) {
            crate::log::log("[shot] start_region ignored: overlay already shown (single-frame session)");
            return Ok(());
        }
        // 诊断：BUSY=true 但覆盖层未显示 = 会话状态不一致，前端此时也无从感知
        crate::log::log("[shot] start guard: busy=true shown=false");
        return Err("截图进行中".into());
    }
    SHOWN.store(false, Ordering::SeqCst);
    LATE_PREPARED.store(false, Ordering::SeqCst);
    // R4：截图会话开始 → 后台预热隐藏贴图窗口（会话结束在 finalize_shot 中销毁）
    crate::commands::begin_pin_pool(app);

    // 新会话开始：清掉上一个会话可能残留的 pending 冻结帧（正常收尾时已清空，
    // 这里兜底进程异常后残留，避免旧文件被误当成新会话的帧）。
    if let Some(stale) = lock_pending().take() {
        let _ = std::fs::remove_file(&stale.path);
    }

    // 审计 B5：截屏/编码/写盘任何一步 panic 都要转成错误并复位状态，
    // 否则 BUSY 永久为 true，之后所有截图都报“截图进行中”。
    suspend_main_topmost(app);
    let result = catch_result("start_region", || {
        let t0 = std::time::Instant::now();
        let (cx, cy) = cursor_point();
        // 识别所有显示器：把每块屏幕按虚拟桌面坐标拼成一张冻结帧。
        // 这样窗口枚举不再受“当前屏幕”限制，也为后续多屏覆盖层做准备。
        let scale = xcap::Monitor::from_point(cx, cy)
            .and_then(|m| m.scale_factor())
            .unwrap_or(1.0);
        let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
        if monitors.is_empty() {
            return Err("没有可用显示器".into());
        }
        let mut min_x = i32::MAX;
        let mut min_y = i32::MAX;
        let mut max_x = i32::MIN;
        let mut max_y = i32::MIN;
        for m in &monitors {
            let x = m.x().map_err(|e| e.to_string())?;
            let y = m.y().map_err(|e| e.to_string())?;
            let w = m.width().map_err(|e| e.to_string())? as i32;
            let h = m.height().map_err(|e| e.to_string())? as i32;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x + w);
            max_y = max_y.max(y + h);
        }
        let vw = (max_x - min_x).max(1) as u32;
        let vh = (max_y - min_y).max(1) as u32;
        let mut canvas = image::RgbaImage::new(vw, vh);
        // 贴图是桌面可见内容，必须原样进入截图（用户要求截图时贴图不能隐藏）。
        for m in &monitors {
            let x = m.x().map_err(|e| e.to_string())?;
            let y = m.y().map_err(|e| e.to_string())?;
            let img = match m.capture_image() {
                Ok(img) => img,
                Err(e) => {
                    crate::log::log(&format!("[shot] monitor capture skipped: {e}"));
                    continue;
                }
            };
            image::imageops::overlay(
                &mut canvas,
                &img,
                (x - min_x) as i64,
                (y - min_y) as i64,
            );
        }
        let capture_ms = t0.elapsed().as_millis();
        let frame = std::sync::Arc::new(canvas);
        // 冻结帧不再落盘：编码成 JPEG data URL 随事件送前端，避免每次新文件触发
        // 系统扫描造成 2–4 秒停顿。path 仍保留唯一键，供会话身份/缓存命中使用。
        let jpeg = encode_jpeg_fast(&frame)?;
        use base64::Engine as _;
        let data_url = format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&jpeg)
        );
        let path = temp_path(app, "mem");
        let key = path.to_string_lossy().to_string();
        cache_frame(&key, frame.clone());
        let encode_ms = t0.elapsed().as_millis();
        crate::log::log(&format!(
            "[shot] freeze memory encode_ms={encode_ms} bytes={} (no disk write)",
            jpeg.len()
        ));

        let init = ShotInit {
            path: key,
            data_url,
            width: vw,
            height: vh,
            x: min_x,
            y: min_y,
            scale,
        };
        crate::log::log(&format!(
            "[shot] capture_ms={capture_ms} encode_ms={encode_ms} mon={}x{}+{},{} scale={}",
            init.width, init.height, init.x, init.y, init.scale
        ));

        *lock_pending() = Some(init.clone());
        // 冻结帧已在内存、data_url 随 prepare 同步送达：后端直接显示覆盖层，
        // 不再等前端 shotReady。隐藏窗口里的 WebView2 会被节流，shotReady 经常
        // 迟到数百毫秒甚至触发 800ms 兜底；前端收到 prepare 后异步解码图片即可，
        // 不该让"等解码完成"卡住窗口可见性。这是激活截图慢的根因。
        if let Err(e) = show_overlay(&app, false) {
            crate::log::log(&format!("[shot] show after prepare fail: {e}"));
        }
        let _ = app.emit_to(
            "shot",
            "shot-prepare",
            &ShotPrepareEvent { init: init.clone() },
        );

        // 兜底：分段重发 prepare，防止早期事件丢失导致空白覆盖层。不再做 force show
        // ——窗口已经由上面同步显示，重复 show 只会覆盖用户已经开始的操作。
        let app2 = app.clone();
        std::thread::spawn(move || {
            // 相对间隔：累计 200 / 400ms，仅两次；前端已 ready 会立即退出。
            for delay in [200u64, 200] {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                if !BUSY.load(Ordering::SeqCst) || SHOWN.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(init) = lock_pending().clone() {
                    let _ = app2.emit_to(
                        "shot",
                        "shot-prepare",
                        &ShotPrepareEvent { init },
                    );
                }
            }
        });
        Ok(())
    });

    if result.is_err() {
        restore_main_topmost_after_shot(app);
        reset_state();
        crate::commands::end_pin_pool(app);
    }
    result
}

/// 截图入口：region 走覆盖窗，full 直接全屏入库
#[tauri::command]
pub async fn start_shot(app: AppHandle, mode: String) -> Result<(), String> {
    let result = match mode.as_str() {
        "region" => start_region(&app),
        "full" => capture_full(&app),
        other => Err(format!("未知截图类型: {other}")),
    };
    if let Err(e) = &result {
        crate::log::log(&format!("[shot] start fail: {e}"));
    }
    result
}

/// 覆盖窗已把冻结帧解码完成 → 立即显示
#[tauri::command]
pub async fn shot_ready(app: AppHandle) -> Result<(), String> {
    if !BUSY.load(Ordering::SeqCst) {
        return Ok(());
    }
    if SHOWN.load(Ordering::SeqCst) {
        // 晚到的 ready 不能吞掉：补发一次 prepare 让前端把冻结帧补上，避免只显示 spinner。
        // 同一会话只补一次，防止 same-path prepare → shotReady 形成回环。
        if !LATE_PREPARED.swap(true, Ordering::SeqCst) {
            if let Some(init) = lock_pending().clone() {
                let _ = app.emit_to("shot", "shot-prepare", &ShotPrepareEvent { init });
                crate::log::log("[shot] late frontend ready, re-emit prepare");
            }
        }
        return Ok(());
    }
    crate::log::log("[shot] frontend ready");
    show_overlay(&app, false)
}

/// 覆盖窗挂载后主动拉取待办（防止 prepare 事件早于前端监听）
#[tauri::command]
pub fn take_shot_init() -> Option<ShotInit> {
    lock_pending().clone()
}

/// 导出完成后立刻丢弃解冻帧的原始像素（内存中的 RgbaImage）。
/// 会话收尾的 finalize_shot 也会清一次，但这里提前到「图已合成、原图不再需要」的那一刻，
/// 避免导出后仍有一段时间内存里同时存在原图与打码结果。
#[tauri::command]
pub fn drop_shot_frame() {
    clear_frame_cache();
    crate::log::log("[shot] frame cache dropped after export");
}

#[tauri::command]
pub async fn cancel_shot(app: AppHandle) -> Result<(), String> {
    BUSY.store(false, Ordering::SeqCst);
    finalize_shot(&app);
    crate::log::log("[shot] cancel");
    Ok(())
}

/// 审计 D11：全局 Esc 兜底用；覆盖层未打开时无操作。
pub fn is_busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}

/// 长截图穿透采集中：全局 Enter 完成兜底用。
pub fn is_long_active() -> bool {
    LONG_ACTIVE.load(Ordering::SeqCst)
}

pub fn cancel_from_hotkey(app: &AppHandle) {
    if BUSY.swap(false, Ordering::SeqCst) {
        finalize_shot(app);
        crate::log::log("[shot] cancel by global Esc");
    }
}

#[tauri::command]
pub async fn finish_shot(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(u32, u32), String> {
    let t0 = std::time::Instant::now();
    let Some(init) = lock_pending().clone() else {
        // 没有待处理截图（重复提交/流程已结束）：也要复位，避免 BUSY 残留
        finalize_shot(&app);
        return Err("没有待处理截图".into());
    };

    // 用户点「完成」的第一时间就关掉覆盖窗，不让剪贴板编码阻塞视觉反馈。
    // 状态复位仍由末尾的 finalize_shot 统一负责，避免中途重入。
    hide_overlay(&app);

    let result = catch_result("finish_shot", || -> Result<(i64, i64, u32, u32), String> {
        let tp = std::time::Instant::now();
        let (cx, cy, cw, ch) = crop_rect(init.width, init.height, x, y, width, height);
        if cw < 1 || ch < 1 {
            return Err("选区为空".into());
        }
        // 优先用抓屏时缓存的已解码帧；缓存失效才回退到读盘解码。
        let cropped: image::RgbaImage = match cached_frame(&init.path) {
            Some(frame) => image::imageops::crop_imm(&*frame, cx, cy, cw, ch).to_image(),
            None => {
                let img = image::open(&init.path)
                    .map_err(|e| format!("读取截图失败: {e}"))?
                    .to_rgba8();
                image::imageops::crop_imm(&img, cx, cy, cw, ch).to_image()
            }
        };
        let png_bytes = encode_png_fast(&cropped)?;
        let crop_ms = tp.elapsed().as_millis();
        if !crate::clipboard::write_rgba_to_clipboard(&cropped, &png_bytes) {
            return Err("写入剪贴板失败".into());
        }
        crate::log::log(&format!(
            "[shot] finish stages crop_ms={crop_ms} clipboard_ms={}",
            tp.elapsed().as_millis() - crop_ms
        ));
        Ok((cx as i64, cy as i64, cw, ch))
    });

    // D1：无论成功失败都统一收尾（hide overlay + 删冻结帧 + 清 pending + reset_state）
    finalize_shot(&app);

    match &result {
        Ok((cx, cy, cw, ch)) => {
            crate::log::log(&format!(
                "[shot] finish crop={}x{}+{},{} total_ms={}",
                cw,
                ch,
                cx,
                cy,
                t0.elapsed().as_millis()
            ));
            let _ = app.emit("shot-done", "region");
        }
        Err(e) => {
            crate::log::log(&format!(
                "[shot] finish fail: {e} total_ms={}",
                t0.elapsed().as_millis()
            ));
            // 让主窗能把失败原因 toast 出来（前端已监听 shot-error）
            let _ = app.emit("shot-error", e.clone());
        }
    }
    result.map(|(_, _, cw, ch)| (cw, ch))
}

/// 前端已把裁剪 + 标注合成好（data:image/png;base64,...），这里只负责落盘并写剪贴板
#[tauri::command]
pub async fn finish_shot_image(app: AppHandle, data: String) -> Result<(), String> {
    use base64::Engine as _;

    let t0 = std::time::Instant::now();
    let Some(_init) = lock_pending().clone() else {
        finalize_shot(&app);
        return Err("没有待处理截图".into());
    };

    hide_overlay(&app);

    let result = catch_result("finish_shot_image", || -> Result<usize, String> {
        // 审计 D9/F7：限制 data URL 大小，避免超大选区经 IPC 造成内存峰值
        if data.len() > 80 * 1024 * 1024 {
            return Err("标注图片过大（>80MB），请缩小选区".into());
        }
        let b64 = data
            .split_once(',')
            .map(|(_, body)| body)
            .ok_or("无效的图片数据")?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("图片解码失败: {e}"))?;
        if bytes.len() > 60 * 1024 * 1024 {
            return Err("标注图片解码后过大（>60MB），请缩小选区".into());
        }
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("解码标注截图失败: {e}"))?
            .to_rgba8();
        if !crate::clipboard::write_rgba_to_clipboard(&img, &bytes) {
            return Err("写入剪贴板失败".into());
        }
        Ok(bytes.len())
    });

    // D1：成功/失败都收尾
    finalize_shot(&app);

    match &result {
        Ok(n) => {
            crate::log::log(&format!(
                "[shot] finish annotated bytes={n} total_ms={}",
                t0.elapsed().as_millis()
            ));
            let _ = app.emit("shot-done", "region");
        }
        Err(e) => {
            crate::log::log(&format!(
                "[shot] finish annotated fail: {e} total_ms={}",
                t0.elapsed().as_millis()
            ));
            let _ = app.emit("shot-error", e.clone());
        }
    }
    result.map(|_| ())
}

fn capture_full(app: &AppHandle) -> Result<(), String> {
    catch_result("capture_full", || capture_full_inner(app))
}

fn capture_full_inner(app: &AppHandle) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let (cx, cy) = cursor_point();
    let monitor = xcap::Monitor::from_point(cx, cy).map_err(|e| format!("获取显示器失败: {e}"))?;
    let img = monitor.capture_image().map_err(|e| format!("截屏失败: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let path = save_temp_png(app, &img)?;
    let path_str = path.to_string_lossy().to_string();
    let ok = crate::clipboard::write_image_to_clipboard(&path_str);
    let _ = std::fs::remove_file(&path);
    if !ok {
        return Err("写入剪贴板失败".into());
    }
    crate::log::log(&format!(
        "[shot] fullscreen {}x{} ms={}",
        w,
        h,
        t0.elapsed().as_millis()
    ));
    let _ = app.emit("shot-done", "full");
    Ok(())
}

/// 桌面 shell / 系统浮层：按标题与进程名过滤（拿不到 class 时最可靠的两个维度）
///
/// xcap 0.9.8 的 `Window::all()` 已排除：不可见窗口、DWM cloaked 窗口、空 class、
/// 本进程窗口、Progman、Button、空矩形；WorkerW/Shell_TrayWnd 标题为空也会被下面的空标题过滤。
#[cfg(test)]
fn is_shell_window(title: &str, app_name: &str) -> bool {
    const SHELL_TITLES: &[&str] = &[
        "program manager",
        "workerw",
        "shell_traywnd",
        "shell_secondarytraywnd",
        "windows 输入体验",
        "windows input experience",
        "microsoft text input application",
        "microsoft ime",
    ];
    const SHELL_APPS: &[&str] = &[
        "shellexperiencehost.exe",
        "searchhost.exe",
        "startmenuexperiencehost.exe",
        "textinputhost.exe",
        "widgets.exe",
        "lockapp.exe",
    ];
    let title = title.trim().to_lowercase();
    let app = app_name.trim().to_lowercase();
    SHELL_TITLES.contains(&title.as_str()) || SHELL_APPS.contains(&app.as_str())
}

#[tauri::command]
pub async fn list_shot_windows() -> Result<Vec<ShotWindowInfo>, String> {
    tauri::async_runtime::spawn_blocking(enumerate_shot_windows)
        .await
        .map_err(|e| format!("窗口枚举任务异常: {e}"))?
}

fn enumerate_shot_windows() -> Result<Vec<ShotWindowInfo>, String> {
    // 窗口列表不跨截图复用：刚打开/刚关闭的窗口必须立即反映。
    enumerate_shot_windows_uncached(None)
}

/// 单个窗口的物理矩形：优先 DWM 扩展边框（含标题栏、不含阴影/不可见边框），失败回退 GetWindowRect。
fn window_rect(hwnd: HWND) -> Option<PhysRect> {
    let mut rect = RECT::default();
    let dwm_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if !dwm_ok && unsafe { GetWindowRect(hwnd, &mut rect) }.is_err() {
        return None;
    }
    let w = (rect.right - rect.left).max(0) as u32;
    let h = (rect.bottom - rect.top).max(0) as u32;
    if w == 0 || h == 0 {
        return None;
    }
    Some(PhysRect::new(rect.left, rect.top, w, h))
}

/// 在窗口的子孙 HWND 里找指定 class（Chromium 的网页渲染子窗口是 Chrome_RenderWidgetHostHWND）。
fn find_descendant_by_class(root: HWND, wanted: &str) -> Option<HWND> {
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut (String, HWND));
        let mut buf = [0u16; 128];
        let n = GetClassNameW(hwnd, &mut buf);
        if n > 0 {
            let class = String::from_utf16_lossy(&buf[..n as usize]);
            if class.eq_ignore_ascii_case(&state.0) {
                state.1 = hwnd;
                return BOOL(0); // 找到即停
            }
        }
        BOOL(1)
    }
    let mut state: (String, HWND) = (wanted.to_string(), HWND::default());
    let _ = unsafe {
        EnumChildWindows(
            Some(root),
            Some(cb),
            LPARAM(&mut state as *mut _ as isize),
        )
    };
    if state.1 != HWND::default() {
        Some(state.1)
    } else {
        None
    }
}

/// 浏览器内容区（物理像素）：
/// - Chromium / Electron / WebView2（Chrome/Edge/Brave、InfoCard 自身等）：用渲染子窗口
///   `Chrome_RenderWidgetHostHWND` 的实际矩形，精确覆盖网页渲染区（不含标题/标签/地址栏）；
/// - Firefox（MozillaWindowClass）：没有独立渲染子窗口，退化为客户区（去标题栏/边框，含浏览器工具栏，
///   作为「尽量」的结果；精确内容区需要 UIA，后续可加）。
fn window_content_rect(hwnd: HWND, class: &str) -> Option<ShotRect> {
    if let Some(child) = find_descendant_by_class(hwnd, "Chrome_RenderWidgetHostHWND") {
        if let Some(r) = window_rect(child) {
            if r.w >= 24 && r.h >= 24 {
                return Some(ShotRect {
                    x: r.x,
                    y: r.y,
                    w: r.w,
                    h: r.h,
                });
            }
        }
    }
    if class.eq_ignore_ascii_case("MozillaWindowClass") {
        let mut rc = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut rc) }.is_ok() {
            let mut tl = POINT { x: 0, y: 0 };
            let mut br = POINT {
                x: rc.right,
                y: rc.bottom,
            };
            let ok = unsafe {
                ClientToScreen(hwnd, &mut tl).as_bool()
                    && ClientToScreen(hwnd, &mut br).as_bool()
            };
            if ok {
                let w = (br.x - tl.x).max(0) as u32;
                let h = (br.y - tl.y).max(0) as u32;
                if w >= 24 && h >= 24 {
                    return Some(ShotRect {
                        x: tl.x,
                        y: tl.y,
                        w,
                        h,
                    });
                }
            }
        }
    }
    None
}

/// 显示器几何（物理像素，虚拟桌面坐标，与 [`ShotInit`] 同一坐标系）。
/// `w/h` 是整块屏幕（含任务栏），`work_*` 是工作区（不含任务栏）。
#[derive(Clone, Copy, Serialize)]
pub struct ShotMonitorInfo {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub work_x: i32,
    pub work_y: i32,
    pub work_w: u32,
    pub work_h: u32,
    /// 光标所在的显示器
    pub cursor: bool,
}

/// 桌面整屏识别的候选：悬停在没有窗口的桌面上时，按光标所在显示器高亮，
/// 前端用 Tab 在「含任务栏 / 不含任务栏」之间切换。多显示器各自成一块。
#[tauri::command]
pub fn list_shot_monitors() -> Vec<ShotMonitorInfo> {
    let mut list: Vec<ShotMonitorInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_monitor_proc),
            LPARAM(&mut list as *mut _ as isize),
        );
    }
    let (cx, cy) = cursor_point();
    for m in list.iter_mut() {
        m.cursor = cx >= m.x
            && cx < m.x + m.w as i32
            && cy >= m.y
            && cy < m.y + m.h as i32;
    }
    list
}

unsafe extern "system" fn enum_monitor_proc(
    hmon: HMONITOR,
    _hdc: HDC,
    _clip: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<ShotMonitorInfo>);
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(hmon, &mut mi) }.as_bool() {
        let m = mi.rcMonitor;
        let wk = mi.rcWork;
        let w = (m.right - m.left).max(0) as u32;
        let h = (m.bottom - m.top).max(0) as u32;
        if w > 0 && h > 0 {
            list.push(ShotMonitorInfo {
                x: m.left,
                y: m.top,
                w,
                h,
                work_x: wk.left,
                work_y: wk.top,
                work_w: (wk.right - wk.left).max(0) as u32,
                work_h: (wk.bottom - wk.top).max(0) as u32,
                cursor: false,
            });
        }
    }
    BOOL(1)
}

/// 被 DWM cloaked 的窗口（挂起的 UWP / 不可见表面）不应该出现在候选里。
fn is_window_cloaked(hwnd: HWND) -> bool {
    let mut cloaked = 0u32;
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        )
    }
    .is_ok();
    ok && cloaked != 0
}

/// 两个物理矩形的交集（无交集时返回零矩形）。
fn intersect_rect(a: PhysRect, b: PhysRect) -> PhysRect {
    let x1 = (a.x as i64).max(b.x as i64);
    let y1 = (a.y as i64).max(b.y as i64);
    let x2 = (a.x as i64 + a.w as i64).min(b.x as i64 + b.w as i64);
    let y2 = (a.y as i64 + a.h as i64).min(b.y as i64 + b.h as i64);
    let w = (x2 - x1).max(0) as u32;
    let h = (y2 - y1).max(0) as u32;
    let x = (x1.clamp(i32::MIN as i64, i32::MAX as i64)) as i32;
    let y = (y1.clamp(i32::MIN as i64, i32::MAX as i64)) as i32;
    PhysRect::new(x, y, w, h)
}

/// 窗口所在显示器的物理边界（rcMonitor，含任务栏区域）。
/// 最大化窗口的 DWM 扩展边框会向屏幕外扩出不可见边框，用它裁掉。
fn monitor_bounds_for_window(hwnd: HWND) -> Option<PhysRect> {
    let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetMonitorInfoW(hmon, &mut mi) }.as_bool() {
        let r = mi.rcMonitor;
        let w = (r.right - r.left).max(0) as u32;
        let h = (r.bottom - r.top).max(0) as u32;
        if w > 0 && h > 0 {
            return Some(PhysRect::new(r.left, r.top, w, h));
        }
    }
    None
}

/// 原生窗口枚举：xcap::Window::all() 会强制排除当前进程窗口，
/// 因此窗口识别不能再用它；这里直接 EnumWindows，包含 InfoCard 自己的窗口
/// （只排除截图覆盖层），并保留 Z 序供前端命中。
fn enumerate_shot_windows_uncached(_monitor: Option<PhysRect>) -> Result<Vec<ShotWindowInfo>, String> {
    let mut hwnds: Vec<HWND> = Vec::new();
    unsafe {
        EnumWindows(Some(enum_window_proc), LPARAM(&mut hwnds as *mut _ as isize))
            .map_err(|e| format!("枚举窗口失败: {e}"))?;
    }
    let shot_hwnd = SHOT_HWND.load(Ordering::Relaxed);
    let mut out = Vec::new();
    for hwnd in hwnds {
        let raw = hwnd.0 as isize;
        if raw == 0 || raw == shot_hwnd {
            continue;
        }
        if is_window_cloaked(hwnd) {
            continue;
        }
        if unsafe { !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() } {
            continue;
        }
        let mut title_buf = [0u16; 512];
        let title_len = unsafe { GetWindowTextW(hwnd, &mut title_buf) };
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
        } else {
            String::new()
        };
        let mut class_buf = [0u16; 256];
        let class_len = unsafe { GetClassNameW(hwnd, &mut class_buf) };
        let class = if class_len > 0 {
            String::from_utf16_lossy(&class_buf[..class_len as usize])
        } else {
            String::new()
        };
        if is_shell_class(&class) {
            continue;
        }
        let Some(mut frame) = window_rect(hwnd) else {
            continue;
        };
        // 最大化窗口：DWM 扩展边框会把不可见的缩放边框算进去（超出屏幕），
        // 裁剪到所在显示器物理边界，保证整窗边界与可见窗口一致。
        if unsafe { IsZoomed(hwnd).as_bool() } {
            if let Some(mon) = monitor_bounds_for_window(hwnd) {
                frame = intersect_rect(frame, mon);
            }
        }
        // 过滤托盘/WebView 辅助窗口等 16x16 工具窗，保留正常可见窗口。
        if frame.w < 24 || frame.h < 24 {
            continue;
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if pid == 0 {
            continue;
        }
        let app_name = process_display_name(pid);
        let title = if title.trim().is_empty() {
            if app_name.trim().is_empty() { class.clone() } else { app_name.clone() }
        } else {
            title
        };
        if title.trim().is_empty() {
            continue;
        }
        // 浏览器/WebView：整窗为外层边界，content 为网页内容区（物理像素）
        let content = window_content_rect(hwnd, &class).and_then(|c| {
            let clamped = intersect_rect(PhysRect::new(c.x, c.y, c.w, c.h), frame);
            if clamped.w >= 24
                && clamped.h >= 24
                && (clamped.w < frame.w || clamped.h < frame.h)
            {
                Some(ShotRect {
                    x: clamped.x,
                    y: clamped.y,
                    w: clamped.w,
                    h: clamped.h,
                })
            } else {
                None
            }
        });
        out.push(ShotWindowInfo {
            id: raw as u32,
            title,
            app_name,
            x: frame.x,
            y: frame.y,
            w: frame.w,
            h: frame.h,
            content,
        });
        if out.len() >= 200 {
            break;
        }
    }
    let content_n = out.iter().filter(|w| w.content.is_some()).count();
    crate::log::log(&format!("[shot] pick windows={} content={content_n}", out.len()));
    Ok(out)
}

/// R5：可见「其他进程」窗口的外框矩形（物理像素，虚拟桌面坐标），用于贴图软磁吸。
/// 跳过本进程窗口（主窗/编辑器/贴图）、最小化/隐藏/被 DWM 隐藏的窗口与 shell 类窗口。
pub fn snap_external_window_rects() -> Vec<(f64, f64, f64, f64)> {
    let self_pid = std::process::id();
    let mut hwnds: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_window_proc), LPARAM(&mut hwnds as *mut _ as isize));
    }
    let mut out = Vec::new();
    for hwnd in hwnds {
        if is_window_cloaked(hwnd) {
            continue;
        }
        if unsafe { !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() } {
            continue;
        }
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 || pid == self_pid {
            continue;
        }
        let mut class_buf = [0u16; 256];
        let class_len = unsafe { GetClassNameW(hwnd, &mut class_buf) };
        let class = if class_len > 0 {
            String::from_utf16_lossy(&class_buf[..class_len as usize])
        } else {
            String::new()
        };
        if is_shell_class(&class) {
            continue;
        }
        let Some(r) = window_rect(hwnd) else { continue };
        if r.w < 24 || r.h < 24 {
            continue;
        }
        out.push((r.x as f64, r.y as f64, r.w as f64, r.h as f64));
        if out.len() >= 60 {
            break;
        }
    }
    out
}

unsafe extern "system" fn enum_window_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<HWND>);
    list.push(hwnd);
    BOOL(1)
}

fn process_display_name(pid: u32) -> String {
    use windows::core::PWSTR;
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if ok.is_err() || len == 0 {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string()
    }
}

fn is_shell_class(class: &str) -> bool {
    matches!(
        class,
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Windows.UI.Core.CoreWindow"
            | "TaskListThumbnailWnd"
            | "tooltips_class32"
            | "SysShadow"
            | "IME"
            | "MSCTFIME UI"
    )
}

#[tauri::command]
pub async fn capture_shot_window(app: AppHandle, id: u32) -> Result<(), String> {
    catch_result("capture_shot_window", || capture_shot_window_inner(&app, id))
}

fn capture_shot_window_inner(app: &AppHandle, id: u32) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let wins = xcap::Window::all().map_err(|e| format!("枚举窗口失败: {e}"))?;
    let win = wins
        .into_iter()
        .find(|w| w.id().map(|i| i == id).unwrap_or(false))
        .ok_or("窗口不存在或已关闭")?;
    let img = win
        .capture_image()
        .map_err(|e| format!("窗口截图失败: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let path = save_temp_png(app, &img)?;
    let path_str = path.to_string_lossy().to_string();
    let ok = crate::clipboard::write_image_to_clipboard(&path_str);
    let _ = std::fs::remove_file(&path);
    if !ok {
        return Err("写入剪贴板失败".into());
    }
    crate::log::log(&format!(
        "[shot] window id={id} {}x{} ms={}",
        w,
        h,
        t0.elapsed().as_millis()
    ));
    let _ = app.emit("shot-done", "window");
    Ok(())
}

/// 全局热键 Alt+Q 入口（轮询线程内调用，避免阻塞键盘轮询）。
/// 覆盖层已经打开时 `start_region` 会静默忽略（会话恒为单帧），不报错、不改状态。
pub fn start_region_from_hotkey(app: AppHandle) {
    // 诊断：Alt+Q 到达后端时的两个关键标志，用于区分「前端没发」与「后端早退」
    crate::log::log(&format!(
        "[shot] altq busy={} shown={}",
        BUSY.load(Ordering::SeqCst),
        SHOWN.load(Ordering::SeqCst),
    ));
    std::thread::spawn(move || {
        if let Err(e) = start_region(&app) {
            crate::log::log(&format!("[shot] hotkey fail: {e}"));
            let _ = app.emit("shot-error", e);
        }
    });
}

/// 关闭覆盖窗的 DWM 显示/隐藏过渡，避免取消时出现淡出"闪图"
pub fn init_window(app: &AppHandle) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED};

    let Some(win) = app.get_webview_window("shot") else {
        return;
    };
    let Ok(hwnd) = win.hwnd() else {
        return;
    };
    SHOT_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
    let disabled: i32 = 1;
    unsafe {
        let _ = DwmSetWindowAttribute(
            HWND(hwnd.0),
            DWMWA_TRANSITIONS_FORCEDISABLED,
            &disabled as *const i32 as *const core::ffi::c_void,
            std::mem::size_of::<i32>() as u32,
        );
    }
    crate::log::log("[shot] dwm transitions disabled");
}

/// 启动时预热采集库 + 清理上次遗留的临时截图（审计 D5：仅清理超过 TTL 的残留）
pub fn warmup(app: &AppHandle) {
    cleanup_temp(app);
    std::thread::spawn(|| {
        let t0 = std::time::Instant::now();
        let _ = xcap::Monitor::all();
        crate::log::log(&format!("[shot] warmup ms={}", t0.elapsed().as_millis()));
    });
}

/// 判断一个临时文件是否可清理（审计 D5）：只认本模块命名前缀 + 超过 TTL。
fn is_stale_shot_file(name: &str, age: Option<std::time::Duration>) -> bool {
    name.starts_with("infocard_shot_")
        && name.ends_with(".png")
        && age.map_or(false, |a| a >= SHOT_TMP_TTL)
}

fn cleanup_temp(app: &AppHandle) {
    let now = std::time::SystemTime::now();
    let mut dirs: Vec<PathBuf> = vec![shot_temp_dir(app)];
    // 旧版本把冻结帧直接在系统 TEMP 下；升级后也要回收，但同样只删超 TTL 的文件。
    let legacy = std::env::temp_dir();
    if !dirs.iter().any(|d| d == &legacy) {
        dirs.push(legacy);
    }
    let mut removed = 0usize;
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let age = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok());
            if !is_stale_shot_file(&name, age) {
                continue;
            }
            if std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
    }
    if removed > 0 {
        crate::log::log(&format!("[shot] 清理过期临时截图 {removed} 个"));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        catch_result, crop_rect, intersect_rect, is_shell_window, is_stale_shot_file, lock_pending,
        pending, PhysRect, ShotInit, SHOT_TMP_TTL,
    };

    #[test]
    fn intersect_rect_clips_to_overlap() {
        let a = PhysRect::new(10, 20, 100, 50);
        let b = PhysRect::new(50, 0, 200, 100);
        assert_eq!(intersect_rect(a, b), PhysRect::new(50, 20, 60, 50));
        // 无交集 → 零矩形
        assert_eq!(
            intersect_rect(PhysRect::new(0, 0, 10, 10), PhysRect::new(20, 20, 5, 5)),
            PhysRect::new(20, 20, 0, 0)
        );
        // 负坐标（副屏在左侧）也能正确裁剪
        let mon = PhysRect::new(-1920, 0, 1920, 1080);
        let zoomed = PhysRect::new(-1928, -8, 1928, 1088);
        assert_eq!(intersect_rect(zoomed, mon), PhysRect::new(-1920, 0, 1920, 1080));
    }

    #[test]
    fn crop_basic() {
        assert_eq!(
            crop_rect(1000, 500, 10.0, 20.0, 30.0, 40.0),
            (100, 100, 300, 200)
        );
    }

    #[test]
    fn crop_clamps_to_image() {
        assert_eq!(crop_rect(100, 100, 90.0, 90.0, 50.0, 50.0), (90, 90, 10, 10));
    }

    #[test]
    fn crop_never_empty() {
        let (x, y, w, h) = crop_rect(800, 600, 0.0, 0.0, 0.0, 0.0);
        assert_eq!((x, y, w, h), (0, 0, 1, 1));
        let (_, _, w, h) = crop_rect(800, 600, 100.0, 100.0, 10.0, 10.0);
        assert!(w >= 1 && h >= 1);
    }

    #[test]
    fn crop_handles_negative_and_oversize() {
        assert_eq!(crop_rect(200, 100, -10.0, -10.0, 300.0, 300.0), (0, 0, 200, 100));
    }

    #[test]
    fn stale_shot_files_require_prefix_and_ttl() {
        // 未超 TTL：绝不删（避免误删其它实例正在用的冻结帧）
        assert!(!is_stale_shot_file(
            "infocard_shot_cap_1_2_3.png",
            Some(SHOT_TMP_TTL - std::time::Duration::from_secs(1))
        ));
        // 超 TTL + 本模块前缀：可清理
        assert!(is_stale_shot_file(
            "infocard_shot_cap_1_2_3.png",
            Some(SHOT_TMP_TTL + std::time::Duration::from_secs(1))
        ));
        // 非本模块文件、非 png、或拿不到 mtime：都不清理
        assert!(!is_stale_shot_file(
            "other_app_shot.png",
            Some(SHOT_TMP_TTL * 10)
        ));
        assert!(!is_stale_shot_file(
            "infocard_shot_cap_1_2_3.tmp",
            Some(SHOT_TMP_TTL * 10)
        ));
        assert!(!is_stale_shot_file("infocard_shot_cap_1_2_3.png", None));
    }

    #[test]
    fn rect_intersects_monitor() {
        let mon = PhysRect::new(0, 0, 1920, 1080);
        // 常规窗口
        assert!(PhysRect::new(100, 100, 800, 600).intersects(&mon));
        // 跨屏窗口（左边越界）
        assert!(PhysRect::new(-100, 0, 200, 200).intersects(&mon));
        // 紧贴右/下边界：无正面积交集
        assert!(!PhysRect::new(1920, 0, 100, 100).intersects(&mon));
        assert!(!PhysRect::new(0, 1080, 100, 100).intersects(&mon));
        // 完全在另一块屏
        assert!(!PhysRect::new(3000, 0, 100, 100).intersects(&mon));
        // 副屏在主屏左侧（负坐标），窗口与副屏相交
        let mon_left = PhysRect::new(-1920, 0, 1920, 1080);
        assert!(PhysRect::new(-1000, 10, 500, 500).intersects(&mon_left));
        assert!(!PhysRect::new(0, 0, 100, 100).intersects(&mon_left));
        // 极端坐标用 i64 计算，不溢出
        assert!(PhysRect::new(i32::MAX, 0, 10, 10).intersects(&PhysRect::new(i32::MAX - 5, 0, 100, 100)));
        assert!(!PhysRect::new(i32::MAX, 0, 10, 10).intersects(&PhysRect::new(i32::MIN, 0, 100, 100)));
    }

    #[test]
    fn shell_windows_are_filtered() {
        // 桌面 / 任务栏 / 系统 shell
        assert!(is_shell_window("Program Manager", "explorer.exe"));
        assert!(is_shell_window("WorkerW", "explorer.exe"));
        assert!(is_shell_window("Shell_TrayWnd", "explorer.exe"));
        assert!(is_shell_window("Windows 输入体验", "TextInputHost.exe"));
        assert!(is_shell_window("任意标题", "SearchHost.exe"));
        assert!(is_shell_window("任意标题", "Widgets.exe"));
        // 普通应用窗口保留
        assert!(!is_shell_window("文档 - 记事本", "notepad.exe"));
        assert!(!is_shell_window("InfoCard", "infocard.exe"));
        // 资源管理器文件窗口不能被当成桌面过滤掉
        assert!(!is_shell_window("下载", "explorer.exe"));
    }

    #[test]
    fn catch_result_converts_panic_to_error() {
        // 审计 B5：命令内 panic 必须转成错误返回，让调用方仍能 finalize/reset
        let err = catch_result::<()>("unit_test", || panic!("boom"));
        assert!(err.is_err());
        assert!(err.unwrap_err().contains("boom"), "错误信息应包含 panic 内容");
        let ok = catch_result::<u32>("unit_test", || Ok(7));
        assert_eq!(ok.unwrap(), 7);
    }

    #[test]
    fn pending_lock_survives_poisoned_mutex() {
        // 审计 B5：截图状态锁曾被 panic 毒化后，lock().unwrap() 会让后续每个截图都 panic；
        // lock_pending() 必须能继续复用内部数据。
        let poisoned = catch_result::<()>("poison", || {
            let _guard = pending().lock().unwrap();
            panic!("poison the pending mutex");
        });
        assert!(poisoned.is_err());
        assert!(pending().lock().is_err(), "测试前提：Mutex 已被毒化");
        // 毒化后仍可读写
        assert!(lock_pending().is_none(), "毒化后仍可读取 pending 状态");
        *lock_pending() = Some(ShotInit {
            path: "x".into(),
            data_url: String::new(),
            width: 1,
            height: 1,
            x: 0,
            y: 0,
            scale: 1.0,
        });
        assert_eq!(
            lock_pending().as_ref().map(|i| i.path.as_str()),
            Some("x"),
            "毒化后仍可写入 pending 状态"
        );
        *lock_pending() = None;
    }
}
