//! 提权热键助手（infocard-hotkey.exe）。
//!
//! 为什么存在：低层键盘钩子受 Windows UIPI 限制，普通权限进程收不到发往管理员窗口
//! （任务管理器等）的按键，而 Win+V / Win+W 这类组合又无法用 RegisterHotKey 注册
//! （系统占用）。本助手由安装器创建的计划任务以最高权限随登录启动（不弹 UAC），
//! 只做一件事：持有 WH_KEYBOARD_LL 匹配「含 Win 修饰的快捷键」，命中后吞键并通过
//! 命名管道通知主程序触发。主程序未连接时完全不拦截（系统 Win+V 正常可用）。
//!
//! 协议（行文本，UTF-8）：
//!   主程序 → 助手：`SET <slot> <enabled 0|1> <mods> <vk>`   (slot 0..5)
//!   助手 → 主程序：`EVT <shot|show|stash|card0|card1|pin>`
//! mods 位：1=Alt 2=Ctrl 4=Shift 8=Win。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::io::{FromRawHandle, RawHandle};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::Duration;

use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, INVALID_HANDLE_VALUE, LPARAM, LRESULT, WPARAM,
};
use windows::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::PCWSTR;

const SLOTS: usize = 6;
const SLOT_NAMES: [&str; SLOTS] = ["shot", "show", "stash", "card0", "card1", "pin"];
const PIPE_NAME: &str = r"\\.\pipe\infocard-hotkey";

static CONNECTED: AtomicBool = AtomicBool::new(false);
static CFG_ENABLED: [AtomicBool; SLOTS] = [
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
];
static CFG_MODS: [AtomicU32; SLOTS] = [
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
];
static CFG_VK: [AtomicU32; SLOTS] = [
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
    AtomicU32::new(0),
];
/// 本轮组合已命中：用于吞掉基础键抬起与 Win 抬起，避免开始菜单弹出/修饰键卡住
static WIN_FIRED: [AtomicBool; SLOTS] = [
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
    AtomicBool::new(false),
];

static TX: OnceLock<mpsc::Sender<u8>> = OnceLock::new();

fn log(msg: &str) {
    let path = std::env::temp_dir().join("infocard-hotkey.log");
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 64 * 1024 {
            let _ = std::fs::remove_file(&path);
        }
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{msg}");
    }
}

fn phys_down(vk: VIRTUAL_KEY) -> bool {
    unsafe {
        let sync = GetKeyState(vk.0 as i32);
        let async_state = GetAsyncKeyState(vk.0 as i32);
        (sync & 0x8000u16 as i16) != 0 || (async_state & 0x8000u16 as i16) != 0
    }
}

fn async_down(vk: VIRTUAL_KEY) -> bool {
    unsafe { (GetAsyncKeyState(vk.0 as i32) & 0x8000u16 as i16) != 0 }
}

fn win_phys_down() -> bool {
    phys_down(VK_LWIN) || phys_down(VK_RWIN)
}

fn mods_match(required: u32) -> bool {
    let alt = async_down(VK_MENU);
    let ctrl = async_down(VK_CONTROL);
    let shift = async_down(VK_SHIFT);
    let win = win_phys_down();
    (required & 1 != 0) == alt
        && (required & 2 != 0) == ctrl
        && (required & 4 != 0) == shift
        && (required & 8 != 0) == win
}

