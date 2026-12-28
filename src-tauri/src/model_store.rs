//! 模型仓库：可选模型的清单、下载、切换、删除。
//!
//! 下载走「魔搭（ModelScope）国内镜像 + curl 断点续传」：
//! - 不用引入新的 HTTP/TLS 依赖，Windows 10 起自带 curl.exe；
//! - `-C -` 支持断点续传，几十兆的断线不用从头再来；
//! - 进度靠轮询落地文件大小，不解析 curl 的终端输出，跨语言环境稳定。
//!
//! 下载完成后立刻可以切换（会卸载引擎，下次翻译自动用新模型），不必重启应用。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::Emitter;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Static download source definition. URL never leaves the backend: the
/// frontend only sends a source id from the catalog.
pub struct SourceDef {
    pub id: &'static str,
    pub label: &'static str,
    /// Domain shown in the UI
    pub mirror: &'static str,
    pub note: &'static str,
}

#[derive(Clone, serde::Serialize)]
pub struct SourceEntry {
    pub id: String,
    pub label: String,
    pub mirror: String,
    pub note: String,
}

const MODELSCOPE: SourceDef = SourceDef {
    id: "modelscope",
    label: "魔搭 ModelScope",
    mirror: "modelscope.cn",
    note: "国内镜像，国内网络通常可直接下载",
};

const HUGGINGFACE: SourceDef = SourceDef {
    id: "huggingface",
    label: "HuggingFace",
    mirror: "huggingface.co",
    note: "官方源；海外网络或已配置代理时更快，直连受限请自备代理或加速环境，或改用魔搭镜像",
};

const HF_MIRROR: SourceDef = SourceDef {
    id: "hf-mirror",
    label: "hf-mirror 国内镜像",
    mirror: "hf-mirror.com",
    note: "HuggingFace 国内高速镜像，国内网络通常可直接下载；偶发限流时切换其他来源重试",
};

/// 官方 GitHub Release 包（vlm.zip / 自定义加速）
const GITHUB_RELEASE: SourceDef = SourceDef {
    id: "github",
    label: "GitHub Release 官方",
    mirror: "github.com",
    note: "官方发布包；国内网络可能较慢或需要自备加速环境，可切换下面的国内加速源",
};
const GHFAST: SourceDef = SourceDef {
    id: "ghfast",
    label: "ghfast.top 国内加速",
    mirror: "ghfast.top",
    note: "GitHub 文件加速镜像（前缀方式，下载的是同一份官方资产）",
};
const GH_PROXY: SourceDef = SourceDef {
    id: "gh-proxy",
    label: "gh-proxy.com 国内加速",
    mirror: "gh-proxy.com",
    note: "GitHub 文件加速镜像（前缀方式，下载的是同一份官方资产）",
};
const GHPROXY_NET: SourceDef = SourceDef {
    id: "ghproxy-net",
    label: "ghproxy.net 国内加速",
    mirror: "ghproxy.net",
    note: "GitHub 文件加速镜像（前缀方式，下载的是同一份官方资产）",
};

/// OCR 社区新版：固定到 2026-12-28 验证过的 revision，上游 main 再变动不影响本版下载。
pub(crate) const OCR_COMMUNITY_REV: &str = "56526c91071fc46988e9083bd6aa4c673e5b473d";
pub(crate) const OCR_DEFAULT_TOTAL: u64 = 1_541_963_433;
pub(crate) const OCR_DEFAULT_SHA256: &str =
    "FA392E7CA5843F81C9F546646488ACDA26A87DF0B098C9F80B3D7AB3F9D89283";
pub(crate) const OCR_COMMUNITY_MODEL_BYTES: u64 = 547_314_592;
pub(crate) const OCR_COMMUNITY_MMPROJ_BYTES: u64 = 207_346_624;
pub(crate) const OCR_COMMUNITY_MODEL_SHA256: &str =
    "16BCFBC24AE5E4D7D095DA8B0DABE384A43C1F60A4904510F7A23EE9264E0534";
pub(crate) const OCR_COMMUNITY_MMPROJ_SHA256: &str =
    "634D6BC95781EBF4A3F06570A59859FA5082D488DB540FD474BC6B4061AEC90E";

/// 一个可选模型
pub struct ModelDef {
    pub id: &'static str,
    pub name: &'static str,
    pub params: &'static str,
    pub quant: &'static str,
    pub file: &'static str,
    /// 精确字节数（用于校验下载完整性、估算硬件适配与磁盘空间）
    pub bytes: u64,
    /// 可用下载来源（内置模型为空）；下载按来源 id 取静态地址
    pub sources: &'static [SourceDef],
    /// 档位：轻量 / 均衡 / 高质量 / 旗舰
    pub tier: &'static str,
    /// 模型项目主页（ModelScope 模型页，国内网络通常可直接打开）
    pub homepage: &'static str,
    /// HuggingFace 模型页（部分网络环境可能需要代理）
    pub hf_url: &'static str,
    /// 推荐硬件与运行方式提示（具体是否适合以当前用户硬件检测结果为准）
    pub hardware: &'static str,
    /// 人话定位：给谁用、快还是准
    pub note: &'static str,
}

