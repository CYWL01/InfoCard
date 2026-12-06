//! OCR 结果落盘缓存（任务三）
//!
//! - 缓存目录：`paths::cache_dir()`（`data\cache\ocr\`），文件名由 key 的 sha256 生成，防目录穿越。
//! - 条目：JSON 文件，内容包含 key / payload（投递包装载荷字符串）/ 路线 / 识别时间 / 最后使用时间。
//! - 容量：条目数上限 50 + 字节总上限（含为刷新保留的截图原图），LRU 淘汰。
//! - 源图落盘：`save_ocr_source_image` 把截图 dataUrl 写入缓存目录、返回可持久化路径。
//! - 每次写 / 覆盖缓存后广播 `ocr-cache-updated`，供其他窗口失效内存缓存。
//! - 本模块不解析投递载荷（payload 由前端 JSON.stringify 后原样存取），兼容新旧格式的责任在前端。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

const MAX_ENTRIES: usize = 50;
const MAX_BYTES: u64 = 256 * 1024 * 1024; // 256MB：50 张原图 + JSON 的安全上限

fn ocr_cache_dir() -> PathBuf {
    crate::paths::cache_dir().join("ocr")
}

fn entries_dir() -> PathBuf {
    ocr_cache_dir().join("entries")
}

fn sources_dir() -> PathBuf {
    ocr_cache_dir().join("sources")
}

fn safe_key_file(key: &str) -> String {
    let mut h = Sha256::new();
    h.update(key.as_bytes());
    format!("{:x}.json", h.finalize())
}