unsafe fn release_win_modifier_after_swallow() {
    keybd_event(VK_CONTROL.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
    keybd_event(VK_CONTROL.0 as u8, 0, KEYEVENTF_KEYUP, 0);
    keybd_event(VK_LWIN.0 as u8, 0, KEYEVENTF_KEYUP, 0);
}

fn fire(slot: usize) {
    if let Some(tx) = TX.get() {
        let _ = tx.send(slot as u8);
    }
}

unsafe extern "system" fn hook_proc(n_code: i32, w_param: WPARAM, l_param: LPARAM) -> LRESULT {
    if n_code >= 0 && CONNECTED.load(Ordering::Relaxed) {
        let info = l_param.0 as *const KBDLLHOOKSTRUCT;
        if !info.is_null() {
            let kb = &*info;
            let w = w_param.0 as u32;
            let is_down = w == 0x100 || w == 0x104;
            let is_up = w == 0x101 || w == 0x105;
            let vk = kb.vkCode;

            if is_down {
                // 含 Win 修饰的组合：匹配即吞键并通知主程序
                for slot in 0..SLOTS {
                    if !CFG_ENABLED[slot].load(Ordering::Relaxed) {
                        continue;
                    }
                    let mods = CFG_MODS[slot].load(Ordering::SeqCst);
                    if mods & 8 == 0 {
                        continue;
                    }
                    if CFG_VK[slot].load(Ordering::SeqCst) == vk && mods_match(mods) {
                        if !WIN_FIRED[slot].swap(true, Ordering::SeqCst) {
                            fire(slot);
                        }
                        return LRESULT(1);
                    }
                }
                // 反向顺序：先按基础键再按 Win。吞掉 Win down 并触发，避免开始菜单
                if vk == VK_LWIN.0 as u32 || vk == VK_RWIN.0 as u32 {
                    for slot in 0..SLOTS {
                        if !CFG_ENABLED[slot].load(Ordering::Relaxed) {
                            continue;
                        }
                        if CFG_MODS[slot].load(Ordering::SeqCst) != 8 {
                            continue;
                        }
                        let kvk = CFG_VK[slot].load(Ordering::SeqCst);
                        if kvk != 0 && kvk < 0x80 && phys_down(VIRTUAL_KEY(kvk as u16)) {
                            if !WIN_FIRED[slot].swap(true, Ordering::SeqCst) {
                                fire(slot);
                            }
                            return LRESULT(1);
                        }
                    }
                }
            }

            if is_up {
                // 基础键抬起：本轮已命中则吞掉（down 已被吞，up 也要拦）
                for slot in 0..SLOTS {
                    if WIN_FIRED[slot].load(Ordering::SeqCst)
                        && CFG_VK[slot].load(Ordering::SeqCst) == vk
                    {
                        return LRESULT(1);
                    }
                }
                // Win 抬起：吞掉防开始菜单，并补发控制键+Win up 释放修饰状态
                if vk == VK_LWIN.0 as u32 || vk == VK_RWIN.0 as u32 {
                    let mut any = false;
                    for slot in 0..SLOTS {
                        if WIN_FIRED[slot].swap(false, Ordering::SeqCst) {
                            any = true;
                        }
                    }
                    if any {
                        release_win_modifier_after_swallow();
                        return LRESULT(1);
                    }
                }
            }
        }
    }
    CallNextHookEx(None, n_code, w_param, l_param)
}

fn clear_cfg() {
    for slot in 0..SLOTS {
        CFG_ENABLED[slot].store(false, Ordering::SeqCst);
        CFG_MODS[slot].store(0, Ordering::SeqCst);
        CFG_VK[slot].store(0, Ordering::SeqCst);
        WIN_FIRED[slot].store(false, Ordering::SeqCst);
    }
}

fn apply_cfg(line: &str) {
    let mut it = line.split_whitespace();
    if it.next() != Some("SET") {
        return;
    }
    let idx: usize = match it.next().and_then(|s| s.parse::<usize>().ok()) {
        Some(i) if i < SLOTS => i,
        _ => return,
    };
    let en = it
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0)
        != 0;
    let mods = it.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let vk = it.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    CFG_MODS[idx].store(mods, Ordering::SeqCst);
    CFG_VK[idx].store(vk, Ordering::SeqCst);
    CFG_ENABLED[idx].store(en, Ordering::SeqCst);
    if !en {
        WIN_FIRED[idx].store(false, Ordering::SeqCst);
    }
}