/// Fetch URL for a model source. Kept in code so the frontend cannot pass
/// arbitrary URLs to the downloader.
fn source_url(model_id: &str, source_id: &str) -> String {
    match (model_id, source_id) {
        ("builtin-2b", "modelscope") => "https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF/resolve/master/MiniCPM5-2B-Q4_K_M.gguf".to_string(),
        ("builtin-2b", "huggingface") => "https://huggingface.co/OpenBMB/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf".to_string(),
        ("builtin-2b", "hf-mirror") => "https://hf-mirror.com/OpenBMB/MiniCPM5-2B-GGUF/resolve/main/MiniCPM5-2B-Q4_K_M.gguf".to_string(),
        ("minicpm5-1b", "modelscope") => "https://modelscope.cn/models/OpenBMB/MiniCPM5-1B-GGUF/resolve/master/MiniCPM5-1B-Q4_K_M.gguf".to_string(),
        ("minicpm5-1b", "huggingface") => "https://huggingface.co/OpenBMB/MiniCPM5-1B-GGUF/resolve/main/MiniCPM5-1B-Q4_K_M.gguf".to_string(),
        ("minicpm5-1b", "hf-mirror") => "https://hf-mirror.com/OpenBMB/MiniCPM5-1B-GGUF/resolve/main/MiniCPM5-1B-Q4_K_M.gguf".to_string(),
        ("qwen3-4b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-4B-GGUF/resolve/master/Qwen3-4B-Q4_K_M.gguf".to_string(),
        ("qwen3-4b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf".to_string(),
        ("qwen3-4b", "hf-mirror") => "https://hf-mirror.com/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf".to_string(),
        ("qwen3-8b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF/resolve/master/Qwen3-8B-Q4_K_M.gguf".to_string(),
        ("qwen3-8b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf".to_string(),
        ("qwen3-8b", "hf-mirror") => "https://hf-mirror.com/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf".to_string(),
        ("qwen3-14b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-14B-GGUF/resolve/master/Qwen3-14B-Q4_K_M.gguf".to_string(),
        ("qwen3-14b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-14B-GGUF/resolve/main/Qwen3-14B-Q4_K_M.gguf".to_string(),
        ("qwen3-14b", "hf-mirror") => "https://hf-mirror.com/Qwen/Qwen3-14B-GGUF/resolve/main/Qwen3-14B-Q4_K_M.gguf".to_string(),
        ("qwen3-30b-a3b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-30B-A3B-GGUF/resolve/master/Qwen3-30B-A3B-Q4_K_M.gguf".to_string(),
        ("qwen3-30b-a3b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf".to_string(),
        ("qwen3-30b-a3b", "hf-mirror") => "https://hf-mirror.com/Qwen/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf".to_string(),
        _ => String::new(),
    }
}

/// 清单：内置 2B（随包，不下载）+ 轻量 / 均衡 / 高质量 / 旗舰可下载档位。
/// 旗舰档只列出、不内置、不限制下载，是否使用由用户根据本机硬件自行决定。
pub const CATALOG: &[ModelDef] = &[
    ModelDef {
        id: "builtin-2b",
        name: "MiniCPM5-2B",
        params: "2B",
        quant: "Q4_K_M",
        file: "MiniCPM5-2B-Q4_K_M.gguf",
        bytes: 1_561_318_368,
        // 完整版随包内置；轻量版 / 极简版没有内置，可在模型中心按需下载（魔搭 / HuggingFace / hf-mirror）。
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "轻量",
        homepage: "https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF",
        hf_url: "https://huggingface.co/OpenBMB/MiniCPM5-2B-GGUF",
        hardware: "完整版随包内置；轻量版 / 极简版可下载 · 显存 4 GB 左右可整卡运行，纯 CPU 也可运行（较慢）",
        note: "默认 2B：完整版随包内置，轻量版 / 极简版可在此下载；速度最快，短句够用，长文与复杂句容易出错",
    },
    ModelDef {
        id: "minicpm5-1b",
        name: "MiniCPM5-1B",
        params: "1B",
        quant: "Q4_K_M",
        file: "MiniCPM5-1B-Q4_K_M.gguf",
        bytes: 688_065_920,
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "轻量",
        homepage: "https://modelscope.cn/models/OpenBMB/MiniCPM5-1B-GGUF",
        hf_url: "https://huggingface.co/OpenBMB/MiniCPM5-1B-GGUF",
        hardware: "体积最小 · 显存 2–3 GB 可整卡运行，纯 CPU 负担也较轻",
        note: "最轻量的下载档，适合老机器或只做短句翻译；质量低于 4B / 8B",
    },
    ModelDef {
        id: "qwen3-4b",
        name: "Qwen3-4B",
        params: "4B",
        quant: "Q4_K_M",
        file: "Qwen3-4B-Q4_K_M.gguf",
        bytes: 2_497_280_256,
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "均衡",
        homepage: "https://modelscope.cn/models/Qwen/Qwen3-4B-GGUF",
        hf_url: "https://huggingface.co/Qwen/Qwen3-4B-GGUF",
        hardware: "推荐大多数机器 · 显存 6 GB 以上可整卡运行，4 GB 级可 GPU + CPU 混合",
        note: "质量与速度均衡，推荐大多数机器；显存 4 GB 以上体验更好",
    },
    ModelDef {
        id: "qwen3-8b",
        name: "Qwen3-8B",
        params: "8B",
        quant: "Q4_K_M",
        file: "Qwen3-8B-Q4_K_M.gguf",
        bytes: 5_027_783_488,
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "高质量",
        homepage: "https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF",
        hf_url: "https://huggingface.co/Qwen/Qwen3-8B-GGUF",
        hardware: "显存 8 GB 以上可整卡运行；6 GB 级显存建议 16 GB 内存走 GPU + CPU 混合",
        note: "质量更好，适合长文与正式文本；显存 6 GB 以上更稳",
    },
    ModelDef {
        id: "qwen3-14b",
        name: "Qwen3-14B",
        params: "14B",
        quant: "Q4_K_M",
        file: "Qwen3-14B-Q4_K_M.gguf",
        bytes: 9_001_752_960,
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "旗舰",
        homepage: "https://modelscope.cn/models/Qwen/Qwen3-14B-GGUF",
        hf_url: "https://huggingface.co/Qwen/Qwen3-14B-GGUF",
        hardware: "旗舰稳妥方案 · 显存 12 GB 以上可整卡运行；8 GB 级显存建议 32 GB 内存混合",
        note: "旗舰档稳妥方案，长文与复杂句质量更高；体积约 9 GB，下载与首次加载较慢",
    },
    ModelDef {
        id: "qwen3-30b-a3b",
        name: "Qwen3-30B-A3B",
        params: "30B (A3B)",
        quant: "Q4_K_M",
        file: "Qwen3-30B-A3B-Q4_K_M.gguf",
        bytes: 18_556_685_824,
        sources: &[MODELSCOPE, HUGGINGFACE, HF_MIRROR],
        tier: "旗舰",
        homepage: "https://modelscope.cn/models/Qwen/Qwen3-30B-A3B-GGUF",
        hf_url: "https://huggingface.co/Qwen/Qwen3-30B-A3B-GGUF",
        hardware: "MoE 稀疏激活 · 显存 24 GB 以上可整卡运行；16 GB 内存可混合但较慢",
        note: "旗舰档 MoE 模型，激活参数较少、生成相对快，但权重约 18 GB；请按本机显存与内存谨慎选择",
    },
];

#[derive(serde::Serialize)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub params: String,
    pub quant: String,
    pub file: String,
    pub size_mb: u64,
    /// Exact expected file size in bytes (used for download checks and disk hints).
    pub size_bytes: u64,
    pub tier: String,
    pub homepage: String,
    pub hf_url: String,
    pub hardware: String,
    pub note: String,
    /// 来源说明（内置模型显示「随安装包内置」）
    pub source: String,
    /// 下载地址域名（前端只用于显示，不直接拼链接）
    pub mirror: String,
    /// Available download sources (empty for bundled models)
    pub sources: Vec<SourceEntry>,
    /// 文件是否已在本地
    pub downloaded: bool,
    /// 是否为当前正在使用的模型
    pub active: bool,
    /// 内置模型 = 随安装包分发，删除按钮不可用
    pub bundled: bool,
    /// 默认模型（builtin-2b）且安装包里确实带有内置文件
    pub bundled_present: bool,
    pub path: String,
}

static CURL: OnceLock<Option<PathBuf>> = OnceLock::new();
static CANCEL: AtomicBool = AtomicBool::new(false);
static CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static DOWNLOADING: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn child_slot() -> &'static Mutex<Option<Child>> {
    CHILD.get_or_init(|| Mutex::new(None))
}

fn downloading_slot() -> &'static Mutex<Option<String>> {
    DOWNLOADING.get_or_init(|| Mutex::new(None))
}

/// 下载目录：数据根下的 models\textai（跟随用户自定义数据目录一起迁移）
pub fn models_dir() -> PathBuf {
    crate::paths::data_root().join("models").join("textai")
}

fn bundled_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    crate::text_ai::bundled_model(app)
}

fn def_by_id(id: &str) -> Option<&'static ModelDef> {
    CATALOG.iter().find(|d| d.id == id)
}

fn local_path(app: &tauri::AppHandle, d: &ModelDef) -> Option<PathBuf> {
    if d.id == "builtin-2b" {
        // 完整版：安装目录 textai\models 里内置；轻量版 / 极简版：可能已下载到 data\models\textai。
        if let Some(p) = bundled_path(app) {
            return Some(p);
        }
        let p = models_dir().join(d.file);
        return if p.is_file() { Some(p) } else { None };
    }
    let p = models_dir().join(d.file);
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

fn curl_path() -> Option<PathBuf> {
    CURL
        .get_or_init(|| {
            let mut cands = vec![
                PathBuf::from(r"C:\Windows\System32\curl.exe"),
                PathBuf::from(r"C:\Windows\SysWOW64\curl.exe"),
            ];
            if let Ok(p) = std::env::var("SystemRoot") {
                cands.push(PathBuf::from(p).join("System32").join("curl.exe"));
            }
            cands.into_iter().find(|p| p.is_file())
        })
        .clone()
}

/// 清单 + 本地状态
#[tauri::command]
pub fn model_catalog(app: tauri::AppHandle) -> Vec<ModelEntry> {
    let s = crate::settings::load();
    let configured = s.text_ai_model.trim().to_string();
    CATALOG
        .iter()
        .map(|d| {
            let path = local_path(&app, d);
            let bundled_present = d.id == "builtin-2b" && bundled_path(&app).is_some();
            let active = if configured.is_empty() {
                d.id == "builtin-2b" && bundled_present
            } else {
                path.as_ref()
                    .map(|p| p.to_string_lossy().eq_ignore_ascii_case(&configured))
                    .unwrap_or(false)
            };
            ModelEntry {
                id: d.id.to_string(),
                name: d.name.to_string(),
                params: d.params.to_string(),
                quant: d.quant.to_string(),
                file: d.file.to_string(),
                size_mb: if d.bytes > 0 {
                    d.bytes / (1024 * 1024)
                } else {
                    path.as_ref()
                        .and_then(|p| std::fs::metadata(p).ok())
                        .map(|m| m.len() / (1024 * 1024))
                        .unwrap_or(0)
                },
                size_bytes: if d.bytes > 0 {
                    d.bytes
                } else {
                    path.as_ref()
                        .and_then(|p| std::fs::metadata(p).ok())
                        .map(|m| m.len())
                        .unwrap_or(0)
                },
                tier: d.tier.to_string(),
                homepage: d.homepage.to_string(),
                hf_url: d.hf_url.to_string(),
                hardware: d.hardware.to_string(),
                note: d.note.to_string(),
                source: if d.id == "builtin-2b" && bundled_present {
                    "随安装包内置".to_string()
                } else {
                    "可下载".to_string()
                },
                mirror: d
                    .sources
                    .first()
                    .map(|s| s.mirror.to_string())
                    .unwrap_or_default(),
                sources: d
                    .sources
                    .iter()
                    .map(|s| SourceEntry {
                        id: s.id.to_string(),
                        label: s.label.to_string(),
                        mirror: s.mirror.to_string(),
                        note: s.note.to_string(),
                    })
                    .collect(),
                downloaded: path.is_some(),
                active,
                bundled: d.id == "builtin-2b",
                bundled_present,
                path: path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            }
        })
        .collect()
}

/// Free space (MiB) on the volume that stores downloaded models.
#[cfg(windows)]
fn free_space_mb(dir: &std::path::Path) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut avail: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut avail),
            Some(&mut total),
            Some(&mut total_free),
        )
    };
    if ok.is_ok() {
        avail / (1024 * 1024)
    } else {
        0
    }
}

