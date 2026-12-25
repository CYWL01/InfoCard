//! Inference runtime backend selection and hardware planning.
//!
//! Detects CUDA / Vulkan devices and CPU topology, then builds launch plans
//! ordered from fastest to safest:
//! - CUDA (all discrete CUDA GPUs, multi-GPU when available)
//! - Vulkan (all discrete Vulkan GPUs, multi-GPU when available)
//! - CPU only
//!
//! `--fit on` with `-ngl auto` lets llama.cpp place as many layers as possible
//! on GPU memory and keep the rest on CPU, which handles low-VRAM machines and
//! GPU + CPU hybrid inference automatically.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A usable compute device reported by `llama-server --list-devices`.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct DeviceInfo {
    /// Engine device id, e.g. `CUDA0` or `Vulkan1`.
    pub id: String,
    pub name: String,
    /// Lowercase backend: `cuda`, `vulkan`, etc.
    pub backend: String,
    /// Total reported VRAM in MiB.
    pub total_mb: u64,
    /// Free reported VRAM in MiB.
    pub free_mb: u64,
    /// True for discrete GPUs (integrated / virtual adapters are false).
    pub discrete: bool,
}

/// Engine summary shown in the settings window.
#[derive(Clone, serde::Serialize)]
pub struct EngineInfo {
    /// "cuda" | "vulkan" | "cpu"
    pub backend: String,
    /// GPU name(s) joined with " + ", or "CPU".
    pub device: String,
    /// Human-readable explanation of the selected strategy.
    pub reason: String,
    /// True when any GPU runtime (CUDA or Vulkan) is bundled.
    pub runtime_gpu: bool,
    pub runtime_cuda: bool,
    pub runtime_vulkan: bool,
    pub force_cpu: bool,
    pub devices: Vec<DeviceInfo>,
    /// True when the planner expects some layers to stay on CPU.
    pub hybrid: bool,
    /// True when more than one GPU is selected.
    pub multi_gpu: bool,
    pub cpu_threads: u32,
    pub model_mb: u64,
    pub vram_free_mb: u64,
    /// Total physical memory in MiB (0 when detection is unavailable).
    pub ram_total_mb: u64,
    /// Currently available physical memory in MiB (0 when unavailable).
    pub ram_avail_mb: u64,
}

/// One launch configuration for llama-server.
#[derive(Clone, Debug)]
pub struct LaunchPlan {
    pub backend: String,
    pub devices: Vec<DeviceInfo>,
    pub args: Vec<String>,
    /// Estimated GPU + CPU hybrid placement.
    pub hybrid: bool,
    /// Short label for logs.
    pub label: String,
}

static CACHE: OnceLock<Mutex<Option<(PathBuf, Vec<DeviceInfo>)>>> = OnceLock::new();

fn cache() -> &'static Mutex<Option<(PathBuf, Vec<DeviceInfo>)>> {
    CACHE.get_or_init(|| Mutex::new(None))
}