fn source_file_name(data_url: &str) -> String {
    let mut h = Sha256::new();
    h.update(data_url.as_bytes());
    format!("{:x}.png", h.finalize())
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn ensure_dirs() -> Result<(), String> {
    fs::create_dir_all(entries_dir()).map_err(|e| format!("创建 OCR 缓存目录失败: {e}"))?;
    fs::create_dir_all(sources_dir()).map_err(|e| format!("创建 OCR 源图目录失败: {e}"))?;
    Ok(())
}

/// 读缓存：按键返回投递载荷字符串（取走不改变 LRU 时间以外的语义）。
#[tauri::command]
pub fn ocr_cache_get(key: String) -> Result<Option<String>, String> {
    ensure_dirs()?;
    let path = entries_dir().join(safe_key_file(&key));
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取 OCR 缓存失败: {e}"))?;
    let mut value: Value =
        serde_json::from_str(&raw).map_err(|e| format!("OCR 缓存损坏: {e}"))?;
    let payload = value
        .get("payload")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    // 更新最后使用时间（LRU）
    if let Some(obj) = value.as_object_mut() {
        obj.insert("lastUsedAt".to_string(), json!(now_ms() as u64));
    }
    let _ = fs::write(&path, serde_json::to_string(&value).unwrap_or(raw));
    Ok(payload)
}

/// 写 / 覆盖缓存：payload 为投递包装载荷的 JSON 字符串，route 为 vlm / det-rec。
#[tauri::command]
pub fn ocr_cache_put(
    app: AppHandle,
    key: String,
    payload: String,
    route: String,
) -> Result<(), String> {
    ensure_dirs()?;
    let path = entries_dir().join(safe_key_file(&key));
    let value = json!({
        "key": key,
        "payload": payload,
        "route": route,
        "createdAt": now_ms() as u64,
        "lastUsedAt": now_ms() as u64,
    });
    fs::write(&path, serde_json::to_string(&value).map_err(|e| format!("序列化失败: {e}"))?)
        .map_err(|e| format!("写入 OCR 缓存失败: {e}"))?;
    enforce_limits();
    let _ = app.emit("ocr-cache-updated", json!({ "cacheKey": key }));
    Ok(())
}

/// 清空缓存目录内的全部文件（条目 + 源图）；供「清理 OCR 缓存」与「清空全部」共用。
pub fn clear_files() -> Result<(), String> {
    ensure_dirs()?;
    for dir in [entries_dir(), sources_dir()] {
        if let Ok(rd) = fs::read_dir(&dir) {
            for entry in rd.flatten() {
                if entry.path().is_file() {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
    Ok(())
}

/// 清空全部 OCR 缓存（含为刷新保留的截图原图）。
#[tauri::command]
pub fn ocr_cache_clear(app: AppHandle) -> Result<(), String> {
    clear_files()?;
    let _ = app.emit("ocr-cache-updated", json!({ "cacheKey": null }));
    Ok(())
}

/// 把截图原图 dataUrl 落盘到缓存目录，返回可持久化的本地路径（供刷新源图使用）。
#[tauri::command]
pub fn save_ocr_source_image(data_url: String) -> Result<String, String> {
    if data_url.len() > 60 * 1024 * 1024 {
        return Err("图片过大（>60MB）".into());
    }
    ensure_dirs()?;
    let b64 = data_url
        .split_once(',')
        .map(|(_, body)| body)
        .ok_or_else(|| "无效的图片数据 URL".to_string())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let path = sources_dir().join(source_file_name(&data_url));
    fs::write(&path, &bytes).map_err(|e| format!("写入 OCR 源图失败: {e}"))?;
    enforce_limits();
    Ok(path.to_string_lossy().to_string())
}

/// LRU 淘汰：条目数上限 + 字节总上限（含原图），按 lastUsedAt / 修改时间从旧到新淘汰。
fn enforce_limits() {
    let files = |dir: PathBuf| -> Vec<PathBuf> {
        fs::read_dir(dir)
            .map(|rd| rd.flatten().filter(|e| e.path().is_file()).map(|e| e.path()).collect())
            .unwrap_or_default()
    };

    let entries = files(entries_dir());
    if entries.len() > MAX_ENTRIES {
        let mut with_time: Vec<(PathBuf, u128)> = entries
            .iter()
            .map(|p| {
                let t = fs::read_to_string(p)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| v.get("lastUsedAt").and_then(|n| n.as_u64()).map(|n| n as u128))
                    .unwrap_or(0);
                (p.clone(), t)
            })
            .collect();
        with_time.sort_by_key(|(_, t)| *t);
        for (p, _) in with_time.into_iter().take(entries.len() - MAX_ENTRIES) {
            let _ = fs::remove_file(p);
        }
    }

    let total_bytes = |list: &[PathBuf]| -> u64 {
        list.iter().filter_map(|p| fs::metadata(p).ok()).map(|m| m.len()).sum()
    };
    let mut all = files(entries_dir());
    all.extend(files(sources_dir()));
    if total_bytes(&all) > MAX_BYTES {
        // 原图优先淘汰（体积最大），其次按修改时间淘汰条目。
        let mut with_mtime: Vec<(PathBuf, u128, bool)> = all
            .iter()
            .map(|p| {
                let is_source = p.parent() == Some(sources_dir().as_path());
                let t = fs::metadata(p)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                (p.clone(), t, is_source)
            })
            .collect();
        // 原图排前面（优先删），同类按时间从旧到新。
        with_mtime.sort_by(|a, b| b.2.cmp(&a.2).then(a.1.cmp(&b.1)));
        let mut over = total_bytes(&all) - MAX_BYTES;
        for (p, _, _) in with_mtime {
            if over == 0 {
                break;
            }
            if let Ok(meta) = fs::metadata(&p) {
                let len = meta.len();
                if fs::remove_file(&p).is_ok() {
                    over = over.saturating_sub(len);
                }
            }
        }
    }
}

/// 缓存条目清单（供设置页显示 / 诊断，可选）。
#[tauri::command]
pub fn ocr_cache_stats() -> Result<Value, String> {
    ensure_dirs()?;
    let count = fs::read_dir(entries_dir())
        .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
        .unwrap_or(0);
    let bytes: u64 = fs::read_dir(sources_dir())
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| fs::metadata(e.path()).ok())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0);
    let mut map = serde_json::Map::new();
    map.insert("entries".to_string(), json!(count));
    map.insert("sourceBytes".to_string(), json!(bytes));
    Ok(Value::Object(map))
}

/// 供其他窗口失效内存缓存时查询：目录是否存在（占位实现，实际失效走事件）。
#[allow(dead_code)]
fn _dir_exists(path: &Path) -> bool {
    path.exists()
}