#[cfg(not(windows))]
fn free_space_mb(_dir: &std::path::Path) -> u64 {
    0
}

/// Remaining disk space (MiB) for the model directory; used only for a
/// non-blocking warning before downloading a large model.
#[tauri::command]
pub fn model_disk_free() -> u64 {
    let dir = models_dir();
    let _ = std::fs::create_dir_all(&dir);
    free_space_mb(&dir)
}

/// 当前是否有一个下载在进行（前端用于禁用按钮 / 恢复进度条）
#[tauri::command]
pub fn model_download_state() -> Option<String> {
    downloading_slot().lock().ok().and_then(|g| g.clone())
}

fn emit_progress(
    app: &tauri::AppHandle,
    id: &str,
    source: &str,
    phase: &str,
    received: u64,
    total: u64,
    msg: &str,
) {
    let percent = if total > 0 {
        ((received as f64 / total as f64) * 100.0).min(100.0).round() as u32
    } else {
        0
    };
    let _ = app.emit(
        "model-download",
        serde_json::json!({
            "id": id,
            "source": source,
            "phase": phase,
            "received": received,
            "total": total,
            "percent": percent,
            "message": msg,
        }),
    );
}

fn pick_source(def: &'static ModelDef, wanted: Option<&str>) -> Result<&'static SourceDef, String> {
    if def.sources.is_empty() {
        return Err("内置模型随安装包分发，不需要下载".to_string());
    }
    match wanted.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => def
            .sources
            .iter()
            .find(|s| s.id == id)
            .ok_or_else(|| "未知的下载来源".to_string()),
        None => Ok(&def.sources[0]),
    }
}