fn looks_virtual(name: &str) -> bool {
    let n = name.to_lowercase();
    // Software renderers / remote desktop / VM adapters are slower than CPU.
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
    // Integrated GPUs are deliberately excluded: measured slower than CPU.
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

fn parse_mem(tail: &str) -> (u64, u64) {
    let Some(start) = tail.find('(') else { return (0, 0) };
    let Some(end_rel) = tail[start + 1..].find(')') else { return (0, 0) };
    let inside = &tail[start + 1..start + 1 + end_rel];
    let mut total = 0u64;
    let mut free = 0u64;
    let mut free_found = false;
    for seg in inside.split(',') {
        let num = seg
            .split_whitespace()
            .find_map(|w| w.parse::<u64>().ok())
            .unwrap_or(0);
        let seg_lower = seg.to_lowercase();
        if seg_lower.contains("free") {
            free = num;
            free_found = true;
        } else if total == 0 {
            total = num;
        }
    }
    if total == 0 {
        total = free;
    }
    if !free_found {
        free = total;
    }
    (total, free)
}

fn backend_of(head: &str) -> Option<String> {
    let lower = head.trim().to_ascii_lowercase();
    if !lower.ends_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let prefix = lower.trim_end_matches(|c: char| c.is_ascii_digit()).to_string();
    if ["vulkan", "cuda", "rocm", "sycl", "metal"].contains(&prefix.as_str()) {
        Some(prefix)
    } else {
        None
    }
}

/// Parse `--list-devices` output:
/// `  Vulkan0: Intel(R) UHD Graphics 630 (12214 MiB, 11446 MiB free)`
/// `  CUDA0: NVIDIA GeForce RTX 4060 (8188 MiB, 7600 MiB free)`
fn parse_devices(text: &str) -> Vec<DeviceInfo> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let Some((head, rest)) = line.split_once(':') else { continue };
        let Some(backend) = backend_of(head) else { continue };
        // Use the last '(' so names like "Intel(R) UHD Graphics 630" keep their model name.
        let (name, tail) = match rest.rfind('(') {
            Some(p) => (rest[..p].trim().to_string(), &rest[p..]),
            None => (rest.trim().to_string(), ""),
        };
        let (total_mb, free_mb) = parse_mem(tail);
        let discrete = looks_discrete(&name);
        out.push(DeviceInfo {
            id: head.trim().to_string(),
            name,
            backend,
            total_mb,
            free_mb,
            discrete,
        });
    }
    out
}

/// Enumerate devices (cached per binary until `engine_redetect`).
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

fn has_dll(bin: &Path, name: &str) -> bool {
    bin.parent().map(|d| d.join(name).is_file()).unwrap_or(false)
}

fn has_vulkan_runtime(bin: &Path) -> bool {
    has_dll(bin, "ggml-vulkan.dll")
}

fn has_cuda_runtime(bin: &Path) -> bool {
    has_dll(bin, "ggml-cuda.dll")
        && has_dll(bin, "cudart64_12.dll")
        && has_dll(bin, "cublas64_12.dll")
        && has_dll(bin, "cublasLt64_12.dll")
}

#[cfg(windows)]
fn physical_cores() -> Option<u32> {
    use windows::Win32::System::SystemInformation::{
        GetLogicalProcessorInformation, RelationProcessorCore,
        SYSTEM_LOGICAL_PROCESSOR_INFORMATION,
    };
    unsafe {
        let mut len: u32 = 0;
        let _ = GetLogicalProcessorInformation(None, &mut len);
        if len == 0 {
            return None;
        }
        let size = std::mem::size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION>();
        let count = (len as usize).div_ceil(size);
        let mut buf: Vec<SYSTEM_LOGICAL_PROCESSOR_INFORMATION> = vec![Default::default(); count];
        GetLogicalProcessorInformation(Some(buf.as_mut_ptr()), &mut len).ok()?;
        let n = (len as usize) / size;
        Some(
            buf[..n]
                .iter()
                .filter(|p| p.Relationship == RelationProcessorCore)
                .count() as u32,
        )
    }
}

#[cfg(not(windows))]
fn physical_cores() -> Option<u32> {
    None
}

/// System physical memory (total, available) in MiB.
#[cfg(windows)]
fn memory_info() -> (u64, u64) {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut status = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        if GlobalMemoryStatusEx(&mut status).is_ok() {
            (
                status.ullTotalPhys / (1024 * 1024),
                status.ullAvailPhys / (1024 * 1024),
            )
        } else {
            (0, 0)
        }
    }
}

#[cfg(not(windows))]
fn memory_info() -> (u64, u64) {
    (0, 0)
}

/// Number of CPU threads passed to llama.cpp. Uses physical cores (SMT threads
/// usually slow llama.cpp down), with a safe fallback when detection fails.
pub fn cpu_threads() -> u32 {
    let logical = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4)
        .max(1);
    let physical = physical_cores().unwrap_or_else(|| {
        if logical > 4 {
            logical / 2
        } else {
            logical
        }
    });
    physical.clamp(1, 32)
}

fn ctx_margin_mb() -> u64 {
    768
}

