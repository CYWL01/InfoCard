use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::thread::sleep;
use std::time::Duration;
use windows::Win32::Foundation::*;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

/// 记录目标窗口(用户切换回其他应用时的前台窗口)。
/// 前台是本程序自己的窗口时忽略——否则会把 InfoCard 当成粘贴目标，
/// 导致「窗口开着时按 Alt+数字」粘回自己。
pub fn record_target_window(target: &AtomicIsize) {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == GetCurrentProcessId() {
            return;
        }
        target.store(hwnd.0 as isize, Ordering::SeqCst);
    }
}

/// 激活目标窗口并发送 Ctrl+V(Alt 中和,保留 legacy 行为)
pub fn activate_target(target_hwnd: isize) -> bool {
    if target_hwnd == 0 {
        return false;
    }
    let hwnd = HWND(target_hwnd as *mut c_void);
    unsafe {
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        let cur_tid = GetCurrentThreadId();
        let attached = AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = SetFocus(Some(hwnd));
        if attached {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        sleep(Duration::from_millis(40));
    }
    true
}

/// 模拟按键输入(单个按键,如 V)
fn send_key(vk: u16) {
    unsafe {
        let input_down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk as u16),
                    wScan: 0,
                    dwFlags: KEYEVENTF_EXTENDEDKEY,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let input_up = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk as u16),
                    wScan: 0,
                    dwFlags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        SendInput(&[input_down], size_of::<INPUT>() as i32);
        SendInput(&[input_up], size_of::<INPUT>() as i32);
    }
}

/// 按下 Ctrl+Shift+V 或 Alt 释放后 Ctrl+V 的中和逻辑
fn send_ctrl_v() {
    unsafe {
        let ctrl_down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(VK_CONTROL.0 as u16),
                    wScan: 0,
                    dwFlags: KEYBD_EVENT_FLAGS(0),
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let ctrl_up = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(VK_CONTROL.0 as u16),
                    wScan: 0,
                    dwFlags: KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        SendInput(&[ctrl_down], size_of::<INPUT>() as i32);
        sleep(Duration::from_millis(5));
        send_key('V' as u16);
        sleep(Duration::from_millis(5));
        SendInput(&[ctrl_up], size_of::<INPUT>() as i32);
    }
}

/// 主粘贴入口:发送 WM_PASTE 优先,失败回退 SendInput Ctrl+V
pub fn paste_into(target_hwnd: isize) -> bool {
    if !activate_target(target_hwnd) {
        return false;
    }
    unsafe {
        let hwnd = HWND(target_hwnd as *mut c_void);
        let themessage = WM_PASTE;
        let res = SendMessageW(hwnd, themessage, Some(WPARAM(0)), Some(LPARAM(0)));
        if res.0 != 0 {
            // WM_PASTE 已接受
            return true;
        }
    }
    send_ctrl_v();
    true
}

/// 以文本方式"粘贴路径/文件名"(纯 Ctrl+V,无特殊窗口处理)
#[allow(dead_code)]
pub fn paste_text_message(target_hwnd: isize) -> bool {
    paste_into(target_hwnd)
}