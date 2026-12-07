//! 推理后端适配：探测本机 GPU，决定这个小模型跑在显卡上还是 CPU 上。
//!
//! 为什么是 Vulkan 而不是 CUDA：
//! - CUDA 只认 NVIDIA，AMD / Intel 全部作废，还要额外背 700 MB 运行库；
//! - Vulkan 是跨厂商标准，N 卡 / A 卡 / 核显走同一套后端，随包只多 37 MB。
//!
//! 为什么不能「按显存挑设备」：
//! - 实测同一台机器、同一个模型、同一段 400 字：GTX 1660 Ti 80 tok/s，纯 CPU 10 tok/s，
//!   Intel UHD 630 核显只有 3.9 tok/s —— 核显比 CPU 还慢 2.6 倍，却虚报 12 GB 显存。
//!   所以只认「独显」，没有独显就直接走 CPU，宁可不用也不要用错。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 一个可用的计算设备（由 llama-server --list-devices 报出）
#[derive(Clone, serde::Serialize)]
pub struct DeviceInfo {
    /// 引擎内部设备 id，如 `Vulkan0`
    pub id: String,
    pub name: String,
    pub free_mb: u64,
    /// 是否为独立显卡（按名称判断，核显一律 false）
    pub discrete: bool,
}

/// 设置页「运行后端」一行所需的信息
#[derive(Clone, serde::Serialize)]
pub struct EngineInfo {
    /// "vulkan" | "cpu"
    pub backend: String,
    /// GPU 时是显卡名，CPU 时是线程数说明
    pub device: String,
    /// 为什么这么选（人话，设置页直接显示）
    pub reason: String,
    /// 运行时是否带 Vulkan 后端（缺 ggml-vulkan.dll 时为 false）
    pub runtime_gpu: bool,
    pub force_cpu: bool,
    pub devices: Vec<DeviceInfo>,
}

static CACHE: OnceLock<Mutex<Option<(PathBuf, Vec<DeviceInfo>)>>> = OnceLock::new();

fn cache() -> &'static Mutex<Option<(PathBuf, Vec<DeviceInfo>)>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

fn looks_virtual(name: &str) -> bool {
    let n = name.to_lowercase();
    // 软件渲染 / 远程桌面 / 虚拟机 / 显示驱动虚拟适配器：跑起来比 CPU 还慢，必须排除
    [
        "microsoft basic",
        "basic render",
        "llvmpipe",
        "swiftshader",
        "virtualbox",
        "vmware",
        "hyper-v",
        "oray",
        "parsec",
        "citrix",
        "spacedesk",
        "usb display",
        "idd",
    ]
    .iter()
    .any(|k| n.contains(k))
}

fn looks_discrete(name: &str) -> bool {
    let n = name.to_lowercase();
    if looks_virtual(&n) {
        return false;
    }
    // 核显：Intel UHD / HD / Iris（含 Arc 之外的集显）
    let integrated = ["intel(r) uhd", "intel(r) hd", "intel(r) iris", "uhd graphics", "iris"];
    if integrated.iter().any(|k| n.contains(k)) {
        return false;
    }
    [
        "nvidia",
        "geforce",
        "rtx",
        "gtx",
        "quadro",
        "radeon",
        "amd",
        "arc(tm)",
        "intel arc",
        "arc a",
        "arc b",
    ]
    .iter()
    .any(|k| n.contains(k))
}

/// 解析 `--list-devices` 的输出：
/// `  Vulkan0: Intel(R) UHD Graphics 630 (12214 MiB, 11446 MiB free)`
fn parse_devices(text: &str) -> Vec<DeviceInfo> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some((head, rest)) = line.split_once(':') else { continue };
        if !head.to_lowercase().starts_with("vulkan") && !head.to_lowercase().starts_with("cuda") {
            continue;
        }
        // 名称 = 第一个 " (" 之前；括号里是显存信息
        let (name, tail) = match rest.find('(') {
            Some(p) => (rest[..p].trim().to_string(), &rest[p..]),
            None => (rest.trim().to_string(), ""),
        };
        let free_mb = tail
            .split(',')
            .last()
            .and_then(|s| s.trim().split(' ').next())
            .and_then(|s| s.trim_matches(|c: char| !c.is_ascii_digit()).parse::<u64>().ok())
            .unwrap_or(0);
        let discrete = looks_discrete(&name);
        out.push(DeviceInfo {
            id: head.trim().to_string(),
            name,
            free_mb,
            discrete,
        });
    }
    out
}

/// 枚举本机设备（同一进程内只跑一次；换显卡/驱动后重启应用即可刷新）
pub fn list_devices(bin: &Path) -> Vec<DeviceInfo> {
    if let Ok(g) = cache().lock() {
        if let Some((p, d)) = g.as_ref() {
            if p == bin {
                return d.clone();
            }
        }
    }
    let mut cmd = Command::new(bin);
    cmd.arg("--list-devices");
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let devices = match cmd.output() {
        Ok(o) => {
            let s = String::from_utf8_lossy(&o.stdout).into_owned()
                + &String::from_utf8_lossy(&o.stderr);
            parse_devices(&s)
        }
        Err(_) => Vec::new(),
    };
    if let Ok(mut g) = cache().lock() {
        *g = Some((bin.to_path_buf(), devices.clone()));
    }
    devices
}

