use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU32, Ordering},
};
use tauri::Emitter;
use windows::Win32::Foundation::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

static TRIGGERED: AtomicBool = AtomicBool::new(false);
static ALT_Q: AtomicBool = AtomicBool::new(false);
/// Win+V 本轮组合已触发：用于吞掉 V 重复键与 Win 抬起，避免开始菜单被打开
static WIN_V_FIRED: AtomicBool = AtomicBool::new(false);
/// 诊断计数：V 键 down 次数（轮询线程定期打印，无 IO 于 hook 内）
static VKEY_SEEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 诊断：最近 8 次 key-down 的 vkCode（每 8bit 一段，高位在前）
static VK_RING: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static ANY_DOWN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// 审计 D11：覆盖层打开时全局 Esc 兜底（窗口可能拿不到焦点）
static ESC_PRESSED: AtomicBool = AtomicBool::new(false);
/// 长截图采集期间覆盖层鼠标穿透、键盘焦点在底层窗口，Enter 到不了 shot WebView。
/// 全局 hook 记录 Enter，由 lib.rs 轮询在长截图活跃时 emit 完成事件。
static ENTER_PRESSED: AtomicBool = AtomicBool::new(false);
/// 长截图期间覆盖层鼠标穿透，工具栏点不到：全局鼠标钩子按物理矩形识别工具栏
/// ✅ / ❌ 点击，转成事件交给 shot 页面；同时吞掉这次点击，避免误操作底层窗口。
pub type BtnRect = (i32, i32, i32, i32); // x, y, w, h（物理像素）
static LONG_CONFIRM_RECT: Mutex<Option<BtnRect>> = Mutex::new(None);
static LONG_CANCEL_RECT: Mutex<Option<BtnRect>> = Mutex::new(None);
static LONG_CONFIRM_CLICK: AtomicBool = AtomicBool::new(false);
static LONG_CANCEL_CLICK: AtomicBool = AtomicBool::new(false);
/// 全局鼠标钩子记录的当前悬停目标：0=无 1=✅ 2=❌。
/// 覆盖层穿透时 WebView 收不到 mousemove，CSS :hover 不会触发，
/// 由 lib.rs 轮询这个值并 emit 给 shot 页面做高亮。
static LONG_HOVER: AtomicU32 = AtomicU32::new(0);
/// 设置页录制快捷键期间暂停全局热键，避免按键直接触发截图/唤出。
static SUSPENDED: AtomicBool = AtomicBool::new(false);
/// 动态快捷键：mods 位 1=Alt 2=Ctrl 4=Shift 8=Win
static SHOT_VK: AtomicU32 = AtomicU32::new(b'Q' as u32);
static SHOT_MODS: AtomicU32 = AtomicU32::new(1);
static SHOT_ENABLED: AtomicBool = AtomicBool::new(true);
static SHOT_TRIGGERED: AtomicBool = AtomicBool::new(false);
static SHOW_VK: AtomicU32 = AtomicU32::new(b'V' as u32);
static SHOW_MODS: AtomicU32 = AtomicU32::new(8);
/// 打开资料夹（默认 Win+W）。Win+W 在 Win11 被系统「小组件」占用，
/// 与 Win+V 一样需要吞键 + 补发修饰键释放，否则会弹出系统面板。
static STASH_ENABLED: AtomicBool = AtomicBool::new(true);
static STASH_VK: AtomicU32 = AtomicU32::new(b'W' as u32);
static STASH_MODS: AtomicU32 = AtomicU32::new(8);
static STASH_TRIGGERED: AtomicBool = AtomicBool::new(false);
static STASH_WIN_FIRED: AtomicBool = AtomicBool::new(false);
/// 打开信息卡片：索引 0 = 窄版（默认 Alt+W），1 = 宽版（默认 Alt+E）。
/// 两个热键各自独立，可分别改键/关闭。
pub const CARD_NARROW: usize = 0;
pub const CARD_WIDE: usize = 1;
static CARD_ENABLED: [AtomicBool; 2] = [AtomicBool::new(true), AtomicBool::new(true)];
static CARD_VK: [AtomicU32; 2] = [AtomicU32::new(b'W' as u32), AtomicU32::new(b'E' as u32)];
static CARD_MODS: [AtomicU32; 2] = [AtomicU32::new(1), AtomicU32::new(1)];
static CARD_TRIGGERED: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];
static CARD_WIN_FIRED: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];
/// 本轮卡片热键已命中：用于吞掉基础键抬起与 Alt 抬起（Alt 组合无 Win，
/// 不能复用仅 Win 组合使用的 CARD_WIN_FIRED）。
static CARD_FIRED: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];

/// 隐藏 / 显示所有贴图（默认 Ctrl+O）：一个键双向切换。
/// 与截图热键一样走低层钩子、匹配即吞键，否则会被前台程序（浏览器 Ctrl+O 打开文件）先吃掉。
static PIN_ENABLED: AtomicBool = AtomicBool::new(true);
static PIN_VK: AtomicU32 = AtomicU32::new(b'O' as u32);
static PIN_MODS: AtomicU32 = AtomicU32::new(2);
static PIN_TRIGGERED: AtomicBool = AtomicBool::new(false);

/// Alt+1 ~ Alt+0 快速粘贴：直接粘贴剪贴板历史第 1~10 条。
/// 走 RegisterHotKey 而不是低层钩子——系统负责吞键与修饰键状态，
/// 不会把 Alt 卡在目标窗口里；关闭时整体注销，其他软件即可拿回该组合。
static ALT_PASTE_ENABLED: AtomicBool = AtomicBool::new(false);
/// 待处理的粘贴序号（0..=9）；usize::MAX 表示没有请求
static ALT_PASTE_FIRED: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(usize::MAX);
/// 10 个热键 id 的起点（Windows 只要求同线程内唯一）
const ALT_PASTE_BASE_ID: i32 = 0x9A00;
/// 快速粘贴的 10 个键位：mods 为 0 表示该位停用。
/// mods 位与 mods_match / RegisterHotKey 一致（1=Alt 2=Ctrl 4=Shift 8=Win）。
static ALT_PASTE_MODS: [AtomicU32; 10] = [
    AtomicU32::new(1), AtomicU32::new(1), AtomicU32::new(1), AtomicU32::new(1),
    AtomicU32::new(1), AtomicU32::new(1), AtomicU32::new(1), AtomicU32::new(1),
    AtomicU32::new(1), AtomicU32::new(1),
];
static ALT_PASTE_VK: [AtomicU32; 10] = [
    AtomicU32::new(b'1' as u32), AtomicU32::new(b'2' as u32), AtomicU32::new(b'3' as u32),
    AtomicU32::new(b'4' as u32), AtomicU32::new(b'5' as u32), AtomicU32::new(b'6' as u32),
    AtomicU32::new(b'7' as u32), AtomicU32::new(b'8' as u32), AtomicU32::new(b'9' as u32),
    AtomicU32::new(b'0' as u32),
];
/// 键位版本号：改键后 +1，热键线程据此重建注册。
static ALT_PASTE_REV: AtomicU32 = AtomicU32::new(0);

