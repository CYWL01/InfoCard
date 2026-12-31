mod commands;
mod data_readme;
mod db;
mod engine;
mod model_store;
mod models;
mod autostart;
mod clipboard;
mod helper_bridge;
mod hotkey;
mod log;
mod ocr_common;
mod ocr_cache;
mod ocr_vlm;
mod paste;
mod paths;
mod search;
mod settings;
mod shot;
mod state;
mod text_ai;
mod winv;

use std::sync::{Arc, atomic::AtomicIsize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tauri::Manager;
use tauri::Emitter;

use state::AppState;

/// 主窗 webview 是否已完成首次页面加载。
/// 现象：release 下主窗首个 webview 首次导航偶发挂起（URL 已设但 PageLoad 永不 Finished，页面空白）。
/// 自愈：启动后若迟迟未加载完成，则 `reload()` 一次即可恢复正常。
static MAIN_PAGE_LOADED: AtomicBool = AtomicBool::new(false);
/// 主窗内容是否已确认可见（前端可见性守卫通过后上报）。
static MAIN_VISIBLE: AtomicBool = AtomicBool::new(false);
/// 设置窗是否处于打开状态（打开期间主窗不执行失焦自动隐藏）。
pub(crate) static SETTINGS_VISIBLE: AtomicBool = AtomicBool::new(false);
/// 外部 toast 显示期间，主窗不执行失焦自动隐藏。
pub(crate) static TOAST_VISIBLE: AtomicBool = AtomicBool::new(false);

/// 最近一次主窗原生 resize 时间；调整尺寸/拖动边框期间不允许失焦自动隐藏。
pub(crate) static LAST_RESIZE: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
/// 最近一次唤出主窗时间；唤出后短窗口内豁免失焦自动隐藏，避免后台激活未完成时被 blur 竞态收起。
pub(crate) static LAST_BRING: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
/// 打开设置前主窗是否本来就是置顶（关闭设置时恢复原状态）。
pub(crate) static MAIN_TOPMOST_BEFORE_SETTINGS: AtomicBool = AtomicBool::new(false);
/// 主窗标题栏拖动保护：拖动期间系统焦点会短暂离开主窗，不得触发失焦自动隐藏。
/// begin_main_drag 置位；鼠标左键松开（或窗口重新获得焦点）后清除。
pub(crate) static DRAG_GUARD: AtomicBool = AtomicBool::new(false);
/// 拖动保护代号：连续拖动时防止上一次的“等松手”线程误清新的保护。
pub(crate) static DRAG_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Shared WebView2 profile. All product windows must use the same directory so
/// localStorage preferences remain synchronized across windows.
static WEBVIEW_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn webview_data_directory() -> Option<PathBuf> {
    WEBVIEW_DATA_DIR.get().cloned()
}

fn copy_directory(source: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let from = entry.path();
        let to = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_directory(&from, &to)?;
        } else {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// 显示窗口后强制 WebView2 重新合成一帧。
/// 背景：窗口以 `visible:false` 创建，隐藏期间生成的空白首帧可能被保留，
/// `show()` 后不再重绘，表现为一片空白（只剩 body 底色）。
fn nudge_repaint(win: &tauri::WebviewWindow) {
    let _ = win.eval(
        "requestAnimationFrame(function(){var b=document.body;if(!b)return;\
         b.style.transform='translateZ(0)';\
         requestAnimationFrame(function(){b.style.transform='';});});",
    );
}

/// 把辅助窗口（截图覆盖层 / 贴图 / Toast）标记成工具窗口：
/// 不进任务栏、不出现在 Alt+Tab/任务视图中，避免用户看到空的“InfoCard 贴图”预览。
#[cfg(windows)]
pub(crate) fn mark_tool_window(win: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            let h = HWND(hwnd.0 as *mut core::ffi::c_void);
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let next = (ex | WS_EX_TOOLWINDOW.0 as isize) & !(WS_EX_APPWINDOW.0 as isize);
            if next != ex {
                SetWindowLongPtrW(h, GWL_EXSTYLE, next);
                let _ = SetWindowPos(
                    h,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE
                        | SWP_NOSIZE
                        | SWP_NOZORDER
                        | SWP_NOACTIVATE
                        | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

/// 主窗口放到光标处：优先鼠标右侧 16px，右侧放不下再左侧；
/// 顶部在光标下方，并钳制进光标所在显示器的工作区（rcWork，排除任务栏）。
pub(crate) fn place_main_near_cursor(app: &tauri::AppHandle) {
    use tauri::Manager;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let mut pt = POINT { x: 0, y: 0 };
    unsafe {
        let _ = GetCursorPos(&mut pt);
    };
    let size = match win.outer_size() {
        Ok(s) => s,
        Err(_) => return,
    };
    let w = size.width as i32;
    let h = size.height as i32;
    const GAP: i32 = 16;

    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        rcMonitor: Default::default(),
        rcWork: Default::default(),
        dwFlags: 0,
    };
    let hmon = unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST) };
    let got = unsafe { GetMonitorInfoW(hmon, &mut mi) };

    let (x, y) = if got.as_bool() {
        let r = mi.rcWork;
        let max_x = (r.right - w).max(r.left);
        let max_y = (r.bottom - h).max(r.top);
        // 优先鼠标右侧；右侧放不下再左侧；两边都放不下才居中钳制
        let right_candidate = pt.x + GAP;
        let left_candidate = pt.x - GAP - w;
        let x = if right_candidate + w <= r.right {
            right_candidate
        } else if left_candidate >= r.left {
            left_candidate
        } else {
            (pt.x - w / 2).clamp(r.left, max_x)
        };
        (x.clamp(r.left, max_x), pt.y.clamp(r.top, max_y))
    } else {
        (pt.x + GAP, pt.y)
    };

    let _ = win.set_position(tauri::PhysicalPosition::new(x as f64, y as f64));
}
/// 设置窗居中到它所在屏幕的工作区（首次打开用，之后不再挪动，避免跟随鼠标）。
pub(crate) fn center_settings_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    let Some(settings) = app.get_webview_window("settings") else {
        return;
    };
    let (Ok(sp), Ok(ss)) = (settings.outer_position(), settings.outer_size()) else {
        let _ = settings.center();
        return;
    };
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        rcMonitor: Default::default(),
        rcWork: Default::default(),
        dwFlags: 0,
    };
    let probe = POINT {
        x: sp.x + ss.width as i32 / 2,
        y: sp.y + ss.height as i32 / 2,
    };
    let hmon = unsafe { MonitorFromPoint(probe, MONITOR_DEFAULTTONEAREST) };
    if unsafe { GetMonitorInfoW(hmon, &mut mi) }.as_bool() {
        let r = mi.rcWork;
        let x = r.left + (r.right - r.left - ss.width as i32) / 2;
        let y = r.top + (r.bottom - r.top - ss.height as i32) / 2;
        let _ = settings.set_position(tauri::PhysicalPosition::new(x as f64, y as f64));
    } else {
        let _ = settings.center();
    }
}

/// 关闭设置时恢复主窗置顶状态。
pub(crate) fn restore_main_topmost(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(main) = app.get_webview_window("main") {
        if !crate::MAIN_TOPMOST_BEFORE_SETTINGS.load(std::sync::atomic::Ordering::SeqCst) {
            let _ = main.set_always_on_top(false);
        }
    }
}

