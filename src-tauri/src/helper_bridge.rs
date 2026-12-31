//! 与提权热键助手（infocard-hotkey.exe）的命名管道桥接。
//!
//! 助手由安装器创建的计划任务以最高权限随登录启动，负责捕获含 Win 修饰的快捷键
//! （Win+V / Win+W 等在管理员窗口前台时也能生效）。本模块作为客户端连接助手：
//!   - 把当前快捷键配置（enabled/mods/vk）持续同步给助手；
//!   - 接收助手发来的触发事件，转成主程序现有触发标志；
//!   - 连上后通知热键模块跳过本进程钩子里的 Win 组合（避免双触发），断开则回退。
//! 助手未安装 / 未运行时静默重试，主程序原有热键逻辑不受影响。

use std::io::{BufRead, BufReader, Write};
use std::time::Duration;

const PIPE_NAME: &str = r"\\.\pipe\infocard-hotkey";

pub fn spawn() {
    std::thread::spawn(|| {
        loop {
            match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(PIPE_NAME)
            {
                Ok(file) => {
                    run_session(file);
                    crate::hotkey::set_external_active(false);
                    crate::log::log("[hotkey] 提权助手连接已断开，回退主程序钩子");
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_secs(2));
                }
            }
        }
    });
}

fn run_session(mut writer: std::fs::File) {
    let reader_file = match writer.try_clone() {
        Ok(f) => f,
        Err(_) => return,
    };
    let reader = std::thread::spawn(move || {
        let r = BufReader::new(reader_file);
        for line in r.lines() {
            let Ok(line) = line else { break };
            let line = line.trim();
            let Some(rest) = line.strip_prefix("EVT ") else {
                continue;
            };
            let slot = match rest {
                "shot" => crate::hotkey::EXT_SLOT_SHOT,
                "show" => crate::hotkey::EXT_SLOT_SHOW,
                "stash" => crate::hotkey::EXT_SLOT_STASH,
                "card0" => crate::hotkey::EXT_SLOT_CARD0,
                "card1" => crate::hotkey::EXT_SLOT_CARD1,
                "pin" => crate::hotkey::EXT_SLOT_PIN,
                _ => continue,
            };
            crate::hotkey::trigger_external_slot(slot);
        }
    });

    let mut last: Option<[(bool, u32, u32); 6]> = None;
    loop {
        let snap = crate::hotkey::snapshot();
        if last.as_ref() != Some(&snap) {
            let mut buf = String::new();
            for (i, (en, mods, vk)) in snap.iter().enumerate() {
                buf.push_str(&format!(
                    "SET {i} {} {} {}\n",
                    if *en { 1 } else { 0 },
                    mods,
                    vk
                ));
            }
            if writer.write_all(buf.as_bytes()).is_err() || writer.flush().is_err() {
                break;
            }
            if last.is_none() {
                crate::hotkey::set_external_active(true);
                crate::log::log("[hotkey] 已连接提权助手，含 Win 的组合热键由助手接管");
            }
            last = Some(snap);
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    drop(writer);
    let _ = reader.join();
}