/// 兜底：Win up 丢失时，两个键都物理松开后清掉组合锁，避免后续按键被永久吞掉
fn spawn_stale_cleaner() {
    std::thread::spawn(|| {
        loop {
            std::thread::sleep(Duration::from_millis(100));
            if !CONNECTED.load(Ordering::Relaxed) {
                continue;
            }
            let win_down = win_phys_down();
            for slot in 0..SLOTS {
                if !WIN_FIRED[slot].load(Ordering::Relaxed) {
                    continue;
                }
                let kvk = CFG_VK[slot].load(Ordering::Relaxed);
                let key_down = kvk > 0 && kvk < 0x80 && phys_down(VIRTUAL_KEY(kvk as u16));
                if !win_down && !key_down {
                    WIN_FIRED[slot].store(false, Ordering::SeqCst);
                }
            }
        }
    });
}

fn spawn_hook() {
    std::thread::spawn(|| unsafe {
        let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), None, 0) {
            Ok(h) => h,
            Err(e) => {
                log(&format!("[helper] WH_KEYBOARD_LL 安装失败: {e:?}"));
                return;
            }
        };
        let mut msg = MSG::default();
        loop {
            let r = GetMessageW(&mut msg, None, 0, 0);
            if r.0 == 0 || r.0 == -1 {
                break;
            }
            let _ = TranslateMessage(&msg);
            let _ = DispatchMessageW(&msg);
        }
        let _ = UnhookWindowsHookEx(hook);
    });
}

fn create_pipe() -> Option<File> {
    let name: Vec<u16> = PIPE_NAME.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let handle = CreateNamedPipeW(
            PCWSTR(name.as_ptr()),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            4096,
            4096,
            0,
            None,
        );
        if handle == INVALID_HANDLE_VALUE || handle.0.is_null() {
            return None;
        }
        if let Err(e) = ConnectNamedPipe(handle, None) {
            let _ = CloseHandle(handle);
            log(&format!("[helper] ConnectNamedPipe 失败: {e:?}"));
            return None;
        }
        Some(File::from_raw_handle(handle.0 as RawHandle))
    }
}

fn main() {
    // 单实例：计划任务 / 安装后拉起 / 手动启动可能重叠
    unsafe {
        let mname: Vec<u16> = "Global\\InfoCardHotkeyHelper"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        match CreateMutexW(None, false, PCWSTR(mname.as_ptr())) {
            Ok(_) => {
                if windows::Win32::Foundation::GetLastError() == ERROR_ALREADY_EXISTS {
                    return;
                }
            }
            Err(_) => return,
        }
    }

    let (tx, rx) = mpsc::channel::<u8>();
    let _ = TX.set(tx);
    spawn_hook();
    spawn_stale_cleaner();

    loop {
        let file = match create_pipe() {
            Some(f) => f,
            None => {
                std::thread::sleep(Duration::from_millis(300));
                continue;
            }
        };
        let mut writer = file;
        let reader_file = match writer.try_clone() {
            Ok(f) => f,
            Err(_) => {
                std::thread::sleep(Duration::from_millis(300));
                continue;
            }
        };
        let disconnected = Arc::new(AtomicBool::new(false));
        let disc = disconnected.clone();
        let reader = std::thread::spawn(move || {
            let r = BufReader::new(reader_file);
            for line in r.lines() {
                match line {
                    Ok(l) => apply_cfg(l.trim()),
                    Err(_) => break,
                }
            }
            disc.store(true, Ordering::SeqCst);
        });

        // 清掉上一轮可能残留的触发事件，再接入
        while rx.try_recv().is_ok() {}
        CONNECTED.store(true, Ordering::SeqCst);

        loop {
            if disconnected.load(Ordering::Relaxed) {
                break;
            }
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(slot) => {
                    let idx = slot as usize;
                    if idx >= SLOTS {
                        continue;
                    }
                    let line = format!("EVT {}\n", SLOT_NAMES[idx]);
                    if writer.write_all(line.as_bytes()).is_err() || writer.flush().is_err() {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }

        CONNECTED.store(false, Ordering::SeqCst);
        clear_cfg();
        drop(writer);
        let _ = reader.join();
        loop {
            match rx.recv_timeout(Duration::from_millis(200)) {
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    }
}
