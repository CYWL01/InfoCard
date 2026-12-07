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
        if GetForegroundWindow() == hwnd {
            return true;
        }
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        let cur_tid = GetCurrentThreadId();
        let attached = AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = BringWindowToTop(hwnd);
        let _ = SetFocus(Some(hwnd));
        if attached {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        sleep(Duration::from_millis(40));
        GetForegroundWindow() == hwnd
    }
}

/// 目标窗口当前焦点的子控件（编辑框等）。
/// WM_PASTE 只有编辑类子控件才认，发给顶层窗口一律返回 0。
fn focused_control(target_hwnd: isize) -> Option<HWND> {
    unsafe {
        let hwnd = HWND(target_hwnd as *mut c_void);
        let tid = GetWindowThreadProcessId(hwnd, None);
        if tid == 0 {
            return None;
        }
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(tid, &mut info).is_err() {
            return None;
        }
        if info.hwndFocus.is_invalid() || info.hwndFocus == hwnd {
            return None;
        }
        Some(info.hwndFocus)
    }
}

/// 注入前把物理按住的 Alt 逻辑抬起。
/// RegisterHotKey 在 Alt 按下瞬间触发，此时直接注入 Ctrl+V 会被目标窗口看成 Ctrl+Alt+V。
/// 用户如果确实还按着，松手时系统会再补一次 keyup，重复无害。
fn release_alt() {
    unsafe {
        for vk in [VK_LMENU, VK_RMENU] {
            let up = INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: vk,
                        wScan: 0,
                        dwFlags: KEYEVENTF_KEYUP,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            SendInput(&[up], size_of::<INPUT>() as i32);
        }
        sleep(Duration::from_millis(15));
    }
}

/// 物理 Alt 当前是否按着。
/// ⚠️ 必须在发送任何合成按键**之前**采样：SendInput 会同步改写 GetKeyState/GetAsyncKeyState，
/// 先发 Alt up 再查就永远是「没按」，连续粘贴也就恢复不了 Alt。
fn alt_physically_down() -> bool {
    unsafe {
        let sync = GetKeyState(VK_MENU.0 as i32);
        let asyn = GetAsyncKeyState(VK_MENU.0 as i32);
        (sync & 0x8000u16 as i16) != 0 || (asyn & 0x8000u16 as i16) != 0
    }
}

/// 把 Alt 逻辑按下（用户物理还按着时用来恢复状态）。
/// 恢复后 RegisterHotKey 才能继续把后续 `Alt+数字` 匹配成热键——
/// 否则第二次按 2 会被系统当成「只有 2」，连续粘贴直接失效。
fn press_alt() {
    unsafe {
        let down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VK_LMENU,
                    wScan: 0,
                    dwFlags: KEYBD_EVENT_FLAGS(0),
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        SendInput(&[down], size_of::<INPUT>() as i32);
        sleep(Duration::from_millis(8));
    }
}

/// 模拟按键输入(单个按键,如 V)
/// 字母键不是扩展键，不能带 KEYEVENTF_EXTENDEDKEY，否则部分程序当成未知键丢弃。
fn send_key(vk: u16) {
    unsafe {
        let input_down = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk as u16),
                    wScan: 0,
                    dwFlags: KEYBD_EVENT_FLAGS(0),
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
                    dwFlags: KEYEVENTF_KEYUP,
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
        sleep(Duration::from_millis(12));
        send_key('V' as u16);
        sleep(Duration::from_millis(12));
        SendInput(&[ctrl_up], size_of::<INPUT>() as i32);
        sleep(Duration::from_millis(10));
    }
}

/// 主粘贴入口：优先给目标窗口的焦点子控件发 WM_PASTE，失败再注入 Ctrl+V。
/// 返回是否真的送达——以前无条件 true，导致日志里的 ok 全是假的。
pub fn paste_into(target_hwnd: isize) -> bool {
    if target_hwnd == 0 {
        return false;
    }
    let activated = activate_target(target_hwnd);
    if !activated {
        crate::log::log(&format!("[paste] 目标窗口置前失败 target={target_hwnd}，继续尝试粘贴"));
    }
    unsafe {
        if let Some(focus) = focused_control(target_hwnd) {
            let res = SendMessageW(focus, WM_PASTE, Some(WPARAM(0)), Some(LPARAM(0)));
            if res.0 != 0 {
                crate::log::log(&format!(
                    "[paste] WM_PASTE 成功 target={target_hwnd} focus={:?}",
                    focus.0
                ));
                return true;
            }
        }
    }
    // 回退：先中和 Alt，再注入 Ctrl+V，最后把用户还按着的 Alt 恢复回去
    let alt_held = alt_physically_down();
    release_alt();
    send_ctrl_v();
    if alt_held {
        press_alt();
    }
    let ok = unsafe { GetForegroundWindow() == HWND(target_hwnd as *mut c_void) };
    crate::log::log(&format!(
        "[paste] Ctrl+V 已注入 target={target_hwnd} fg_ok={ok} activated={activated} alt_restored={alt_held}"
    ));
    ok
}

/// 以文本方式"粘贴路径/文件名"(纯 Ctrl+V,无特殊窗口处理)
#[allow(dead_code)]
pub fn paste_text_message(target_hwnd: isize) -> bool {
    paste_into(target_hwnd)
}