fn estimate_hybrid(devices: &[DeviceInfo], model_bytes: u64, ctx: u32) -> bool {
    if model_bytes == 0 || devices.is_empty() {
        return false;
    }
    let usable_mb: u64 = devices
        .iter()
        .map(|d| d.free_mb.saturating_sub(384))
        .sum();
    let model_mb = model_bytes / (1024 * 1024);
    // Rough KV cache and compute buffer estimate, conservative on purpose.
    let kv_mb = 256 + (ctx as u64 / 16);
    model_mb + kv_mb + 256 > usable_mb
}

fn make_cpu_plan() -> LaunchPlan {
    LaunchPlan {
        backend: "cpu".into(),
        devices: Vec::new(),
        args: vec!["-ngl".into(), "0".into()],
        hybrid: false,
        label: "cpu".into(),
    }
}

fn make_gpu_plan(backend: &str, mut devices: Vec<DeviceInfo>, model_bytes: u64, ctx: u32) -> LaunchPlan {
    devices.sort_by(|a, b| b.free_mb.cmp(&a.free_mb));
    let ids = devices
        .iter()
        .map(|d| d.id.clone())
        .collect::<Vec<_>>()
        .join(",");
    let hybrid = estimate_hybrid(&devices, model_bytes, ctx);
    let margin = if devices.iter().any(|d| d.free_mb < 2500) {
        512
    } else {
        ctx_margin_mb()
    };
    let mut args = vec![
        "-dev".to_string(),
        ids,
        "-ngl".to_string(),
        "auto".to_string(),
        "--fit".to_string(),
        "on".to_string(),
        "--fit-target".to_string(),
        margin.to_string(),
        "--fit-ctx".to_string(),
        "4096".to_string(),
    ];
    if devices.len() > 1 {
        args.push("-sm".to_string());
        args.push("layer".to_string());
    }
    let label = if devices.len() > 1 {
        format!("{backend}-multi-gpu")
    } else if hybrid {
        format!("{backend}-hybrid")
    } else {
        backend.to_string()
    };
    LaunchPlan {
        backend: backend.into(),
        devices,
        args,
        hybrid,
        label,
    }
}

/// Build GPU plans from an already enumerated device list. Primary backend is
/// CUDA when CUDA devices exist, otherwise Vulkan. The other backend remains as
/// a fallback. Integrated / virtual adapters are ignored.
fn gpu_plans_from_devices(
    devices: &[DeviceInfo],
    runtime_cuda: bool,
    runtime_vulkan: bool,
    model_bytes: u64,
    ctx: u32,
) -> Vec<LaunchPlan> {
    let mut plans = Vec::new();
    let cuda: Vec<DeviceInfo> = devices
        .iter()
        .filter(|d| d.discrete && d.backend == "cuda")
        .cloned()
        .collect();
    let vulkan: Vec<DeviceInfo> = devices
        .iter()
        .filter(|d| d.discrete && d.backend == "vulkan")
        .cloned()
        .collect();
    if runtime_cuda && !cuda.is_empty() {
        let multi = cuda.len() > 1;
        let best = cuda
            .iter()
            .max_by_key(|d| d.free_mb)
            .cloned()
            .unwrap_or_else(|| cuda[0].clone());
        plans.push(make_gpu_plan("cuda", cuda, model_bytes, ctx));
        if multi {
            // Fallback to the single GPU with the most free VRAM when splitting
            // across GPUs fails (mixed models, driver issue on the second card).
            let mut single = make_gpu_plan("cuda", vec![best], model_bytes, ctx);
            single.label = "cuda-single-gpu".into();
            plans.push(single);
        }
    }
    if runtime_vulkan && !vulkan.is_empty() {
        let multi = vulkan.len() > 1;
        let best = vulkan
            .iter()
            .max_by_key(|d| d.free_mb)
            .cloned()
            .unwrap_or_else(|| vulkan[0].clone());
        plans.push(make_gpu_plan("vulkan", vulkan, model_bytes, ctx));
        if multi {
            let mut single = make_gpu_plan("vulkan", vec![best], model_bytes, ctx);
            single.label = "vulkan-single-gpu".into();
            plans.push(single);
        }
    }
    plans
}