/// 把主窗口唤到前台：显示 → 取消最小化 → 强制激活（Windows 前台权限受限时兜底）
fn bring_main(app: &tauri::AppHandle) {
    bring_main_impl(app, false);
}

/// 快捷键唤出：窗口已经打开也要重新贴到鼠标旁。
/// 连续按快捷键时每次都按当前光标位置重排，而不是停留在上次的位置。
fn bring_main_at_cursor(app: &tauri::AppHandle) {
    bring_main_impl(app, true);
}

/// 托盘左键：主窗可见则收起，不可见则唤出到光标旁（双向切换）。
fn toggle_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(false);
        if visible {
            let _ = win.hide();
        } else {
            bring_main_at_cursor(app);
        }
    } else {
        crate::log::log("[tray] 左键切换：未找到 main 窗口");
    }
}

fn bring_main_impl(app: &tauri::AppHandle, reposition: bool) {
    let Some(win) = app.get_webview_window("main") else {
        crate::log::log("[main] bring: 未找到 main 窗口句柄");
        return;
    };
    // 唤出前记录前台窗口：Alt+数字 与「粘贴」按钮都要知道该粘回哪里。
    // 窗口已获得焦点时不覆盖，否则会把我们自己记成目标。
    if !win.is_focused().unwrap_or(false) {
        if let Some(state) = app.try_state::<AppState>() {
            crate::paste::record_target_window(&state.target_hwnd);
        }
    }
    let was_visible = win.is_visible().unwrap_or(false);
    if let Ok(mut t) = LAST_BRING.lock() {
        *t = Some(std::time::Instant::now());
    }
    if reposition || !was_visible {
        place_main_near_cursor(app);
    }
    let show_r = win.show();
    let unmin_r = win.unminimize();
    let focus_r = win.set_focus();
    nudge_repaint(&win);
    // show 后校验可见性：WebView2 从隐藏态恢复时偶发首帧不重绘 / 窗口未真正前置，
    // 若仍不可见则延迟再 show + 取消最小化 + 重绘一次兜底。
    let _ = (show_r, unmin_r, focus_r);
    let visible_after = win.is_visible().unwrap_or(false);
    if !visible_after {
        std::thread::sleep(std::time::Duration::from_millis(120));
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        nudge_repaint(&win);
        crate::log::log(&format!(
            "[main] bring 兜底重试后 visible={}",
            win.is_visible().unwrap_or(false)
        ));
    }
    #[cfg(windows)]
    {
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                force_foreground(hwnd.0 as isize as *mut std::ffi::c_void);
            }
        }
    }
}

/// 参考 tao 的做法：SetForegroundWindow 失败时模拟一次 Alt 击键以绕过前台激活限制
#[cfg(windows)]
pub(crate) unsafe fn force_foreground(window: *mut std::ffi::c_void) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        INPUT, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
        MapVirtualKeyW, MAPVK_VK_TO_VSC, SendInput, VK_LMENU,
    };
    use windows::Win32::UI::WindowsAndMessaging::SetForegroundWindow;

    let handle = HWND(window);
    if unsafe { SetForegroundWindow(handle) }.0 != 0 {
        return;
    }
    let alt_sc = unsafe { MapVirtualKeyW(u32::from(VK_LMENU.0), MAPVK_VK_TO_VSC) } as u16;
    let mut inputs: [INPUT; 2] = [INPUT::default(), INPUT::default()];
    inputs[0].r#type = INPUT_KEYBOARD;
    inputs[0].Anonymous.ki = KEYBDINPUT {
        wVk: VK_LMENU,
        wScan: alt_sc,
        dwFlags: KEYEVENTF_EXTENDEDKEY,
        time: 0,
        dwExtraInfo: 0,
    };
    inputs[1].r#type = INPUT_KEYBOARD;
    inputs[1].Anonymous.ki = KEYBDINPUT {
        wVk: VK_LMENU,
        wScan: alt_sc,
        dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP,
        time: 0,
        dwExtraInfo: 0,
    };
    let _ = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    let _ = unsafe { SetForegroundWindow(handle) };
}

/// 剪贴板捕获 seq 推进策略：仅当读到有效条目或连续 3 次重试耗尽时推进 last_seq。
/// 空/失败（写入窗口竞争的中间态、跨进程占用）不推进，200ms 后重试，
/// 避免该次变更在内容可见前被永久跳过（曾导致截图图未生成入库文件）。
fn capture_seq_next(has_entry: bool, retry: u8) -> (bool, u8) {
    if !has_entry && retry < 3 {
        (false, retry + 1)
    } else {
        (true, 0)
    }
}

/// 托盘菜单文案（审计 E5：托盘原先硬编码中文，英文界面不跟随）。
/// 前端 i18n 切换后调用命令 `set_ui_lang`（commands.rs）重建菜单；启动默认用中文。
pub(crate) fn tray_labels(lang: &str) -> TrayLabels {
    if lang.eq_ignore_ascii_case("en") {
        TrayLabels {
            show: "Open InfoCard",
            shot: "Screenshot",
            pin_toggle: "Hide / Show Pins",
            card: "Info Cards",
            stash: "Stash",
            settings: "Settings",
            quit: "Quit",
        }
    } else {
        TrayLabels {
            show: "打开剪贴板",
            shot: "截图",
            pin_toggle: "隐藏 / 显示贴图",
            card: "信息卡片",
            stash: "资料夹",
            settings: "设置",
            quit: "退出",
        }
    }
}

pub(crate) struct TrayLabels {
    show: &'static str,
    shot: &'static str,
    pin_toggle: &'static str,
    card: &'static str,
    stash: &'static str,
    settings: &'static str,
    quit: &'static str,
}

/// 构建托盘菜单（各项 id 与 on_menu_event 对应）
pub(crate) fn build_tray_menu(
    app: &tauri::AppHandle,
    lang: &str,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    let l = tray_labels(lang);
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "show", l.show, true, None::<&str>)?,
            &sep1,
            &MenuItem::with_id(app, "shot", l.shot, true, None::<&str>)?,
            &MenuItem::with_id(app, "pin-toggle", l.pin_toggle, true, None::<&str>)?,
            &MenuItem::with_id(app, "card", l.card, true, None::<&str>)?,
            &MenuItem::with_id(app, "stash", l.stash, true, None::<&str>)?,
            &MenuItem::with_id(app, "settings", l.settings, true, None::<&str>)?,
            &sep2,
            &MenuItem::with_id(app, "quit", l.quit, true, None::<&str>)?,
        ],
    )
}

/// 审计 B7：命名互斥量单实例。第二次启动聚焦已有主窗后静默退出。
#[cfg(windows)]
fn acquire_single_instance() -> bool {
    use windows::core::w;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    unsafe {
        // Keep dev builds isolated from the installed release instance: both may run
        // side by side, and a hidden autostart release must not hijack the dev launch.
        let mutex_name = if cfg!(debug_assertions) {
            w!("Local\\InfoCard.SingleInstance.Dev")
        } else {
            w!("Local\\InfoCard.SingleInstance")
        };
        let handle = match CreateMutexW(None, true, mutex_name) {
            Ok(h) => h,
            Err(_) => return true,
        };
        if GetLastError() == ERROR_ALREADY_EXISTS {
            if let Ok(hwnd) = FindWindowW(None, w!("InfoCard")) {
                if !hwnd.0.is_null() {
                    // SW_RESTORE 同时覆盖「被隐藏」和「最小化到任务栏」两种状态，
                    // 比 SW_SHOW 更稳；恢复后再尝试前置。
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                    let _ = SetForegroundWindow(hwnd);
                }
            }
            return false;
        }
        // 首个实例：不调用 CloseHandle，互斥量随进程退出自动释放
        let _ = handle;
        true
    }
}

