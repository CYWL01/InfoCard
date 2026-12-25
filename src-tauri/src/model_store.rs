//! 模型仓库：可选模型的清单、下载、切换、删除。
//!
//! 下载走「魔搭（ModelScope）国内镜像 + curl 断点续传」：
//! - 不用引入新的 HTTP/TLS 依赖，Windows 10 起自带 curl.exe；
//! - `-C -` 支持断点续传，几十兆的断线不用从头再来；
//! - 进度靠轮询落地文件大小，不解析 curl 的终端输出，跨语言环境稳定。
//!
//! 下载完成后立刻可以切换（会卸载引擎，下次翻译自动用新模型），不必重启应用。

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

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
        ("minicpm5-1b", "modelscope") => "https://modelscope.cn/models/OpenBMB/MiniCPM5-1B-GGUF/resolve/master/MiniCPM5-1B-Q4_K_M.gguf".to_string(),
        ("minicpm5-1b", "huggingface") => "https://huggingface.co/OpenBMB/MiniCPM5-1B-GGUF/resolve/main/MiniCPM5-1B-Q4_K_M.gguf".to_string(),
        ("qwen3-4b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-4B-GGUF/resolve/master/Qwen3-4B-Q4_K_M.gguf".to_string(),
        ("qwen3-4b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf".to_string(),
        ("qwen3-8b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF/resolve/master/Qwen3-8B-Q4_K_M.gguf".to_string(),
        ("qwen3-8b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/Qwen3-8B-Q4_K_M.gguf".to_string(),
        ("qwen3-14b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-14B-GGUF/resolve/master/Qwen3-14B-Q4_K_M.gguf".to_string(),
        ("qwen3-14b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-14B-GGUF/resolve/main/Qwen3-14B-Q4_K_M.gguf".to_string(),
        ("qwen3-30b-a3b", "modelscope") => "https://modelscope.cn/models/Qwen/Qwen3-30B-A3B-GGUF/resolve/master/Qwen3-30B-A3B-Q4_K_M.gguf".to_string(),
        ("qwen3-30b-a3b", "huggingface") => "https://huggingface.co/Qwen/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf".to_string(),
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
        sources: &[],
        tier: "轻量",
        homepage: "https://modelscope.cn/models/OpenBMB/MiniCPM5-2B-GGUF",
        hf_url: "https://huggingface.co/OpenBMB/MiniCPM5-2B-GGUF",
        hardware: "随包内置 · 显存 4 GB 左右可整卡运行，纯 CPU 也可运行（较慢）",
        note: "随包内置，速度最快；短句够用，长文与复杂句容易出错",
    },
    ModelDef {
        id: "minicpm5-1b",
        name: "MiniCPM5-1B",
        params: "1B",
        quant: "Q4_K_M",
        file: "MiniCPM5-1B-Q4_K_M.gguf",
        bytes: 688_065_920,
        sources: &[MODELSCOPE, HUGGINGFACE],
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
        sources: &[MODELSCOPE, HUGGINGFACE],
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
        sources: &[MODELSCOPE, HUGGINGFACE],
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
        sources: &[MODELSCOPE, HUGGINGFACE],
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
        sources: &[MODELSCOPE, HUGGINGFACE],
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
        return bundled_path(app);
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
            let active = if configured.is_empty() {
                d.id == "builtin-2b"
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
                source: if d.sources.is_empty() {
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
    if def.id == "builtin-2b" {
        return Err("内置模型随安装包分发，不需要下载".to_string());
    }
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
                "[model] downloaded {} from {} -> {}",
                def.id,
                chosen.id,
                final_path.display()
            ));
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
    if def.id != "builtin-2b" {
        if local_path(&app, def).is_none() {
            return Err("该模型还没下载完成".to_string());
        }
    }
    let path = if def.id == "builtin-2b" {
        String::new()
    } else {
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
    if def.id == "builtin-2b" {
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
        assert!(builtin.sources.is_empty());
        assert!(pick_source(builtin, None).is_err());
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