pub fn set_alt_paste_enabled(v: bool) {
    ALT_PASTE_ENABLED.store(v, Ordering::SeqCst);
}

/// 写入 10 个键位；空字符串表示停用该位。解析失败返回错误，不改动已生效的配置。
pub fn set_alt_paste_keys(keys: &[String]) -> Result<(), String> {
    let mut parsed: [(u32, u32); 10] = [(0, 0); 10];
    for i in 0..10 {
        let raw = keys.get(i).map(|s| s.trim()).unwrap_or("");
        if raw.is_empty() {
            continue;
        }
        let (m, v) = parse_shortcut(raw).ok_or_else(|| format!("无效的快速粘贴快捷键: {raw}"))?;
        if m == 0 {
            return Err(format!("快速粘贴快捷键需要包含修饰键: {raw}"));
        }
        parsed[i] = (m, v);
    }
    for i in 0..10 {
        ALT_PASTE_MODS[i].store(parsed[i].0, Ordering::SeqCst);
        ALT_PASTE_VK[i].store(parsed[i].1, Ordering::SeqCst);
    }
    ALT_PASTE_REV.fetch_add(1, Ordering::SeqCst);
    Ok(())
}

/// 取出一次待处理的粘贴请求（0 = 第 1 条，9 = 第 10 条）
pub fn take_alt_paste() -> Option<usize> {
    let v = ALT_PASTE_FIRED.swap(usize::MAX, Ordering::SeqCst);
    if v == usize::MAX { None } else { Some(v) }
}

/// 前台是否处于全屏（独占全屏游戏、全屏视频等）。
/// 命中时 Alt+数字 暂停，按键交还给前台应用，避免抢键与误粘贴。
fn is_fullscreen_foreground() -> bool {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
    };
    use windows::Win32::UI::Shell::{
        QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN, SHQueryUserNotificationState,
    };
    unsafe {
        if let Ok(state) = SHQueryUserNotificationState() {
            if state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_PRESENTATION_MODE {
                return true;
            }
        }
        // 无边框全屏（浏览器 F11、播放器全屏）不进 D3D 全屏状态，用窗口矩形兜底
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return false;
        }
        let mut wr = RECT::default();
        if GetWindowRect(hwnd, &mut wr).is_err() {
            return false;
        }
        let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(mon, &mut mi).as_bool() {
            return false;
        }
        let r = mi.rcMonitor;
        wr.left <= r.left && wr.top <= r.top && wr.right >= r.right && wr.bottom >= r.bottom
    }
}

/// 系统级热键通道（RegisterHotKey）。
/// 低层键盘钩子收不到「高完整性级别前台窗口」（任务管理器等以管理员身份运行的窗口）
/// 的按键输入（UIPI 限制），这里给所有可系统注册的快捷键（不含 Win 修饰的组合，
/// Win 组合被系统占用且依赖钩子吞键压制开始菜单/系统面板）额外注册同一组合作为
/// 系统级通道——无论前台窗口权限多高都能收到。注册成功时钩子不再匹配/吞该组合，
/// 避免同一次按键触发两次；注册失败（被其他软件占用等）则退回低层钩子，普通前台窗口仍可用。
const RH_SHOT: i32 = 0x9B00;
const RH_STASH: i32 = 0x9B01;
const RH_CARD0: i32 = 0x9B02;
const RH_CARD1: i32 = 0x9B03;
const RH_PIN: i32 = 0x9B04;
const RH_SHOW: i32 = 0x9B05;

static SHOT_RH_ACTIVE: AtomicBool = AtomicBool::new(false);
static STASH_RH_ACTIVE: AtomicBool = AtomicBool::new(false);
static CARD_RH_ACTIVE: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];
static PIN_RH_ACTIVE: AtomicBool = AtomicBool::new(false);
static SHOW_RH_ACTIVE: AtomicBool = AtomicBool::new(false);

/// 外部提权助手（infocard-hotkey.exe）是否已连接并接管：连接后含 Win 修饰的组合
/// （Win+V / Win+W 等）由助手的最高权限钩子处理，主进程钩子跳过这些组合避免双触发。
/// 未连接（开发版 / 任务被删 / 程序退出）时自动回退现有钩子逻辑。
static EXT_ACTIVE: AtomicBool = AtomicBool::new(false);

/// 快捷键槽位序号：与助手协议、snapshot() 顺序一致
pub const EXT_SLOT_SHOT: usize = 0;
pub const EXT_SLOT_SHOW: usize = 1;
pub const EXT_SLOT_STASH: usize = 2;
pub const EXT_SLOT_CARD0: usize = 3;
pub const EXT_SLOT_CARD1: usize = 4;
pub const EXT_SLOT_PIN: usize = 5;

pub fn set_external_active(v: bool) {
    EXT_ACTIVE.store(v, Ordering::SeqCst);
}

/// 当前全部快捷键快照 (enabled, mods, vk)，供发给提权助手
pub fn snapshot() -> [(bool, u32, u32); 6] {
    let susp = SUSPENDED.load(Ordering::SeqCst);
    [
        (
            SHOT_ENABLED.load(Ordering::SeqCst) && !susp,
            SHOT_MODS.load(Ordering::SeqCst),
            SHOT_VK.load(Ordering::SeqCst),
        ),
        (
            WINV_TAKEOVER.load(Ordering::SeqCst) && !susp,
            SHOW_MODS.load(Ordering::SeqCst),
            SHOW_VK.load(Ordering::SeqCst),
        ),
        (
            STASH_ENABLED.load(Ordering::SeqCst) && !susp,
            STASH_MODS.load(Ordering::SeqCst),
            STASH_VK.load(Ordering::SeqCst),
        ),
        (
            CARD_ENABLED[CARD_NARROW].load(Ordering::SeqCst) && !susp,
            CARD_MODS[CARD_NARROW].load(Ordering::SeqCst),
            CARD_VK[CARD_NARROW].load(Ordering::SeqCst),
        ),
        (
            CARD_ENABLED[CARD_WIDE].load(Ordering::SeqCst) && !susp,
            CARD_MODS[CARD_WIDE].load(Ordering::SeqCst),
            CARD_VK[CARD_WIDE].load(Ordering::SeqCst),
        ),
        (
            PIN_ENABLED.load(Ordering::SeqCst) && !susp,
            PIN_MODS.load(Ordering::SeqCst),
            PIN_VK.load(Ordering::SeqCst),
        ),
    ]
}

