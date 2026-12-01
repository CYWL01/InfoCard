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
///
/// 兼容 Win10 / Win11：两个版本都用 HKCU\Software\Microsoft\Clipboard\EnableClipboardHistory
/// （DWORD，缺失=默认可用）。差异在于 Win11 的系统设置页可能在我们运行期间被用户改动，
/// 或上次进程被强杀导致 settings 里残留 winv_prev、但注册表已被改回。这里统一按
/// 「当前是否真的处于接管状态」判断，而不是只看 settings 有没有记录。
pub fn apply(enable: bool) -> Result<(), String> {
    if enable {
        let current = read_value();
        let recorded_prev = crate::settings::load().winv_prev.clone();
        // 已处于接管态（注册表为 0）：保留原有 prev，不覆盖，避免丢失用户原始设置。
        if current == Some(0) && recorded_prev.is_some() {
            return Ok(());
        }
        // 残留记录但注册表已非 0（用户手动改回 / 上次强杀后系统重置）：
        // 不要把被改后的值当成"原值"存下来，否则原设置永久丢失。沿用旧 prev。
        let prev = recorded_prev.unwrap_or_else(|| {
            current.map(|v| v.to_string()).unwrap_or_else(|| "absent".into())
        });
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