fn has_vulkan_runtime(bin: &Path) -> bool {
    bin.parent()
        .map(|d| d.join("ggml-vulkan.dll").is_file())
        .unwrap_or(false)
}

/// 生成 llama-server 的加速参数：`["-ngl","99","-dev","Vulkan1"]` 或 `["-ngl","0"]`
pub fn launch_args(bin: &Path, force_cpu: bool) -> Vec<String> {
    let cpu = vec!["-ngl".to_string(), "0".to_string()];
    if force_cpu || !has_vulkan_runtime(bin) {
        return cpu;
    }
    let devices = list_devices(bin);
    let mut best: Option<&DeviceInfo> = None;
    for d in devices.iter().filter(|d| d.discrete) {
        if best.map(|b| d.free_mb > b.free_mb).unwrap_or(true) {
            best = Some(d);
        }
    }
    match best {
        Some(d) => vec![
            "-ngl".to_string(),
            "99".to_string(),
            "-dev".to_string(),
            d.id.clone(),
        ],
        None => cpu,
    }
}

/// 给设置页用的完整说明
pub fn info(bin: &Path, force_cpu: bool) -> EngineInfo {
    let runtime_gpu = has_vulkan_runtime(bin);
    let devices = if runtime_gpu { list_devices(bin) } else { Vec::new() };
    let best = devices
        .iter()
        .filter(|d| d.discrete)
        .max_by_key(|d| d.free_mb)
        .cloned();

    if force_cpu {
        return EngineInfo {
            backend: "cpu".into(),
            device: "CPU".into(),
            reason: "已在设置里选择「只用 CPU」".into(),
            runtime_gpu,
            force_cpu,
            devices,
        };
    }
    if !runtime_gpu {
        return EngineInfo {
            backend: "cpu".into(),
            device: "CPU".into(),
            reason: "当前运行时不带显卡后端，使用 CPU（功能不受影响，速度较慢）".into(),
            runtime_gpu,
            force_cpu,
            devices,
        };
    }
    match best {
        Some(d) => EngineInfo {
            backend: "vulkan".into(),
            device: d.name.clone(),
            reason: "检测到独立显卡，已用显卡加速".into(),
            runtime_gpu,
            force_cpu,
            devices,
        },
        None if devices.is_empty() => EngineInfo {
            backend: "cpu".into(),
            device: "CPU".into(),
            reason: "没有检测到可用的显卡设备，使用 CPU".into(),
            runtime_gpu,
            force_cpu,
            devices,
        },
        None => EngineInfo {
            backend: "cpu".into(),
            device: "CPU".into(),
            reason: "只检测到集成显卡（实测比 CPU 更慢），已自动使用 CPU".into(),
            runtime_gpu,
            force_cpu,
            devices,
        },
    }
}

/// 设置页「运行后端」：现在到底是用显卡还是 CPU，为什么这么选。
#[tauri::command]
pub fn engine_info(app: tauri::AppHandle) -> Result<EngineInfo, String> {
    let bin = crate::text_ai::server_bin(&app)?;
    let force_cpu = crate::settings::load().engine_force_cpu;
    Ok(info(&bin, force_cpu))
}

/// 强制只用 CPU（排查显卡兼容问题时的逃生口），改完会卸载引擎。
#[tauri::command]
pub fn engine_set_force_cpu(force: bool) -> Result<(), String> {
    crate::settings::update(|s| s.engine_force_cpu = force)?;
    let _ = crate::text_ai::unload_engine();
    Ok(())
}

/// 重新检测（换了显卡 / 更新了驱动后不必重启应用）
#[tauri::command]
pub fn engine_redetect() -> Result<(), String> {
    if let Ok(mut g) = cache().lock() {
        *g = None;
    }
    let _ = crate::text_ai::unload_engine();
    Ok(())
}

#[cfg(test)]
mod tests {    use super::*;

    #[test]
    fn parses_device_list() {
        let s = "Available devices:\n  Vulkan0: Intel(R) UHD Graphics 630 (12214 MiB, 11446 MiB free)\n  Vulkan1: NVIDIA GeForce GTX 1660 Ti (6180 MiB, 5411 MiB free)\n";
        let d = parse_devices(s);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].id, "Vulkan0");
        assert!(!d[0].discrete);
        assert_eq!(d[0].free_mb, 11446);
        assert!(d[1].discrete);
        assert_eq!(d[1].free_mb, 5411);
    }

    #[test]
    fn filters_virtual_adapters() {
        let s = "  Vulkan0: OrayIddDriver Device (4096 MiB, 4096 MiB free)\n";
        let d = parse_devices(s);
        assert!(!d[0].discrete);
    }
}