/// 提权助手发来的触发事件：写入现有触发标志，由 start_polling 统一消费
pub fn trigger_external_slot(slot: usize) {
    match slot {
        EXT_SLOT_SHOT => {
            ALT_Q.store(true, Ordering::SeqCst);
        }
        EXT_SLOT_SHOW => {
            TRIGGERED.store(true, Ordering::SeqCst);
        }
        EXT_SLOT_STASH => {
            STASH_TRIGGERED.store(true, Ordering::SeqCst);
        }
        EXT_SLOT_CARD0 => {
            CARD_TRIGGERED[CARD_NARROW].store(true, Ordering::SeqCst);
        }
        EXT_SLOT_CARD1 => {
            CARD_TRIGGERED[CARD_WIDE].store(true, Ordering::SeqCst);
        }
        EXT_SLOT_PIN => {
            PIN_TRIGGERED.store(true, Ordering::SeqCst);
        }
        _ => {}
    }
}

/// 单条系统级热键的注册状态机：配置（开关 / 键位 / 录制暂停）变化时重建注册。
struct RhReg {
    id: i32,
    label: &'static str,
    registered: bool,
    last_state: (bool, u32, u32),
    last_err: Option<String>,
}

impl RhReg {
    fn new(id: i32, label: &'static str) -> Self {
        Self {
            id,
            label,
            registered: false,
            last_state: (false, u32::MAX, u32::MAX),
            last_err: None,
        }
    }

    /// 同步注册状态。Win 组合（mods & 8）不注册系统热键：Win+V / Win+W 被系统占用，
    /// 且依赖低层钩子吞键压制开始菜单/系统面板，继续走钩子。
    fn sync(&mut self, enabled: bool, mods: u32, vk: u32, active: &AtomicBool) {
        let want = enabled && mods != 0 && mods & 8 == 0 && vk != 0;
        let state = (
            want,
            if want { mods } else { 0 },
            if want { vk } else { 0 },
        );
        if state == self.last_state {
            return;
        }
        if self.registered {
            unsafe {
                let _ = UnregisterHotKey(None, self.id);
            }
            self.registered = false;
        }
        active.store(false, Ordering::SeqCst);
        if want {
            let flags = HOT_KEY_MODIFIERS(mods) | MOD_NOREPEAT;
            match unsafe { RegisterHotKey(None, self.id, flags, vk) } {
                Ok(_) => {
                    self.registered = true;
                    active.store(true, Ordering::SeqCst);
                    self.last_err = None;
                    crate::log::log(&format!(
                        "[hotkey] {}热键已走系统级注册: {}",
                        self.label,
                        shortcut_string(mods, vk)
                    ));
                }
                Err(e) => {
                    let desc = format!("{e:?}");
                    if self.last_err.as_deref() != Some(desc.as_str()) {
                        crate::log::log(&format!(
                            "[hotkey] {}热键系统注册失败，退回低层钩子({}): {desc}",
                            self.label,
                            shortcut_string(mods, vk)
                        ));
                        self.last_err = Some(desc);
                    }
                }
            }
        }
        self.last_state = state;
    }

    fn clear(&mut self, active: &AtomicBool) {
        if self.registered {
            unsafe {
                let _ = UnregisterHotKey(None, self.id);
            }
            self.registered = false;
        }
        active.store(false, Ordering::SeqCst);
    }
}

