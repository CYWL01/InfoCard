//! 开机自启：HKCU\Software\Microsoft\Windows\CurrentVersion\Run
//!
//! 真实状态以注册表为准（用户可能在任务管理器/注册表手动改），settings 只做展示镜像。

use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegGetValueW, RegSetValueExW, HKEY,
    HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_OPTION_NON_VOLATILE, RRF_RT_REG_SZ,
    REG_SZ,
};

const RUN_KEY: windows::core::PCWSTR =
    windows::core::w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const VALUE_NAME: windows::core::PCWSTR = windows::core::w!("InfoCard");

/// 是否已设置开机自启
pub fn is_enabled() -> bool {
    unsafe {
        let mut buf = [0u16; 512];
        let mut size = (buf.len() * 2) as u32;
        let err = RegGetValueW(
            HKEY_CURRENT_USER,
            RUN_KEY,
            VALUE_NAME,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            Some(&mut size),
        );
        err.0 == 0
    }
}

/// 启用/禁用开机自启；启用值为 `"<exe路径>" --autostart`（静默到托盘）
pub fn set(enable: bool) -> Result<(), String> {
    if !enable {
        return unsafe {
            let mut hkey = HKEY::default();
            let err = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                RUN_KEY,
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
            let code = RegDeleteValueW(hkey, VALUE_NAME).0;
            let _ = RegCloseKey(hkey);
            // 2 = 值不存在，视为成功
            if code != 0 && code != 2 {
                return Err(format!("删除注册表值失败: {code}"));
            }
            Ok(())
        };
    }

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let cmdline = format!("\"{}\" --autostart", exe.display());
    let wide: Vec<u16> = cmdline.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut hkey = HKEY::default();
        let err = RegCreateKeyExW(
            HKEY_CURRENT_USER,
            RUN_KEY,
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
        let code = RegSetValueExW(
            hkey,
            VALUE_NAME,
            Some(0),
            REG_SZ,
            Some(std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2)),
        )
        .0;
        let _ = RegCloseKey(hkey);
        if code != 0 {
            return Err(format!("写入注册表失败: {code}"));
        }
        Ok(())
    }
}

/// 启动参数里是否带 `--autostart`（开机自启拉起 → 静默驻留托盘）
pub fn started_by_autostart() -> bool {
    std::env::args().any(|a| a == "--autostart")
}