/// Ordered launch candidates: best GPU plan(s), then CPU fallback.
pub fn plan_candidates(bin: &Path, force_cpu: bool, model_bytes: u64, ctx: u32) -> Vec<LaunchPlan> {
    if force_cpu {
        return vec![make_cpu_plan()];
    }
    let runtime_cuda = has_cuda_runtime(bin);
    let runtime_vulkan = has_vulkan_runtime(bin);
    let devices = if runtime_cuda || runtime_vulkan {
        list_devices(bin)
    } else {
        Vec::new()
    };
    let mut plans = gpu_plans_from_devices(&devices, runtime_cuda, runtime_vulkan, model_bytes, ctx);
    plans.push(make_cpu_plan());
    plans
}

/// Full explanation for the settings window.
pub fn info(bin: &Path, force_cpu: bool, model_bytes: u64, ctx: u32) -> EngineInfo {
    let runtime_cuda = has_cuda_runtime(bin);
    let runtime_vulkan = has_vulkan_runtime(bin);
    let runtime_gpu = runtime_cuda || runtime_vulkan;
    let devices = if runtime_gpu { list_devices(bin) } else { Vec::new() };
    let plans = plan_candidates(bin, force_cpu, model_bytes, ctx);
    let primary = plans.first().cloned().unwrap_or_else(make_cpu_plan);
    let threads = cpu_threads();
    let (ram_total_mb, ram_avail_mb) = memory_info();
    let model_mb = model_bytes / (1024 * 1024);
    let vram_free_mb = primary.devices.iter().map(|d| d.free_mb).sum();
    let multi_gpu = primary.devices.len() > 1;
    let hybrid = primary.backend != "cpu" && primary.hybrid;
    let device = if primary.backend == "cpu" {
        "CPU".to_string()
    } else {
        primary
            .devices
            .iter()
            .map(|d| d.name.clone())
            .collect::<Vec<_>>()
            .join(" + ")
    };
    let reason = if force_cpu {
        "已在设置里选择「只用 CPU」".to_string()
    } else if primary.backend == "cpu" {
        if !runtime_gpu {
            "当前运行时不带显卡后端（CUDA / Vulkan 均不可用），使用 CPU；功能不受影响".to_string()
        } else if devices.is_empty() {
            "没有检测到可用的独立显卡，使用 CPU；本地 CPU 推理仍可正常运行".to_string()
        } else {
            "只检测到集成显卡或虚拟显卡（自动避开以保持速度），使用 CPU".to_string()
        }
    } else {
        let backend_name = if primary.backend == "cuda" { "CUDA" } else { "Vulkan" };
        if multi_gpu {
            format!(
                "检测到 {} 块可用的 {} 独立显卡，已启用多卡加速",
                primary.devices.len(),
                backend_name
            )
        } else if hybrid {
            format!(
                "检测到 {}（显存不足以容纳完整模型），已启用 {} 混合加速：部分层在显卡，其余由 CPU 分担",
                device, backend_name
            )
        } else {
            format!("检测到 {}，已启用 {} 显卡加速", device, backend_name)
        }
    };
    EngineInfo {
        backend: primary.backend,
        device,
        reason,
        runtime_gpu,
        runtime_cuda,
        runtime_vulkan,
        force_cpu,
        devices,
        hybrid,
        multi_gpu,
        cpu_threads: threads,
        model_mb,
        vram_free_mb,
        ram_total_mb,
        ram_avail_mb,
    }
}

/// Settings-page runtime info for the currently selected text model.
#[tauri::command]
pub fn engine_info(app: tauri::AppHandle) -> Result<EngineInfo, String> {
    let bin = crate::text_ai::server_bin(&app)?;
    let force_cpu = crate::settings::load().engine_force_cpu;
    let model_bytes = crate::text_ai::current_model_path(&app)
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(info(&bin, force_cpu, model_bytes, crate::text_ai::CTX_TOKENS))
}

/// Force CPU-only mode (escape hatch for GPU driver issues).
#[tauri::command]
pub fn engine_set_force_cpu(force: bool) -> Result<(), String> {
    crate::settings::update(|s| s.engine_force_cpu = force)?;
    let _ = crate::text_ai::unload_engine();
    Ok(())
}