/// Alt+1~Alt+0 热键线程：独占一个消息循环，按「开关 + 是否全屏」动态注册/注销。
/// 注册失败（被别的软件占用）会通过 `app` 发事件给前端——只写日志的时候用户看到的现象就是「按了没反应」。
pub fn spawn_alt_paste_thread(running: Arc<AtomicBool>, app: Option<tauri::AppHandle>) {
    std::thread::spawn(move || unsafe {
        const WM_HOTKEY_MSG: u32 = 0x0312;
        let mut registered = false;
        let mut last_rev = u32::MAX;
        let mut rh_shot = RhReg::new(RH_SHOT, "截图");
        let mut rh_stash = RhReg::new(RH_STASH, "资料夹");
        let mut rh_card = [
            RhReg::new(RH_CARD0, "信息卡片（窄版）"),
            RhReg::new(RH_CARD1, "信息卡片（宽版）"),
        ];
        let mut rh_pin = RhReg::new(RH_PIN, "贴图显隐");
        let mut rh_show = RhReg::new(RH_SHOW, "主窗唤出");
        let mut tick: u32 = 0;
        let mut fullscreen = false;
        let mut msg = MSG::default();
        while running.load(Ordering::Relaxed) {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                if msg.message == WM_HOTKEY_MSG {
                    let id = msg.wParam.0 as i32;
                    if (ALT_PASTE_BASE_ID..ALT_PASTE_BASE_ID + 10).contains(&id) && !fullscreen {
                        ALT_PASTE_FIRED.store((id - ALT_PASTE_BASE_ID) as usize, Ordering::SeqCst);
                    } else if id == RH_SHOT
                        && SHOT_ENABLED.load(Ordering::Relaxed)
                        && !SUSPENDED.load(Ordering::Relaxed)
                    {
                        // 系统级热键命中：直接触发截图（对任务管理器等高权限前台窗口同样有效）
                        if let Some(app) = app.as_ref() {
                            crate::shot::start_region_from_hotkey(app.clone());
                        } else {
                            ALT_Q.store(true, Ordering::SeqCst);
                        }
                    } else if id == RH_STASH
                        && STASH_ENABLED.load(Ordering::Relaxed)
                        && !SUSPENDED.load(Ordering::Relaxed)
                    {
                        STASH_TRIGGERED.store(true, Ordering::SeqCst);
                    } else if id == RH_CARD0 || id == RH_CARD1 {
                        let kind = if id == RH_CARD0 { CARD_NARROW } else { CARD_WIDE };
                        if CARD_ENABLED[kind].load(Ordering::Relaxed)
                            && !SUSPENDED.load(Ordering::Relaxed)
                        {
                            CARD_TRIGGERED[kind].store(true, Ordering::SeqCst);
                        }
                    } else if id == RH_PIN
                        && PIN_ENABLED.load(Ordering::Relaxed)
                        && !SUSPENDED.load(Ordering::Relaxed)
                    {
                        PIN_TRIGGERED.store(true, Ordering::SeqCst);
                    } else if id == RH_SHOW
                        && WINV_TAKEOVER.load(Ordering::Relaxed)
                        && !SUSPENDED.load(Ordering::Relaxed)
                    {
                        TRIGGERED.store(true, Ordering::SeqCst);
                    }
                }
            }
            // 约每 480ms 复查一次全屏状态（24 × 20ms），开销可忽略；
            // 轮询间隔压到 20ms：WM_HOTKEY 已经入队，这里只负责尽快交给粘贴线程，
            // 用户按住 Alt 连按时才能「按一下立刻出内容」。
            if tick % 24 == 0 {
                fullscreen = is_fullscreen_foreground();
            }
            tick = tick.wrapping_add(1);
            let want = ALT_PASTE_ENABLED.load(Ordering::SeqCst) && !fullscreen;
            let rev = ALT_PASTE_REV.load(Ordering::SeqCst);
            // 开关变化或键位版本变化都要重建注册
            if want != registered || rev != last_rev {
                for i in 0..10i32 {
                    let _ = UnregisterHotKey(None, ALT_PASTE_BASE_ID + i);
                }
                if want {
                    let mut failures: Vec<String> = Vec::new();
                    for i in 0..10usize {
                        let mods = ALT_PASTE_MODS[i].load(Ordering::SeqCst);
                        if mods == 0 {
                            continue;
                        }
                        let vk = ALT_PASTE_VK[i].load(Ordering::SeqCst);
                        let id = ALT_PASTE_BASE_ID + i as i32;
                        let flags = HOT_KEY_MODIFIERS(mods) | MOD_NOREPEAT;
                        if let Err(e) = RegisterHotKey(None, id, flags, vk) {
                            crate::log::log(&format!(
                                "[hotkey] alt-paste 第 {} 条注册失败(mods={mods} vk={vk}): {e:?}",
                                i + 1
                            ));
                            failures.push(format!(
                                "{} 已被其它程序占用",
                                shortcut_string(mods, vk)
                            ));
                        }
                    }
                    if let Some(app) = app.as_ref() {
                        for msg in failures {
                            let _ = app.emit("alt-paste-register-error", msg);
                        }
                    }
                }
                registered = want;
                last_rev = rev;
            }
            // 所有非 Win 修饰的快捷键同步系统级注册（开关 / 键位 / 录制暂停变化时重建）。
            // 注册成功 → 对应 RH_ACTIVE=true，低层钩子不再处理该组合（避免双触发）；
            // 注册失败（被别的程序占用等）→ 退回低层钩子，普通前台窗口仍可用。
            let susp = SUSPENDED.load(Ordering::Relaxed);
            rh_shot.sync(
                SHOT_ENABLED.load(Ordering::Relaxed) && !susp,
                SHOT_MODS.load(Ordering::SeqCst),
                SHOT_VK.load(Ordering::SeqCst),
                &SHOT_RH_ACTIVE,
            );
            rh_stash.sync(
                STASH_ENABLED.load(Ordering::Relaxed) && !susp,
                STASH_MODS.load(Ordering::SeqCst),
                STASH_VK.load(Ordering::SeqCst),
                &STASH_RH_ACTIVE,
            );
            for kind in 0..2 {
                rh_card[kind].sync(
                    CARD_ENABLED[kind].load(Ordering::Relaxed) && !susp,
                    CARD_MODS[kind].load(Ordering::SeqCst),
                    CARD_VK[kind].load(Ordering::SeqCst),
                    &CARD_RH_ACTIVE[kind],
                );
            }
            rh_pin.sync(
                PIN_ENABLED.load(Ordering::Relaxed) && !susp,
                PIN_MODS.load(Ordering::SeqCst),
                PIN_VK.load(Ordering::SeqCst),
                &PIN_RH_ACTIVE,
            );
            rh_show.sync(
                WINV_TAKEOVER.load(Ordering::Relaxed) && !susp,
                SHOW_MODS.load(Ordering::SeqCst),
                SHOW_VK.load(Ordering::SeqCst),
                &SHOW_RH_ACTIVE,
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if registered {
            for i in 0..10 {
                let _ = UnregisterHotKey(None, ALT_PASTE_BASE_ID + i);
            }
        }
        rh_shot.clear(&SHOT_RH_ACTIVE);
        rh_stash.clear(&STASH_RH_ACTIVE);
        for kind in 0..2 {
            rh_card[kind].clear(&CARD_RH_ACTIVE[kind]);
        }
        rh_pin.clear(&PIN_RH_ACTIVE);
        rh_show.clear(&SHOW_RH_ACTIVE);
    });
}

/// 取出并清除一次全局 Esc（供覆盖层轮询兜底）
pub fn take_escape() -> bool {
    ESC_PRESSED.swap(false, Ordering::SeqCst)
}

/// 取出并清除一次全局 Enter（供长截图穿透期间完成兜底）
pub fn take_enter() -> bool {
    ENTER_PRESSED.swap(false, Ordering::SeqCst)
}

/// 由长截图开始时写入工具栏 ✅ / ❌ 的物理屏幕矩形；结束时清空。
pub fn set_long_buttons(confirm: Option<BtnRect>, cancel: Option<BtnRect>) {
    *LONG_CONFIRM_RECT.lock().unwrap_or_else(|e| e.into_inner()) = confirm;
    *LONG_CANCEL_RECT.lock().unwrap_or_else(|e| e.into_inner()) = cancel;
    LONG_CONFIRM_CLICK.store(false, Ordering::SeqCst);
    LONG_CANCEL_CLICK.store(false, Ordering::SeqCst);
    LONG_HOVER.store(0, Ordering::SeqCst);
}

/// 读取当前工具栏悬停目标（0=无 1=✅ 2=❌）
pub fn long_hover() -> u32 {
    LONG_HOVER.load(Ordering::SeqCst)
}

pub fn take_long_confirm_click() -> bool {
    LONG_CONFIRM_CLICK.swap(false, Ordering::SeqCst)
}

pub fn take_long_cancel_click() -> bool {
    LONG_CANCEL_CLICK.swap(false, Ordering::SeqCst)
}

fn hit_btn(rect: Option<BtnRect>, pt: POINT) -> bool {
    match rect {
        Some((x, y, w, h)) => pt.x >= x && pt.x <= x + w && pt.y >= y && pt.y <= y + h,
        None => false,
    }
}

fn push_vk(vk: u32) {
    let _ = VK_RING.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |old| {
        Some((old << 8) | (vk & 0xFF) as u64)
    });
}
/// 物理按键当前是否按着（hook 线程里 GetKeyState/GetAsyncKeyState 取或，避免时序差）
fn phys_down(vk: VIRTUAL_KEY) -> bool {
    unsafe {
        let sync = GetKeyState(vk.0 as i32);
        let async_state = GetAsyncKeyState(vk.0 as i32);
        (sync & 0x8000u16 as i16) != 0 || (async_state & 0x8000u16 as i16) != 0
    }
}