/// 下载并安装一个可选模型，成功后返回本地路径（不自动切换）。
/// `source` 必须是清单里的来源 id；省略时用第一个来源（魔搭镜像）。
#[tauri::command]
pub async fn model_download(
    app: tauri::AppHandle,
    id: String,
    source: Option<String>,
) -> Result<String, String> {
    let def = def_by_id(&id).ok_or_else(|| "未知的模型编号".to_string())?;
    if let Some(p) = local_path(&app, def) {
        return Ok(p.to_string_lossy().into_owned());
    }
    let chosen = pick_source(def, source.as_deref())?;
    let url = source_url(def.id, chosen.id);
    if url.is_empty() {
        return Err("该来源暂无下载地址".to_string());
    }
    if downloading_slot().lock().ok().and_then(|g| g.clone()).is_some() {
        return Err("已有模型在下载，请等它完成或先取消".to_string());
    }
    let curl = curl_path().ok_or_else(|| "系统缺少 curl.exe，无法下载（Windows 10 及以上自带）".to_string())?;
    let dir = models_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
    let final_path = dir.join(def.file);
    // Keep partial files per source so switching mirrors never resumes mismatched bytes.
    let part = if chosen.id == def.sources[0].id {
        dir.join(format!("{}.part", def.file))
    } else {
        dir.join(format!("{}.{}.part", def.file, chosen.id))
    };
    let final_for_task = final_path.clone();

    CANCEL.store(false, Ordering::SeqCst);
    if let Ok(mut g) = downloading_slot().lock() {
        *g = Some(def.id.to_string());
    }

    let app2 = app.clone();
    let id2 = def.id.to_string();
    let source_id = chosen.id.to_string();
    let total = def.bytes;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        emit_progress(
            &app2,
            &id2,
            &source_id,
            "start",
            0,
            total,
            "开始下载（支持断点续传）",
        );
        let mut cmd = Command::new(&curl);
        cmd.arg("-L")
            .arg("--fail")
            .arg("--retry")
            .arg("3")
            .arg("--retry-delay")
            .arg("2")
            .arg("-C")
            .arg("-")
            .arg("-o")
            .arg(&part)
            .arg(&url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd.spawn().map_err(|e| format!("启动下载失败: {e}"))?;
        if let Ok(mut g) = child_slot().lock() {
            *g = Some(child);
        }

        // 轮询落地文件大小：不解析 curl 输出，也不额外开线程
        loop {
            if CANCEL.load(Ordering::SeqCst) {
                if let Ok(mut g) = child_slot().lock() {
                    if let Some(c) = g.as_mut() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                }
                return Err("已取消下载".to_string());
            }
            let got = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            emit_progress(&app2, &id2, &source_id, "progress", got, total, "正在下载");
            std::thread::sleep(Duration::from_millis(400));

            let exited = {
                let mut guard = child_slot().lock().map_err(|_| "下载状态异常".to_string())?;
                match guard.as_mut() {
                    None => true,
                    Some(c) => match c.try_wait() {
                        Ok(Some(status)) => {
                            *guard = None;
                            if status.success() {
                                break;
                            }
                            return Err(format!("下载中断（curl 退出码 {:?}），已保留进度，可重试续传", status.code()));
                        }
                        Ok(None) => false,
                        Err(_) => true,
                    },
                }
            };
            if exited {
                break;
            }
        }

        emit_progress(&app2, &id2, &source_id, "verify", total, total, "校验文件");
        let got = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
        if total > 0 && got != total {
            return Err(format!(
                "文件不完整（已下载 {} MB，应为 {} MB），请重试续传",
                got / (1024 * 1024),
                total / (1024 * 1024)
            ));
        }
        std::fs::rename(&part, &final_for_task).map_err(|e| format!("保存模型失败: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("下载任务异常: {e}"))?;

    if let Ok(mut g) = downloading_slot().lock() {
        *g = None;
    }
    match result {
        Ok(()) => {
            emit_progress(&app, &def.id, chosen.id, "done", total, total, "下载完成");
            crate::log::log(&format!(
                "[model] downloaded {} from {}",
                def.id,
                chosen.id
            ));
            // 轻量版 / 极简版没有内置 2B：下载完成后若当前没有可用文本模型，自动启用，省去再点一次。
            if def.id == "builtin-2b" && bundled_path(&app).is_none() {
                let configured = crate::settings::load().text_ai_model.trim().to_string();
                if configured.is_empty() {
                    let p = final_path.to_string_lossy().into_owned();
                    let _ = crate::settings::update(|s| s.text_ai_model = p);
                    let _ = crate::text_ai::unload_engine();
                }
            }
            Ok(final_path.to_string_lossy().into_owned())
        }
        Err(e) => {
            let cancelled = e.contains("已取消");
            emit_progress(
                &app,
                &def.id,
                chosen.id,
                if cancelled { "cancelled" } else { "error" },
                0,
                total,
                &e,
            );
            Err(e)
        }
    }
}

#[tauri::command]
pub fn model_download_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// 切换当前使用的文本模型（内置传 "builtin-2b"），会自动卸载旧引擎。
#[tauri::command]
pub fn model_use(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let def = def_by_id(&id).ok_or_else(|| "未知的模型编号".to_string())?;
    let path = if def.id == "builtin-2b" {
        if bundled_path(&app).is_some() {
            // 完整版：清空自定义路径 = 使用随包内置的 2B
            String::new()
        } else {
            // 轻量版 / 极简版：使用已下载到 data\models\textai 的默认 2B
            let p = models_dir().join(def.file);
            if !p.is_file() {
                return Err("该模型还没下载完成".to_string());
            }
            p.to_string_lossy().into_owned()
        }
    } else {
        if local_path(&app, def).is_none() {
            return Err("该模型还没下载完成".to_string());
        }
        models_dir().join(def.file).to_string_lossy().into_owned()
    };
    crate::settings::update(|s| s.text_ai_model = path)?;
    let _ = crate::text_ai::unload_engine();
    Ok(())
}

/// 删除已下载的模型文件（正在使用的不允许删）
#[tauri::command]
pub fn model_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let def = def_by_id(&id).ok_or_else(|| "未知的模型编号".to_string())?;
    if def.id == "builtin-2b" && bundled_path(&app).is_some() {
        return Err("内置模型不能删除".to_string());
    }
    let entry = model_catalog(app.clone())
        .into_iter()
        .find(|e| e.id == def.id)
        .ok_or_else(|| "模型未找到".to_string())?;
    if entry.active {
        return Err("这是正在使用的模型，请先切换到别的模型再删除".to_string());
    }
    let dir = models_dir();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_part = name.starts_with(def.file) && name.ends_with(".part");
            if name == def.file || is_part {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

// ============ OCR 模型下载（默认包 / 社区新版） ============

#[derive(Clone, serde::Serialize)]
pub struct OcrOption {
    pub id: String,
    pub name: String,
    pub subtitle: String,
    pub size_mb: u64,
    pub size_bytes: u64,
    pub sources: Vec<SourceEntry>,
    pub installed: bool,
    pub active: bool,
    pub requires_runtime: bool,
    pub runtime_ready: bool,
    pub pros: String,
    pub cons: String,
    pub note: String,
    pub model_path: String,
    pub mmproj_path: String,
}

fn ocr_sources(id: &str) -> Vec<&'static SourceDef> {
    match id {
        "ocr-default" => vec![&GITHUB_RELEASE, &GHFAST, &GH_PROXY, &GHPROXY_NET],
        "ocr-community" => vec![&HF_MIRROR, &HUGGINGFACE],
        _ => Vec::new(),
    }
}

fn ocr_default_url(source: &str) -> String {
    let official = format!(
        "https://github.com/CYWL01/InfoCard/releases/download/v{}/vlm.zip",
        env!("CARGO_PKG_VERSION")
    );
    match source {
        "github" => official,
        "ghfast" => format!("https://ghfast.top/{official}"),
        "gh-proxy" => format!("https://gh-proxy.com/{official}"),
        "ghproxy-net" => format!("https://ghproxy.net/{official}"),
        _ => String::new(),
    }
}

fn ocr_community_url(source: &str, file: &str) -> String {
    let host = match source {
        "hf-mirror" => "https://hf-mirror.com",
        "huggingface" => "https://huggingface.co",
        _ => return String::new(),
    };
    format!("{host}/prithivMLmods/Xiaomi-OCR-0-GGUF/resolve/{OCR_COMMUNITY_REV}/{file}")
}

fn community_dir() -> PathBuf {
    crate::paths::data_root().join("models").join("ocr-community")
}
fn community_model() -> PathBuf {
    community_dir().join("Xiaomi-OCR-0.Q4_K_M.gguf")
}
fn community_mmproj() -> PathBuf {
    community_dir().join("Xiaomi-OCR-0.mmproj-bf16.gguf")
}

fn sources_to_entries(v: Vec<&'static SourceDef>) -> Vec<SourceEntry> {
    v.into_iter()
        .map(|s| SourceEntry {
            id: s.id.to_string(),
            label: s.label.to_string(),
            mirror: s.mirror.to_string(),
            note: s.note.to_string(),
        })
        .collect()
}

/// 模型中心「OCR 模型」分组：默认完整包 + 社区新版（仅权重）状态与来源。
#[tauri::command]
pub fn ocr_options(app: tauri::AppHandle) -> Vec<OcrOption> {
    let info = crate::ocr_vlm::ocr_vlm_info(app.clone());
    let runtime_ready = info.runtime_ready;
    let default_ready = crate::ocr_vlm::default_package_ready(&app);
    let cm = community_model();
    let cp = community_mmproj();
    let community_present = cm.is_file() && cp.is_file();
    let community_active = !info.builtin
        && info
            .model_path
            .trim()
            .eq_ignore_ascii_case(&cm.to_string_lossy())
        && info
            .mmproj_path
            .trim()
            .eq_ignore_ascii_case(&cp.to_string_lossy());
    let default_active = info.builtin && info.files_ready && runtime_ready;
    let default_total = OCR_DEFAULT_TOTAL;
    let community_total = OCR_COMMUNITY_MODEL_BYTES + OCR_COMMUNITY_MMPROJ_BYTES;
    vec![
        OcrOption {
            id: "ocr-default".to_string(),
            name: "Xiaomi-OCR-0 默认版（含运行时）".to_string(),
            subtitle: "内置同款：主模型 + mmproj + llama-server / CPU·Vulkan·CUDA 运行时".to_string(),
            size_mb: default_total / (1024 * 1024),
            size_bytes: default_total,
            sources: sources_to_entries(ocr_sources("ocr-default")),
            installed: default_ready,
            active: default_active,
            requires_runtime: false,
            runtime_ready,
            pros: "哈希固定、随应用验证过；一键补齐 OCR 模型与运行时；出问题可随时切回".to_string(),
            cons: "整套约 1.47 GB（含运行时）；量化配方较旧，无 MTP 层".to_string(),
            note: "极简版首次补齐 OCR 请用这个；完整包，装好即用。".to_string(),
            model_path: String::new(),
            mmproj_path: String::new(),
        },
        OcrOption {
            id: "ocr-community".to_string(),
            name: "Xiaomi-OCR-0 社区新版（2026-12-16 重传）".to_string(),
            subtitle: "仅权重：Q4_K_M + mmproj-bf16（约 754 MB），需要已有 OCR 运行时".to_string(),
            size_mb: community_total / (1024 * 1024),
            size_bytes: community_total,
            sources: sources_to_entries(ocr_sources("ocr-community")),
            installed: community_present,
            active: community_active,
            requires_runtime: true,
            runtime_ready,
            pros: "新版转换器（合并张量、含 MTP 层）；量化配方较新；国内 HF 镜像可下，仅 754 MB".to_string(),
            cons: "实测速度与内置基本持平、识别质量互有胜负（4 张官方样图：2 张一致，dense-equations 新版略好，handwrite-formula 内置更准）；不含运行时；MTP 当前未启用；上游 main 会变，本版固定在验证过的 revision".to_string(),
            note: "与内置默认版不是同一份模型文件；下载后自动校验 SHA-256，不符合会拒绝启用；不满意可点「恢复内置」。".to_string(),
            model_path: cm.to_string_lossy().into_owned(),
            mmproj_path: cp.to_string_lossy().into_owned(),
        },
    ]
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("读取文件失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect())
}

fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(path) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                total += dir_size(&p);
            } else {
                total += e.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    total
}

/// 目录 rename 重试：解压刚结束时杀软/索引器可能短暂占用新文件，Windows 上直接 rename 会报拒绝访问。
fn rename_retry(src: &Path, dst: &Path, tries: u32) -> std::io::Result<()> {
    let mut last: Option<std::io::Error> = None;
    for i in 0..tries.max(1) {
        match std::fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if i + 1 < tries {
                    std::thread::sleep(Duration::from_millis(350));
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename failed")))
}

/// 用 curl 下载单个文件（断点续传），校验大小与 SHA-256 后改名为最终文件。
fn download_file_resumable(
    app: &tauri::AppHandle,
    event_id: &str,
    source_id: &str,
    url: &str,
    part: &Path,
    final_path: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
    base_done: u64,
    grand_total: u64,
) -> Result<(), String> {
    let curl = curl_path()
        .ok_or_else(|| "系统缺少 curl.exe，无法下载（Windows 10 及以上自带）".to_string())?;
    if let Some(parent) = final_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败: {e}"))?;
    }
    if final_path.is_file()
        && expected_bytes > 0
        && std::fs::metadata(final_path)
            .map(|m| m.len() == expected_bytes)
            .unwrap_or(false)
        && sha256_file(final_path)
            .map(|h| h.eq_ignore_ascii_case(expected_sha256))
            .unwrap_or(false)
    {
        emit_progress(
            app,
            event_id,
            source_id,
            "verify",
            base_done + expected_bytes,
            grand_total,
            "校验文件",
        );
        return Ok(());
    }
    let part_len = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if expected_bytes > 0 && part_len > expected_bytes {
        let _ = std::fs::remove_file(part);
    }
    let part_len = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if expected_bytes == 0 || part_len < expected_bytes {
        emit_progress(
            app,
            event_id,
            source_id,
            "download",
            base_done + part_len,
            grand_total,
            "开始下载（支持断点续传）",
        );
        let mut cmd = Command::new(&curl);
        cmd.arg("-L")
            .arg("--fail")
            .arg("--retry")
            .arg("3")
            .arg("--retry-delay")
            .arg("2")
            .arg("-C")
            .arg("-")
            .arg("-o")
            .arg(part)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let child = cmd.spawn().map_err(|e| format!("启动下载失败: {e}"))?;
        if let Ok(mut g) = child_slot().lock() {
            *g = Some(child);
        }
        loop {
            if CANCEL.load(Ordering::SeqCst) {
                if let Ok(mut g) = child_slot().lock() {
                    if let Some(c) = g.as_mut() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                }
                return Err("已取消下载".to_string());
            }
            let got = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
            emit_progress(
                app,
                event_id,
                source_id,
                "download",
                base_done + got,
                grand_total,
                "正在下载",
            );
            std::thread::sleep(Duration::from_millis(400));
            let exited = {
                let mut guard = child_slot().lock().map_err(|_| "下载状态异常".to_string())?;
                match guard.as_mut() {
                    None => true,
                    Some(c) => match c.try_wait() {
                        Ok(Some(status)) => {
                            *guard = None;
                            if status.success() {
                                break;
                            }
                            return Err(format!(
                                "下载中断（curl 退出码 {:?}），已保留进度，可重试续传或切换来源",
                                status.code()
                            ));
                        }
                        Ok(None) => false,
                        Err(_) => true,
                    },
                }
            };
            if exited {
                break;
            }
        }
    }
    emit_progress(
        app,
        event_id,
        source_id,
        "verify",
        base_done + expected_bytes,
        grand_total,
        "校验文件",
    );
    let got = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if expected_bytes > 0 && got != expected_bytes {
        return Err(format!(
            "文件不完整（已下载 {} MB，应为 {} MB），请重试续传或切换来源",
            got / (1024 * 1024),
            expected_bytes / (1024 * 1024)
        ));
    }
    if !expected_sha256.is_empty() {
        let sha = sha256_file(part)?;
        if !sha.eq_ignore_ascii_case(expected_sha256) {
            let _ = std::fs::remove_file(part);
            return Err(
                "文件校验失败（SHA-256 与预期不一致，可能上游版本变化或镜像异常），已删除损坏文件；请切换来源重试"
                    .to_string(),
            );
        }
    }
    if final_path.exists() {
        let _ = std::fs::remove_file(final_path);
    }
    std::fs::rename(part, final_path).map_err(|e| format!("保存文件失败: {e}"))?;
    Ok(())
}

fn install_ocr_default(app: &tauri::AppHandle, source_id: &str) -> Result<(), String> {
    let url = ocr_default_url(source_id);
    if url.is_empty() {
        return Err("未知的下载来源".to_string());
    }
    let root = crate::paths::data_root()
        .join("models")
        .join("downloads");
    std::fs::create_dir_all(&root).map_err(|e| format!("创建下载目录失败: {e}"))?;
    let final_zip = root.join(format!("vlm-{}.zip", env!("CARGO_PKG_VERSION")));
    let part = root.join(format!(
        "vlm-{}.{}.part",
        env!("CARGO_PKG_VERSION"),
        source_id
    ));
    download_file_resumable(
        app,
        "ocr-default",
        source_id,
        &url,
        &part,
        &final_zip,
        OCR_DEFAULT_TOTAL,
        OCR_DEFAULT_SHA256,
        0,
        OCR_DEFAULT_TOTAL,
    )?;
    let exe = std::env::current_exe().map_err(|e| format!("定位安装目录失败: {e}"))?;
    let install_dir = exe
        .parent()
        .ok_or_else(|| "定位安装目录失败".to_string())?
        .to_path_buf();
    let staging = install_dir.join("vlm.staging");
    let target = install_dir.join("vlm");
    let bak = install_dir.join("vlm.bak");
    let _ = std::fs::remove_dir_all(&staging);
    let _ = std::fs::remove_dir_all(&bak);
    std::fs::create_dir_all(&staging).map_err(|e| format!("创建解压目录失败: {e}"))?;
    emit_progress(
        app,
        "ocr-default",
        source_id,
        "extract",
        0,
        OCR_DEFAULT_TOTAL,
        "正在解压 OCR 模型与运行时…",
    );
    let tar = if Path::new(r"C:\Windows\System32\tar.exe").is_file() {
        PathBuf::from(r"C:\Windows\System32\tar.exe")
    } else {
        PathBuf::from("tar.exe")
    };
    let mut cmd = Command::new(&tar);
    cmd.arg("-xf")
        .arg(&final_zip)
        .arg("-C")
        .arg(&staging)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().map_err(|e| {
        let _ = std::fs::remove_dir_all(&staging);
        format!("启动解压失败（需要系统自带 tar.exe）: {e}")
    })?;
    crate::log::log("[ocr-model] default: extraction started, waiting for tar");
    // 直接阻塞等待解压进程结束（tar 解压 2.1 GB 约需几十秒到几分钟）；界面显示「解压中…」。
    // 之前用 try_wait 轮询在部分环境下会出现进程已退出但 try_wait 不返回的情况，统一改成 wait。
    let st = child.wait().map_err(|e| {
        let _ = std::fs::remove_dir_all(&staging);
        format!("等待解压失败: {e}")
    })?;
    crate::log::log(&format!("[ocr-model] default: tar finished success={}", st.success()));
    if !st.success() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!(
            "解压失败（tar 退出码 {:?}），已保留压缩包，可重试或手动解压 vlm.zip",
            st.code()
        ));
    }
    emit_progress(
        app,
        "ocr-default",
        source_id,
        "extract",
        OCR_DEFAULT_TOTAL,
        OCR_DEFAULT_TOTAL,
        "解压完成，校验文件…",
    );
    let ok = staging.join("bin").join("llama-server.exe").is_file()
        && staging
            .join("models")
            .join("Xiaomi-OCR-0.Q4_K_M.gguf")
            .is_file()
        && staging
            .join("models")
            .join("Xiaomi-OCR-0.mmproj-bf16.gguf")
            .is_file();
    if !ok {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(
            "解压后的文件不完整（缺少 llama-server.exe 或 OCR 模型），已清理；请重试或手动解压 vlm.zip"
                .to_string(),
        );
    }
    // 先停掉旧引擎，避免文件占用导致 rename 失败
    crate::log::log("[ocr-model] default: extraction verified, stopping old engines");
    let _ = crate::ocr_vlm::ocr_vlm_unload();
    crate::log::log("[ocr-model] default: ocr engine unloaded");
    let _ = crate::text_ai::unload_engine();
    crate::log::log("[ocr-model] default: text engine unloaded, swapping dirs");
    let had_target = target.is_dir();
    if had_target {
        if let Err(e) = rename_retry(&target, &bak, 12) {
            crate::log::log(&format!("[ocr-model] default: backup old vlm failed: {e}"));
            return Err(format!("替换旧 OCR 运行时失败（可能被占用，请稍后重试）: {e}"));
        }
    }
    let mut install_err: Option<String> = None;
    if let Err(e) = rename_retry(&staging, &target, 12) {
        crate::log::log(&format!(
            "[ocr-model] default: rename staging->vlm failed: {e}; fallback to moving entries"
        ));
        // 回退：建目标目录后逐项搬移（bin / models），每一项也带重试
        let _ = std::fs::create_dir_all(&target);
        let mut moved = 0usize;
        if let Ok(rd) = std::fs::read_dir(&staging) {
            for ent in rd.flatten() {
                let from = ent.path();
                let to = target.join(ent.file_name());
                if let Err(e2) = rename_retry(&from, &to, 12) {
                    install_err = Some(format!("搬移 {} 失败: {e2}", ent.file_name().to_string_lossy()));
                    break;
                }
                moved += 1;
            }
        } else {
            install_err = Some(e.to_string());
        }
        crate::log::log(&format!(
            "[ocr-model] default: moved {moved} entries; err={install_err:?}"
        ));
        if install_err.is_some() {
            let _ = std::fs::remove_dir_all(&target);
            if had_target {
                let _ = rename_retry(&bak, &target, 12);
            }
        }
        let _ = std::fs::remove_dir_all(&staging);
    }
    if let Some(e) = install_err {
        return Err(format!("安装 OCR 运行时失败（文件可能被安全软件占用，请稍后重试）: {e}"));
    }
    if had_target {
        // 旧目录可能被占用，删不掉不影响新运行时使用；留待下次安装/卸载清理
        if let Err(e) = std::fs::remove_dir_all(&bak) {
            crate::log::log(&format!("[ocr-model] default: remove old vlm backup failed: {e}"));
        }
    }
    crate::log::log("[ocr-model] default: vlm dir installed");
    let _ = std::fs::remove_file(&final_zip);
    if let Ok(rd) = std::fs::read_dir(&root) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with(&format!("vlm-{}", env!("CARGO_PKG_VERSION")))
                && n.ends_with(".part")
            {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(())
}

fn install_ocr_community(app: &tauri::AppHandle, source_id: &str) -> Result<(), String> {
    let dir = community_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
    let total = OCR_COMMUNITY_MODEL_BYTES + OCR_COMMUNITY_MMPROJ_BYTES;
    let files: [(&str, u64, &str, u64); 2] = [
        (
            "Xiaomi-OCR-0.Q4_K_M.gguf",
            OCR_COMMUNITY_MODEL_BYTES,
            OCR_COMMUNITY_MODEL_SHA256,
            0,
        ),
        (
            "Xiaomi-OCR-0.mmproj-bf16.gguf",
            OCR_COMMUNITY_MMPROJ_BYTES,
            OCR_COMMUNITY_MMPROJ_SHA256,
            OCR_COMMUNITY_MODEL_BYTES,
        ),
    ];
    for (file, bytes, sha, base) in files {
        let url = ocr_community_url(source_id, file);
        if url.is_empty() {
            return Err("未知的下载来源".to_string());
        }
        let part = dir.join(format!("{file}.{source_id}.part"));
        let final_path = dir.join(file);
        download_file_resumable(
            app,
            "ocr-community",
            source_id,
            &url,
            &part,
            &final_path,
            bytes,
            sha,
            base,
            total,
        )?;
    }
    Ok(())
}

/// 下载 OCR 模型：`ocr-default` = 默认完整包（含运行时，解压到安装目录 vlm\）；
/// `ocr-community` = 社区新版仅权重（data\models\ocr-community\，需要已有运行时）。
#[tauri::command]
pub async fn ocr_download(
    app: tauri::AppHandle,
    id: String,
    source: Option<String>,
) -> Result<String, String> {
    let sources = ocr_sources(&id);
    if sources.is_empty() {
        return Err("未知的 OCR 模型编号".to_string());
    }
    let chosen: &'static SourceDef = match source.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => *sources
            .iter()
            .find(|s| s.id == sid)
            .ok_or_else(|| "未知的下载来源".to_string())?,
        None => *sources.first().unwrap(),
    };
    let source_id = chosen.id.to_string();
    if id == "ocr-default" {
        if crate::ocr_vlm::default_package_ready(&app) {
            return Ok("已安装".to_string());
        }
    } else if community_model().is_file() && community_mmproj().is_file() {
        if crate::ocr_vlm::runtime_ready(&app) {
            crate::ocr_vlm::ocr_vlm_set_model(
                community_model().to_string_lossy().into_owned(),
                community_mmproj().to_string_lossy().into_owned(),
            )?;
        }
        return Ok(community_model().to_string_lossy().into_owned());
    }
    if downloading_slot().lock().ok().and_then(|g| g.clone()).is_some() {
        return Err("已有模型在下载，请等它完成或先取消".to_string());
    }
    CANCEL.store(false, Ordering::SeqCst);
    if let Ok(mut g) = downloading_slot().lock() {
        *g = Some(id.clone());
    }
    let app2 = app.clone();
    let id2 = id.clone();
    let src2 = source_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        if id2 == "ocr-default" {
            install_ocr_default(&app2, &src2)
        } else {
            install_ocr_community(&app2, &src2)
        }
    })
    .await
    .map_err(|e| format!("下载任务异常: {e}"))?;
    if let Ok(mut g) = downloading_slot().lock() {
        *g = None;
    }
    let total = if id == "ocr-default" {
        OCR_DEFAULT_TOTAL
    } else {
        OCR_COMMUNITY_MODEL_BYTES + OCR_COMMUNITY_MMPROJ_BYTES
    };
    match result {
        Ok(()) => {
            if id == "ocr-community" && crate::ocr_vlm::runtime_ready(&app) {
                if let Err(e) = crate::ocr_vlm::ocr_vlm_set_model(
                    community_model().to_string_lossy().into_owned(),
                    community_mmproj().to_string_lossy().into_owned(),
                ) {
                    emit_progress(&app, &id, &source_id, "error", 0, total, &e);
                    return Err(e);
                }
            }
            let done_msg = if id == "ocr-default" {
                "OCR 模型与运行时已安装"
            } else if crate::ocr_vlm::runtime_ready(&app) {
                "社区新版 OCR 下载完成并已启用"
            } else {
                "社区新版 OCR 下载完成（尚缺运行时，请先下载默认 OCR 包或安装轻量版/完整版）"
            };
            emit_progress(&app, &id, &source_id, "done", total, total, done_msg);
            crate::log::log(&format!("[ocr-model] installed {} from {}", id, source_id));
            Ok(if id == "ocr-default" {
                "已安装".to_string()
            } else {
                community_model().to_string_lossy().into_owned()
            })
        }
        Err(e) => {
            let cancelled = e.contains("已取消");
            emit_progress(
                &app,
                &id,
                &source_id,
                if cancelled { "cancelled" } else { "error" },
                0,
                total,
                &e,
            );
            Err(e)
        }
    }
}

