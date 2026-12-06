//! OCR 结果类型与结果窗口投递。
//!
//! 轻量引擎（PP-OCRv5 / paddle-ocr-rs）已于 2026-12 移除，识别统一走本地大模型
//! （见 `ocr_vlm`）。这里只保留与引擎无关的部分：结果结构、投递与导出落盘。

use std::path::PathBuf;

/// 结构化识别行（含包围盒，物理像素坐标）。
///
/// 大模型只回文本，`x/y/w/h` 恒为 0；字段保留是为了让前端仍能用同一套渲染路径。
#[derive(Clone, serde::Serialize)]
pub struct OcrLine {
    pub text: String,
    pub score: f32,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// OCR 结果（不写剪贴板）
#[derive(Clone, serde::Serialize)]
pub struct OcrDoc {
    pub text: String,
    pub lang: String,
    pub lines: Vec<OcrLine>,
}

/// 最近一次 OCR 结果（由结果窗口拉取，拉取即清空）
static LAST_DOC: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 打开/唤醒统一编辑器窗口并投递 OCR 结果 JSON。
///
/// 双击编辑与 OCR 结果共用同一个 `entry-editor` 窗口（只切换标题与来源），
/// 这样全局只需维护一套编辑器。曾在同步命令里动态 build() 窗口，导致主线程
/// 重入死锁 + 窗口 about:blank，因此这里只 show 预声明窗口。
#[tauri::command]
pub fn ocr_open_result(app: tauri::AppHandle, doc: String) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    if let Ok(mut g) = LAST_DOC.lock() {
        *g = Some(doc);
    }
    crate::commands::OVERLAY_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    let w = app
        .get_webview_window("entry-editor")
        .ok_or_else(|| "编辑器窗口不存在".to_string())?;
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    let _ = app.emit_to("entry-editor", "ocr-result", ());
    Ok(())
}

/// 结果窗口读取投递内容（读取后清空，避免下次打开看到旧结果）。
#[tauri::command]
pub fn ocr_take_result() -> Option<String> {
    LAST_DOC.lock().ok().and_then(|mut g| g.take())
}

/// 导出落盘：前端负责生成文件内容，后端写入用户选定路径。
///
/// WebView2 对同一个应用会话里的第二次及以后的 Blob 自动下载会被"多次下载"
/// 策略拦截（实测第一次成功、后续静默失败且无 JS 错误），因此导出不能依赖
/// <a download>。前端先用 tauri-plugin-dialog 的 save() 弹出系统「另存为」，
/// 拿到用户选定路径后传入本命令直接写入（target_path）。
/// target_path 为空时（旧调用兼容）回退到「下载」目录并自动避开同名文件。
#[tauri::command]
pub fn save_export_file(
    app: tauri::AppHandle,
    filename: String,
    data_b64: String,
    target_path: Option<String>,
) -> Result<String, String> {
    use base64::Engine as _;
    use tauri::Manager as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("导出数据解码失败: {e}"))?;

    // 用户在「另存为」对话框里选定的完整路径：直接写入，不再避同名。
    if let Some(ref p) = target_path {
        let p = p.trim();
        if !p.is_empty() {
            let target = PathBuf::from(p);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {e}"))?;
            }
            std::fs::write(&target, &bytes).map_err(|e| format!("写入导出文件失败: {e}"))?;
            return Ok(target.to_string_lossy().into_owned());
        }
    }

    // 回退：写「下载」目录并避开同名（兼容未传路径的旧调用）。
    let dir = app.path().download_dir().unwrap_or_else(|_| {
        std::env::var_os("USERPROFILE")
            .map(|p| PathBuf::from(p).join("Downloads"))
            .unwrap_or_else(|| PathBuf::from("."))
    });
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

    let path = std::path::Path::new(&filename);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("export");
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("txt");

    let mut target = dir.join(&filename);
    for n in 2..1000 {
        if !target.exists() {
            break;
        }
        target = dir.join(format!("{stem} ({n}).{ext}"));
    }
    std::fs::write(&target, &bytes).map_err(|e| format!("写入导出文件失败: {e}"))?;
    Ok(target.to_string_lossy().into_owned())
}