/// Clear cached device detection and unload the engine so it re-plans.
#[tauri::command]
pub fn engine_redetect() -> Result<(), String> {
    if let Ok(mut g) = cache().lock() {
        *g = None;
    }
    let _ = crate::text_ai::unload_engine();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_device_list() {
        let s = "Available devices:\n  Vulkan0: Intel(R) UHD Graphics 630 (12214 MiB, 11446 MiB free)\n  Vulkan1: NVIDIA GeForce GTX 1660 Ti (6180 MiB, 5411 MiB free)\n";
        let d = parse_devices(s);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].id, "Vulkan0");
        assert_eq!(d[0].backend, "vulkan");
        assert_eq!(d[0].total_mb, 12214);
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

    #[test]
    fn parses_cuda_and_prefers_cuda_over_duplicate_vulkan() {
        let s = "Available devices:\n  Vulkan0: NVIDIA GeForce RTX 4060 (8188 MiB, 7200 MiB free)\n  CUDA0: NVIDIA GeForce RTX 4060 (8188 MiB, 7200 MiB free)\n";
        let d = parse_devices(s);
        assert_eq!(d[1].backend, "cuda");
        let plans = gpu_plans_from_devices(&d, true, true, 1_500_000_000, 8192);
        assert_eq!(plans[0].backend, "cuda");
        assert_eq!(plans[0].devices.len(), 1);
        assert!(plans[0].args.contains(&"-dev".to_string()));
        assert!(plans[0].args.contains(&"CUDA0".to_string()));
        assert!(plans[0].args.contains(&"auto".to_string()));
        assert!(!plans[0].hybrid);
        // Vulkan is kept as fallback for CUDA driver failures.
        assert_eq!(plans[1].backend, "vulkan");
    }

    #[test]
    fn multi_gpu_plan_uses_all_discrete_devices() {
        let s = "  CUDA0: NVIDIA GeForce RTX 4060 (8188 MiB, 7600 MiB free)\n  CUDA1: NVIDIA GeForce RTX 3060 (12288 MiB, 11000 MiB free)\n";
        let d = parse_devices(s);
        let plans = gpu_plans_from_devices(&d, true, false, 4_700_000_000, 8192);
        // All-GPU plan first, then single-GPU fallback.
        assert_eq!(plans.len(), 2);
        assert_eq!(plans[0].devices.len(), 2);
        assert_eq!(plans[0].devices[0].id, "CUDA1");
        let dev_arg = plans[0].args.iter().position(|a| a == "-dev").unwrap();
        assert_eq!(plans[0].args[dev_arg + 1], "CUDA1,CUDA0");
        assert!(plans[0].args.contains(&"layer".to_string()));
        // Two GPUs with plenty of combined VRAM fit the whole model on GPU.
        assert!(!plans[0].hybrid);
        assert_eq!(plans[1].devices.len(), 1);
        assert_eq!(plans[1].devices[0].id, "CUDA1");
        assert_eq!(plans[1].label, "cuda-single-gpu");
    }

    #[cfg(windows)]
    #[test]
    fn detects_system_memory() {
        let (total, avail) = memory_info();
        assert!(total >= 1024, "expected at least 1 GiB physical RAM, got {total}");
        assert!(avail <= total);
    }

    #[test]
    fn low_vram_8b_uses_hybrid_but_2b_stays_full_gpu() {
        let s = "  CUDA0: NVIDIA GeForce GTX 1660 Ti (6144 MiB, 5400 MiB free)\n";
        let d = parse_devices(s);
        let plan2b = make_gpu_plan("cuda", d.clone(), 1_470_000_000, 8192);
        assert!(!plan2b.hybrid);
        let plan8b = make_gpu_plan("cuda", d, 4_730_000_000, 8192);
        assert!(plan8b.hybrid);
        let ng = plan8b.args.iter().position(|a| a == "-ngl").unwrap();
        assert_eq!(plan8b.args[ng + 1], "auto");
    }
}