#[cfg(not(windows))]
fn acquire_single_instance() -> bool {
    true
}

pub fn run() {
    if !acquire_single_instance() {
        return;
    }
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dev_data_override = if cfg!(debug_assertions) {
                std::env::var_os("INFOCARD_DEV_DATA_DIR").map(std::path::PathBuf::from)
            } else {
                None
            };
            let app_data = dev_data_override
                .clone()
                .unwrap_or_else(paths::default_data_root);
            std::fs::create_dir_all(&app_data)?;

            // 数据目录（用户约束）：安装根 data\ 或设置里指定的绝对路径，不再写 AppData。
            let paths = paths::Paths::resolve(app_data.clone());
            // 一次性迁移：返回旧图片目录（需在打开 DB 后用 relocate_images 重定位 image_path）
            let migrated_images = paths::migrate_content(&paths);
            paths::Paths::set(paths.clone());
            settings::init_path(paths.data_root.join("settings.json"));
            crate::log::init(&paths.log_dir());

            // Use a dedicated, stable WebView2 profile. Reuse the old localStorage
            // database when present; WebView2 can otherwise fail before React loads
            // if the default EBWebView profile is locked or damaged.
            let webview_data_dir = paths.data_root.join("local").join("InfoCardWebView");
            std::fs::create_dir_all(&webview_data_dir)?;
            let migrated_local_storage = webview_data_dir
                .join("Default")
                .join("Local Storage");
            let mut legacy_candidates = vec![webview_data_dir
                .parent()
                .unwrap_or(&webview_data_dir)
                .join("EBWebView")
                .join("Default")
                .join("Local Storage")];
            if let Some(old_local) = std::env::var_os("LOCALAPPDATA") {
                legacy_candidates.push(
                    std::path::PathBuf::from(old_local)
                        .join("com.infocard.desktop")
                        .join("InfoCardWebView")
                        .join("Default")
                        .join("Local Storage"),
                );
            }
            if !migrated_local_storage.exists() {
                for legacy in legacy_candidates {
                    if legacy.exists() {
                        if let Err(error) = copy_directory(&legacy, &migrated_local_storage) {
                            crate::log::log(&format!(
                                "[webview] localStorage 迁移失败，继续使用新配置: {error}"
                            ));
                        }
                        break;
                    }
                }
            }
            let _ = WEBVIEW_DATA_DIR.set(webview_data_dir.clone());

            // 贴图浮窗临时文件清理（上一进程异常退出遗留的 ic_pin_*.png）
            commands::pin_cleanup_stale();
            crate::log::log(&format!(
                "[app] 启动 version={} root={}",
                env!("CARGO_PKG_VERSION"),
                paths.data_root.display()
            ));
            if let Some(old_images) = &migrated_images {
                crate::log::log(&format!(
                    "[migrate] 内容已迁移到 {:?}；旧图片目录 {:?} 保留作备份（可手工清理）",
                    paths.data_root, old_images
                ));
            }

            let db_path = paths.db_path.clone();
            let index_path = paths.index_path.clone();
            let clips_path = paths.clips_dir.clone();
            std::fs::create_dir_all(&clips_path)?;
            // dev / 首启没有安装器预建的目录：db、images、index 必须自己补，
            // 否则 rusqlite 直接报 "unable to open database file"（安装版由 installer 的 [Dirs] 建好）
            if let Some(db_dir) = db_path.parent() {
                std::fs::create_dir_all(db_dir)?;
            }
            let _ = std::fs::create_dir_all(&paths.images_dir);
            let _ = std::fs::create_dir_all(&index_path);

            let db = Arc::new(std::sync::Mutex::new(
                match db::Db::open(&db_path) {
                    Ok(d) => d,
                    Err(e) => {
                        // 兼容旧迁移遗留的损坏 shm：清理后重试一次
                        crate::log::log(&format!("[db] 打开失败({e})，清理 shm 重试"));
                        let _ = std::fs::remove_file(db_path.with_extension("db-shm"));
                        db::Db::open(&db_path).map_err(|e2| {
                            tauri::Error::Io(std::io::Error::new(
                                std::io::ErrorKind::Other,
                                e2.to_string(),
                            ))
                        })?
                    }
                },
            ));

            // 设置迁移：settings.json 缺失时从 kv 导出，并把设置键从内容库清除
            {
                let db_guard = db.lock().unwrap_or_else(|e| e.into_inner());
                settings::init(&db_guard);
            }
            // 术语表外置文件：缺了就生成一份（同时把旧设置里的自定义术语迁进来）
            text_ai::glossary_ensure();

            // 图片重定位：幂等，每次启动执行（不依赖迁移标记 → 首启中断也能自愈）
            {
                // temp_dir() 在 Windows 可能自带尾 '\'，先 trim 再补一个，避免前缀变成双反斜杠导致匹配 0 行
                let base = std::env::temp_dir()
                    .to_string_lossy()
                    .trim_end_matches(['\\', '/'])
                    .to_string();
                let tmp_prefix = format!("{base}\\");
                let db_guard = db.lock().unwrap_or_else(|e| e.into_inner());
                match db_guard.relocate_images(&tmp_prefix, &paths.images_dir) {
                    Ok(n) if n > 0 => {
                        crate::log::log(&format!("[migrate] 图片重定位 n={n}"));
                    }
                    Ok(_) => {}
                    Err(e) => {
                        crate::log::log(&format!("[migrate] 图片路径迁移失败: {e}"));
                    }
                }
                // F2：旧 exe\data\images → 新数据目录的图片路径重定位（一次性迁移时执行）
                if let Some(old_images) = &migrated_images {
                    let old_base = old_images
                        .to_string_lossy()
                        .trim_end_matches(['\\', '/'])
                        .to_string();
                    let old_prefix = format!("{old_base}\\");
                    match db_guard.relocate_images(&old_prefix, &paths.images_dir) {
                        Ok(n) if n > 0 => {
                            crate::log::log(&format!("[migrate] 旧数据目录图片重定位 n={n}"));
                        }
                        Ok(_) => {}
                        Err(e) => {
                            crate::log::log(&format!("[migrate] 旧图片路径迁移失败: {e}"));
                        }
                    }
                }
            }

            // 启动清扫：同步条目 hash（历史版本在编辑器保存时未重算 hash 会导致去重失效）
            // 同时降级误判为 rich 的 Excel 单格脚手架
            {
                use tauri::Manager;
                // tauri 2.11 的 $EXE 解析失败（unknown path）→ config 里的 $EXE/data/** 会被静默丢弃，
                // 导致 data\ 下图片全被 asset 协议 403；这里运行时把 data 根目录加入放行 scope
                let scope = app.asset_protocol_scope();
                if let Err(e) = scope.allow_directory(&paths.data_root, true) {
                    crate::log::log(&format!("[scope] allow_directory fail: {e}"));
                }
                // 贴图临时图与壁纸都位于 data_root 内；显式放行，避免 asset:// 403。
                let pin_tmp_dir = crate::paths::pin_dir();
                let _ = std::fs::create_dir_all(&pin_tmp_dir);
                if let Err(e) = scope.allow_directory(&pin_tmp_dir, true) {
                    crate::log::log(&format!("[scope] allow_directory pin fail: {e}"));
                }
                let wallpapers = crate::paths::wallpapers_dir();
                let _ = std::fs::create_dir_all(&wallpapers);
                // 首装把内置示例壁纸播种进用户图库（一次性；用户删除后不再出现）
                crate::commands::bg_seed_builtin();
                // 数据根里写一份「说明.txt / 说明.html」：讲清每个子目录是什么、能不能删
                crate::data_readme::ensure(&crate::paths::data_root());
                if let Err(e) = scope.allow_directory(&wallpapers, true) {
                    crate::log::log(&format!(
                        "[scope] allow_directory wallpapers fail: {e}"
                    ));
                }
            }
            {
                let db_guard = db.lock().unwrap_or_else(|e| e.into_inner());
                let (fixed, merged, reclassified) = db_guard.repair_hashes();
                if fixed + merged + reclassified > 0 {
                    crate::log::log(&format!(
                        "[repair_hashes] fixed={fixed}, merged={merged}, reclassified={reclassified}"
                    ));
                }
                let sources = db_guard.migrate_source_labels();
                if sources > 0 {
                    crate::log::log(&format!("[migrate] 来源标题 → 应用名 {sources} 条"));
                }
                #[cfg(debug_assertions)]
                {
                    let demo_cards = db_guard.seed_demo_cards();
                    if demo_cards > 0 {
                        crate::log::log(&format!("[migrate] 恢复示例信息卡片 {demo_cards} 张"));
                    }
                }
            }

            // 启动维护（审计 B2）：剪贴板历史永久保留、不按条数/天数自动清理，
            // 只有用户手动点击「清空」才会删除。这里只做垃圾回收：
            // 物理清掉用户已删除（软删除）的行，并 GC images 目录里的孤儿图片。
            {
                let db_guard = db.lock().unwrap_or_else(|e| e.into_inner());
                if let Err(e) = db_guard.purge_deleted() {
                    crate::log::log(&format!("[maint] purge_deleted 失败: {e}"));
                }
                let referenced: std::collections::HashSet<String> = db_guard
                    .image_paths()
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
                let _ = crate::paths::gc_orphan_images(&paths.images_dir, &referenced);
                // 清扫上次模型下载中断遗留的 .part 碎片
                let parts = crate::paths::sweep_part_files(&paths.data_root);
                if parts > 0 {
                    crate::log::log(&format!("[maint] swept {parts} stale .part files"));
                }
            }

            let search = Arc::new(search::SearchIndex::open(&index_path).map_err(|e| {
                tauri::Error::Io(std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))
            })?);

            // 重建索引(确保与 DB 一致)
            {
                let db_guard = db.lock().unwrap_or_else(|e| e.into_inner());
                let _ = search.rebuild_from_db(&db_guard);
            }

            let running = Arc::new(AtomicBool::new(true));
            let app_state = AppState {
                db: db.clone(),
                search: search.clone(),
                target_hwnd: Arc::new(AtomicIsize::new(0)),
                running: running.clone(),
                app_handle: Arc::new(std::sync::Mutex::new(Some(app.handle().clone()))),
                clip_restore_pos: Arc::new(std::sync::Mutex::new(None)),
                paste_order: Arc::new(std::sync::Mutex::new(Vec::new())),
            };
            app.manage(app_state.clone());

            // 验收轮次强制注入：仅在 debug 构建生效，且只 INSERT 不清空历史。
            // 不依赖前端 localStorage（WebView2 的 profile 可能残留旧标记）。
            if cfg!(debug_assertions) {
                let force_marker = paths.data_root.join("force_reseed");
                if force_marker.exists() {
                    let _ = commands::reset_test_history(&app_state);
                }
            }

            // Create WebViews only after all invoke state is registered. The main
            // page calls get_entries immediately on mount, so an earlier build can
            // race setup and report "state not managed" against a populated DB.
            let window_configs = app.config().app.windows.clone();
            let autostart_run = crate::autostart::started_by_autostart();
            // 主窗最先建、建完立刻显示，再建其余 8 个辅助窗口：每个窗口都是一个 WebView2
            // （dev 下还要各自从 Vite 拉整页模块），以前全部建完才 show 主窗，首次启动被拖很久。
            for config in window_configs.iter().filter(|c| c.label == "main") {
                tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .data_directory(webview_data_dir.clone())
                    .build()?;
            }
            if let Some(main_win) = app.get_webview_window("main") {
                if autostart_run {
                    let _ = main_win.hide();
                } else {
                    let _ = main_win.show();
                    nudge_repaint(&main_win);
                    let w = main_win.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(900));
                        nudge_repaint(&w);
                    });
                }
            }
            for config in window_configs.iter().filter(|c| c.label != "main") {
                tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .data_directory(webview_data_dir.clone())
                    .build()?;
            }

            // dev 下主窗偶发停在 about:blank。实测根因是"建窗后立刻再 navigate 一次"
            // 与 WebView2 自身的首次导航抢跑：抢输就整页落空、JS 永不挂载。
            // 其它窗口用同一份 config 都能正常加载，说明配置里的 URL 本身没问题，
            // 所以这里不再抢先导航；只在后面按需做一次"已确认空白才导航"的兜底。

            // 「新建资料」窗口点右上角 X：只隐藏不销毁，否则下次「新建」会点不动
            if let Some(new_win) = app.get_webview_window("stash-new") {
                let w = new_win.clone();
                new_win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = w.hide();
                        // 走 X 关闭时同样要复位自动隐藏豁免，否则主窗此后不再失焦收起
                        crate::commands::OVERLAY_VISIBLE
                            .store(false, std::sync::atomic::Ordering::SeqCst);
                        use tauri::Emitter;
                        let _ = w.app_handle().emit("stash-new-closed", ());
                    }
                });
            }

            // 主窗原生窗口事件：
            // - Resized：记录时间，供失焦隐藏逻辑跳过“拖边框被误判失焦”。
            // - Focused(false)：系统级失焦兜底，直接由后端触发收起。WebView2 的 JS blur 在点击桌面/
            //   任务栏时可能延迟数百毫秒甚至不派发，这里不依赖前端两跳 IPC 与重复的置顶查询。
            if let Some(main_win) = app.get_webview_window("main") {
                let focus_app = app.handle().clone();
                main_win.clone().on_window_event(move |event| match event {
                    tauri::WindowEvent::Resized(_) => {
                        if let Ok(mut t) = crate::LAST_RESIZE.lock() {
                            *t = Some(std::time::Instant::now());
                        }
                    }
                    tauri::WindowEvent::Focused(false) => {
                        if crate::settings::load().autohide {
                            if let Some(st) = focus_app.try_state::<crate::state::AppState>() {
                                let _ = crate::commands::hide_main_window(st, None);
                            }
                        }
                    }
                    // 标题栏拖动结束通常会把焦点还给主窗：立即解除拖动保护，
                    // 之后点窗外照常自动隐藏（鼠标松开轮询是另一重兜底）。
                    tauri::WindowEvent::Focused(true) => {
                        crate::DRAG_GUARD.store(false, std::sync::atomic::Ordering::SeqCst);
                    }
                    _ => {}
                });
            }

            // 开机自启（--autostart）→ 静默驻留托盘；主窗正常显示已在建窗后立即执行（见上面
            // 「主窗最先建、建完立刻显示」），这里不再重复 show。
            // 主窗首次导航偶发挂起：JS 从未挂载（页面空白）。
            // 用 `log_line("App mounted label=main")` 作为「已挂载」信号，
            // 若迟迟未挂载则 reload 自愈（最多 4 次）。
            {
                let wh = app.handle().clone();
                // dev 下主窗有时会退化成 about:blank（dev 服务器还没起来就导航了），
                // 此时 reload() 只是重载空白页，救不回来；这种情况必须重新导航到 devUrl。
                let dev_url = if cfg!(debug_assertions) {
                    app.config().build.dev_url.clone()
                } else {
                    None
                };
                std::thread::spawn(move || {
                    // 主窗白屏的真凶（实测）：
                    // dev 首屏要现编上百个模块，主窗从被创建到真正 commit devUrl
                    // 可能要几十秒；期间 `w.url()` 一直读作 about:blank。
                    // 旧逻辑把这当成"空白页"→ 每 5~20s 重新导航一次，每次导航都把
                    // 上一次的加载打断，于是永远 commit 不了 → 主窗永久纯白，连写进
                    // index.html 的启动占位都看不到。
                    // 现在的规矩：只导航一次，然后纯等待；期间绝不打断加载。
                    let poll = |ms: u64| {
                        let ticks = ms / 250;
                        for _ in 0..ticks {
                            std::thread::sleep(std::time::Duration::from_millis(250));
                            if MAIN_VISIBLE.load(Ordering::SeqCst) {
                                return true;
                            }
                            if MAIN_PAGE_LOADED.load(Ordering::SeqCst) {
                                return true;
                            }
                        }
                        false
                    };
                    let dev_build = cfg!(debug_assertions);
                    std::thread::sleep(std::time::Duration::from_millis(if dev_build {
                        1500
                    } else {
                        2500
                    }));
                    if MAIN_VISIBLE.load(Ordering::SeqCst) {
                        return;
                    }
                    let Some(w0) = wh.get_webview_window("main") else {
                        return;
                    };
                    // 只做一次「确认已经指着 devUrl」的兜底导航，之后不再干预。
                    let cur = w0.url().ok();
                    let is_blank = cur
                        .as_ref()
                        .map(|u| u.as_str() == "about:blank")
                        .unwrap_or(true);
                    if is_blank {
                        if let Some(u) = dev_url.clone() {
                            let _ = w0.navigate(u);
                            crate::log::log("[app] main 停在空白页，导航到 devUrl（仅这一次）");
                        }
                    }
                    // 第一段：最多等 100s（dev）/ 6s（release），全程不打断。
                    let waited = if dev_build { 100_000 } else { 6_000 };
                    if poll(waited) {
                        if let Some(w) = wh.get_webview_window("main") {
                            if MAIN_PAGE_LOADED.load(Ordering::SeqCst) {
                                // 已挂载但没上报可见：显形 + 重绘，不重载。
                                let _ = w.show();
                                nudge_repaint(&w);
                            }
                        }
                        return;
                    }
                    // 第二段：确实卡死才重载一次，再等 60s。
                    if let Some(w) = wh.get_webview_window("main") {
                        crate::log::log("[app] main 长时间未挂载，兜底重载一次");
                        let _ = w.reload();
                        nudge_repaint(&w);
                    }
                    if poll(if dev_build { 60_000 } else { 3_000 }) {
                        if let Some(w) = wh.get_webview_window("main") {
                            let _ = w.show();
                            nudge_repaint(&w);
                        }
                        return;
                    }
                    crate::log::log("[app] main 自愈失败：等待 + 兜底重载后仍未挂载");
                });
            }

            // 快捷键 & 系统 Win+V 接管（启动即生效）
            {
                let s = settings::load();
                hotkey::WINV_TAKEOVER.store(
                    s.winv_takeover,
                    std::sync::atomic::Ordering::Relaxed,
                );
                if s.winv_takeover {
                    if let Err(e) = winv::apply(true) {
                        crate::log::log(&format!("[winv] 启动接管失败: {e}"));
                    }
                }
            }

            // 启动剪贴板捕获线程
            {
                let st = app_state.clone();
                let app_handle = app.handle().clone();
                let mut last_seq = 0u32;
                let mut read_retry = 0u8;
                std::thread::spawn(move || {
                    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
                    use windows::Win32::UI::WindowsAndMessaging::{
                        GetForegroundWindow, GetWindowThreadProcessId,
                    };
                    let self_pid = std::process::id();
                    loop {
                        if !st.running
                            .load(std::sync::atomic::Ordering::Relaxed)
                        {
                            break;
                        }
                        // 持续记录用户最近使用的外部前台窗口作为粘贴目标
                        let fg = unsafe { GetForegroundWindow() };
                        if !fg.0.is_null() {
                            let mut fg_pid = 0u32;
                            unsafe {
                                let _ = GetWindowThreadProcessId(fg, Some(&mut fg_pid));
                            };
                            if fg_pid != self_pid {
                                st.target_hwnd
                                    .store(fg.0 as isize, std::sync::atomic::Ordering::SeqCst);
                            }
                        }
                        let cur = unsafe { GetClipboardSequenceNumber() };
                        if cur != last_seq {
                            let res = unsafe { crate::clipboard::read_all() };
                            let (advance, next_retry) =
                                capture_seq_next(matches!(res, Ok(Some(_))), read_retry);
                            if advance {
                                last_seq = cur;
                            }
                            read_retry = next_retry;
                            if let Ok(Some(entry)) = res {
                                let hash = match entry.kind.as_str() {
                                    "image" => entry
                                        .image_path
                                        .as_deref()
                                        .and_then(|p| std::fs::read(p).ok())
                                        .map(|b| crate::clipboard::hash_bytes(&b))
                                        .unwrap_or_else(|| {
                                            crate::clipboard::hash_text("image")
                                        }),
                                    _ => crate::clipboard::hash_text(
                                        entry.text.as_deref().unwrap_or(""),
                                    ),
                                };
                                let ts = chrono::Utc::now().timestamp_millis();
                                let own_write = crate::clipboard::OWN_WRITE
                                    .swap(false, std::sync::atomic::Ordering::Relaxed);
                                // 本次自身写入是「为了粘贴」：绝对不能改历史顺序，也不新增记录。
                                // 老行为会 touch_entry 刷新 ts，列表按 ts 倒序，于是被粘贴的条目
                                    // 被顶到第 1 位、Alt+1~0 的编号整体错位。
                                let no_touch = crate::clipboard::NO_TOUCH
                                    .swap(false, std::sync::atomic::Ordering::Relaxed);
                                // 审计 B6：分类/序列化在 DB 锁外完成，缩短锁持有时间
                                let files_json = entry.files.as_ref().map(|f| serde_json::to_string(f).unwrap_or_default());
                                let tags_vec = crate::clipboard::classify_tags(
                                    entry.text.as_deref().unwrap_or(""),
                                    entry.html.as_deref(),
                                    &entry.kind,
                                    &entry.source,
                                );
                                let tags_json = serde_json::to_string(&tags_vec).unwrap_or_else(|_| "[]".into());
                                let db_guard = st.db.lock().unwrap_or_else(|e| e.into_inner());
                                // 若为本应用自己写入且条目已存在,仅刷新时间戳;不覆盖来源/类型
                                let id = if own_write && no_touch {
                                    // 粘贴写回的剪贴板：只做「按 hash 定位已有条目」，
                                    // 存在就原样返回（不刷新 ts、不重排），不存在就完全不入库。
                                    db_guard.ids_by_hash(&hash).ok().flatten()
                                } else if own_write {
                                    db_guard
                                        .ids_by_hash(&hash)
                                        .ok()
                                        .flatten()
                                        .map(|id| {
                                            db_guard.touch_entry(id, ts).ok();
                                            id
                                        })
                                        .or_else(|| {
                                            db_guard
                                                .upsert_entry(
                                                    &entry.kind,
                                                    &hash,
                                                    entry.text.as_deref(),
                                                    entry.html.as_deref(),
                                                    entry.image_path.as_deref(),
                                                    files_json.as_deref(),
                                                    &entry.source,
                                                    ts,
                                                    entry.text.as_ref().map(|s| s.len() as i64).unwrap_or(0),
                                                    &tags_json,
                                                )
                                                .ok()
                                                .flatten()
                                        })
                                } else {
                                    match db_guard.upsert_entry(
                                        &entry.kind,
                                        &hash,
                                        entry.text.as_deref(),
                                        entry.html.as_deref(),
                                        entry.image_path.as_deref(),
                                        files_json.as_deref(),
                                        &entry.source,
                                        ts,
                                        entry.text.as_ref().map(|s| s.len() as i64).unwrap_or(0),
                                        &tags_json,
                                    ) {
                                        Ok(opt) => opt.or_else(|| {
                                            db_guard.ids_by_hash(&hash).ok().flatten()
                                        }),
                                        Err(e) => {
                                            crate::log::log(&format!(
                                                "[clipboard] 入库失败 kind={} hash={}: {}",
                                                entry.kind, &hash, e
                                            ));
                                            db_guard.ids_by_hash(&hash).ok().flatten()
                                        }
                                    }
                                };
                                if let Some(id) = id {
                                    drop(db_guard);
                                    st.search.upsert(id, &entry.kind, entry.text.as_deref().unwrap_or(""), entry.html.as_deref().unwrap_or("")).ok();
                                    st.search.commit().ok();
                                }
                                // 粘贴写回不通知前端：库没变、列表没变，通知只会让列表白刷新一次
                                if !(own_write && no_touch) {
                                    let _ = app_handle.emit("clipboard", entry);
                                }
                            }
                        }
                        std::thread::sleep(std::time::Duration::from_millis(200));
                    }
                });
            }

            // 引擎空闲回收：OCR / 智能整理使用的 llama-server 加载后常驻（数百 MB～数 GB）。
            // 空闲 5 分钟且无请求在途时自动卸载；下次使用时按需重新拉起。
            std::thread::spawn(|| loop {
                std::thread::sleep(std::time::Duration::from_secs(30));
                if crate::text_ai::idle_expired() {
                    let _ = crate::text_ai::unload_engine();
                }
                if crate::ocr_vlm::idle_expired() {
                    let _ = crate::ocr_vlm::ocr_vlm_unload();
                }
            });

            // 截图模块预热 + 清理遗留临时文件 + 关闭覆盖窗 DWM 过渡
            shot::warmup(app.handle());
            shot::init_window(app.handle());

            // 辅助窗口不进任务栏 / Alt+Tab（否则用户会看到一个空的“InfoCard 贴图”预览）
            for label in ["shot", "pin", "toast", "pin-menu", "math-keyboard"] {
                if let Some(w) = app.get_webview_window(label) {
                    mark_tool_window(&w);
                }
            }
            if let Some(kb) = app.get_webview_window("math-keyboard") {
                let kb_win = kb.clone();
                kb.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = kb_win.hide();
                    }
                });
            }

            // 贴图预热池：启动后延迟预热 2 个隐藏 WebView2，贴图直接复用；
            // 不在截图关键路径建窗，避免拖慢截图激活。
            commands::warm_pin_pool(app.handle());

            // 一次性/幂等修复旧网盘链接：url → netdisk，并清掉错误的敏感密码标签。
            if let Ok(n) = commands::repair_netdisk_kinds(&app_state) {
                if n > 0 {
                    crate::log::log(&format!("[netdisk] startup repaired {n} entries"));
                }
            }

            // Win+V / Alt+Q 钩子
            let running_hook = running.clone();
            {
                let st = crate::settings::load();
                let _ = hotkey::set_shortcuts(&st.shot_shortcut, &st.show_shortcut);
                hotkey::set_shot_enabled(st.shot_shortcut_enabled);
                // 资料夹热键（默认 Win+W）：无兜底键，关闭时只是不注册
                if let Err(e) = hotkey::set_stash_shortcut(&st.stash_shortcut, st.stash_shortcut_enabled) {
                    crate::log::log(&format!("[hotkey] 资料夹快捷键无效: {e}"));
                }
                // 信息卡片热键（窄版 Alt+W / 宽版 Alt+E）
                if let Err(e) =
                    hotkey::set_card_shortcut(hotkey::CARD_NARROW, &st.card_shortcut, st.card_shortcut_enabled)
                {
                    crate::log::log(&format!("[hotkey] 窄版信息卡片快捷键无效: {e}"));
                }
                if let Err(e) = hotkey::set_card_shortcut(
                    hotkey::CARD_WIDE,
                    &st.card_wide_shortcut,
                    st.card_wide_shortcut_enabled,
                ) {
                    crate::log::log(&format!("[hotkey] 宽版信息卡片快捷键无效: {e}"));
                }
                // Alt+1~Alt+0 快速粘贴（默认关闭，会抢占其他软件的 Alt+数字）
                hotkey::set_alt_paste_enabled(st.alt_paste_enabled);
                if let Err(e) = hotkey::set_alt_paste_keys(&st.alt_paste_keys) {
                    crate::log::log(&format!("[hotkey] 快速粘贴键位无效，回退默认: {e}"));
                    let _ = hotkey::set_alt_paste_keys(&crate::settings::default_alt_paste_keys());
                }
                // 隐藏/显示所有贴图（默认 Ctrl+O，一个键双向切换）
                if let Err(e) = hotkey::set_pin_shortcut(&st.pin_shortcut, st.pin_shortcut_enabled) {
                    crate::log::log(&format!("[hotkey] 贴图快捷键无效，回退默认: {e}"));
                    let _ = hotkey::set_pin_shortcut("Ctrl+O", true);
                }
            }
            hotkey::spawn_hook(running_hook.clone()).ok();
            // Alt+数字走独立热键线程（注册/注销由开关与全屏状态驱动）
            hotkey::spawn_alt_paste_thread(running_hook.clone(), Some(app.handle().clone()));
            // 提权助手桥接：负责管理员前台窗口下的 Win 组合快捷键（未安装助手时自动静默重试）
            helper_bridge::spawn();
            // 审计 D11：覆盖层可能抢不到焦点，轮询全局 Esc 做取消兜底
            {
                let app_handle = app.handle().clone();
                let running_esc = running_hook.clone();
                std::thread::spawn(move || {
                    let app_enter = app_handle.clone();
                    let mut last_hover = 0u32;
                    while running_esc.load(std::sync::atomic::Ordering::Relaxed) {
                        if hotkey::take_escape() && shot::is_busy() {
                            shot::cancel_from_hotkey(&app_handle);
                        }
                        // 长截图采集期间覆盖层鼠标穿透、键盘焦点在底层窗口，
                        // shot WebView 收不到 Enter。全局 hook 记录后这里转 emit，
                        // 前端监听 long-finish 走正常 finish() 进入标注。
                        if hotkey::take_enter() && shot::is_long_active() {
                            let _ = app_enter.emit("long-finish", ());
                        }
                        // 覆盖层穿透时工具栏按钮点不到；全局鼠标钩子按物理矩形识别
                        // 用户点的是 ✅ / ❌，这里转成前端已有事件，行为与快捷键一致。
                        if hotkey::take_long_confirm_click() && shot::is_long_active() {
                            let _ = app_enter.emit("long-finish", ());
                        }
                        if hotkey::take_long_cancel_click() && shot::is_long_active() {
                            let _ = app_enter.emit("long-preview-cancel", ());
                        }
                        // 穿透期间 CSS :hover 不工作：把全局鼠标钩子识别到的工具栏悬停目标
                        // 推给前端高亮，用户点 ✅ / ❌ 时才有明确反馈。
                        let hover = if shot::is_long_active() { hotkey::long_hover() } else { 0 };
                        if hover != last_hover {
                            let _ = app_enter.emit("long-toolbar-hover", hover);
                            last_hover = hover;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(40));
                    }
                });
            }
            {
                let st = app_state.clone();
                let app_handle = app.handle().clone();
                let app_winv = app.handle().clone();
                let shot_handle = app.handle().clone();
                let st_stash = app_state.clone();
                let app_stash = app.handle().clone();
                let st_card = app_state.clone();
                let app_card = app.handle().clone();
                let st_card_w = app_state.clone();
                let app_card_w = app.handle().clone();
                let st_alt = app_state.clone();
                let app_alt = app.handle().clone();
                let app_pin_toggle = app.handle().clone();
                hotkey::start_polling(
                    running_hook.clone(),
                    move || {
                        let _rec = crate::paste::record_target_window(&st.target_hwnd);
                        // 每次都贴光标：窗口已打开时也重新定位（快捷键反复按 → 始终在鼠标旁）
                        bring_main_at_cursor(&app_handle);
                        // Win+V 语义固定为「剪切板」：通知前端切回剪切板源并清空筛选
                        let _ = app_winv.emit("clip-open", ());
                    },
                    move || {
                        shot::start_region_from_hotkey(shot_handle.clone());
                    },
                    move || {
                        // 资料夹热键：先定位主窗，再通知前端切到「资料夹」源
                        let _rec = crate::paste::record_target_window(&st_stash.target_hwnd);
                        bring_main_at_cursor(&app_stash);
                        let _ = app_stash.emit("stash-open", ());
                    },
                    move || {
                        // 窄版信息卡片热键：定位主窗后切到信息卡片页（窄列）
                        let _rec = crate::paste::record_target_window(&st_card.target_hwnd);
                        bring_main_at_cursor(&app_card);
                        let _ = app_card.emit("card-open", "narrow");
                    },
                    move || {
                        // 宽版信息卡片热键：定位主窗后切到信息卡片页（宽版）
                        let _rec = crate::paste::record_target_window(&st_card_w.target_hwnd);
                        bring_main_at_cursor(&app_card_w);
                        let _ = app_card_w.emit("card-open", "wide");
                    },
                    move |idx: usize| {
                        // Alt+1~Alt+0：直接粘贴第 idx+1 条到前台窗口。
                        // 全程在后端完成，不依赖窗口是否打开；粘贴后若主窗可见则顺手收起。
                        match commands::alt_paste_by_index(&st_alt, idx) {
                            Ok(()) => {
                                if let Some(w) = app_alt.get_webview_window("main") {
                                    if w.is_visible().unwrap_or(false) {
                                        let _ = w.hide();
                                    }
                                }
                            }
                            Err(e) => {
                                // 失败必须让用户看见：静默失败会被当成「快捷键没反应」
                                let _ = app_alt.emit("alt-paste-failed", e.clone());
                                let _ = commands::show_toast(app_alt.clone(), e, Some("err".into()));
                            }
                        }
                    },
                    move || {
                        // Ctrl+O：全部隐藏 ↔ 全部显示，一个键双向切换
                        match commands::toggle_all_pins(app_pin_toggle.clone()) {
                            Ok(hidden) => {
                                let _ = app_pin_toggle.emit("pins-visibility", hidden);
                            }
                            Err(e) => {
                                let _ = commands::show_toast(app_pin_toggle.clone(), e, Some("err".into()));
                            }
                        }
                    },
                );
            }

            // 设置窗口“关闭”按钮 → 隐藏保留状态（再次打开秒显）
            if let Some(swin) = app.get_webview_window("settings") {
                swin.clone().on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        crate::SETTINGS_VISIBLE.store(false, std::sync::atomic::Ordering::SeqCst);
                        crate::restore_main_topmost(&swin.app_handle());
                        let _ = swin.hide();
                    }
                });
            }

            // 托盘（审计 E5：文案随后端语言切换命令 set_ui_lang 重建）
            let tray_menu = build_tray_menu(app.handle(), "zh")?;
            let tray = tauri::tray::TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("InfoCard")
                .menu(&tray_menu)
                // 左键不弹上下文菜单（仅右键弹）；左键走下面的 on_tray_icon_event 做显隐切换
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        bring_main(app);
                    }
                    "shot" => {
                        // 托盘截图：与 Alt+Q 同一条路径（热键关掉后仍有入口）
                        crate::shot::start_region_from_hotkey(app.clone());
                    }
                    "pin-toggle" => {
                        match commands::toggle_all_pins(app.clone()) {
                            Ok(hidden) => {
                                let _ = app.emit("pins-visibility", hidden);
                            }
                            Err(e) => {
                                let _ = commands::show_toast(app.clone(), e, Some("err".into()));
                            }
                        }
                    }
                    "card" => {
                        bring_main_at_cursor(app);
                        let _ = app.emit("card-open", "narrow");
                    }
                    "stash" => {
                        bring_main_at_cursor(app);
                        let _ = app.emit("stash-open", ());
                    }
                    "settings" => {
                        if let Err(e) = commands::show_settings_window(app) {
                            crate::log::log(&format!("[tray] 打开设置失败: {e}"));
                        }
                    }
                    "quit" => {
                        // 先移除托盘图标，再退出；避免 process::exit 跳过析构留下幽灵图标
                        if let Some(tray) = app.tray_by_id("main-tray") {
                            let _ = tray.set_visible(false);
                        }
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        // 退出前关闭贴图浮窗并清理其临时 PNG（process::exit 不会走窗口析构）
                        commands::close_all_pins(app.clone());
                        // process::exit 绕过 RunEvent::Exit 钩子，必须在这里主动回收
                        // OCR / 文本引擎 sidecar 子进程；否则它们成为孤儿，残留并占用
                        // vlm/textai 目录下的 dll/exe/模型文件，导致覆盖安装时无法关闭。
                        ocr_vlm::shutdown();
                        text_ai::shutdown();
                        // 退出前恢复系统剪贴板历史（接管注册表）
                        winv::restore_on_exit();
                        std::process::exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // 只响应左键抬起（Up）：按下(Down)与抬起(Up)会各派发一次 Click，
                    // 若两次都切换会互相抵消（表现为只能显示、无法隐藏）。
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        toggle_main(app);
                    }
                })
                .build(app)?;

            let _ = tray;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            text_ai::text_ai_status,
            text_ai::text_ai_set_model,
            text_ai::text_ai_structurize,
            text_ai::text_ai_unload,
            text_ai::translate_text,
            text_ai::translate_cancel,
            text_ai::translate_retry_segments,
            text_ai::translate_units,
            text_ai::translate_retry_units,
            text_ai::translate_glossary_info,
            text_ai::translate_glossary_open,
            text_ai::translate_glossary_reload,
            text_ai::translate_glossary_reset,
            text_ai::text_ai_import_model,
            text_ai::translate_prewarm,
            engine::engine_info,
            engine::engine_set_force_cpu,
            engine::engine_redetect,
            model_store::model_catalog,
            model_store::model_download,
            model_store::model_download_cancel,
            model_store::model_download_state,
    model_store::model_use,
    model_store::model_remove,
    model_store::model_disk_free,
    model_store::ocr_options,
    model_store::ocr_download,
    model_store::ocr_community_remove,
            commands::get_entries,
            commands::delete_entry,
            commands::favorite_entry,
            commands::pinned_entry,
            commands::clear_all,
            commands::clear_selected_data,
            commands::get_entry_text,
            commands::get_entry_content,
            commands::set_entry_on_top,
            commands::open_math_keyboard,
            commands::close_math_keyboard,
            commands::save_entry_text,
            commands::paste_entry,
            commands::set_paste_order,
            commands::copy_entry,
            commands::stash_list,
            commands::stash_add_text,
            commands::stash_add_entry,
            commands::stash_add_paths,
            commands::stash_get_content,
            commands::stash_set_image_type,
            commands::stash_update_text,
            commands::stash_delete,
            commands::stash_reorder,
            commands::stash_paste,
            commands::stash_add_many,
            commands::stash_toggle_favorite,
        commands::stash_groups,
        commands::stash_group_create,
        commands::stash_group_rename,
        commands::stash_group_delete,
        commands::stash_group_assign,
            commands::stash_delete_many,
            commands::stash_copy_many,
            commands::stash_history_days,
            commands::get_stash_hotkey,
            commands::set_stash_hotkey,
            commands::get_hotkey_states,
            commands::set_hotkey_enabled,
            commands::get_pin_shortcut,
            commands::set_pin_shortcut,
            commands::get_pin_snap_enabled,
            commands::set_pin_snap_enabled,
            commands::get_card_hotkey,
            commands::set_card_hotkey,
            commands::record_target,
            commands::paste_text,
            commands::add_manual_clipboard,
            commands::import_files,
            commands::get_settings,
            commands::set_settings,
            commands::set_autostart,
            commands::log_line,
            commands::log_event,
            commands::get_logs,
            commands::clear_logs,
            commands::export_backup,
            commands::get_backup_stats,
            commands::cancel_backup,
            commands::get_last_export_at,
            commands::import_backup,
            commands::list_cards,
            commands::get_card,
            commands::save_card,
            commands::delete_card,
            commands::set_main_size,
            commands::set_narrow,
            commands::set_wide,
            commands::apply_main_size_for_state,
            commands::begin_main_drag,
            commands::report_win_size,
            commands::get_entry,
            commands::open_settings,
            commands::hide_settings,
            commands::open_entry_editor,
            commands::open_stash_editor,
            commands::open_stash_new,
            commands::close_stash_new,
            commands::editor_take_target,
            commands::editor_translate_text,
            commands::editor_take_translate,
            commands::close_entry_editor,
            commands::seed_test_entries,
            commands::show_main_window,
            commands::hide_main_window,
            commands::set_ui_lang,
            commands::set_shortcuts,
            commands::set_hotkeys_suspended,
            commands::get_shortcuts,
            commands::save_background_image,
            commands::set_alt_paste_keys,
            commands::list_backgrounds,
            commands::select_background,
            commands::clear_background,
            commands::delete_background,
            commands::rename_background,
            commands::rename_watermark,
            commands::clear_background_image,
            commands::save_editor_image,
            commands::read_editor_image,
            commands::get_data_root,
            commands::set_data_root,
            commands::position_near_cursor,
            commands::toggle_topmost,
            commands::get_topmost,
            commands::rebuild_search_index,
            commands::reclassify_all,
            commands::set_entry_kind,
            commands::open_url,
            commands::open_manual,
            commands::get_log_dir,
            commands::open_dir,
            commands::open_data_dir,
            commands::open_data_readme,
            commands::check_update,
            commands::get_image_edge_color,
            commands::get_all_tags,
            commands::list_watermarks,
            commands::save_text_watermark,
            commands::save_image_watermark,
            commands::delete_watermark,
            commands::open_watermark_dir,
            commands::open_background_dir,
            commands::rescan_watermarks,
            commands::rescan_backgrounds,
            commands::set_app_icon,
            commands::show_toast,
            commands::get_last_toast,
            commands::mark_main_visible,
            commands::show_pin,
            commands::show_note_pin,
            commands::pin_ready,
            commands::get_pin_info,
            commands::save_pin_note,
            commands::copy_pin_text,
            commands::save_export_png,
            commands::get_export_dir,
            commands::open_export_dir,
            commands::set_pin_annotation,
            commands::list_snap_targets,
            commands::get_pin_bounds,
            commands::set_pin_bounds,
            commands::close_pin,
            commands::hide_all_pins,
            commands::show_all_pins,
            commands::toggle_all_pins,
            commands::close_all_pins,
            commands::copy_pin_image,
            commands::save_pin_image,
            commands::open_pin_menu,
            commands::close_pin_menu,
            commands::pin_menu_target,
            commands::pin_menu_action,
            shot::start_shot,
            shot::shot_ready,
            shot::take_shot_init,
            shot::drop_shot_frame,
            shot::cancel_shot,
            shot::finish_shot,
            shot::finish_shot_image,
            shot::long_scroll_begin,
            shot::long_scroll_end,
            shot::list_shot_windows,
            shot::list_shot_monitors,
            shot::capture_shot_window,
            ocr_common::ocr_open_result,
            ocr_common::ocr_take_result,
            ocr_common::save_export_file,
            ocr_vlm::ocr_vlm_recognize,
            ocr_vlm::ocr_vlm_status,
            ocr_vlm::ocr_vlm_files_ready,
            ocr_vlm::ocr_vlm_info,
            ocr_vlm::ocr_vlm_set_model,
            ocr_vlm::ocr_vlm_clear_model,
            ocr_vlm::ocr_vlm_unload,
            ocr_vlm::ocr_vlm_cancel,
            ocr_vlm::ocr_model_check_update,
            ocr_vlm::ocr_copy_text,
            ocr_vlm::ocr_copy_rich,
            ocr_cache::ocr_cache_get,
            ocr_cache::ocr_cache_put,
            ocr_cache::ocr_cache_clear,
            ocr_cache::ocr_cache_stats,
            ocr_cache::save_ocr_source_image,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application");

    app.run(|_handle, event| {
        if let tauri::RunEvent::Exit = event {
            ocr_vlm::shutdown();
            text_ai::shutdown();
            winv::restore_on_exit();
            crate::log::shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::capture_seq_next;

    #[test]
    fn capture_seq_advances_only_on_entry_or_retry_exhausted() {
        // 有效条目 → 立即推进并清零重试计数
        assert_eq!(capture_seq_next(true, 0), (true, 0));
        assert_eq!(capture_seq_next(true, 3), (true, 0));
        // 空/失败（写入窗口中间态、占用）→ 不推进，重试 +1
        assert_eq!(capture_seq_next(false, 0), (false, 1));
        assert_eq!(capture_seq_next(false, 1), (false, 2));
        assert_eq!(capture_seq_next(false, 2), (false, 3));
        // 连续 3 次仍无有效条目 → 第 4 次放弃并推进（防自旋）
        assert_eq!(capture_seq_next(false, 3), (true, 0));
    }
}
