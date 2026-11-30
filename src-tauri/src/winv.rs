//! 接管系统 Win+V：运行期间禁用系统剪贴板历史（HKCU），退出时恢复原值
//!
//! 注册表：HKCU\Software\Microsoft\Clipboard\EnableClipboardHistory (DWORD)
//! 不存在该值 = 系统默认（Win+V 可用）；0 = 禁用；1 = 启用

use windows::core::w;
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_DWORD, REG_OPTION_NON_VOLATILE,
    RRF_RT_REG_DWORD,
};

fn read_value() -> Option<u32> {
    unsafe {
        let mut data = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let err = RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Clipboard"),
            w!("EnableClipboardHistory"),
            RRF_RT_REG_DWORD,
            None,
            Some(&mut data as *mut u32 as *mut core::ffi::c_void),
            Some(&mut size),
        );
        if err.0 == 0 {
            Some(data)
        } else {
            None
        }
    }
}

/// 写入 DWORD 值；None = 删除该值
fn write_value(val: Option<u32>) -> Result<(), String> {
    unsafe {
        let mut hkey = HKEY::default();
        let err = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Clipboard"),
            Some(0),
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_READ | KEY_WRITE,
            None,
            &mut hkey,
            None,
        );
        if err.0 != 0 {
            return Err(format!("打开注册表键失败: {}", err.0));
        }
        let code = match val {
            Some(v) => {
                let bytes = v.to_le_bytes();
                RegSetValueExW(hkey, w!("EnableClipboardHistory"), Some(0), REG_DWORD, Some(&bytes)).0
            }
            None => RegDeleteValueW(hkey, w!("EnableClipboardHistory")).0,
        };
        let _ = RegCloseKey(hkey);
        // 2 = ERROR_FILE_NOT_FOUND（删除不存在的值）
        if code != 0 && !(val.is_none() && code == 2) {
            return Err(format!("写入注册表失败: {}", code));
        }
        Ok(())
    }
}

/// 开启/关闭接管。
/// 开启：保存原值到 settings 并禁用系统剪贴板历史；关闭：按 settings 恢复原值并清除。
pub fn apply(enable: bool) -> Result<(), String> {
    if enable {
        if crate::settings::load().winv_prev.is_some() {
            // 已接管过，确保值仍为 0（用户可能在系统设置里改回去了）
            return write_value(Some(0));
        }
        let prev = read_value()
            .map(|v| v.to_string())
            .unwrap_or_else(|| "absent".into());
        write_value(Some(0))?;
        crate::settings::update(|s| s.winv_prev = Some(prev))?;
        Ok(())
    } else {
        if let Some(prev) = crate::settings::load().winv_prev {
            restore_prev(&prev)?;
            crate::settings::update(|s| s.winv_prev = None)?;
        }
        Ok(())
    }
}

/// 退出时恢复（幂等：没有接管记录则什么都不做）
pub fn restore_on_exit() {
    if let Some(prev) = crate::settings::load().winv_prev {
        if let Err(e) = restore_prev(&prev) {
            eprintln!("[winv] 恢复失败: {e}");
        }
        let _ = crate::settings::update(|s| s.winv_prev = None);
    }
}

fn restore_prev(prev: &str) -> Result<(), String> {
    if prev == "absent" {
        write_value(None)
    } else {
        match prev.parse::<u32>() {
            Ok(v) => write_value(Some(v)),
            Err(_) => write_value(None),
        }
    }
}