fn win_phys_down() -> bool {
    phys_down(VK_LWIN) || phys_down(VK_RWIN)
}

/// 吞掉物理 Win 抬起后补发：Control down/up（取消开始菜单）+ 注入 Win up（释放修饰键状态）。
/// 注入事件带 LLKHF_INJECTED，hook_proc 会跳过，交给系统正常处理。
unsafe fn release_win_modifier_after_swallow() {
    keybd_event(VK_CONTROL.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
    keybd_event(VK_CONTROL.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
}

/// 接管系统 Win+V：开启时吞掉 Win+V 并唤出本软件；关闭时放行给系统
pub static WINV_TAKEOVER: AtomicBool = AtomicBool::new(true);

/// 解析 "Alt+Q" / "Ctrl+Shift+S" / "Win+V"；返回 (mods, vk)
pub fn parse_shortcut(s: &str) -> Option<(u32, u32)> {
    let mut mods = 0u32;
    let mut key: Option<&str> = None;
    for part in s.split('+') {
        let p = part.trim();
        if p.is_empty() { continue; }
        match p.to_ascii_lowercase().as_str() {
            "alt" => mods |= 1,
            "ctrl" | "control" => mods |= 2,
            "shift" => mods |= 4,
            "win" | "super" | "meta" => mods |= 8,
            _ => key = Some(p),
        }
    }
    let k = key?;
    let vk = if k.len() == 1 {
        let c = k.chars().next()?.to_ascii_uppercase();
        if c.is_ascii_alphanumeric() { c as u32 } else { return None; }
    } else if let Some(rest) = k.to_ascii_uppercase().strip_prefix('F') {
        let n: u32 = rest.parse().ok()?;
        if !(1..=12).contains(&n) { return None; }
        0x70 + (n - 1)
    } else {
        match k.to_ascii_uppercase().as_str() {
            "SPACE" => 0x20, "TAB" => 0x09, "ESC" | "ESCAPE" => 0x1B,
            "ENTER" => 0x0D, "BACKSPACE" => 0x08, _ => return None,
        }
    };
    Some((mods, vk))
}

pub fn shortcut_string(mods: u32, vk: u32) -> String {
    let mut out = Vec::new();
    if mods & 2 != 0 { out.push("Ctrl"); }
    if mods & 1 != 0 { out.push("Alt"); }
    if mods & 4 != 0 { out.push("Shift"); }
    if mods & 8 != 0 { out.push("Win"); }
    let key = if (0x70..=0x7B).contains(&vk) { format!("F{}", vk - 0x70 + 1) }
        else if (b'A' as u32..=b'Z' as u32).contains(&vk) || (b'0' as u32..=b'9' as u32).contains(&vk) {
            char::from_u32(vk).unwrap_or('?').to_string()
        } else { format!("{vk}") };
    out.push(&key);
    out.join("+")
}

pub fn set_suspended(v: bool) {
    SUSPENDED.store(v, Ordering::SeqCst);
}

pub fn set_shortcuts(shot: &str, show: &str) -> Result<(), String> {
    let (sm, sv) = parse_shortcut(shot).ok_or_else(|| format!("无效截图快捷键: {shot}"))?;
    let (hm, hv) = parse_shortcut(show).ok_or_else(|| format!("无效唤出快捷键: {show}"))?;
    SHOT_MODS.store(sm, Ordering::SeqCst);
    SHOT_VK.store(sv, Ordering::SeqCst);
    SHOW_MODS.store(hm, Ordering::SeqCst);
    SHOW_VK.store(hv, Ordering::SeqCst);
    Ok(())
}

/// 截图热键开关（关闭后不匹配、不吞键，Alt+Q 交还系统/其他程序）
pub fn set_shot_enabled(v: bool) {
    SHOT_ENABLED.store(v, Ordering::SeqCst);
    SHOT_TRIGGERED.store(false, Ordering::SeqCst);
}

pub fn shot_shortcut() -> String { shortcut_string(SHOT_MODS.load(Ordering::SeqCst), SHOT_VK.load(Ordering::SeqCst)) }
pub fn show_shortcut() -> String { shortcut_string(SHOW_MODS.load(Ordering::SeqCst), SHOW_VK.load(Ordering::SeqCst)) }

/// 资料夹热键：独立于截图/唤出，可单独关闭。
pub fn set_stash_shortcut(s: &str, enabled: bool) -> Result<(), String> {
    let (m, v) = parse_shortcut(s).ok_or_else(|| format!("无效资料夹快捷键: {s}"))?;
    STASH_MODS.store(m, Ordering::SeqCst);
    STASH_VK.store(v, Ordering::SeqCst);
    STASH_ENABLED.store(enabled, Ordering::SeqCst);
    STASH_TRIGGERED.store(false, Ordering::SeqCst);
    STASH_WIN_FIRED.store(false, Ordering::SeqCst);
    Ok(())
}

pub fn stash_shortcut() -> String {
    shortcut_string(STASH_MODS.load(Ordering::SeqCst), STASH_VK.load(Ordering::SeqCst))
}

pub fn stash_enabled() -> bool {
    STASH_ENABLED.load(Ordering::SeqCst)
}

/// 信息卡片热键（窄版默认 Alt+W / 宽版默认 Alt+E）：独立于截图/唤出，可分别关闭。
pub fn set_card_shortcut(kind: usize, s: &str, enabled: bool) -> Result<(), String> {
    let (m, v) = parse_shortcut(s).ok_or_else(|| format!("无效信息卡片快捷键: {s}"))?;
    CARD_MODS[kind].store(m, Ordering::SeqCst);
    CARD_VK[kind].store(v, Ordering::SeqCst);
    CARD_ENABLED[kind].store(enabled, Ordering::SeqCst);
    CARD_TRIGGERED[kind].store(false, Ordering::SeqCst);
    CARD_WIN_FIRED[kind].store(false, Ordering::SeqCst);
    Ok(())
}

pub fn card_shortcut(kind: usize) -> String {
    shortcut_string(CARD_MODS[kind].load(Ordering::SeqCst), CARD_VK[kind].load(Ordering::SeqCst))
}

pub fn card_enabled(kind: usize) -> bool {
    CARD_ENABLED[kind].load(Ordering::SeqCst)
}

/// 隐藏/显示所有贴图的快捷键（默认 Ctrl+O，可改键、可关闭）
pub fn set_pin_shortcut(s: &str, enabled: bool) -> Result<(), String> {
    let (m, v) = parse_shortcut(s).ok_or_else(|| format!("无效贴图快捷键: {s}"))?;
    if m == 0 {
        return Err("贴图快捷键需要至少一个修饰键（Ctrl / Alt / Shift / Win）".into());
    }
    PIN_MODS.store(m, Ordering::SeqCst);
    PIN_VK.store(v, Ordering::SeqCst);
    PIN_ENABLED.store(enabled, Ordering::SeqCst);
    PIN_TRIGGERED.store(false, Ordering::SeqCst);
    Ok(())
}

pub fn pin_shortcut() -> String {
    shortcut_string(PIN_MODS.load(Ordering::SeqCst), PIN_VK.load(Ordering::SeqCst))
}

fn async_down(vk: VIRTUAL_KEY) -> bool {
    unsafe { (GetAsyncKeyState(vk.0 as i32) & 0x8000u16 as i16) != 0 }
}

fn mods_match(required: u32) -> bool {
    // 低层钩子跑在专用线程：GetKeyState 反映的是该线程消息队列处理过的状态，
    // 对全局物理按键存在滞后，会偶发漏匹配（表现为热键时灵时不灵、组合漏给系统）。
    // 修饰键一律用 GetAsyncKeyState 读物理全局状态，与 Win 键兜底保持一致。
    let alt = async_down(VK_MENU);
    let ctrl = async_down(VK_CONTROL);
    let shift = async_down(VK_SHIFT);
    let win = win_phys_down();
    (required & 1 != 0) == alt && (required & 2 != 0) == ctrl && (required & 4 != 0) == shift && (required & 8 != 0) == win
}

pub fn spawn_hook(running: Arc<AtomicBool>) -> Result<(), String> {
    std::thread::spawn(move || {
        unsafe {
            let hook = match SetWindowsHookExW(
                WH_KEYBOARD_LL,
                Some(hook_proc),
                None,
                0,
            ) {
                Ok(h) => h,
                Err(e) => {
                    crate::log::log(&format!("[hotkey] WH_KEYBOARD_LL 安装失败: {e:?}"));
                    return;
                }
            };
            let mouse_hook = match SetWindowsHookExW(
                WH_MOUSE_LL,
                Some(mouse_hook_proc),
                None,
                0,
            ) {
                Ok(h) => h,
                Err(e) => {
                    crate::log::log(&format!("[hotkey] WH_MOUSE_LL 安装失败: {e:?}"));
                    let _ = UnhookWindowsHookEx(hook);
                    return;
                }
            };
            let mut msg = MSG::default();
            while running.load(Ordering::Relaxed) {
                let r = GetMessageW(&mut msg, None, 0, 0);
                if r.0 == 0 || r.0 == -1 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                let _ = DispatchMessageW(&msg);
            }
            let _ = UnhookWindowsHookEx(mouse_hook);
            let _ = UnhookWindowsHookEx(hook);
        }
    });
    Ok(())
}

unsafe extern "system" fn hook_proc(n_code: i32, w_param: WPARAM, l_param: LPARAM) -> LRESULT {
    if n_code >= 0 && !SUSPENDED.load(Ordering::Relaxed) {
        let info = l_param.0 as *const KBDLLHOOKSTRUCT;
        if !info.is_null() {
            let kb = &*info;
            // Alt 按住时系统发 WM_SYSKEYDOWN/UP (0x104/0x105)，普通组合才是 0x100/0x101
            let w = w_param.0 as u32;
            let is_down = w == 0x100 || w == 0x104;
            let is_up = w == 0x101 || w == 0x105;

            if is_down {
                let vk = kb.vkCode;
                ANY_DOWN.fetch_add(1, Ordering::Relaxed);
                push_vk(vk);

                if vk == b'V' as u32 {
                    VKEY_SEEN.fetch_add(1, Ordering::Relaxed);
                }

                // 覆盖层 Esc 兜底：不吞键，只记一次，由 lib.rs 轮询 shot::is_busy 后取消
                if vk == VK_ESCAPE.0 as u32 {
                    ESC_PRESSED.store(true, Ordering::SeqCst);
                }
                // 长截图 Enter 完成兜底：穿透期间 shot 窗口拿不到键盘，只记一次，
                // 由 lib.rs 轮询在长截图活跃时 emit long-finish 给前端完成
                if vk == VK_RETURN.0 as u32 {
                    ENTER_PRESSED.store(true, Ordering::SeqCst);
                }

                // 动态快捷键：截图 / 唤出剪贴板（两者各有独立开关，关闭时完全不匹配、不吞键）
                let show_vk = SHOW_VK.load(Ordering::SeqCst);
                let show_mods = SHOW_MODS.load(Ordering::SeqCst);
                if WINV_TAKEOVER.load(Ordering::Relaxed)
                    && !SHOW_RH_ACTIVE.load(Ordering::Relaxed)
                    && !(EXT_ACTIVE.load(Ordering::Relaxed) && show_mods & 8 != 0)
                    && mods_match(show_mods) && vk == show_vk
                {
                    if !TRIGGERED.swap(true, Ordering::SeqCst) {
                        if show_mods & 8 != 0 { WIN_V_FIRED.store(true, Ordering::SeqCst); }
                    }
                    return LRESULT(1);
                }
                let shot_mods = SHOT_MODS.load(Ordering::SeqCst);
                if SHOT_ENABLED.load(Ordering::Relaxed)
                    && !SHOT_RH_ACTIVE.load(Ordering::Relaxed)
                    && !(EXT_ACTIVE.load(Ordering::Relaxed) && shot_mods & 8 != 0)
                    && mods_match(shot_mods)
                    && vk == SHOT_VK.load(Ordering::SeqCst)
                {
                    ALT_Q.store(true, Ordering::SeqCst);
                    return LRESULT(1);
                }

                // 隐藏/显示所有贴图（默认 Ctrl+O）：匹配即吞键，否则被前台程序先吃掉
                let pin_mods = PIN_MODS.load(Ordering::SeqCst);
                if PIN_ENABLED.load(Ordering::Relaxed)
                    && !PIN_RH_ACTIVE.load(Ordering::Relaxed)
                    && !(EXT_ACTIVE.load(Ordering::Relaxed) && pin_mods & 8 != 0)
                    && mods_match(pin_mods)
                    && vk == PIN_VK.load(Ordering::SeqCst)
                {
                    PIN_TRIGGERED.swap(true, Ordering::SeqCst);
                    return LRESULT(1);
                }

                // 资料夹热键：匹配即吞键（Win 组合要顺带压掉系统面板）
                {
                    let svk = STASH_VK.load(Ordering::SeqCst);
                    let smods = STASH_MODS.load(Ordering::SeqCst);
                    if STASH_ENABLED.load(Ordering::Relaxed)
                        && !STASH_RH_ACTIVE.load(Ordering::Relaxed)
                        && !(EXT_ACTIVE.load(Ordering::Relaxed) && smods & 8 != 0)
                        && mods_match(smods) && vk == svk
                    {
                        STASH_TRIGGERED.swap(true, Ordering::SeqCst);
                        if smods & 8 != 0 {
                            STASH_WIN_FIRED.store(true, Ordering::SeqCst);
                        }
                        return LRESULT(1);
                    }
                }

                // 信息卡片热键（窄版 Alt+W / 宽版 Alt+E）：匹配即吞键
                for kind in 0..2 {
                    let cvk = CARD_VK[kind].load(Ordering::SeqCst);
                    let cmods = CARD_MODS[kind].load(Ordering::SeqCst);
                    if CARD_ENABLED[kind].load(Ordering::Relaxed)
                        && !CARD_RH_ACTIVE[kind].load(Ordering::Relaxed)
                        && !(EXT_ACTIVE.load(Ordering::Relaxed) && cmods & 8 != 0)
                        && mods_match(cmods) && vk == cvk
                    {
                        CARD_TRIGGERED[kind].swap(true, Ordering::SeqCst);
                        CARD_FIRED[kind].store(true, Ordering::SeqCst);
                        if cmods & 8 != 0 {
                            CARD_WIN_FIRED[kind].store(true, Ordering::SeqCst);
                        }
                        return LRESULT(1);
                    }
                }

                // 反向顺序：先按 V 再按 Win。吞掉 Win down 并触发，避免开始菜单。
                // 提权助手接管期间（EXT_ACTIVE）整段跳过，由助手的高权限钩子处理。
                if !EXT_ACTIVE.load(Ordering::Relaxed) && (vk == VK_LWIN.0 as u32 || vk == VK_RWIN.0 as u32) {
                    // 资料夹热键的反向顺序（用户热键恰为基础键 + Win 时同理处理）
                    let svk = STASH_VK.load(Ordering::SeqCst);
                    if STASH_ENABLED.load(Ordering::Relaxed)
                        && STASH_MODS.load(Ordering::SeqCst) == 8
                        && svk < 0x80
                        && phys_down(VIRTUAL_KEY(svk as u16))
                    {
                        if !STASH_WIN_FIRED.swap(true, Ordering::SeqCst) {
                            STASH_TRIGGERED.store(true, Ordering::SeqCst);
                        }
                        return LRESULT(1);
                    }
                    // 信息卡片热键的反向顺序（若用户把它改成 Win + 基础键）
                    for kind in 0..2 {
                        let cvk = CARD_VK[kind].load(Ordering::SeqCst);
                        if CARD_ENABLED[kind].load(Ordering::Relaxed)
                            && CARD_MODS[kind].load(Ordering::SeqCst) == 8
                            && cvk < 0x80
                            && phys_down(VIRTUAL_KEY(cvk as u16))
                        {
                            if !CARD_WIN_FIRED[kind].swap(true, Ordering::SeqCst) {
                                CARD_TRIGGERED[kind].store(true, Ordering::SeqCst);
                                CARD_FIRED[kind].store(true, Ordering::SeqCst);
                            }
                            return LRESULT(1);
                        }
                    }
                    if WINV_TAKEOVER.load(Ordering::Relaxed) && show_mods == 8 && phys_down(VIRTUAL_KEY(show_vk as u16)) {
                        if !WIN_V_FIRED.swap(true, Ordering::SeqCst) {
                            TRIGGERED.store(true, Ordering::SeqCst);
                        }
                        return LRESULT(1);
                    }
                }
            }

            if is_up {
                let vk = kb.vkCode;
                // Win 抬起：本轮 Win+V 已触发时吞掉，避免 Windows 把“只按了 Win”解释成开始菜单
                if vk == VK_LWIN.0 as u32 || vk == VK_RWIN.0 as u32 {
                    if WIN_V_FIRED.load(Ordering::SeqCst)
                        || STASH_WIN_FIRED.load(Ordering::SeqCst)
                        || CARD_WIN_FIRED[0].load(Ordering::SeqCst)
                        || CARD_WIN_FIRED[1].load(Ordering::SeqCst)
                    {
                        WIN_V_FIRED.store(false, Ordering::SeqCst);
                        STASH_WIN_FIRED.store(false, Ordering::SeqCst);
                        CARD_WIN_FIRED[0].store(false, Ordering::SeqCst);
                        CARD_WIN_FIRED[1].store(false, Ordering::SeqCst);
                        // 吞掉物理 Win up 防开始菜单，再补发控制键+Win up 释放修饰状态
                        release_win_modifier_after_swallow();
                        return LRESULT(1);
                    }
                }
                // V 抬起：吞掉残留的 V up（down 已被吞）；保持 fired 到 Win 抬起，
                // 由 Win up 分支补发释放，避免 Win 修饰键卡住或开始菜单弹出。
                if vk == b'V' as u32 && WIN_V_FIRED.load(Ordering::SeqCst) {
                    return LRESULT(1);
                }
                // 资料夹热键的键抬起同理（Win+W 时 W 的 up 也必须吞掉）
                if vk == STASH_VK.load(Ordering::SeqCst) && STASH_WIN_FIRED.load(Ordering::SeqCst) {
                    return LRESULT(1);
                }
                // 信息卡片热键的键抬起同理（Alt 组合与 Win 组合都要吞掉基础键 up）
                for kind in 0..2 {
                    if vk == CARD_VK[kind].load(Ordering::SeqCst)
                        && CARD_FIRED[kind].load(Ordering::SeqCst)
                    {
                        return LRESULT(1);
                    }
                }
                // Alt 抬起：本轮任一热键已命中时吞掉 Alt up，并补发 Alt up 释放修饰状态，
                // 避免 Alt 卡在前台窗口（Alt+W / Alt+E 路径）。
                if vk == VK_MENU.0 as u32
                    && (WIN_V_FIRED.load(Ordering::SeqCst)
                        || STASH_WIN_FIRED.load(Ordering::SeqCst)
                        || CARD_FIRED[0].load(Ordering::SeqCst)
                        || CARD_FIRED[1].load(Ordering::SeqCst))
                {
                    unsafe { keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0); }
                    return LRESULT(1);
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, n_code, w_param, l_param) }
}

/// 长截图期间只拦截工具栏 ✅ / ❌ 的左键按下；其余鼠标事件（尤其滚轮）全部放行，
/// 保证底层窗口仍然真实滚动。
unsafe extern "system" fn mouse_hook_proc(n_code: i32, w_param: WPARAM, l_param: LPARAM) -> LRESULT {
    if n_code >= 0 && crate::shot::is_long_active() {
        const WM_MOUSEMOVE: usize = 0x0200;
        const WM_LBUTTONDOWN: usize = 0x0201;
        if w_param.0 == WM_MOUSEMOVE || w_param.0 == WM_LBUTTONDOWN {
            let info = l_param.0 as *const MSLLHOOKSTRUCT;
            if !info.is_null() {
                let pt = (*info).pt;
                let confirm = *LONG_CONFIRM_RECT.lock().unwrap_or_else(|e| e.into_inner());
                let cancel = *LONG_CANCEL_RECT.lock().unwrap_or_else(|e| e.into_inner());
                let hover = if hit_btn(confirm, pt) {
                    1
                } else if hit_btn(cancel, pt) {
                    2
                } else {
                    0
                };
                // 只在变化时写，避免每次 mousemove 都制造原子写。
                if LONG_HOVER.load(Ordering::SeqCst) != hover {
                    LONG_HOVER.store(hover, Ordering::SeqCst);
                }
                // 覆盖层不接收鼠标事件，Web 的 cursor:pointer 也失效；
                // 在这里直接给系统光标换成手型，配合按钮高亮形成明确反馈。
                if hover != 0 {
                    if let Ok(cursor) = LoadCursorW(None, IDC_HAND) {
                        let _ = SetCursor(Some(cursor));
                    }
                }
                if w_param.0 == WM_LBUTTONDOWN {
                    if hover == 1 {
                        LONG_CONFIRM_CLICK.store(true, Ordering::SeqCst);
                        return LRESULT(1);
                    }
                    if hover == 2 {
                        LONG_CANCEL_CLICK.store(true, Ordering::SeqCst);
                        return LRESULT(1);
                    }
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, n_code, w_param, l_param) }
}

pub fn start_polling(
    running: Arc<AtomicBool>,
    on_winv: impl Fn() + Send + Sync + 'static,
    on_altq: impl Fn() + Send + Sync + 'static,
    on_stash: impl Fn() + Send + Sync + 'static,
    on_card_narrow: impl Fn() + Send + Sync + 'static,
    on_card_wide: impl Fn() + Send + Sync + 'static,
    on_alt_paste: impl Fn(usize) + Send + Sync + 'static,
    on_pin_toggle: impl Fn() + Send + Sync + 'static,
) {
    std::thread::spawn(move || {
        while running.load(Ordering::Relaxed) {
            if TRIGGERED.swap(false, Ordering::SeqCst) {
                on_winv();
            }
            if STASH_TRIGGERED.swap(false, Ordering::SeqCst) {
                on_stash();
            }
            if CARD_TRIGGERED[CARD_NARROW].swap(false, Ordering::SeqCst) {
                on_card_narrow();
            }
            if CARD_TRIGGERED[CARD_WIDE].swap(false, Ordering::SeqCst) {
                on_card_wide();
            }
            if ALT_Q.swap(false, Ordering::SeqCst) {
                on_altq();
            }
            if let Some(idx) = take_alt_paste() {
                on_alt_paste(idx);
            }
            if PIN_TRIGGERED.swap(false, Ordering::SeqCst) {
                on_pin_toggle();
            }
            // 兜底：万一 Win up 丢失，两个键都物理松开后清掉组合锁，避免后续按键被永久吞掉
            if WIN_V_FIRED.load(Ordering::SeqCst) && !win_phys_down() && !phys_down(VK_V) {
                WIN_V_FIRED.store(false, Ordering::SeqCst);
            }
            if STASH_WIN_FIRED.load(Ordering::SeqCst) && !win_phys_down()
                && !phys_down(VIRTUAL_KEY(STASH_VK.load(Ordering::SeqCst) as u16))
            {
                STASH_WIN_FIRED.store(false, Ordering::SeqCst);
            }
            for kind in 0..2 {
                if CARD_WIN_FIRED[kind].load(Ordering::SeqCst) && !win_phys_down()
                    && !phys_down(VIRTUAL_KEY(CARD_VK[kind].load(Ordering::SeqCst) as u16))
                {
                    CARD_WIN_FIRED[kind].store(false, Ordering::SeqCst);
                }
                if CARD_FIRED[kind].load(Ordering::SeqCst) && !async_down(VK_MENU)
                    && !phys_down(VIRTUAL_KEY(CARD_VK[kind].load(Ordering::SeqCst) as u16))
                {
                    CARD_FIRED[kind].store(false, Ordering::SeqCst);
                }
            }
            // 轮询间隔直接影响 Win+V 唤出/响应的跟手程度：20ms → 8ms，
            // 循环体仅几次原子读，开销可忽略，但能减少最多 12ms 的唤出延迟。
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
    });
}
