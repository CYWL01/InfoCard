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

/// 一个可选模型
pub struct ModelDef {
    pub id: &'static str,
    pub name: &'static str,
    pub params: &'static str,
    pub quant: &'static str,
    pub file: &'static str,
    /// 精确字节数（用于校验下载完整性）
    pub bytes: u64,
    pub url: &'static str,
    /// 人话定位：给谁用、快还是准
    pub note: &'static str,
}

/// 清单：内置 2B（随包，不下载）+ 两个可下载的升级档
pub const CATALOG: &[ModelDef] = &[
    ModelDef {
        id: "builtin-2b",
        name: "MiniCPM5-2B",
        params: "2B",
        quant: "Q4_K_M",
        file: "MiniCPM5-2B-Q4_K_M.gguf",
        bytes: 0,
        url: "",
        note: "随包内置，速度最快；短句够用，长文与复杂句容易出错",
    },
    ModelDef {
        id: "qwen3-4b",
        name: "Qwen3-4B",
        params: "4B",
        quant: "Q4_K_M",
        file: "Qwen3-4B-Q4_K_M.gguf",
        bytes: 2_497_280_256,
        url: "https://modelscope.cn/models/Qwen/Qwen3-4B-GGUF/resolve/master/Qwen3-4B-Q4_K_M.gguf",
        note: "质量与速度均衡，推荐大多数机器；显存 4 GB 以上体验最好",
    },
    ModelDef {
        id: "qwen3-8b",
        name: "Qwen3-8B",
        params: "8B",
        quant: "Q4_K_M",
        file: "Qwen3-8B-Q4_K_M.gguf",
        bytes: 5_027_783_488,
        url: "https://modelscope.cn/models/Qwen/Qwen3-8B-GGUF/resolve/master/Qwen3-8B-Q4_K_M.gguf",
        note: "质量最好，适合长文与正式文本；显存 6 GB 以上更稳",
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
    pub note: String,
    /// 来源说明（设置页「来源」一栏直接显示）
    pub source: String,
    /// 下载地址（前端只用于显示域名，不直接拼链接）
    pub mirror: String,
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
                note: d.note.to_string(),
                source: if d.id == "builtin-2b" {
                    "随安装包内置（本地）".to_string()
                } else {
                    "魔搭 ModelScope 国内镜像（本地运行）".to_string()
                },
                mirror: if d.url.is_empty() {
                    String::new()
                } else {
                    "modelscope.cn".to_string()
                },
                downloaded: path.is_some(),
                active,
                bundled: d.id == "builtin-2b",
                path: path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            }
        })
        .collect()
}

/// 当前是否有一个下载在进行（前端用于禁用按钮 / 恢复进度条）
#[tauri::command]
pub fn model_download_state() -> Option<String> {
    downloading_slot().lock().ok().and_then(|g| g.clone())
}

fn emit_progress(app: &tauri::AppHandle, id: &str, phase: &str, received: u64, total: u64, msg: &str) {
    let percent = if total > 0 {
        ((received as f64 / total as f64) * 100.0).min(100.0).round() as u32
    } else {
        0
    };
    let _ = app.emit(
        "model-download",
        serde_json::json!({
            "id": id,
            "phase": phase,
            "received": received,
            "total": total,
            "percent": percent,
            "message": msg,
        }),
    );
}

/// 下载并安装一个可选模型，成功后返回本地路径（不自动切换）。
#[tauri::command]
pub async fn model_download(app: tauri::AppHandle, id: String) -> Result<String, String> {
    let def = def_by_id(&id).ok_or_else(|| "未知的模型编号".to_string())?;
    if def.id == "builtin-2b" {
        return Err("内置模型随安装包分发，不需要下载".to_string());
    }
    if let Some(p) = local_path(&app, def) {
        return Ok(p.to_string_lossy().into_owned());
    }
    if downloading_slot().lock().ok().and_then(|g| g.clone()).is_some() {
        return Err("已有模型在下载，请等它完成或先取消".to_string());
    }
    let curl = curl_path().ok_or_else(|| "系统缺少 curl.exe，无法下载（Windows 10 及以上自带）".to_string())?;
    let dir = models_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败: {e}"))?;
    let final_path = dir.join(def.file);
    let part = dir.join(format!("{}.part", def.file));
    let final_for_task = final_path.clone();

    CANCEL.store(false, Ordering::SeqCst);
    if let Ok(mut g) = downloading_slot().lock() {
        *g = Some(def.id.to_string());
    }

    let app2 = app.clone();
    let id2 = def.id.to_string();
    let url = def.url.to_string();
    let total = def.bytes;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {        emit_progress(&app2, &id2, "start", 0, total, "开始下载（支持断点续传）");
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
            emit_progress(&app2, &id2, "progress", got, total, "正在下载");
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

        emit_progress(&app2, &id2, "verify", total, total, "校验文件");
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
            emit_progress(&app, &def.id, "done", total, total, "下载完成");
            crate::log::log(&format!("[model] downloaded {} -> {}", def.id, final_path.display()));
            Ok(final_path.to_string_lossy().into_owned())
        }
        Err(e) => {
            let cancelled = e.contains("已取消");
            emit_progress(
                &app,
                &def.id,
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
    for p in [models_dir().join(def.file), models_dir().join(format!("{}.part", def.file))] {
        if p.is_file() {
            let _ = std::fs::remove_file(p);
        }
    }
    Ok(())
}