/// 删除已下载的社区新版 OCR 权重（正在使用时需先恢复内置）。
#[tauri::command]
pub fn ocr_community_remove(app: tauri::AppHandle) -> Result<(), String> {
    let info = crate::ocr_vlm::ocr_vlm_info(app);
    let dir = community_dir();
    if info.model_path.trim().eq_ignore_ascii_case(&community_model().to_string_lossy())
        || info
            .mmproj_path
            .trim()
            .eq_ignore_ascii_case(&community_mmproj().to_string_lossy())
    {
        return Err("社区新版 OCR 正在使用，请先点「恢复内置」再删除".to_string());
    }
    if dir.is_dir() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_sources_are_static_and_validated() {
        for def in CATALOG {
            assert!(def.bytes > 0, "{} needs exact byte size", def.id);
            assert!(!def.tier.is_empty(), "{} needs a tier", def.id);
            assert!(def.homepage.starts_with("https://"), "{} homepage", def.id);
            assert!(def.hf_url.starts_with("https://"), "{} hf_url", def.id);
            if def.sources.is_empty() {
                continue;
            }
            assert!(def.sources.iter().any(|s| s.id == "modelscope"));
            assert!(def.sources.iter().any(|s| s.id == "huggingface"));
            for s in def.sources {
                let url = source_url(def.id, s.id);
                assert!(url.starts_with("https://"), "{}/{} url", def.id, s.id);
                assert!(url.ends_with(def.file), "{}/{} filename", def.id, s.id);
            }
        }
        let builtin = def_by_id("builtin-2b").unwrap();
        // 默认 2B 在完整版随包内置；轻量版 / 极简版可下载（魔搭 + HF + hf-mirror）。
        assert_eq!(pick_source(builtin, None).unwrap().id, "modelscope");
        for sid in ["modelscope", "huggingface", "hf-mirror"] {
            let url = source_url("builtin-2b", sid);
            assert!(url.ends_with("MiniCPM5-2B-Q4_K_M.gguf"), "builtin-2b/{sid}");
        }
        for id in ["minicpm5-1b", "qwen3-4b", "qwen3-8b", "qwen3-14b", "qwen3-30b-a3b"] {
            for sid in ["modelscope", "huggingface", "hf-mirror"] {
                let def = def_by_id(id).unwrap();
                assert!(def.sources.iter().any(|s| s.id == sid), "{id} missing {sid}");
                let url = source_url(id, sid);
                assert!(url.starts_with("https://"), "{id}/{sid}");
                assert!(url.ends_with(def.file), "{id}/{sid}");
            }
        }
        let qwen = def_by_id("qwen3-4b").unwrap();
        assert_eq!(pick_source(qwen, None).unwrap().id, "modelscope");
        assert_eq!(
            pick_source(qwen, Some("huggingface")).unwrap().id,
            "huggingface"
        );
        // Unknown source ids from the frontend are rejected.
        assert!(pick_source(qwen, Some("https://evil.example/x")).is_err());
    }

    #[test]
    fn ocr_sources_and_urls_are_static() {
        let def = ocr_sources("ocr-default");
        assert_eq!(
            def.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec!["github", "ghfast", "gh-proxy", "ghproxy-net"]
        );
        for s in &def {
            let url = ocr_default_url(s.id);
            assert!(url.ends_with("/vlm.zip"), "default/{}", s.id);
            assert!(url.starts_with("https://"), "default/{}", s.id);
        }
        let com = ocr_sources("ocr-community");
        assert_eq!(
            com.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec!["hf-mirror", "huggingface"]
        );
        for s in &com {
            let url = ocr_community_url(s.id, "Xiaomi-OCR-0.Q4_K_M.gguf");
            assert!(url.contains(OCR_COMMUNITY_REV), "community/{} revision", s.id);
            assert!(url.ends_with("/Xiaomi-OCR-0.Q4_K_M.gguf"), "community/{}", s.id);
        }
        assert!(ocr_default_url("evil").is_empty());
        assert!(ocr_community_url("evil", "x").is_empty());
        assert!(ocr_sources("unknown").is_empty());
    }

    #[test]
    fn catalog_covers_all_tiers_and_flagship_models() {
        for tier in ["轻量", "均衡", "高质量", "旗舰"] {
            assert!(
                CATALOG.iter().any(|d| d.tier == tier),
                "missing tier {tier}"
            );
        }
        let flagship: Vec<&str> = CATALOG
            .iter()
            .filter(|d| d.tier == "旗舰")
            .map(|d| d.id)
            .collect();
        assert_eq!(flagship, vec!["qwen3-14b", "qwen3-30b-a3b"]);
        // Flagship models are download-only: listed in catalog, never bundled.
        for id in ["qwen3-14b", "qwen3-30b-a3b"] {
            let def = def_by_id(id).unwrap();
            assert!(!def.sources.is_empty());
            assert_ne!(id, "builtin-2b");
        }
    }

    #[cfg(windows)]
    #[test]
    fn reports_free_disk_space() {
        let mb = free_space_mb(std::path::Path::new("."));
        assert!(mb > 0, "expected positive free disk space");
    }
}
