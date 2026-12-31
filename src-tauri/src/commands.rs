use crate::models::*;
use crate::state::AppState;
use crate::clipboard::hash_text;
use chrono::Utc;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri::State;
use tauri::Emitter;

/// 前端界面语言变化 → 重建托盘菜单（审计 E5：托盘文案跟随 i18n）。
/// 无托盘或重建失败只记日志，不影响主流程。
#[tauri::command]
pub async fn set_shortcuts(app: tauri::AppHandle, shot: String, show: String) -> Result<(), String> {
    let (sm, sv) = crate::hotkey::parse_shortcut(&shot).ok_or_else(|| format!("无效截图快捷键: {shot}"))?;
    let (hm, hv) = crate::hotkey::parse_shortcut(&show).ok_or_else(|| format!("无效唤出快捷键: {show}"))?;
    // 前端已拦截，但 IPC 可绕过：后端再校验一次，避免存下自相矛盾的配置。
    if (sm, sv) == (hm, hv) {
        return Err(format!("截图与唤出快捷键不能相同: {show}"));
    }
    // 全局钩子里的快捷键立即生效；settings.json 全量读改写放到后台线程，
    // 不阻塞 UI/IPC。结果通过事件回传，前端据此静默或回滚。
    crate::hotkey::set_shortcuts(&shot, &show)?;
    let shot_saved = shot.clone();
    let show_saved = show.clone();
    let app_saved = app.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || {
        match crate::settings::update(|s| {
            s.shot_shortcut = shot_saved.clone();
            s.show_shortcut = show_saved.clone();
        }) {
            Ok(_) => {
                let _ = app_saved.emit("shortcut-save-result", serde_json::json!({ "ok": true }));
            }
            Err(e) => {
                let _ = app_saved.emit(
                    "shortcut-save-result",
                    serde_json::json!({ "ok": false, "err": e }),
                );
                crate::log::log(&format!("[hotkey] persist fail: {e}"));
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn set_hotkeys_suspended(v: bool) {
    crate::hotkey::set_suspended(v);
}

/* ===================== 背景图图库（无限张，V3） ===================== */

/// 图库单张元数据
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct BackgroundAsset {
    pub id: String,
    pub file: String,
    pub size: i64,
    /// 用户可重命名的显示名；旧数据为空，展示时回退文件名
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub added_at: i64,
}

#[derive(Clone, serde::Serialize, serde::Deserialize, Default)]
struct BackgroundIndex {
    #[serde(default)]
    items: Vec<BackgroundAsset>,
    #[serde(default)]
    selected_id: String,
}

fn bg_gallery_dir() -> std::path::PathBuf {
    let dir = crate::paths::wallpapers_dir().join("gallery");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 图库索引放在 gallery 目录**外面**：用户打开的那个文件夹里只有图片，
/// 索引不会被顺手删掉，也不会混进目录扫描结果。
/// 老版本把索引写在 gallery\index.json，首次访问时搬到上层并清掉残留。
fn bg_index_path() -> std::path::PathBuf {
    bg_index_path_for(&crate::paths::wallpapers_dir())
}

/// 索引路径解析（可传入任意 wallpapers 根，便于单测）：老版本把索引写在
/// `gallery\index.json`，首次访问时搬到上层并清掉残留。
fn bg_index_path_for(base: &std::path::Path) -> std::path::PathBuf {
    let path = base.join("gallery-index.json");
    let old = base.join("gallery").join("index.json");
    if old.is_file() {
        if !path.exists() {
            let _ = std::fs::rename(&old, &path);
        }
        if path.exists() {
            let _ = std::fs::remove_file(&old);
        }
    }
    path
}

fn bg_index_load() -> BackgroundIndex {
    std::fs::read_to_string(bg_index_path())
        .ok()
        .and_then(|s| serde_json::from_str::<BackgroundIndex>(&s).ok())
        .unwrap_or_default()
}

fn bg_index_save(idx: &BackgroundIndex) -> Result<(), String> {
    let p = bg_index_path();
    let tmp = p.with_extension("json.tmp");
    let data = serde_json::to_string_pretty(idx).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

fn new_bg_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!("bg_{}_{}", Utc::now().timestamp_millis(), SEQ.fetch_add(1, Ordering::Relaxed))
}

/// 旧单槽位 bg.* 幂等迁移到图库（用标记文件，不依赖 db state）
fn bg_migrate_legacy() {
    let dir = crate::paths::wallpapers_dir();
    let gallery = bg_gallery_dir();
    let marker = dir.join(".gallery-migrated");
    // 老版本标记在 gallery\.migrated，先搬出来，否则会重复迁移
    let old_marker = gallery.join(".migrated");
    if old_marker.exists() {
        if !marker.exists() {
            let _ = std::fs::write(&marker, b"1");
        }
        let _ = std::fs::remove_file(&old_marker);
    }
    if marker.exists() {
        return;
    }
    let mut migrated = false;
    for name in ["bg.png", "bg.jpg", "bg.webp"] {
        let src = dir.join(name);
        if !src.exists() {
            continue;
        }
        if let Ok(bytes) = std::fs::read(&src) {
            let id = new_bg_id();
            let ext = name.rsplit('.').next().unwrap_or("png");
            let file = format!("{id}.{ext}");
            if std::fs::write(gallery.join(&file), &bytes).is_ok() {
                let mut idx = bg_index_load();
                idx.items.push(BackgroundAsset {
                    id: id.clone(), file, size: bytes.len() as i64,
                    name: format!("背景 {}", idx.items.len() + 1),
                    added_at: Utc::now().timestamp_millis(),
                });
                if idx.selected_id.is_empty() {
                    idx.selected_id = id;
                }
                let _ = bg_index_save(&idx);
                migrated = true;
            }
        }
        let _ = std::fs::remove_file(&src);
    }
    let _ = std::fs::write(&marker, b"1");
    if migrated {
        crate::log::log("[bg] legacy bg.* migrated into gallery");
    }
}

/* ---------- 内置示例壁纸：编进 exe，首装播种进用户图库（可删、删后不复活） ---------- */

/// 素材随程序分发：编译期写进 exe，clone 后自行构建也一定带得上。
const BUILTIN_BG: &[u8] = include_bytes!("../assets/wallpapers/bg-default.webp");
const BUILTIN_BG_NAME: &str = "初音未来・冬日";

/// 只在首次运行时把内置壁纸写进 `<wallpapers>\gallery\` 并追加索引。
/// 一次性标记 `.gallery-seeded` 放在 gallery 目录**外面**（与 `gallery-index.json`、
/// `.gallery-migrated` 同规范），所以用户删掉这张图之后不会再次出现。
/// 不设置 selected_id：内置图只进图库，背景仍由用户自己选（默认外观不变）。
pub(crate) fn bg_seed_builtin() {
    let dir = crate::paths::wallpapers_dir();
    let _ = std::fs::create_dir_all(&dir);
    let _ = bg_seed_builtin_into(&dir);
}

/// 播种的可测试实现：只依赖传入的 wallpapers 根目录，不碰全局路径。
/// 返回 true 表示本次确实写入了新图。
fn bg_seed_builtin_into(dir: &std::path::Path) -> bool {
    let marker = dir.join(".gallery-seeded");
    if marker.exists() {
        return false;
    }
    let gallery = dir.join("gallery");
    if std::fs::create_dir_all(&gallery).is_err() {
        return false;
    }
    let id = new_bg_id();
    let file = format!("{id}.webp");
    // 写失败（目录只读等）就不落标记，下次启动再试
    if std::fs::write(gallery.join(&file), BUILTIN_BG).is_err() {
        return false;
    }
    let idx_path = bg_index_path_for(dir);
    let mut idx: BackgroundIndex = std::fs::read_to_string(&idx_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if !idx.items.iter().any(|x| x.file == file) {
        idx.items.push(BackgroundAsset {
            id,
            file,
            size: BUILTIN_BG.len() as i64,
            name: BUILTIN_BG_NAME.to_string(),
            added_at: Utc::now().timestamp_millis(),
        });
        let data = match serde_json::to_string_pretty(&idx) {
            Ok(d) => d,
            Err(_) => return false,
        };
        let tmp = idx_path.with_extension("json.tmp");
        if std::fs::write(&tmp, data).is_err() || std::fs::rename(&tmp, &idx_path).is_err() {
            return false;
        }
    }
    let _ = std::fs::write(&marker, b"1");
    true
}

fn bg_selected_path() -> Option<std::path::PathBuf> {
    let idx = bg_index_load();
    let item = idx.items.iter().find(|x| x.id == idx.selected_id)
        .or_else(|| idx.items.first())?;
    Some(bg_gallery_dir().join(&item.file))
}

/// 保存用户导入的背景图（无限张）：追加到图库并设为当前，返回选中图绝对路径。
#[tauri::command]
pub fn save_background_image(
    app: tauri::AppHandle,
    data_b64: String,
    ext: String,
    version: i64,
    name: Option<String>,
) -> Result<String, String> {
    use base64::Engine as _;

    bg_migrate_legacy();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("decode image: {e}"))?;
    if bytes.is_empty() {
        return Err("图片为空".into());
    }
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("图片超过 20MB，请先压缩".into());
    }
    // 魔数校验：非图片即使后缀正确也拒绝，避免把垃圾文件铺到背景层。
    let is_png = bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let is_jpg = bytes.starts_with(&[0xFF, 0xD8, 0xFF]);
    let is_webp = bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP";
    if !is_png && !is_jpg && !is_webp {
        return Err("不是有效的 PNG/JPEG/WebP 图片".into());
    }
    let ext_norm = match ext.to_ascii_lowercase().as_str() {
        "png" if is_png => "png",
        "webp" if is_webp => "webp",
        "jpg" | "jpeg" if is_jpg => "jpg",
        // 后缀与魔数不一致时以魔数为准，保证落盘文件可被 WebView 解码。
        _ if is_png => "png",
        _ if is_webp => "webp",
        _ => "jpg",
    };

    let id = new_bg_id();
    let file = format!("{id}.{ext_norm}");
    let path = bg_gallery_dir().join(&file);
    std::fs::write(&path, &bytes).map_err(|e| format!("write image: {e}"))?;
    let mut idx = bg_index_load();
    let display_name = name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("背景 {}", idx.items.len() + 1));
    idx.items.push(BackgroundAsset {
        id: id.clone(), file, size: bytes.len() as i64,
        name: display_name, added_at: Utc::now().timestamp_millis(),
    });
    idx.selected_id = id.clone();
    bg_index_save(&idx)?;

    let image_path = path.to_string_lossy().to_string();
    let _ = app.emit("bg-changed", serde_json::json!({
        "kind": "image", "imagePath": image_path, "version": version,
    }));
    Ok(image_path)
}

/// 写入 Alt+数字快速粘贴的 10 个键位（空字符串 = 该位停用），并同步总开关。
#[tauri::command]
pub fn set_alt_paste_keys(keys: Vec<String>, enabled: bool) -> Result<(), String> {
    let keys: Vec<String> = (0..10)
        .map(|i| keys.get(i).map(|s| s.trim().to_string()).unwrap_or_default())
        .collect();
    crate::hotkey::set_alt_paste_keys(&keys)?;
    crate::settings::update(|s| {
        s.alt_paste_keys = keys.clone();
        s.alt_paste_enabled = enabled;
    })?;
    // 回读校验：落盘失败时界面会显示改过的键、实际注册的却是旧的，用户看到的现象是「改了键没反应」
    let saved = crate::settings::load();
    if saved.alt_paste_keys != keys || saved.alt_paste_enabled != enabled {
        crate::log::log(&format!(
            "[hotkey] alt-paste 保存校验失败 want={keys:?} got={:?}",
            saved.alt_paste_keys
        ));
        return Err("快捷键设置没有保存成功，请重试".into());
    }
    crate::hotkey::set_alt_paste_enabled(enabled);
    Ok(())
}

/// 列出图库全部背景图，供前端缩略图网格点选。
#[tauri::command]
pub fn list_backgrounds() -> Result<serde_json::Value, String> {
    bg_migrate_legacy();
    let idx = bg_index_load();
    let mut files = Vec::new();
    for it in &idx.items {
        // 文件被用户在资源管理器里删了就不返回，避免列表里出现裂图
        if !bg_gallery_dir().join(&it.file).is_file() {
            continue;
        }
        files.push(serde_json::json!({
            "id": it.id, "file": it.file, "size": it.size, "name": it.name, "added_at": it.added_at,
            "path": bg_gallery_dir().join(&it.file).to_string_lossy().to_string(),
        }));
    }
    Ok(serde_json::json!({ "items": files, "selected_id": idx.selected_id }))
}

#[tauri::command]
pub fn select_background(app: tauri::AppHandle, id: String, version: i64) -> Result<(), String> {
    let mut idx = bg_index_load();
    if !idx.items.iter().any(|x| x.id == id) {
        return Err("背景图不存在".into());
    }
    idx.selected_id = id;
    bg_index_save(&idx)?;
    if let Some(p) = bg_selected_path() {
        let _ = app.emit("bg-changed", serde_json::json!({
            "kind": "image", "imagePath": p.to_string_lossy().to_string(), "version": version,
        }));
    }
    Ok(())
}

/// 取消选中任何图库图片：回到跟随主题的纯色背景。
#[tauri::command]
pub fn clear_background(app: tauri::AppHandle, version: i64) -> Result<(), String> {
    let mut idx = bg_index_load();
    idx.selected_id = String::new();
    bg_index_save(&idx)?;
    let _ = app.emit("bg-changed", serde_json::json!({
        "kind": "plain", "imagePath": null, "version": version,
    }));
    Ok(())
}

#[tauri::command]
pub fn delete_background(app: tauri::AppHandle, id: String, version: i64) -> Result<(), String> {
    let mut idx = bg_index_load();
    let pos = idx.items.iter().position(|x| x.id == id).ok_or("背景图不存在")?;
    let file = idx.items[pos].file.clone();
    let _ = std::fs::remove_file(bg_gallery_dir().join(&file));
    idx.items.remove(pos);
    if idx.selected_id == id {
        idx.selected_id = idx.items.first().map(|x| x.id.clone()).unwrap_or_default();
    }
    bg_index_save(&idx)?;
    match bg_selected_path() {
        Some(p) => {
            let _ = app.emit("bg-changed", serde_json::json!({
                "kind": "image", "imagePath": p.to_string_lossy().to_string(), "version": version,
            }));
        }
        None => {
            let _ = app.emit("bg-changed", serde_json::json!({
                "kind": "preset", "imagePath": null, "version": version,
            }));
        }
    }
    Ok(())
}

/// 重命名背景图（仅改显示名，不动文件名）。
#[tauri::command]
pub fn rename_background(id: String, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    if name.chars().count() > 60 {
        return Err("名称不能超过 60 个字符".into());
    }
    let mut idx = bg_index_load();
    let item = idx.items.iter_mut().find(|x| x.id == id).ok_or("背景图不存在")?;
    item.name = name.to_string();
    bg_index_save(&idx)
}

/// 清空整个自定义背景图库（含索引），回退预设。
#[tauri::command]
pub fn clear_background_image(app: tauri::AppHandle, version: i64) -> Result<(), String> {
    let dir = bg_gallery_dir();
    // 索引在 gallery 的上一层，必须一起清，否则会留下指向已删文件的条目
    let _ = std::fs::remove_file(bg_index_path());
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    let _ = app.emit("bg-changed", serde_json::json!({
        "kind": "preset", "imagePath": null, "version": version,
    }));
    Ok(())
}

/// 当前数据根（安装根 data\ 或设置里指定的绝对路径）。
#[tauri::command]
pub fn get_data_root() -> Result<String, String> {
    Ok(crate::paths::data_root().to_string_lossy().to_string())
}

/// 设置自定义数据根；空字符串 = 回到安装根 data\。重启后生效。
#[tauri::command]
pub fn set_data_root(path: String) -> Result<String, String> {
    let root = crate::paths::set_custom_root(&path)?;
    Ok(root.to_string_lossy().to_string())
}

/// 编辑器插图落盘：解码 base64 → images 目录 → 返回相对 key（文件名）。
/// 文档里只存相对 key，导出时前端据此读回二进制。
#[tauri::command]
pub fn save_editor_image(_app: tauri::AppHandle, data_b64: String, ext: String) -> Result<String, String> {
    use base64::Engine as _;

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("decode image: {e}"))?;
    if bytes.is_empty() {
        return Err("图片为空".into());
    }
    // 4MB 上限（v4 第 9 节约束）
    if bytes.len() > 4 * 1024 * 1024 {
        return Err("图片超过 4MB，请先压缩".into());
    }
    let is_png = bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let is_jpg = bytes.starts_with(&[0xFF, 0xD8, 0xFF]);
    let is_gif = bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a");
    let is_webp = bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP";
    let ext_norm = if is_png { "png" } else if is_jpg { "jpg" } else if is_gif { "gif" } else if is_webp { "webp" } else {
        return Err("仅支持 PNG/JPEG/GIF/WEBP 图片".into());
    };
    let _ = ext; // 以魔数为准

    let images_dir = crate::paths::images_dir();
    std::fs::create_dir_all(&images_dir).map_err(|e| format!("创建图片目录失败: {e}"))?;

    // 文件名：时间戳 + 随机后缀，避免覆盖
    use std::time::{SystemTime, UNIX_EPOCH};
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let key = format!("ic_edit_{}.{}", ts, ext_norm);
    std::fs::write(images_dir.join(&key), &bytes).map_err(|e| format!("写入图片失败: {e}"))?;
    Ok(key)
}

/// 按 key 读取 images 目录里的图片，返回 dataURL（供导出器内联）。
#[tauri::command]
pub fn read_editor_image(key: String) -> Result<String, String> {
    use base64::Engine as _;
    // 防目录穿越：只允许纯文件名
    if key.contains('/') || key.contains('\\') || key.contains("..") {
        return Err("非法图片 key".into());
    }
    let path = crate::paths::images_dir().join(&key);
    let bytes = std::fs::read(&path).map_err(|e| format!("读取图片失败: {e}"))?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("图片过大".into());
    }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("png").to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/jpeg",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

#[tauri::command]
pub fn get_shortcuts() -> Result<(String, String), String> {
    Ok((crate::hotkey::shot_shortcut(), crate::hotkey::show_shortcut()))
}

#[tauri::command]
pub fn get_pin_shortcut() -> Result<String, String> {
    Ok(crate::hotkey::pin_shortcut())
}

/// 贴图吸附开关（默认开）。写入后立即生效：PinPage 每次拖动开始时读取。
#[tauri::command]
pub fn set_pin_snap_enabled(enable: bool) -> Result<(), String> {
    crate::settings::update(|s| s.pin_snap_enabled = enable)?;
    Ok(())
}

#[tauri::command]
pub fn get_pin_snap_enabled() -> Result<bool, String> {
    Ok(crate::settings::load().pin_snap_enabled)
}

/// 写入「隐藏/显示所有贴图」的快捷键并回读校验（与快速粘贴改键同一套做法）
#[tauri::command]
pub fn set_pin_shortcut(shortcut: String, enabled: bool) -> Result<(), String> {
    crate::hotkey::set_pin_shortcut(&shortcut, enabled)?;
    crate::settings::update(|s| {
        s.pin_shortcut = shortcut.clone();
        s.pin_shortcut_enabled = enabled;
    })?;
    let s = crate::settings::load();
    if s.pin_shortcut != shortcut || s.pin_shortcut_enabled != enabled {
        return Err("贴图快捷键未能写入设置文件".into());
    }
    Ok(())
}

/// 五个全局热键的开关状态（设置页初始化用）
#[derive(serde::Serialize)]
pub struct HotkeyStates {
    pub shot: bool,
    pub show: bool,
    pub stash: bool,
    pub card: bool,
    pub card_wide: bool,
    pub alt_paste: bool,
    pub pin: bool,
}

#[tauri::command]
pub fn get_hotkey_states() -> Result<HotkeyStates, String> {
    let s = crate::settings::load();
    Ok(HotkeyStates {
        shot: s.shot_shortcut_enabled,
        show: s.winv_takeover,
        stash: s.stash_shortcut_enabled,
        card: s.card_shortcut_enabled,
        card_wide: s.card_wide_shortcut_enabled,
        alt_paste: s.alt_paste_enabled,
        pin: s.pin_shortcut_enabled,
    })
}

/// 单个热键的启用/关闭。关闭后该组合完全不被 hook 匹配（不吞键），
/// Win+V 关闭时还会把系统剪贴板面板还原。
#[tauri::command]
pub fn set_hotkey_enabled(kind: String, enabled: bool) -> Result<(), String> {
    match kind.as_str() {
        "shot" => {
            crate::settings::update(|s| s.shot_shortcut_enabled = enabled)?;
            crate::hotkey::set_shot_enabled(enabled);
        }
        "show" => {
            // 与「接管 Win+V」是同一个开关：先写注册表，失败则不落盘
            crate::winv::apply(enabled)?;
            crate::settings::update(|s| s.winv_takeover = enabled)?;
            crate::hotkey::WINV_TAKEOVER.store(enabled, std::sync::atomic::Ordering::Relaxed);
        }
        "stash" => {
            let s = crate::settings::load();
            crate::settings::update(|x| x.stash_shortcut_enabled = enabled)?;
            crate::hotkey::set_stash_shortcut(&s.stash_shortcut, enabled)?;
        }
        "card" => {
            let s = crate::settings::load();
            crate::settings::update(|x| x.card_shortcut_enabled = enabled)?;
            crate::hotkey::set_card_shortcut(crate::hotkey::CARD_NARROW, &s.card_shortcut, enabled)?;
        }
        "cardwide" => {
            let s = crate::settings::load();
            crate::settings::update(|x| x.card_wide_shortcut_enabled = enabled)?;
            crate::hotkey::set_card_shortcut(crate::hotkey::CARD_WIDE, &s.card_wide_shortcut, enabled)?;
        }
        "altpaste" => {
            crate::settings::update(|s| s.alt_paste_enabled = enabled)?;
            crate::hotkey::set_alt_paste_enabled(enabled);
        }
        "pin" => {
            let s = crate::settings::load();
            crate::hotkey::set_pin_shortcut(&s.pin_shortcut, enabled)?;
            crate::settings::update(|x| x.pin_shortcut_enabled = enabled)?;
        }
        other => return Err(format!("未知快捷键: {other}")),
    }
    Ok(())
}

#[tauri::command]
pub fn set_ui_lang(app: tauri::AppHandle, lang: String) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return Ok(());
    };
    let menu = crate::build_tray_menu(&app, &lang).map_err(|e| e.to_string())?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    Ok(())
}

/// 通知所有窗口剪贴板数据已变化（编辑/删除/收藏/导入等，供各窗口刷新列表）
fn notify_clipboard(state: &AppState) {
    if let Some(app) = state.app_handle.lock().ok().and_then(|g| g.clone()) {
        let _ = app.emit("clipboard-updated", ());
    }
}

#[tauri::command]
pub fn get_entries(
    state: State<AppState>,
    page: Option<i64>,
    page_size: Option<i64>,
    kind: Option<String>,
    favorite_only: Option<bool>,
    pinned_only: Option<bool>,
    editable_only: Option<bool>,
    q: Option<String>,
    tag: Option<String>,
    cursor_pinned: Option<i64>,
    cursor_ts: Option<i64>,
    cursor_id: Option<i64>,
    date_from: Option<i64>,
    date_to: Option<i64>,
    include_days: Option<bool>,
) -> Result<SearchResult, String> {
    let page = page.unwrap_or(1).max(1);
    let ps = page_size.unwrap_or(20);
    let favorite = favorite_only.unwrap_or(false);
    let pinned = pinned_only.unwrap_or(false);
    let editable = editable_only.unwrap_or(false);
    let cursor = match (cursor_pinned, cursor_ts, cursor_id) {
        (Some(pin), Some(t), Some(id)) => Some((pin, t, id)),
        _ => None,
    };
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let (entries, total, elapsed_ms) = state
        .search
        .search_keyset_range(
            &db,
            q.as_deref().unwrap_or(""),
            kind.as_deref(),
            favorite,
            pinned,
            editable,
            page,
            ps,
            tag.as_deref(),
            cursor,
            date_from,
            date_to,
        )
        .map_err(|e| e.to_string())?;
    let kinds = db.kind_counts().map_err(|e| e.to_string())?;
    let (pinned_count, favorite_count) = db.marker_counts().map_err(|e| e.to_string())?;
    // 日期面板的聚合（历史存在日期 + 每日数量）只在显式请求时返回，避免每次翻页都多一次 GROUP BY。
    let days = if include_days.unwrap_or(false) {
        Some(db.history_days().map_err(|e| e.to_string())?)
    } else {
        None
    };
    Ok(SearchResult {
        entries,
        total,
        page,
        page_size: ps,
        elapsed_ms,
        kinds,
        pinned_count,
        favorite_count,
        days,
    })
}

#[tauri::command]
pub fn get_all_tags(state: State<AppState>) -> Result<Vec<(String, i64)>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.get_all_tags().map_err(|e| e.to_string())
}

/// 用系统默认浏览器打开链接。仅允许 http/https/ftp 协议，拒绝其他 scheme（如 javascript:）。
#[tauri::command]
pub fn open_url(state: State<AppState>, url: String) -> Result<(), String> {
    let t = url.trim();
    let lower = t.to_lowercase();
    let ok_scheme = lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ftp://");
    if !ok_scheme {
        return Err("不支持的链接协议".into());
    }
    // 拒绝控制字符与引号，避免注入
    if t.chars().any(|c| c.is_control() || c == '"') {
        return Err("非法的链接内容".into());
    }
    let _ = state; // 暂无状态依赖
    crate::clipboard::open_external(t)
}

/// 把本地路径转成默认浏览器可带锚点打开的 file URL。
/// ShellExecuteW 直接把「路径#锚点」当文件名会找不到文件，必须走 file:/// 形式。
fn file_url_with_anchor(path: &Path, anchor: &str) -> String {
    let abs = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from("file:///");
    for ch in abs.chars() {
        match ch {
            ' ' => out.push_str("%20"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            '%' => out.push_str("%25"),
            _ => out.push(ch),
        }
    }
    if !anchor.is_empty() {
        out.push('#');
        out.push_str(anchor);
    }
    out
}

/// 打开随应用分发的使用说明书（infocard-guide.html）。
/// 与官网单页同样的候选路径顺序：开发模式读项目根，安装后读资源目录，最后兼容 exe 同级。
/// 打开时默认落在「快捷键」锚点（#keys）；页面内也有同样的兜底逻辑，避免 JS 失效时丢定位。
#[tauri::command]
pub fn open_manual(app: tauri::AppHandle) -> Result<(), String> {
    const NAME: &str = "infocard-guide.html";
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(debug_assertions) {
        if let Ok(root) = std::env::var("CARGO_MANIFEST_DIR") {
            let root = PathBuf::from(root);
            let project_root = root.parent().unwrap_or(&root);
            candidates.push(project_root.join(NAME));
        }
    }
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join(NAME));
        candidates.push(dir.join("resources").join(NAME));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(NAME));
        }
    }
    let file = candidates
        .into_iter()
        .find(|p| p.is_file())
        .ok_or_else(|| format!("未找到说明书文件：{NAME}"))?;
    // 先试带 #keys 的 file URL；万一本机 ShellExecute 不认 file 协议，退回直接打开文件，
    // 此时由页面自带脚本兜底定位到快捷键。
    let url = file_url_with_anchor(&file, "keys");
    if crate::clipboard::open_external(&url).is_ok() {
        return Ok(());
    }
    open_path_reliable(Path::new(&file))
}

/// 日志目录绝对路径（设置页「数据与日志」用它显示路径）
#[tauri::command]
pub fn get_log_dir() -> Result<String, String> {
    Ok(crate::paths::log_dir().to_string_lossy().to_string())
}

/// 可靠地用系统默认方式打开文件/目录：
/// 首选 ShellExecuteW；某些受限环境/线程里它对目录返回 5（拒绝访问），
/// 则退回启动新的 PowerShell 进程执行 Start-Process（新进程有正常的 Shell 上下文），
/// 再不行退回 explorer.exe（目录）/ cmd start。
fn open_path_reliable(path: &std::path::Path) -> Result<(), String> {
    let s = path.to_string_lossy().to_string();
    if crate::clipboard::open_external(&s).is_ok() {
        return Ok(());
    }
    crate::log::log(&format!("[open] ShellExecute 失败，尝试备用方式 path={s}"));
    // 直接唤起 explorer.exe：目录会开资源管理器窗口；文件（如 .html 说明书）按默认关联程序打开。
    match std::process::Command::new("explorer.exe").arg(&s).spawn() {
        Ok(_) => {
            crate::log::log(&format!("[open] explorer fallback ok path={s}"));
            return Ok(());
        }
        Err(e) => crate::log::log(&format!("[open] explorer fallback fail: {e}")),
    }
    // 最后兜底：cmd start
    match std::process::Command::new("cmd.exe")
        .args(["/C", "start", ""])
        .arg(&s)
        .spawn()
    {
        Ok(_) => {
            crate::log::log(&format!("[open] cmd start fallback ok path={s}"));
            Ok(())
        }
        Err(e) => Err(format!("打开失败：{e}")),
    }
}

/// 用资源管理器打开一个目录。只接受真实存在的目录，避免把任意字符串交给 ShellExecute。
#[tauri::command]
pub fn open_dir(path: String) -> Result<(), String> {
    let p = PathBuf::from(path.trim());
    if !p.is_dir() {
        return Err("目录不存在或已被移动".into());
    }
    open_path_reliable(&p)
}

/// 解析「导出图片」的真实落点目录并确保可写：
/// 首选安装目录（exe 所在目录）下的 `exports\`；若安装目录不可写（如装在 Program Files 且无权限），
/// 回退到应用数据目录下的 `exports\`。设置页、标题栏打开文件夹、导出写入全部走这一个解析函数，
/// 保证「显示的路径 / 打开的路径 / 实际保存的路径」始终一致。
fn dir_writable_probe(dir: &std::path::Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".ic_write_test_{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn export_dir_resolved() -> std::path::PathBuf {
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
    {
        let preferred = exe_dir.join("exports");
        if dir_writable_probe(&preferred) {
            return preferred;
        }
    }
    let fallback = crate::paths::data_root().join("exports");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

/// 设置页「数据与日志」显示的真实导出目录（安装目录\exports 或回退的数据目录\exports）。
#[tauri::command]
pub fn get_export_dir() -> Result<String, String> {
    Ok(export_dir_resolved().to_string_lossy().into_owned())
}

/// 在资源管理器中打开真实导出目录（不存在则先创建）。
#[tauri::command]
pub fn open_export_dir() -> Result<String, String> {
    let dir = export_dir_resolved();
    if !dir.is_dir() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {e}"))?;
    }
    open_path_reliable(&dir)?;
    Ok(dir.to_string_lossy().into_owned())
}

/// 打开当前数据根（默认安装目录下 `data\`，改过自定义目录时打开自定义目录）。
#[tauri::command]
pub fn open_data_dir() -> Result<(), String> {
    let p = crate::paths::data_root();
    if !p.is_dir() {
        std::fs::create_dir_all(&p).map_err(|e| format!("创建数据目录失败: {e}"))?;
    }
    open_path_reliable(&p)
}

/// 打开数据目录里的「说明.html」：讲清每个子目录是什么、能不能删。
/// 与数据目录自述文件同源（data_readme::ensure 保证存在），没有 html 时退回「说明.txt」。
#[tauri::command]
pub fn open_data_readme() -> Result<(), String> {
    let dir = crate::paths::data_root();
    if !dir.is_dir() {
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    }
    crate::data_readme::ensure(&dir);
    let html = dir.join(crate::data_readme::HTML_NAME);
    let txt = dir.join(crate::data_readme::TXT_NAME);
    let file = if html.is_file() {
        html
    } else if txt.is_file() {
        txt
    } else {
        return Err("数据目录说明文件不存在".into());
    };
    open_path_reliable(&file)
}

#[derive(serde::Serialize)]
pub struct UpdateCheck {    pub ok: bool,
    pub newer: bool,
    pub current: String,
    pub latest: String,
    pub url: String,
    pub message: Option<String>,
}

/// 从 JSON 文本里取第一个 `"key":"..."` 的字符串值（只为读 Release 的两个字段，不引入 JSON 依赖）
fn json_str_field(body: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\":\"", key);
    let start = body.find(&pat)? + pat.len();
    let rest = &body[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// 版本号比较：去掉前缀 v，按 . 分段的数字逐段比；段数不同时缺的按 0 处理。
fn version_newer(latest: &str, current: &str) -> bool {
    fn parts(v: &str) -> Vec<u64> {
        v.trim()
            .trim_start_matches(['v', 'V'])
            .split(['.', '-', '+'])
            .map(|s| s.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let a = parts(latest);
    let b = parts(current);
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 检查更新：读 GitHub Release 的最新 tag 与当前版本比较，只比对不下载、不安装。
#[tauri::command]
pub fn check_update() -> Result<UpdateCheck, String> {
    const API: &str = "https://api.github.com/repos/CYWL01/InfoCard/releases/latest";
    let current = env!("CARGO_PKG_VERSION").to_string();
    // 用系统自带的 curl（Windows 10+ 内置）取 JSON：项目没有 HTTP 依赖，
    // 也为避免 WebView 里跨域被 api.github.com 拦住。
    let out = std::process::Command::new("curl.exe")
        .args([
            "-sL",
            "--ssl-no-revoke",
            "--max-time",
            "15",
            "-H",
            "User-Agent: InfoCard-UpdateCheck",
            "-H",
            "Accept: application/vnd.github+json",
            API,
        ])
        .output();
    let body = match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        Ok(o) => {
            return Ok(UpdateCheck {
                ok: false,
                newer: false,
                current,
                latest: String::new(),
                url: String::new(),
                message: Some(format!("请求失败（curl 退出码 {:?}）", o.status.code())),
            })
        }
        Err(e) => {
            return Ok(UpdateCheck {
                ok: false,
                newer: false,
                current,
                latest: String::new(),
                url: String::new(),
                message: Some(format!("无法调用 curl：{e}")),
            })
        }
    };
    let tag = json_str_field(&body, "tag_name").unwrap_or_default();
    if tag.is_empty() {
        let msg = json_str_field(&body, "message")
            .unwrap_or_else(|| "Release 信息解析失败（可能是网络受限）".to_string());
        return Ok(UpdateCheck {
            ok: false,
            newer: false,
            current,
            latest: String::new(),
            url: String::new(),
            message: Some(msg),
        });
    }
    let url = json_str_field(&body, "html_url")
        .unwrap_or_else(|| "https://github.com/CYWL01/InfoCard/releases".to_string());
    let newer = version_newer(&tag, &current);
    Ok(UpdateCheck {
        ok: true,
        newer,
        current,
        latest: tag,
        url,
        message: None,
    })
}

#[tauri::command]
pub fn delete_entry(state: State<AppState>, id: i64) -> Result<(), String> {
    // 先取出图片路径，再物理删除条目（审计 B9/B2：删除不能只在 DB 里“假删”）
    let image_path = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let (_, _text, img, _files) = db
            .entry(id)
            .map_err(|e| e.to_string())?
            .unwrap_or_else(|| (String::new(), None, None, None));
        db.delete_entry(id).map_err(|e| e.to_string())?;
        img
    };
    state.search.delete(id).ok();
    // 立即 commit：让删除在索引里也落盘（否则崩溃后未提交的 delete 丢失，索引会残留已删条目）
    let _ = state.search.commit();
    if let Some(p) = image_path {
        let _ = std::fs::remove_file(&p);
    }
    notify_clipboard(&state);
    Ok(())
}

#[tauri::command]
pub fn favorite_entry(state: State<AppState>, id: i64, favorite: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.set_favorite(id, favorite).map_err(|e| e.to_string())?;
    notify_clipboard(&state);
    Ok(())
}

/// 剪贴板条目置顶（只影响列表排序：pinned DESC 在最前，与收藏是两个独立标记）。
#[tauri::command]
pub fn pinned_entry(state: State<AppState>, id: i64, pinned: bool) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.set_pinned(id, pinned).map_err(|e| e.to_string())?;
    notify_clipboard(&state);
    Ok(())
}

/// 清空全部（审计 B2）：语义 = **全删**。
///
/// 同步清理四处，避免长时间运行后 DB/索引/磁盘无界增长：
/// 1. DB：物理 DELETE 所有条目（含收藏），返回被引用的图片路径；
/// 2. 全文索引：DB 已无行，用 `rebuild_from_db` 删除全部文档并 commit（旧实现只软删 SQL 行，索引永远留着）；
/// 3. 磁盘：删除 DB 引用过的图片 + 回收 images 目录里的孤儿 `ic_clip_*.png`；
/// 4. OCR 结果缓存：`data/cache/ocr` 下的条目与源图一并清空（与「清理 OCR 缓存」同一套逻辑）。
/// 保留 OCR 模型、配置（settings.json/kv）与备份文件，不动模型目录、`logs/` 等目录。
#[tauri::command]
pub fn clear_all(state: State<AppState>) -> Result<(), String> {
    let image_paths = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let image_paths = db.clear_all().map_err(|e| {
            crate::log::log(&format!("[clear_all] 物理删除失败: {e}"));
            crate::log::flush();
            e.to_string()
        })?;
        // 搜索索引同步清空：DB 已无行，重建即“删除全部文档 + commit”。
        // （search.rs 不在本批可改范围，复用现有 rebuild_from_db 完成清空）
        if let Err(e) = state.search.rebuild_from_db(&db) {
            crate::log::log(&format!("[clear_all] 清空搜索索引失败: {e}"));
        }
        image_paths
    };

    let mut removed = 0usize;
    for p in &image_paths {
        if std::fs::remove_file(p).is_ok() {
            removed += 1;
        }
    }
    // DB 已清空 → 当前无任何引用，images 目录里的 ic_clip_* 视为孤儿。
    // 但要保护“刚写入、DB 尚未插入”的图片（捕获线程正在处理），避免清空与捕获并发
    // 导致条目存在但图片已被删。这里把近 120s 内修改过的文件视为受保护。
    let images_dir = crate::paths::images_dir();
    let mut protected: std::collections::HashSet<String> = std::collections::HashSet::new();
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(120))
        .unwrap_or(std::time::UNIX_EPOCH);
    if let Ok(rd) = std::fs::read_dir(&images_dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            let is_own = p
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with("ic_clip_"))
                .unwrap_or(false);
            if !is_own {
                continue;
            }
            let recent = ent
                .metadata()
                .and_then(|m| m.modified())
                .map(|t| t >= cutoff)
                .unwrap_or(false);
            if recent {
                protected.insert(p.to_string_lossy().into_owned());
            }
        }
    }
    removed += crate::paths::gc_orphan_images(&images_dir, &protected);
    // 清空全部 = 条目 + 图片 + OCR 缓存一起清（用户约定：不用再单独点“清理 OCR 缓存”）
    if let Err(e) = crate::ocr_cache::clear_files() {
        crate::log::log(&format!("[clear_all] 清理 OCR 缓存失败: {e}"));
    }
    if let Some(app) = state.app_handle.lock().ok().and_then(|g| g.clone()) {
        let _ = app.emit("ocr-cache-updated", serde_json::json!({ "cacheKey": null }));
    }
    crate::log::log(&format!(
        "[clear_all] 已清空全部：条目 + 搜索索引 + 图片({removed} 个) + OCR 缓存"
    ));
    crate::log::flush();
    notify_clipboard(&state);
    Ok(())
}

/// 按勾选类别清空数据：entries / cards / stash / logs / ocr
#[tauri::command]
pub fn clear_selected_data(state: State<AppState>, parts: Vec<String>) -> Result<(), String> {
    let want = |k: &str| parts.iter().any(|p| p == k);
    let mut cleared: Vec<&str> = Vec::new();

    if want("entries") {
        let image_paths = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            let image_paths = db.clear_all().map_err(|e| e.to_string())?;
            if let Err(e) = state.search.rebuild_from_db(&db) {
                crate::log::log(&format!("[clear_selected_data] 重建搜索索引失败: {e}"));
            }
            image_paths
        };
        for p in &image_paths {
            let _ = std::fs::remove_file(p);
        }
        let images_dir = crate::paths::images_dir();
        let cutoff = std::time::SystemTime::now()
            .checked_sub(std::time::Duration::from_secs(120))
            .unwrap_or(std::time::UNIX_EPOCH);
        let mut protected: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Ok(rd) = std::fs::read_dir(&images_dir) {
            for ent in rd.flatten() {
                let p = ent.path();
                let is_own = p.file_name().and_then(|n| n.to_str())
                    .map(|n| n.starts_with("ic_clip_")).unwrap_or(false);
                if !is_own { continue; }
                let recent = ent.metadata().and_then(|m| m.modified()).map(|t| t >= cutoff).unwrap_or(false);
                if recent { protected.insert(p.to_string_lossy().into_owned()); }
            }
        }
        crate::paths::gc_orphan_images(&images_dir, &protected);
        notify_clipboard(&state);
        cleared.push("entries");
    }

    if want("cards") {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.conn().execute("DELETE FROM cards", []).map_err(|e| e.to_string())?;
        cleared.push("cards");
    }

    if want("stash") {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.conn().execute("DELETE FROM stash", []).map_err(|e| e.to_string())?;
        db.conn().execute("DELETE FROM stash_group", []).map_err(|e| e.to_string())?;
        cleared.push("stash");
        let dir = crate::paths::stash_dir();
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
        }
        notify_clipboard(&state);
    }

    if want("logs") {
        clear_logs()?;
        cleared.push("logs");
    }

    if want("ocr") {
        crate::ocr_cache::clear_files().map_err(|e| e.to_string())?;
        if let Some(app) = state.app_handle.lock().ok().and_then(|g| g.clone()) {
            let _ = app.emit("ocr-cache-updated", serde_json::json!({ "cacheKey": null }));
        }
        cleared.push("ocr");
    }

    crate::log::log(&format!("[clear_selected_data] 已清空：{}", cleared.join(", ")));
    crate::log::flush();
    Ok(())
}

#[tauri::command]
pub fn get_entry_text(state: State<AppState>, id: i64) -> Result<Option<String>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.entry(id)
        .map_err(|e| e.to_string())
        .map(|opt| opt.and_then(|(_kind, text, _img, _files)| text))
}

/// 用 VS Code 编辑代码条目：写入临时的 <id>.<ext> 文件，打开编辑器等待关闭，
/// 读回内容并更新数据库（含搜索索引）。
/// 用语言检测模型的结果更新条目的语言（kind 变为 code:{lang}），同步搜索索引，返回新 kind。
#[tauri::command]
pub fn set_entry_kind(state: State<AppState>, id: i64, lang: String) -> Result<String, String> {
    if lang.is_empty()
        || lang.len() > 40
        || !lang
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err("非法的语言名".to_string());
    }
    let (kind, text, _img, _files) = state
        .db
        .lock()
        .map_err(|e| e.to_string())?
        .entry(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在".to_string())?;
    if !kind.starts_with("code") {
        return Err("该条目不是代码类型".to_string());
    }
    let new_kind = format!("code:{lang}");
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.set_kind(id, &new_kind).map_err(|e| e.to_string())?;
    }
    let t = text.unwrap_or_default();
    state
        .search
        .upsert(id, &new_kind, &t, "")
        .map_err(|e| e.to_string())?;
    state.search.commit().ok();
    notify_clipboard(&state);
    Ok(new_kind)
}

/// 编辑器加载的内容
#[derive(serde::Serialize)]
pub struct EntryContent {
    pub kind: String,
    pub text: String,
    pub html: Option<String>,
    pub image_path: Option<String>,
    /// 该条目上次是否置顶窗口（编辑器窗口关掉重开据此恢复）
    #[serde(default)]
    pub on_top: bool,
}

/// 读取条目类型、文本与 HTML 源码（内嵌编辑器加载用）
#[tauri::command]
pub fn get_entry_content(
    state: State<AppState>,
    id: i64,
) -> Result<EntryContent, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let row = db
        .entry(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在".to_string())?;
    let (kind, _text, _img, _files) = row;
    let image_path = _img;
    let on_top = db.on_top(id).unwrap_or(false);
    let (text, html) = db
        .get_content(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在或已被删除".to_string())?;
    Ok(EntryContent { kind, text, html, image_path, on_top })
}

/// 记录条目级置顶窗口状态（编辑器标题栏图钉按钮调用）
#[tauri::command]
pub fn set_entry_on_top(state: State<AppState>, id: i64, on: bool) -> Result<bool, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.set_on_top(id, on).map_err(|e| e.to_string())?;
    Ok(on)
}

/// 公式屏幕键盘：独立的 Tauri 窗口（可拖、可跨显示器、随主窗关）。
/// 窗口在启动阶段已于主线程预创建为隐藏态，这里只负责定位、显示与聚焦，
/// 避免在同步 IPC 命令里现场建 WebView2 导致 Windows 主线程死锁、窗口空白。
#[tauri::command]
pub fn open_math_keyboard(app: tauri::AppHandle, x: Option<f64>, y: Option<f64>) -> Result<(), String> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("math-keyboard") {
        if let (Some(x), Some(y)) = (x, y) {
            let _ = win.set_position(tauri::LogicalPosition::new(x, y));
        }
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    // Fallback for unexpected config omissions: still defer creation to the main thread.
    let app2 = app.clone();
    app.run_on_main_thread(move || {
        let mut builder = tauri::WebviewWindowBuilder::new(
            &app2,
            "math-keyboard",
            tauri::WebviewUrl::App("index.html".into()),
        );
        if let Some(directory) = crate::webview_data_directory() {
            builder = builder.data_directory(directory);
        }
        builder = builder
            .title("InfoCard 公式键盘")
            .decorations(false)
            .transparent(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(true)
            .inner_size(560.0, 300.0);
        if let (Some(x), Some(y)) = (x, y) {
            builder = builder.position(x, y);
        }
        match builder.build() {
            Ok(win) => {
                crate::mark_tool_window(&win);
                let _ = win.show();
                let _ = win.set_focus();
            }
            Err(e) => crate::log::log(&format!("[mathkbd] fallback create failed: {e}")),
        }
    })
    .map_err(|e| format!("调度公式键盘窗口创建失败: {e}"))
}

/// 关闭公式键盘窗口（公式弹窗关闭 / 键盘自带关闭按钮）：只隐藏，保留 WebView 供复用。
#[tauri::command]
pub fn close_math_keyboard(app: tauri::AppHandle) {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("math-keyboard") {
        let _ = win.hide();
    }
}

#[tauri::command]
pub fn get_entry(state: State<AppState>, id: i64) -> Result<Option<crate::models::ClipboardEntry>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.get_entry_full(id).map_err(|e| e.to_string())
}

/// 保存内嵌编辑器结果：更新 text/html，重新分类 kind，同步 hash 与搜索索引。
/// 返回生效的条目 id：若保存后内容与既有行完全一致，则合并到该行并返回其 id。
#[tauri::command]
pub fn save_entry_text(
    state: State<AppState>,
    id: i64,
    text: String,
    html: Option<String>,
    lock_kind: Option<bool>,
) -> Result<i64, String> {
    let new_hash = crate::clipboard::hash_text(&text);
    let now = Utc::now().timestamp_millis();
    let new_kind;
    let new_tags;
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let source = db
            .get_source(id)
            .map_err(|e| e.to_string())?
            .unwrap_or_default();
        let original_kind = db
            .entry(id)
            .map_err(|e| e.to_string())?
            .map(|r| r.0)
            .unwrap_or_default();
        // 令牌类型锁定（策略 A）：token 编辑保存后强制沿用原类型，
        // 不因富文本 HTML 或代码特征被重新判成 rich/code。
        new_kind = if lock_kind.unwrap_or(false) && original_kind == "token" {
            "token".to_string()
        } else {
            crate::clipboard::classify_kind(&text, html.as_deref(), &source)
        };
        let tags_vec = crate::clipboard::classify_tags(&text, html.as_deref(), &new_kind, &source);
        new_tags = serde_json::to_string(&tags_vec).unwrap_or_else(|_| "[]".into());
        // 内容已被另一行占用 → 合并：删除当前行，刷新幸存行后返回其 id
        if let Some(other_id) = db
            .find_id_by_hash_excluding(&new_hash, id)
            .map_err(|e| e.to_string())?
        {
            db.delete_entry(id).map_err(|e| e.to_string())?;
            let _ = db.touch_entry(other_id, now);
            drop(db);
            state.search.delete(id).ok();
            let _ = state.search.commit();
            notify_clipboard(&state);
            return Ok(other_id);
        }
        db.update_entry_content_hash(
            id,
            &text,
            html.as_deref(),
            text.len() as i64,
            &new_kind,
            &new_hash,
            &new_tags,
        )
        .map_err(|e| e.to_string())?;
    }
    state
        .search
        .upsert(id, &new_kind, &text, html.as_deref().unwrap_or(""))
        .map_err(|e| e.to_string())?;
    state.search.commit().map_err(|e| e.to_string())?;
    notify_clipboard(&state);
    Ok(id)
}

#[tauri::command]
pub fn paste_entry(state: State<AppState>, id: i64, mode: Option<String>) -> Result<bool, String> {
    paste_entry_impl(state.inner(), id, mode.as_deref().unwrap_or("paste"))
}

/// 粘贴实现（列表命令与 Alt+数字热键共用）：先写系统剪贴板，再向目标窗口发送粘贴。
pub fn paste_entry_impl(state: &AppState, id: i64, mode: &str) -> Result<bool, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let row = db
        .entry(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在".to_string())?;
    let (kind, text, image_path, files_json) = row;

    // 粘贴写回剪贴板：监听线程只按 hash 定位已有条目，不改顺序、不新增记录
    crate::clipboard::mark_no_touch();
    let wrote = if kind == "image" {
        match image_path {
            Some(path) => match mode {
                "path" => crate::clipboard::write_text_to_clipboard(&path),
                "filename" => {
                    let name = std::path::Path::new(&path)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| path.clone());
                    crate::clipboard::write_text_to_clipboard(&name)
                }
                _ => crate::clipboard::write_image_to_clipboard(&path),
            },
            None => false,
        }
    } else if kind == "file" && mode == "file" {
        match files_json {
            Some(json) => {
                let files: Vec<String> = serde_json::from_str(&json).unwrap_or_default();
                let refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
                crate::clipboard::write_file_drop_to_clipboard(&refs)
            }
            None => false,
        }
    } else {
        crate::clipboard::write_text_to_clipboard(text.as_deref().unwrap_or(""))
    };
    if !wrote {
        crate::clipboard::clear_no_touch();
    }

    let target = state.target_hwnd.load(std::sync::atomic::Ordering::SeqCst);
    if target != 0 {
        // 列表已写剪贴板后，向目标窗口发送粘贴
        return Ok(crate::paste::paste_into(target));
    }
    Ok(false)
}

/// 前端把「当前可见列表」的 id 顺序同步过来（含搜索/筛选），
/// Alt+1~Alt+0 用它定位第 N 条，保证与用户看到的一致。
#[tauri::command]
pub fn set_paste_order(state: State<AppState>, ids: Vec<i64>) {
    if let Ok(mut v) = state.paste_order.lock() {
        *v = ids;
    }
}

/// 解析第 idx 条（0 基）的条目 id：优先用前端同步的可见列表；
/// 窗口从未打开（列表为空）时回退到默认的时间倒序。
fn entry_id_at(state: &AppState, idx: usize) -> Option<i64> {
    if let Ok(v) = state.paste_order.lock() {
        if let Some(id) = v.get(idx) {
            return Some(*id);
        }
    }
    let db = state.db.lock().ok()?;
    let (entries, _, _) = state
        .search
        .search_keyset_range(
            &db,
            "",
            None,
            false,
            false,
            false,
            1,
            (idx + 1) as i64,
            None,
            None,
            None,
            None,
        )
        .ok()?;
    entries.get(idx).map(|e| e.id)
}

/// 该往哪个窗口粘贴：前台是别的程序就用它；前台是 InfoCard 自己的窗口时，
/// 用「唤起/打开窗口之前」记录的目标窗口（用户此刻正看着列表）。
fn foreground_target(state: &AppState) -> isize {
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_invalid() {
            return state.target_hwnd.load(std::sync::atomic::Ordering::SeqCst);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, Some(&mut pid));
        if pid == GetCurrentProcessId() {
            state.target_hwnd.load(std::sync::atomic::Ordering::SeqCst)
        } else {
            fg.0 as isize
        }
    }
}

/// Alt+数字：直接把第 idx+1 条粘贴到目标窗口。
/// 返回 Err 时调用方要把原因告诉用户——静默失败正是之前「命中但不粘贴」的成因。
pub fn alt_paste_by_index(state: &AppState, idx: usize) -> Result<(), String> {
    let Some(id) = entry_id_at(state, idx) else {
        let msg = format!("剪贴板第 {} 条不存在", idx + 1);
        crate::log::log(&format!("[alt-paste] {msg}，已忽略"));
        return Err(msg);
    };
    let target = foreground_target(state);
    if target == 0 {
        crate::log::log("[alt-paste] 没有可粘贴的目标窗口");
        return Err("没有可粘贴的目标窗口".into());
    }
    state
        .target_hwnd
        .store(target, std::sync::atomic::Ordering::SeqCst);
    match paste_entry_impl(state, id, "paste") {
        Ok(true) => Ok(()),
        Ok(false) => {
            crate::log::log(&format!(
                "[alt-paste] Alt+{} -> entry {id} 未送达 target={target}",
                if idx == 9 { 0 } else { idx + 1 }
            ));
            Err("内容已复制到剪贴板，但目标窗口没有接收粘贴".into())
        }
        Err(e) => {
            crate::log::log(&format!("[alt-paste] 失败: {e}"));
            Err(e)
        }
    }
}

/// 仅复制到系统剪贴板(不向任何窗口输入),供"复制"按钮使用
#[tauri::command]
pub fn copy_entry(state: State<AppState>, id: i64) -> Result<bool, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let row = db
        .entry(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "条目不存在".to_string())?;
    let (kind, text, image_path, files_json) = row;
    if kind == "image" {
        if let Some(path) = image_path {
            crate::clipboard::write_image_to_clipboard(&path);
        }
    } else if kind == "file" {
        if let Some(json) = files_json {
            let files: Vec<String> = serde_json::from_str(&json).unwrap_or_default();
            let refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
            crate::clipboard::write_file_drop_to_clipboard(&refs);
        }
    } else {
        crate::clipboard::write_text_to_clipboard(text.as_deref().unwrap_or(""));
    }
    Ok(true)
}

#[tauri::command]
pub fn record_target(state: State<AppState>) -> Result<(), String> {
    crate::paste::record_target_window(&state.target_hwnd);
    Ok(())
}

/// 把任意文本写入系统剪贴板并向目标窗口粘贴；不写入剪贴板历史
#[tauri::command]
pub fn paste_text(state: State<AppState>, text: String) -> Result<bool, String> {
    // 同一条通路：粘贴写回不写历史、不动顺序
    crate::clipboard::mark_no_touch();
    if !crate::clipboard::write_text_to_clipboard(&text) {
        crate::clipboard::clear_no_touch();
        return Err("写入剪贴板失败".into());
    }
    let target = state.target_hwnd.load(std::sync::atomic::Ordering::SeqCst);
    if target != 0 {
        return Ok(crate::paste::paste_into(target));
    }
    Ok(true)
}

#[tauri::command]
pub fn add_manual_clipboard(state: State<AppState>, text: String, kind: Option<String>) -> Result<i64, String> {
    let kind = kind.unwrap_or_else(|| "text".into());
    let hash = hash_text(&text);
    let ts = Utc::now().timestamp_millis();
    let tags_vec = crate::clipboard::classify_tags(&text, None, &kind, "手动");
    let tags_json = serde_json::to_string(&tags_vec).unwrap_or_else(|_| "[]".into());
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let id = db
        .upsert_entry(&kind, &hash, Some(&text), None, None, None, "手动", ts, text.len() as i64, &tags_json)
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| db.ids_by_hash(&hash).unwrap_or(Some(0)).unwrap_or(0));
    drop(db);
    state.search.upsert(id, &kind, &text, "").ok();
    state.search.commit().ok();
    Ok(id)
}

#[tauri::command]
pub fn import_files(state: State<AppState>, paths: Vec<String>) -> Result<i64, String> {
    let text = paths.join("\n");
    let hash = hash_text(&text);
    let files_json = serde_json::to_string(&paths).map_err(|e| e.to_string())?;
    let ts = Utc::now().timestamp_millis();
    let tags_vec = crate::clipboard::classify_tags(&text, None, "file", "拖入");
    let tags_json = serde_json::to_string(&tags_vec).unwrap_or_else(|_| "[]".into());
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let id = db
        .upsert_entry("file", &hash, Some(&text), None, None, Some(&files_json), "拖入", ts, text.len() as i64, &tags_json)
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| db.ids_by_hash(&hash).unwrap_or(Some(0)).unwrap_or(0));
    drop(db);
    state.search.upsert(id, "file", &text, "").ok();
    state.search.commit().ok();
    notify_clipboard(&state);
    Ok(id)
}

#[tauri::command]
pub fn get_settings(_state: State<AppState>) -> Result<serde_json::Value, String> {
    let s = crate::settings::load();
    Ok(serde_json::json!({
        "mask_sensitive": s.mask_sensitive,
        "stash_mask_sensitive": s.stash_mask_sensitive,
        "autohide": s.autohide,
        "winv_takeover": s.winv_takeover,
        "autostart": crate::autostart::is_enabled(),
        "default_watermark_id": s.default_watermark_id,
        "default_watermark_mode": s.default_watermark_mode,
        "clipboard_w": s.clipboard_w,
        "clipboard_h": s.clipboard_h,
        "infocard_narrow_w": s.infocard_narrow_w,
        "infocard_narrow_h": s.infocard_narrow_h,
        "infocard_wide_w": s.infocard_wide_w,
        "infocard_wide_h": s.infocard_wide_h,
        // 快速粘贴的 10 个自定义键位：设置页刷新后要能还原用户改过的组合
        "alt_paste_keys": s.alt_paste_keys,
        "alt_paste_enabled": s.alt_paste_enabled,
    }))
}

#[tauri::command]
pub fn set_settings(
    app: tauri::AppHandle,
    _state: State<AppState>,
    mask_sensitive: Option<bool>,
    stash_mask_sensitive: Option<bool>,
    autohide: Option<bool>,
    winv_takeover: Option<bool>,
    default_watermark_id: Option<String>,
    default_watermark_mode: Option<String>,
    clipboard_w: Option<i64>,
    clipboard_h: Option<i64>,
    infocard_narrow_w: Option<i64>,
    infocard_narrow_h: Option<i64>,
    infocard_wide_w: Option<i64>,
    infocard_wide_h: Option<i64>,
) -> Result<(), String> {
    if let Some(v) = &default_watermark_mode {
        if v != "tile" && v != "single" {
            return Err(format!("无效的水印默认模式: {v}"));
        }
    }
    // 窗口尺寸范围校验：宽 320..=3840，高 400..=2160（逻辑像素）
    for (label, w, h) in [
        ("剪贴板", clipboard_w, clipboard_h),
        ("信息卡片窄列", infocard_narrow_w, infocard_narrow_h),
        ("信息卡片宽版", infocard_wide_w, infocard_wide_h),
    ] {
        if let Some(w) = w {
            if !(320..=3840).contains(&w) {
                return Err(format!("{label}宽度需在 320–3840 之间"));
            }
        }
        if let Some(h) = h {
            if !(400..=2160).contains(&h) {
                return Err(format!("{label}高度需在 400–2160 之间"));
            }
        }
    }
    if let Some(w) = winv_takeover {
        // 先写注册表，失败则不落盘（开关由调用方回滚 UI）
        crate::winv::apply(w)?;
        crate::settings::update(|s| s.winv_takeover = w)?;
        crate::hotkey::WINV_TAKEOVER.store(w, std::sync::atomic::Ordering::Relaxed);
    }
    crate::settings::update(|s| {
        if let Some(v) = mask_sensitive {
            s.mask_sensitive = v;
        }
        if let Some(v) = stash_mask_sensitive {
            s.stash_mask_sensitive = v;
        }
        if let Some(v) = autohide {
            s.autohide = v;
        }
        if let Some(v) = default_watermark_id {
            s.default_watermark_id = v;
        }
        if let Some(v) = default_watermark_mode {
            s.default_watermark_mode = v;
        }
        if let Some(v) = clipboard_w {
            s.clipboard_w = Some(v);
        }
        if let Some(v) = clipboard_h {
            s.clipboard_h = Some(v);
        }
        if let Some(v) = infocard_narrow_w {
            s.infocard_narrow_w = Some(v);
        }
        if let Some(v) = infocard_narrow_h {
            s.infocard_narrow_h = Some(v);
        }
        if let Some(v) = infocard_wide_w {
            s.infocard_wide_w = Some(v);
        }
        if let Some(v) = infocard_wide_h {
            s.infocard_wide_h = Some(v);
        }
    })?;
    let _ = app.emit("wm-changed", ());
    Ok(())
}

/// 开机自启：直接写/删 HKCU Run 键（真实状态以注册表为准，不进 settings.json）
#[tauri::command]
pub fn set_autostart(_state: State<AppState>, enable: bool) -> Result<bool, String> {
    crate::autostart::set(enable)?;
    Ok(crate::autostart::is_enabled())
}

/// 前端诊断日志（release 下 webview console 不可见，经此落盘）
#[tauri::command]
pub fn log_line(msg: String) {
    // 挂载/可见信号仍用于主窗自愈，但不再写入日志文件（每个窗口每次挂载都会上报）。
    if msg.contains("App mounted label=main") {
        crate::MAIN_PAGE_LOADED.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    if msg.contains("App visible label=main") {
        crate::MAIN_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    if msg.starts_with("App mounted label=") || msg.starts_with("App visible label=") {
        return;
    }
    crate::log::log(&format!("[js] {msg}"));
}

/// 前端业务操作日志：写入 app.log，供设置页「日志显示区」读取
#[tauri::command]
pub fn log_event(tag: String, detail: String) {
    crate::log::log(&format!("[{tag}] {detail}"));
}

#[derive(serde::Serialize, Clone)]
pub struct LogLine {
    pub ts: String,
    pub level: String,
    pub action: String,
    pub detail: String,
}

fn parse_log_line(raw: &str) -> LogLine {
    let s = raw.trim();
    let mut ts = String::new();
    let mut rest = s.to_string();
    if let Some(open) = rest.find('[') {
        if let Some(close) = rest[open..].find(']') {
            let end = open + close;
            ts = rest[open + 1..end].to_string();
            rest = rest[end + 1..].trim_start().to_string();
        }
    }
    let mut action = String::new();
    let mut detail = rest;
    if let Some(open) = detail.find('[') {
        if let Some(close) = detail[open..].find(']') {
            let end = open + close;
            action = detail[open + 1..end].to_string();
            detail = detail[end + 1..].trim_start().to_string();
        }
    }
    let level = classify_log_level(&action, &detail).to_string();
    LogLine { ts, level, action, detail }
}

/// 运行日志分级（2026-12-28）：
/// - error：失败/异常/崩溃，必须能被定位；
/// - warn：自动降级、回退、跳过、重试等「还能用但发生异常」的情况；
/// - info：少量关键状态变化（启动、清空数据、备份导入、模型下载、索引重建、迁移等）。
fn classify_log_level(action: &str, detail: &str) -> &'static str {
    let hay = format!("{action} {detail}").to_lowercase();
    let has = |keys: &[&str]| keys.iter().any(|k| hay.contains(k));
    if has(&[
        "失败", "错误", "异常", "不可写", "未送达", "error", "fail", "panic", "crash", "refused",
        "not found",
    ]) {
        "error"
    } else if has(&[
        "回退", "fallback", "降级", "警告", "超时", "重试", "忽略", "无效", "跳过", "未找到",
        "未挂载", "空白页", "没有可粘贴", "warn", "slow", "guard", "skipped", "no content",
    ]) {
        "warn"
    } else {
        "info"
    }
}

/// 旧版本已经写进 app.log 的高频噪声（2026-12-28 之前）：读取展示时直接跳过。
/// 只认旧版特有的文案，正常错误/警告（含 fail / 失败 / 回退等）一律保留。
fn is_legacy_log_noise(line: &LogLine) -> bool {
    let action = line.action.as_str();
    let detail = line.detail.as_str();
    // 旧版设置页「任意点击都记日志」的埋点：动作标签是中文菜单/板块名；业务标签均为 ASCII。
    if !action.is_empty() && action.chars().any(|c| !c.is_ascii()) {
        return true;
    }
    match action {
        "app" => detail == "autostart 启动，隐藏主窗",
        "main" => detail.starts_with("bring visible=") || detail.starts_with("bring 调用完成"),
        "tray" => detail.starts_with("左键切换："),
        "pin" => {
            detail.starts_with("pool warm label=")
                || detail.starts_with("close_all n=")
                || detail.starts_with("清理遗留贴图 ")
        }
        "shot" => {
            detail.starts_with("temp dir = ")
                || detail == "dwm transitions disabled"
                || detail.starts_with("warmup ms=")
                || detail.starts_with("capture_ms=")
                || detail.starts_with("show ")
                || detail == "late frontend ready, re-emit prepare"
                || detail.starts_with("pick windows=")
                || detail.starts_with("freeze memory ")
                || detail == "cancel"
                || detail.starts_with("altq ")
                || detail.starts_with("清理过期临时截图 ")
                || (detail.starts_with("finish ")
                    && !detail.contains("fail")
                    && !detail.contains("error")
                    && !detail.contains("slow"))
        }
        "js" => {
            detail.starts_with("App mounted label=")
                || detail.starts_with("App visible label=")
                || detail == "[shot-ui] long first frame baseline set"
                || detail.starts_with("[shot-ui] long offset=")
                || detail.starts_with("[export] layout json blocks=")
                || (detail.starts_with("[shot-ui] finish ")
                    && !detail.contains("error")
                    && !detail.contains("fail")
                    && !detail.contains("slow")
                    && !detail.contains("watchdog"))
        }
        "hotkey" => {
            detail.starts_with("updated ")
                || detail.starts_with("alt-paste keys updated ")
                || detail.starts_with("alt-paste registered=")
                || detail.starts_with("pin toggle shortcut=")
                || detail.starts_with("enabled kind=")
                || detail == "win shortcut win-up swallowed + released"
                || detail == "show shortcut triggered"
                || detail == "键盘钩子已安装"
                || detail == "鼠标钩子已安装"
        }
        "hotkey-diag" => true,
        "autostart" => detail.starts_with("set "),
        "brand" => detail.starts_with("app icon fixed=") || detail.starts_with("shortcuts icon="),
        "page" => true,
        "scope" => {
            (detail.starts_with("allow_directory")
                && (detail.ends_with(" ok") || detail.contains(" ok (")))
                || (detail.starts_with("is_allowed(") && detail.ends_with("= true"))
        }
        "repair_hashes" => detail.contains("已清扫过"),
        "search" => detail.contains("index up-to-date"),
        "migrate" => detail.starts_with("图片重定位 prefix="),
        "bg" => {
            detail.starts_with("added ")
                || detail == "builtin wallpaper seeded"
                || detail.starts_with("rescan added=")
        }
        "wm" => {
            detail.starts_with("save text ")
                || detail.starts_with("save image ")
                || detail.starts_with("delete id=")
                || detail.starts_with("rescan added=")
        }
        "entry" => detail.starts_with("删除条目 "),
        "card" => detail.starts_with("删除信息卡片 "),
        "stash" => {
            detail.starts_with("删除资料夹条目 ") || detail.starts_with("批量删除资料夹条目 ")
        }
        "stash-new" => detail == "窗口已销毁，按配置重建",
        "index" => detail == "搜索索引已重建",
        "maint" => detail.starts_with("清理孤儿图片 "),
        "seed" => detail.starts_with("已注入 ") || detail.starts_with("磁盘标记触发"),
        "editor" => detail == "entry-editor 窗口不存在" || detail.starts_with("open id="),
        "paste" => detail.starts_with("Ctrl+V 已注入"),
        _ => false,
    }
}

/// 读取最近 N 条操作日志（按时间倒序，含轮转文件）。
#[tauri::command]
pub fn get_logs(limit: Option<usize>) -> Result<Vec<LogLine>, String> {
    let dir = crate::paths::log_dir();
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with("app.log") {
                files.push(e.path());
            }
        }
    }
    // app.log 为当前文件，其后 .1/.2/.3 依次更旧
    files.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_string()));
    let limit = limit.unwrap_or(300).min(1000);
    // 只保留最近 limit 条：从最新文件末尾倒着读，凑够即停，
    // 避免每次轮询把全部轮转文件（最多 8MB）整体读进内存再反转。
    let mut lines: Vec<LogLine> = Vec::with_capacity(limit);
    for f in files {
        if lines.len() >= limit {
            break;
        }
        if let Ok(content) = std::fs::read_to_string(&f) {
            for l in content.lines().rev() {
                if l.trim().is_empty() {
                    continue;
                }
                let parsed = parse_log_line(l);
                // 旧版噪声不计入展示条数：过滤后再凑满 limit，老日志多时也能看到新的有效记录。
                if is_legacy_log_noise(&parsed) {
                    continue;
                }
                lines.push(parsed);
                if lines.len() >= limit {
                    break;
                }
            }
        }
    }
    Ok(lines)
}

/// 清空全部日志文件（保留文件本身，截断内容）。
#[tauri::command]
pub fn clear_logs() -> Result<(), String> {
    let dir = crate::paths::log_dir();
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with("app.log") {
                files.push(e.path());
            }
        }
    }
    for f in files {
        let _ = std::fs::write(&f, b"");
    }
    crate::log::flush();
    Ok(())
}

#[tauri::command]
pub fn get_last_export_at(state: State<AppState>) -> Result<Option<String>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    Ok(db.kv_get("last_export_at").ok().flatten())
}

/* ===== 备份导出进度 / 取消（V3） ===== */
use std::sync::atomic::{AtomicBool, Ordering};
static BACKUP_CANCEL: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn cancel_backup() {
    BACKUP_CANCEL.store(true, Ordering::SeqCst);
}

fn backup_cancelled() -> bool {
    BACKUP_CANCEL.load(Ordering::SeqCst)
}

fn emit_backup_progress(app: &tauri::AppHandle, done: usize, total: usize, phase: &str) {
    let _ = app.emit("backup-progress", serde_json::json!({
        "phase": phase, "done": done, "total": total,
        "percent": if total == 0 { 100 } else { (done * 100 / total).min(100) },
    }));
}

/// 备份面板统计：各类数量/体积 + 按 kind 细分（水印细分图片/文字）。只读、不构造完整 JSON。
#[tauri::command]
pub fn get_backup_stats(state: State<AppState>) -> Result<BackupStats, String> {
    let mut s = BackupStats::default();

    // 1. 剪贴板条目：按 kind 细分 + 图片字节
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let conn = db.conn();
        let mut stmt = conn
            .prepare("SELECT kind, text, html, image_path, COALESCE(files_json,'') FROM entries WHERE deleted=0")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?))
        }).map_err(|e| e.to_string())?;
        use std::collections::BTreeMap;
        let mut by_kind: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        for row in rows {
            let (kind, text, html, image_path, files_json) = row.map_err(|e| e.to_string())?;
            let mut bytes = text.map(|x| x.len() as i64).unwrap_or(0)
                + html.map(|x| x.len() as i64).unwrap_or(0)
                + files_json.len() as i64;
            if let Some(p) = image_path {
                if let Ok(m) = std::fs::metadata(&p) { bytes += (m.len() as i64) * 4 / 3; }
            }
            let e = by_kind.entry(kind).or_insert((0, 0));
            e.0 += 1; e.1 += bytes;
        }
        let kind_label = |k: &str| -> String {
            match k {
                "text" => "文本".into(), "rich" => "富文本".into(), "rtf" => "富文本".into(),
                "image" => "图片".into(), "file" => "文件".into(), "url" => "链接".into(),
                "netdisk" => "网盘".into(), "email" => "邮箱".into(), "phone" => "电话".into(),
                "token" => "令牌".into(), "code" => "代码".into(),
                k if k.starts_with("code:") => "代码".into(),
                other => other.to_string(),
            }
        };
        for (k, (c, b)) in by_kind {
            s.entries.parts.push(SubStat { key: k.clone(), label: kind_label(&k), count: c, bytes: b });
        }
        s.entries.parts.sort_by(|a, b| b.count.cmp(&a.count));
        s.entries.count = s.entries.parts.iter().map(|p| p.count).sum();
        s.entries.bytes = s.entries.parts.iter().map(|p| p.bytes).sum();
    }

    // 2. 信息卡片
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        if let Ok(rows) = db.list_cards() {
            s.cards.count = rows.len() as i64;
            s.cards.bytes = rows.iter().map(|(_id, data, name, _)| {
                name.len() as i64 + data.len() as i64
            }).sum();
            s.cards.parts.push(SubStat {
                key: "card".into(), label: "信息卡片".into(),
                count: s.cards.count, bytes: s.cards.bytes,
            });
        }
    }

    // 3. 水印：图片文件数 / 文字数 + 各自体积
    {
        let dir = crate::paths::images_dir().join("watermarks");
        let list: Vec<serde_json::Value> = std::fs::read_to_string(wm_index_path())
            .ok().and_then(|x| serde_json::from_str(&x).ok()).unwrap_or_default();
        let mut img_count = 0i64; let mut img_bytes = 0i64;
        let mut txt_count = 0i64; let mut txt_bytes = 0i64;
        for wm in &list {
            let kind = wm.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let meta = serde_json::to_string(wm).map(|x| x.len() as i64).unwrap_or(0);
            if kind == "image" {
                img_count += 1;
                if let Some(f) = wm.get("file").and_then(|v| v.as_str()) {
                    if let Ok(m) = std::fs::metadata(dir.join(f)) { img_bytes += m.len() as i64; }
                }
                img_bytes += meta;
            } else {
                txt_count += 1;
                txt_bytes += meta;
            }
        }
        s.watermarks.parts.push(SubStat { key: "file".into(), label: "图片水印".into(), count: img_count, bytes: img_bytes });
        s.watermarks.parts.push(SubStat { key: "text".into(), label: "文字水印".into(), count: txt_count, bytes: txt_bytes });
        s.watermarks.count = img_count + txt_count;
        s.watermarks.bytes = img_bytes + txt_bytes;
    }

    // 4. 背景图库
    {
        bg_migrate_legacy();
        let idx = bg_index_load();
        s.background.count = idx.items.len() as i64;
        s.background.bytes = idx.items.iter().map(|x| {
            let disk = std::fs::metadata(bg_gallery_dir().join(&x.file)).map(|m| m.len() as i64).unwrap_or(x.size);
            disk * 4 / 3
        }).sum();
        s.background.parts.push(SubStat {
            key: "custom".into(), label: "自定义背景".into(),
            count: s.background.count, bytes: s.background.bytes,
        });
    }

    // 5. 资料夹：条目 + 图片/文件副本体积
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        if let Ok(rows) = db.stash_list() {
            let mut star = 0i64;
            let mut img = 0i64;
            let mut file = 0i64;
            let mut text = 0i64;
            let mut bytes = 0i64;
            for r in &rows {
                let kind = r.1.as_str();
                let mut b = r.2.as_ref().map(|t| t.len() as i64).unwrap_or(0);
                if r.5 != 0 {
                    star += 1;
                }
                if let Some(p) = r.3.as_ref() {
                    if let Ok(m) = std::fs::metadata(p) {
                        b += m.len() as i64;
                    }
                }
                if let Some(j) = r.4.as_ref() {
                    if let Ok(items) = serde_json::from_str::<Vec<String>>(j) {
                        for p in items {
                            if let Ok(m) = std::fs::metadata(&p) {
                                b += m.len() as i64;
                            }
                        }
                    }
                }
                bytes += b;
                match kind {
                    "image" => img += 1,
                    "file" => file += 1,
                    _ => text += 1,
                }
            }
            s.stash.count = rows.len() as i64;
            s.stash.bytes = bytes;
            s.stash.parts.push(SubStat { key: "text".into(), label: "文本".into(), count: text, bytes: 0 });
            s.stash.parts.push(SubStat { key: "image".into(), label: "图片".into(), count: img, bytes: 0 });
            s.stash.parts.push(SubStat { key: "file".into(), label: "文件".into(), count: file, bytes: 0 });
            s.stash.parts.push(SubStat { key: "star".into(), label: "星标".into(), count: star, bytes: 0 });
        }
    }

    Ok(s)
}

/// v4 备份导出：四类可选（剪贴板 / 信息卡片 / 水印 / 背景图）。
/// options 中未勾选的类别，对应字段整个不写入 JSON。
#[tauri::command]
pub fn export_backup(
    app: tauri::AppHandle,
    state: State<AppState>,
    options: Option<serde_json::Value>,
) -> Result<String, String> {
    use base64::Engine as _;
    const MAX_IMAGE: usize = 20 * 1024 * 1024;
    BACKUP_CANCEL.store(false, Ordering::SeqCst);
    emit_backup_progress(&app, 0, 1, "start");
    let opt = options.unwrap_or_else(|| {
        serde_json::json!({"entries":true,"cards":true,"watermarks":true,"background":true})
    });
    let pick = |k: &str| opt.get(k).and_then(|v| v.as_bool()).unwrap_or(true);
    let want_entries = pick("entries");
    let want_cards = pick("cards");
    let want_watermarks = pick("watermarks");
    let want_background = pick("background");
    let want_stash = pick("stash");

    let mut root = serde_json::json!({
        "type": "infocard",
        "version": 5,
        "exported_at": Utc::now().to_rfc3339(),
        "options": {
            "entries": want_entries,
            "cards": want_cards,
            "watermarks": want_watermarks,
            "background": want_background,
            "stash": want_stash,
        },
    });

    if want_entries {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let entries: Vec<(ClipboardEntry, String)> = {
            let conn = db.conn();
            let mut stmt = conn
                .prepare(
                    "SELECT id, kind, text, html, image_path, files_json, source, ts, favorite, pinned, size, COALESCE(tags, '[]'), hash FROM entries WHERE deleted=0 ORDER BY ts DESC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| {
                    let tags_json: String = r.get(11)?;
                    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
                    let hash: String = r.get(12)?;
                    Ok((ClipboardEntry {
                        id: r.get(0)?, kind: r.get(1)?, text: r.get(2)?, html: r.get(3)?,
                        image_path: r.get(4)?,
                        files: serde_json::from_str::<Vec<String>>(&r.get::<_, String>(5).unwrap_or_default()).ok(),
                        file_names: None, source: r.get(6)?, ts: r.get(7)?,
                        favorite: r.get::<_, i64>(8)? != 0, pinned: r.get::<_, i64>(9)? != 0,
                        size: r.get(10)?,
                        snippet: String::new(), tags,
                    }, hash))
                })
                .map_err(|e| e.to_string())?;
            let mut v = Vec::new();
            for r in rows { v.push(r.map_err(|e| e.to_string())?); }
            v
        };
        let mut data = Vec::with_capacity(entries.len());
        let total_entries = entries.len();
        for (idx, (e, hash)) in entries.into_iter().enumerate() {
            if backup_cancelled() {
                let _ = app.emit("backup-progress", serde_json::json!({"phase":"cancelled"}));
                return Err("导出已取消".into());
            }
            if idx % 5 == 0 || idx + 1 == total_entries {
                emit_backup_progress(&app, idx + 1, total_entries, "entries");
            }
            let mut j = serde_json::to_value(&e).unwrap_or_default();
            // hash 必须随备份导出：导入时按内容重算会与库中旧算法 hash 不一致，导致重复插入。
            j["hash"] = serde_json::json!(hash);
            // 九字段原样保真（ClipboardEntry 已含 favorite/tags/size/ts/files）
            if let Some(path) = &e.image_path {
                if let Ok(bytes) = std::fs::read(path) {
                    if bytes.len() <= MAX_IMAGE {
                        j["image_data"] = serde_json::json!(
                            base64::engine::general_purpose::STANDARD.encode(bytes)
                        );
                    }
                }
            }
            // 富文本插图：扫描 html 里的 ic_edit_* 文件名，逐个内嵌
            if let Some(html) = &e.html {
                let mut inline = serde_json::Map::new();
                let mut pos = 0usize;
                while let Some(idx) = html[pos..].find("ic_edit_") {
                    let start = pos + idx;
                    let rest = &html[start..];
                    let end = rest.find(|c: char| c == '"' || c == '\'' || c == '<' || c.is_whitespace())
                        .unwrap_or(rest.len());
                    let key = &rest[..end];
                    if !key.is_empty() && !inline.contains_key(key) {
                        let p = crate::paths::images_dir().join(key);
                        if let Ok(bytes) = std::fs::read(&p) {
                            if bytes.len() <= MAX_IMAGE {
                                inline.insert(key.to_string(), serde_json::json!(
                                    base64::engine::general_purpose::STANDARD.encode(bytes)
                                ));
                            }
                        }
                    }
                    pos = start + end.max(1);
                }
                if !inline.is_empty() {
                    j["inline_images"] = serde_json::Value::Object(inline);
                }
            }
            data.push(j);
        }
        root["entries"] = serde_json::Value::Array(data);
    }

    if want_cards {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let rows = db.list_cards().map_err(|e| e.to_string())?;
        let cards: Vec<serde_json::Value> = rows
            .into_iter()
            .filter_map(|(id, data, name, ts)| {
                let v: serde_json::Value = serde_json::from_str(&data).ok()?;
                Some(serde_json::json!({
                    "name": name, "updated_at": ts, "data": v, "id": id,
                }))
            })
            .collect();
        root["cards"] = serde_json::Value::Array(cards);
    }

    if want_watermarks {
        let mut arr = Vec::new();
        let dir = crate::paths::images_dir().join("watermarks");
        if let Ok(index) = std::fs::read_to_string(wm_index_path()) {
            if let Ok(list) = serde_json::from_str::<Vec<serde_json::Value>>(&index) {
                for wm in list {
                    let mut j = wm.clone();
                    if let Some(file) = wm.get("file").and_then(|v| v.as_str()) {
                        if let Ok(bytes) = std::fs::read(dir.join(file)) {
                            if bytes.len() <= MAX_IMAGE {
                                j["data"] = serde_json::json!(
                                    base64::engine::general_purpose::STANDARD.encode(bytes)
                                );
                            }
                        }
                    }
                    arr.push(j);
                }
            }
        }
        root["watermarks"] = serde_json::Value::Array(arr);
        let s = crate::settings::load();
        root["watermark_settings"] = serde_json::json!({
            "default_watermark_id": s.default_watermark_id,
            "default_watermark_mode": s.default_watermark_mode,
        });
    }

    if want_background {
        bg_migrate_legacy();
        let idx = bg_index_load();
        let mut arr = Vec::new();
        let mut compat = None;
        for (i, it) in idx.items.iter().enumerate() {
            if let Ok(bytes) = std::fs::read(bg_gallery_dir().join(&it.file)) {
                if bytes.len() > MAX_IMAGE {
                    let _ = state.app_handle.lock().map(|g| {
                        if let Some(h) = g.as_ref() {
                            let _ = h.emit("backup-progress", serde_json::json!({
                                "phase": "warning", "done": i + 1, "total": idx.items.len(),
                                "message": format!("第 {} 张背景图超过 20MB 已跳过", i + 1),
                            }));
                        }
                    });
                    continue;
                }
                let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
                arr.push(serde_json::json!({
                    "id": it.id, "file": it.file, "name": it.name, "data": data.clone(),
                }));
                if it.id == idx.selected_id && compat.is_none() {
                    compat = Some(serde_json::json!({
                        "file": it.file, "data": data,
                    }));
                }
            }
        }
        root["backgrounds"] = serde_json::Value::Array(arr);
        root["background_selected"] = serde_json::json!(idx.selected_id);
        // 兼容字段：放当前选中图给旧版程序读
        if let Some(v) = compat { root["background"] = v; }
    }

    if want_stash {
        let rows = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            db.stash_list().map_err(|e| e.to_string())?
        };
        // 排版偏好存在前端 localStorage，由前端在 options 里带上来；这里兜底为 list
        let layout = opt.get("stash_layout").and_then(|v| v.as_str()).unwrap_or("list").to_string();
        let mut items = Vec::with_capacity(rows.len());
        let group_names: std::collections::HashMap<i64, String> = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            db.stash_groups().unwrap_or_default().into_iter().map(|(id, n, _o)| (id, n)).collect()
        };
        for (id, kind, text, image_path, files_json, favorite, ord, created_at, image_type, group_id) in rows {
            let mut j = serde_json::json!({
                "kind": kind, "text": text, "favorite": favorite != 0,
                "ord": ord, "created_at": created_at, "id": id,
                "image_type": image_type,
                "group": group_names.get(&group_id).cloned(),
            });
            // 图片：内嵌字节，换机器后原路径不存在
            if let Some(p) = image_path.as_deref() {
                if let Ok(bytes) = std::fs::read(p) {
                    if bytes.len() <= MAX_IMAGE {
                        let name = std::path::Path::new(p)
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "image".into());
                        j["image"] = serde_json::json!({
                            "name": name,
                            "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                        });
                    }
                }
            }
            // 文件：逐个内嵌副本字节
            if let Some(json) = files_json.as_deref() {
                let list: Vec<String> = serde_json::from_str(json).unwrap_or_default();
                let mut files = Vec::new();
                for p in list {
                    if let Ok(bytes) = std::fs::read(&p) {
                        if bytes.len() <= MAX_IMAGE {
                            let name = std::path::Path::new(&p)
                                .file_name()
                                .map(|n| n.to_string_lossy().into_owned())
                                .unwrap_or_else(|| "file".into());
                            files.push(serde_json::json!({
                                "name": name,
                                "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
                            }));
                        }
                    }
                }
                j["files"] = serde_json::Value::Array(files);
            }
            items.push(j);
        }
        root["stash"] = serde_json::Value::Array(items);
        root["stash_state"] = serde_json::json!({ "layout": layout });
    }

    emit_backup_progress(&app, 1, 1, "done");
    root.to_string().pipe(Ok)
}

trait Pipe: Sized {
    fn pipe<F, R>(self, f: F) -> R
    where
        F: FnOnce(Self) -> R,
    {
        f(self)
    }
}
impl<T> Pipe for T {}

#[tauri::command]
pub fn import_backup(state: State<AppState>, json: String) -> Result<ImportResult, String> {
    use base64::Engine as _;
    use crate::models::{ImportFailure, ImportResult};
    // 备份导入上限：避免超大 JSON 一次性撑爆内存、长时间占用数据库锁。
    const MAX_JSON_BYTES: usize = 256 * 1024 * 1024;
    const MAX_ENTRIES: usize = 100_000;
    const MAX_IMAGE: usize = 20 * 1024 * 1024;
    if json.len() > MAX_JSON_BYTES {
        return Err(format!(
            "备份文件过大（{} MB），上限 {} MB",
            json.len() / (1024 * 1024),
            MAX_JSON_BYTES / (1024 * 1024)
        ));
    }
    let payload: BackupPayload = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    let is_v4 = payload.version >= 4;
    let entries: Vec<serde_json::Value> = if is_v4 {
        payload.entries.clone().unwrap_or_default()
    } else {
        payload.data.clone()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default()
    };
    if entries.len() > MAX_ENTRIES {
        return Err(format!("备份条目过多（{} 条），上限 {} 条", entries.len(), MAX_ENTRIES));
    }

    let mut res = ImportResult::default();
    let images_dir = crate::paths::images_dir();
    let _ = std::fs::create_dir_all(&images_dir);
    let decode = |raw: Option<&str>| -> Option<Vec<u8>> {
        let raw = raw?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(raw.trim()).ok()?;
        if bytes.is_empty() || bytes.len() > MAX_IMAGE { return None; }
        Some(bytes)
    };

    // ---------- 1. 剪贴板条目 ----------
    for (idx, item) in entries.iter().enumerate() {
        let name: String = item.get("text").and_then(|v| v.as_str()).unwrap_or("").chars().take(30).collect();
        let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("text").to_string();
        let text = item.get("text").and_then(|v| v.as_str()).map(|s| s.to_string());
        let html = item.get("html").and_then(|v| v.as_str()).map(|s| s.to_string());
        let ts = item.get("ts").and_then(|v| v.as_i64()).unwrap_or_else(|| Utc::now().timestamp_millis());
        let source = item.get("source").and_then(|v| v.as_str()).unwrap_or("导入").to_string();
        let favorite = item.get("favorite").and_then(|v| v.as_bool()).unwrap_or(false);
        let pinned = item.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        let size = item.get("size").and_then(|v| v.as_i64())
            .unwrap_or_else(|| text.as_ref().map(|t| t.len() as i64).unwrap_or(0));
        let tags = item.get("tags").cloned().unwrap_or_else(|| serde_json::json!([]));
        // v4 保真 tags：原样序列化；v3 保持重分类
        let tags_json = if is_v4 {
            serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into())
        } else {
            let v = crate::clipboard::classify_tags(text.as_deref().unwrap_or(""), html.as_deref(), &kind, &source);
            serde_json::to_string(&v).unwrap_or_else(|_| "[]".into())
        };
        let files_json: Option<String> = item.get("files").and_then(|v| v.as_array()).map(|arr| {
            let list: Vec<String> = arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect();
            serde_json::to_string(&list).unwrap_or_else(|_| "[]".into())
        }).filter(|s| s != "[]");

        let oversize = |raw: Option<&str>| -> bool {
            raw.and_then(|s| base64::engine::general_purpose::STANDARD.decode(s.trim()).ok())
                .map(|b| b.len() > MAX_IMAGE).unwrap_or(false)
        };

        let image_data_raw = item.get("image_data").and_then(|v| v.as_str());
        let image_bytes = decode(image_data_raw);
        if oversize(image_data_raw) {
            res.failed += 1;
            res.failures.push(ImportFailure { index: idx as i64, name: name.clone(), reason: "图片超过 20MB 已跳过".into() });
        }
        let hash = item.get("hash").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .or_else(|| {
                if kind == "image" { image_bytes.as_ref().map(|b| crate::clipboard::hash_bytes(b)) }
                else { text.as_deref().or(files_json.as_deref()).map(crate::clipboard::hash_text) }
            });
        let Some(hash) = hash else {
            res.skipped += 1;
            continue;
        };
        let image_path: Option<String> = if let Some(bytes) = image_bytes {
            let safe: String = hash.chars().take(40).collect();
            let path = images_dir.join(format!("ic_clip_import_{safe}.{}",
                if bytes.starts_with(&[0x89, b'P', b'N', b'G']) { "png" }
                else if bytes.starts_with(b"GIF8") { "gif" }
                else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" { "webp" }
                else { "jpg" }));
            std::fs::write(&path, bytes).ok().map(|_| path.to_string_lossy().to_string())
        } else {
            // 备份里的 image_path 只允许指向应用数据根内的文件，避免导入任意本地路径。
            let root = crate::paths::data_root();
            item.get("image_path").and_then(|v| v.as_str())
                .filter(|p| {
                    let path = std::path::Path::new(p);
                    if !path.is_file() { return false; }
                    let canonical = path.canonicalize().ok();
                    let root_canonical = root.canonicalize().unwrap_or_else(|_| root.clone());
                    canonical.map(|c| c.starts_with(&root_canonical)).unwrap_or(false)
                }).map(|p| p.to_string())
        };
        if kind == "image" && image_path.is_none() {
            res.skipped += 1;
            continue;
        }

        // 同 hash 已存在：只补空图片路径，不更新 ts/source/tags/favorite
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let new_id = db.import_entry(
            &kind, &hash, text.as_deref(), html.as_deref(), image_path.as_deref(),
            files_json.as_deref(), &source, ts, size, &tags_json, favorite, pinned, is_v4,
        ).map_err(|e| e.to_string())?;
        match new_id {
            Some(id) => {
                drop(db);
                state.search.upsert(id, &kind, text.as_deref().unwrap_or(""), html.as_deref().unwrap_or("")).ok();
                res.added += 1;
            }
            None => res.skipped += 1,
        }

        // 富文本插图写回（独立文件，不改变 entries 计数）
        if is_v4 {
            if let Some(inline) = item.get("inline_images").and_then(|v| v.as_object()) {
                for (key, val) in inline {
                    if key.contains('/') || key.contains('\\') || key.contains("..") { continue; }
                    if let Some(b64) = val.as_str() {
                        if let Some(bytes) = decode(Some(b64)) {
                            let _ = std::fs::write(images_dir.join(key), bytes);
                        }
                    }
                }
            }
        }
    }
    state.search.commit().ok();

    // ---------- 2. 信息卡片（按 name 合并） ----------
    if let Some(cards) = &payload.cards {
        for (idx, card) in cards.iter().enumerate() {
            let name = card.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if name.is_empty() { res.skipped += 1; continue; }
            let data = card.get("data").cloned().unwrap_or_else(|| serde_json::json!({}));
            let data_str = serde_json::to_string(&data).unwrap_or_else(|_| "{}".into());
            let ts = card.get("updated_at").and_then(|v| v.as_i64()).unwrap_or_else(|| Utc::now().timestamp_millis());
            let db = state.db.lock().map_err(|e| e.to_string())?;
            match db.card_id_by_name(name).map_err(|e| e.to_string())? {
                Some(id) => {
                    if let Err(e) = db.upsert_card(Some(id), &data_str, name, ts) {
                        res.failed += 1;
                        res.failures.push(ImportFailure { index: idx as i64, name: name.into(), reason: e.to_string() });
                    } else { res.cards_updated += 1; }
                }
                None => {
                    if let Err(e) = db.upsert_card(None, &data_str, name, ts) {
                        res.failed += 1;
                        res.failures.push(ImportFailure { index: idx as i64, name: name.into(), reason: e.to_string() });
                    } else { res.cards_added += 1; }
                }
            }
        }
    }

    // ---------- 3. 水印（元数据 + 图片文件） ----------
    if let Some(watermarks) = &payload.watermarks {
        let wm_dir = crate::paths::images_dir().join("watermarks");
        let _ = std::fs::create_dir_all(&wm_dir);
        let mut existing: Vec<serde_json::Value> = std::fs::read_to_string(wm_index_path())
            .ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        for (idx, wm) in watermarks.iter().enumerate() {
            let id = wm.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() {
                res.failed += 1;
                res.failures.push(ImportFailure { index: idx as i64, name: "水印".into(), reason: "缺少 id".into() });
                continue;
            }
            let mut j = wm.clone();
            j.as_object_mut().map(|o| { o.remove("data"); o.remove("data_url"); });
            if let (Some(file), Some(b64)) = (
                wm.get("file").and_then(|v| v.as_str()),
                wm.get("data").and_then(|v| v.as_str()),
            ) {
                if !file.contains('/') && !file.contains('\\') && !file.contains("..") {
                    if let Some(bytes) = decode(Some(b64)) {
                        let _ = std::fs::write(wm_dir.join(file), bytes);
                    }
                }
            }
            if let Some(pos) = existing.iter().position(|x| x.get("id").and_then(|v| v.as_str()) == Some(&id)) {
                existing[pos] = j;
            } else {
                existing.push(j);
            }
        }
        let idx_path = wm_index_path();
        let tmp = idx_path.with_extension("json.tmp");
        if serde_json::to_string_pretty(&existing).ok()
            .and_then(|s| std::fs::write(&tmp, s).ok())
            .and_then(|_| std::fs::rename(&tmp, &idx_path).ok()).is_none() {
            res.failed += 1;
            res.failures.push(ImportFailure { index: -1, name: "水印索引".into(), reason: "写入 index.json 失败".into() });
        }
        if let Some(ws) = &payload.watermark_settings {
            let id = ws.get("default_watermark_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mode = ws.get("default_watermark_mode").and_then(|v| v.as_str()).unwrap_or("tile").to_string();
            let _ = crate::settings::update(|s| {
                s.default_watermark_id = id;
                s.default_watermark_mode = mode;
            });
        }
    }

    // ---------- 4. 背景图（图库：按 id/file 合并，只增不删） ----------
    bg_migrate_legacy();
    {
        let mut idx = bg_index_load();
        let mut added_bg = 0i64;
        let mut selected = payload.background_selected.clone().unwrap_or_default();

        // 新格式：backgrounds 数组
        if let Some(list) = &payload.backgrounds {
            for (i, item) in list.iter().enumerate() {
                let file = item.get("file").and_then(|v| v.as_str()).unwrap_or("");
                let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if file.is_empty() || file.contains('/') || file.contains('\\') || file.contains("..") {
                    res.failed += 1;
                    res.failures.push(ImportFailure { index: i as i64, name: "背景图".into(), reason: "文件名非法".into() });
                    continue;
                }
                let exists = idx.items.iter().any(|x| x.file == file || (!id.is_empty() && x.id == id));
                if exists { continue; } // 只增不删
                let bytes = match decode(item.get("data").and_then(|v| v.as_str())) {
                    Some(b) => b,
                    None => {
                        res.failed += 1;
                        res.failures.push(ImportFailure { index: i as i64, name: "背景图".into(), reason: "图片超过 20MB 或解码失败".into() });
                        continue;
                    }
                };
                if let Err(e) = std::fs::write(bg_gallery_dir().join(file), &bytes) {
                    res.failed += 1;
                    res.failures.push(ImportFailure { index: i as i64, name: "背景图".into(), reason: e.to_string() });
                    continue;
                }
                let import_name = item.get("name").and_then(|v| v.as_str())
                    .map(|n| n.to_string()).filter(|n| !n.is_empty())
                    .unwrap_or_else(|| file.to_string());
                idx.items.push(BackgroundAsset {
                    id: if id.is_empty() { new_bg_id() } else { id },
                    file: file.to_string(), size: bytes.len() as i64,
                    name: import_name, added_at: Utc::now().timestamp_millis(),
                });
                added_bg += 1;
            }
        } else if let Some(bg) = &payload.background {
            // 兼容旧 v4：单对象 background
            let file = bg.get("file").and_then(|v| v.as_str()).unwrap_or("");
            if !file.is_empty() && ["bg.png", "bg.jpg", "bg.webp"].contains(&file) {
                let new_file = format!("{}.{}", new_bg_id(), file.rsplit('.').next().unwrap_or("png"));
                if let Some(bytes) = decode(bg.get("data").and_then(|v| v.as_str())) {
                    if std::fs::write(bg_gallery_dir().join(&new_file), &bytes).is_ok() {
                        if selected.is_empty() { selected = new_bg_id(); }
                        let id = if selected.is_empty() { new_bg_id() } else { selected.clone() };
                        idx.items.push(BackgroundAsset {
                            id: id.clone(), file: new_file, size: bytes.len() as i64,
                            name: bg.get("name").and_then(|v| v.as_str())
                                .map(|n| n.to_string()).filter(|n| !n.is_empty())
                                .unwrap_or_else(|| file.to_string()),
                            added_at: Utc::now().timestamp_millis(),
                        });
                        if selected.is_empty() { selected = id; }
                        added_bg += 1;
                    }
                }
            }
        }

        // 选中态：优先备份指定，否则保持现有/第一张
        if !selected.is_empty() && idx.items.iter().any(|x| x.id == selected) {
            idx.selected_id = selected;
        } else if idx.selected_id.is_empty() {
            idx.selected_id = idx.items.first().map(|x| x.id.clone()).unwrap_or_default();
        }
        if bg_index_save(&idx).is_err() {
            res.failed += 1;
            res.failures.push(ImportFailure { index: -1, name: "背景图索引".into(), reason: "写入 index.json 失败".into() });
        }
        crate::log::log(&format!("[import] backgrounds added={} total={}", added_bg, idx.items.len()));
    }

    // ---------- 5. 资料夹（v5：数据 + 状态；合并 + 内容去重，只增不删） ----------
    if let Some(stash) = &payload.stash {
        let items = stash.as_array().cloned().unwrap_or_default();
        // 已有分组（导入时按名称复用）
        let mut groups: Vec<(i64, String)> = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            db.stash_groups()
                .unwrap_or_default()
                .into_iter()
                .map(|(id, n, _o)| (id, n))
                .collect()
        };
        let dir = crate::paths::stash_dir();
        let _ = std::fs::create_dir_all(&dir);
        // 现有最大 ord，导入条目顺序接在后面
        let (mut next_ord, mut existing) = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            let rows = db.stash_list().map_err(|e| e.to_string())?;
            let max = rows.iter().map(|r| r.6).fold(0.0f64, f64::max);
            (max, rows)
        };
        for (i, item) in items.iter().enumerate() {
            let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("text").to_string();
            let text = item.get("text").and_then(|v| v.as_str()).map(|s| s.to_string());
            let favorite = item.get("favorite").and_then(|v| v.as_bool()).unwrap_or(false);
            let image_type = item.get("image_type").and_then(|v| v.as_str()).map(|s| s.to_string());
            let created_at = item.get("created_at").and_then(|v| v.as_i64())
                .unwrap_or_else(|| Utc::now().timestamp_millis());

            // 图片：写回本机 stash 目录
            let image_path = item.get("image").and_then(|v| {
                let bytes = decode(v.get("data").and_then(|x| x.as_str()))?;
                let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("image.png");
                let dst = dir.join(format!(
                    "ic_stash_import_{}_{}",
                    Utc::now().timestamp_millis() + i as i64,
                    sanitize_file_name(name)
                ));
                std::fs::write(&dst, &bytes).ok()?;
                Some(dst.to_string_lossy().into_owned())
            });

            // 文件：逐个写回，路径改写成本机路径
            let files_json = item.get("files").and_then(|v| v.as_array()).map(|arr| {
                let mut copied = Vec::new();
                for (k, f) in arr.iter().enumerate() {
                    if let Some(bytes) = decode(f.get("data").and_then(|x| x.as_str())) {
                        let name = f.get("name").and_then(|x| x.as_str()).unwrap_or("file");
                        let dst = dir.join(format!(
                            "ic_stash_import_{}_{}_{}",
                            Utc::now().timestamp_millis() + i as i64,
                            k,
                            sanitize_file_name(name)
                        ));
                        if std::fs::write(&dst, &bytes).is_ok() {
                            copied.push(dst.to_string_lossy().into_owned());
                        }
                    }
                }
                serde_json::to_string(&copied).unwrap_or_else(|_| "[]".into())
            });

            // 去重摘要：图片/文件用内容 sha256
            let mut digest = String::new();
            if let Some(p) = image_path.as_deref() {
                if let Ok(b) = std::fs::read(p) {
                    digest.push_str(&crate::db::sha256_hex(&b));
                }
            }
            if let Some(j) = files_json.as_deref() {
                for p in serde_json::from_str::<Vec<String>>(j).unwrap_or_default() {
                    if let Ok(b) = std::fs::read(&p) {
                        digest.push_str(&crate::db::sha256_hex(&b));
                    }
                }
            }
            let dup = existing.iter().any(|r| r.1 == kind && r.2.as_deref() == text.as_deref());
            if dup {
                // 字面重复直接跳过；图片/文件再看内容摘要
                if digest.is_empty() {
                    res.stash_skipped += 1;
                    // 清理刚落盘的副本，避免留垃圾
                    if let Some(p) = image_path.as_deref() { let _ = std::fs::remove_file(p); }
                    if let Some(j) = files_json.as_deref() {
                        for p in serde_json::from_str::<Vec<String>>(j).unwrap_or_default() {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                    continue;
                }
                let mut hit = false;
                for r in &existing {
                    if r.1 != kind || r.2.as_deref() != text.as_deref() { continue; }
                    let mut h = String::new();
                    if let Some(p) = r.3.as_ref() {
                        if let Ok(b) = std::fs::read(p) { h.push_str(&crate::db::sha256_hex(&b)); }
                    }
                    if let Some(j) = r.4.as_ref() {
                        for p in serde_json::from_str::<Vec<String>>(j).unwrap_or_default() {
                            if let Ok(b) = std::fs::read(&p) { h.push_str(&crate::db::sha256_hex(&b)); }
                        }
                    }
                    if h == digest { hit = true; break; }
                }
                if hit {
                    res.stash_skipped += 1;
                    if let Some(p) = image_path.as_deref() { let _ = std::fs::remove_file(p); }
                    if let Some(j) = files_json.as_deref() {
                        for p in serde_json::from_str::<Vec<String>>(j).unwrap_or_default() {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                    continue;
                }
            }

            next_ord += 1.0;
            let db = state.db.lock().map_err(|e| e.to_string())?;
            match db.stash_add_at(
                &kind,
                text.as_deref(),
                image_path.as_deref(),
                files_json.as_deref(),
                next_ord,
                favorite,
                created_at,
            ) {
                Ok(id) => {
                    if let Some(t) = image_type.as_deref() {
                        if !t.is_empty() { let _ = db.stash_set_image_type(id, t); }
                    }
                    // 分组按名称还原：没有同名组就建一个
                    if let Some(gname) = item.get("group").and_then(|v| v.as_str()) {
                        let gname = gname.trim().to_string();
                        if !gname.is_empty() {
                            let known = groups.iter().find(|(_, n)| n == &gname).map(|(g, _)| *g);
                            let gid = match known {
                                Some(g) => Some(g),
                                None => db.stash_group_add(&gname).ok(),
                            };
                            if let Some(gid) = gid {
                                let _ = db.stash_group_assign(&[id], gid);
                                if known.is_none() {
                                    groups.push((gid, gname));
                                }
                            }
                        }
                    }
                    existing.push((id, kind.clone(), text.clone(), image_path.clone(), files_json.clone(), 0, next_ord, created_at, image_type.clone(), 0));
                    res.stash_added += 1;
                }
                Err(e) => {
                    res.stash_failed += 1;
                    res.failures.push(ImportFailure { index: i as i64, name: "资料夹条目".into(), reason: e.to_string() });
                }
            }
        }
        // 排版状态由前端读取 stash_state.layout 自行应用（后端不持有视图偏好）
    }

    // 记录导出时间（备份提醒用）
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let _ = db.kv_set("last_export_at", &Utc::now().to_rfc3339());
    notify_clipboard(&state);
    Ok(res)
}

// ---------------- 信息卡片 ----------------

#[tauri::command]
pub fn list_cards(state: State<AppState>) -> Result<CardList, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let rows = db.list_cards().map_err(|e| e.to_string())?;
    let total = rows.len() as i64;
    let cards = rows
        .into_iter()
        .filter_map(|(id, data, _name, _ts)| {
            let mut c: CompanyCard = serde_json::from_str(&data).ok()?;
            c.id = Some(id);
            Some(c)
        })
        .collect();
    Ok(CardList { cards, total })
}

#[tauri::command]
pub fn get_card(state: State<AppState>, id: i64) -> Result<Option<CompanyCard>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    if let Some((_id, val, _name, _ts)) = db.get_card(id).map_err(|e| e.to_string())? {
        let mut c: CompanyCard = serde_json::from_value(val).map_err(|e| e.to_string())?;
        c.id = Some(id);
        Ok(Some(c))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub fn save_card(state: State<AppState>, card: CompanyCard) -> Result<i64, String> {
    let id = card.id;
    let data = serde_json::to_string(&card).map_err(|e| e.to_string())?;
    let name = card.company.name.clone();
    let ts = Utc::now().timestamp_millis();
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.upsert_card(id, &data, &name, ts).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_card(state: State<AppState>, id: i64) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.delete_card(id).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------- 窗口控制 ----------------

/// 只恢复用户保存的尺寸，不改变位置/居中（供页面尺寸记忆使用）。
#[tauri::command]
pub fn set_main_size(app: tauri::AppHandle, width: f64, height: f64) -> Result<(), String> {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_size(tauri::LogicalSize::new(width, height));
    }
    Ok(())
}

/// 剪贴板页：恢复窄窗口，并把窗口放回之前(切去信息卡片前)的位置
#[tauri::command]
pub fn set_narrow(state: State<AppState>, width: f64, height: f64) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            let _ = win.set_size(tauri::LogicalSize::new(width, height));
            let restore = state.clip_restore_pos.lock().map_err(|e| e.to_string())?;
            if let Some((x, y)) = *restore {
                let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
            }
        }
    }
    Ok(())
}

/// 信息卡片页：记住剪贴板位置 → 放大 → 屏幕居中
#[tauri::command]
pub fn set_wide(state: State<AppState>, width: f64, height: f64) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            if let Ok(pos) = win.outer_position() {
                let mut g = state.clip_restore_pos.lock().map_err(|e| e.to_string())?;
                *g = Some((pos.x, pos.y));
            }
            let _ = win.set_size(tauri::LogicalSize::new(width, height));
            let _ = win.center();
        }
    }
    Ok(())
}

/// 设置窗保存预设 / 恢复默认后：经后端事件通知主窗在对应状态立即应用尺寸。
/// 由主窗自己判断当前是否处于该状态（不依赖 localStorage 当前状态，避免状态过期失效）。
#[tauri::command]
pub fn apply_main_size_for_state(
    app: tauri::AppHandle,
    state: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let _ = app.emit_to(
        "main",
        "wm-apply-size",
        serde_json::json!({ "state": state, "w": width, "h": height }),
    );
    Ok(())
}

/// 标题栏按下：登记“正在拖动主窗”保护，拖动期间失焦不隐藏。
/// 原生拖动是模态循环，前端收不到 mouseup，这里轮询左键状态：松开后再兜底清除保护。
#[tauri::command]
pub fn begin_main_drag() {
    use std::sync::atomic::Ordering;
    crate::DRAG_GUARD.store(true, Ordering::SeqCst);
    let gen = crate::DRAG_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
        // 最多等 30 秒；轮询到左键松开（或超时）后稍等一帧再清保护
        for _ in 0..600 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let down = unsafe { (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0 };
            if !down {
                std::thread::sleep(std::time::Duration::from_millis(200));
                break;
            }
        }
        if crate::DRAG_GEN.load(Ordering::SeqCst) == gen {
            crate::DRAG_GUARD.store(false, Ordering::SeqCst);
        }
    });
}

/// 主窗口拖动尺寸 → 实时投递给设置窗口刷新数字。
/// WebView2 下前端跨窗 emit 不可靠，由后端 emit_to 精确投递到 settings 窗。
#[tauri::command]
pub fn report_win_size(app: tauri::AppHandle, state: String, width: f64, height: f64) -> Result<(), String> {
    let _ = app.emit_to(
        "settings",
        "win-size-changed",
        serde_json::json!({ "state": state, "w": width, "h": height }),
    );
    Ok(())
}

/// 独立设置窗口：显示、取消最小化、聚焦并强制重绘。
/// 抽成自由函数供命令与托盘菜单共用。
pub fn show_settings_window(h: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    // 设置打开期间主窗保持可见（禁用失焦自动隐藏），并贴主窗右侧
    if let Some(main) = h.get_webview_window("main") {
        crate::MAIN_TOPMOST_BEFORE_SETTINGS.store(
            main.is_always_on_top().unwrap_or(false),
            std::sync::atomic::Ordering::SeqCst,
        );
        let _ = main.show();
        // 层级交给「点谁谁在最上」：打开设置时不再把主窗钉在顶层，
        // 否则设置窗永远被主窗压住，用户点设置也抬不起来。
        let _ = main.set_always_on_top(false);
    }
    if let Some(win) = h.get_webview_window("settings") {
        crate::SETTINGS_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = win.show();
        let _ = win.unminimize();
        // 只在本次运行第一次打开时摆位（屏幕居中），之后保持用户拖到的位置，
        // 不再跟随鼠标/主窗浮动。
        static PLACED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !PLACED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            crate::center_settings_window(h);
        }
        let _ = win.set_focus();
        crate::nudge_repaint(&win);
    }
    Ok(())
}

#[tauri::command]
pub fn open_settings(state: State<AppState>) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        show_settings_window(h)?;
    }
    Ok(())
}

/// 隐藏设置窗口（保留 webview 状态，再次打开秒显）
#[tauri::command]
pub fn hide_settings(state: State<AppState>) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("settings") {
            crate::SETTINGS_VISIBLE.store(false, std::sync::atomic::Ordering::SeqCst);
            crate::restore_main_topmost(h);
            let _ = win.hide();
        }
    }
    Ok(())
}

/* ============ 条目编辑器 / 图片预览 独立窗口 ============
 * 窗口在 tauri.conf.json 中 create:false，启动时由 from_config 统一创建，
 * 命令只负责传递编辑目标 + 显示/隐藏，避免运行时建窗竞态。
 */
/// 编辑器当前目标条目 id（0 = 无）
static EDITOR_TARGET: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
/// 测试种子是否已注入（进程内去重，前端 localStorage 也有一层）
static SEEDED_ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 编辑器/预览窗是否打开（打开期间主窗不执行失焦自动隐藏）
pub(crate) static OVERLAY_VISIBLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn open_entry_editor(state: State<AppState>, id: i64) -> Result<(), String> {
    EDITOR_TARGET.store(id, std::sync::atomic::Ordering::SeqCst);
    OVERLAY_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("entry-editor") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            // 后端精确投递到目标窗口：前端 emit 在 WebView2 下跨窗口不可靠，
            // 由后端发事件保证编辑器页面（长期监听）一定收到拉取信号。
            let _ = h.emit_to("entry-editor", "editor-open", ());
        } else {
            crate::log::log("[editor] 打开失败：entry-editor 窗口不存在");
        }
    }
    Ok(())
}

/// 编辑器窗口挂载后取走目标 id（取后清空，避免重复打开旧内容）
/// 约定：正数 = 剪贴板条目；负数 = 资料夹条目（绝对值为 stash id）
#[tauri::command]
pub fn editor_take_target() -> Option<i64> {
    let id = EDITOR_TARGET.swap(0, std::sync::atomic::Ordering::SeqCst);
    if id != 0 { Some(id) } else { None }
}

/// 待翻译文本（跨窗口投递）：JSON { text, target }
static EDITOR_TRANSLATE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 把一段文本送进编辑器窗口，并让编辑器立即开始翻译。
/// 图片 / 截图 / OCR 结果的路径都先用各自的方式取到文本，再统一走这里。
#[tauri::command]
pub fn editor_translate_text(
    state: State<AppState>,
    text: String,
    target: Option<String>,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("没有可翻译的内容".to_string());
    }
    let payload =
        serde_json::json!({ "text": text, "target": target.unwrap_or_default() }).to_string();
    {
        let mut slot = EDITOR_TRANSLATE.lock().map_err(|e| e.to_string())?;
        *slot = Some(payload);
    }
    // 翻译载荷自带正文，不再按条目 id 加载，避免旧目标把内容覆盖掉
    EDITOR_TARGET.store(0, std::sync::atomic::Ordering::SeqCst);
    OVERLAY_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("entry-editor") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let _ = h.emit_to("entry-editor", "editor-translate", ());
        } else {
            crate::log::log("[editor] entry-editor 窗口不存在（翻译投递失败）");
        }
    }
    Ok(())
}

/// 编辑器取走待翻译文本（取走即清空）。
#[tauri::command]
pub fn editor_take_translate() -> Option<String> {
    EDITOR_TRANSLATE.lock().ok().and_then(|mut g| g.take())
}

/// 资料夹「新建」：独立窗口（单实例，重复点只重新聚焦并重置草稿）
#[tauri::command]
pub fn open_stash_new(state: State<AppState>) -> Result<(), String> {
    OVERLAY_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("stash-new") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let _ = h.emit_to("stash-new", "stash-new-open", ());
        } else {
            // 窗口被用户用 X 关掉后会被销毁，这里按配置重建，避免「新建」从此失效
            if let Some(cfg) = h
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "stash-new")
                .cloned()
            {
                match tauri::WebviewWindowBuilder::from_config(h, &cfg) {
                    Ok(b) => match b.build() {
                        Ok(win) => {
                            let _ = win.show();
                            let _ = win.set_focus();
                            let _ = h.emit_to("stash-new", "stash-new-open", ());
                        }
                        Err(e) => crate::log::log(&format!("[stash-new] 重建失败 {e}")),
                    },
                    Err(e) => crate::log::log(&format!("[stash-new] 构建器失败 {e}")),
                }
            }
        }
    }
    Ok(())
}

/// 关闭资料夹新建窗口
#[tauri::command]
pub fn close_stash_new(state: State<AppState>) -> Result<(), String> {
    // 必须复位：这个标记是「主窗失焦自动隐藏」的豁免开关，
    // 之前只置位不复位，导致用过一次「新建资料」后主窗永不自动收起。
    OVERLAY_VISIBLE.store(false, std::sync::atomic::Ordering::SeqCst);
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("stash-new") {
            let _ = win.hide();
            let _ = h.emit("stash-new-closed", ());
        }
    }
    Ok(())
}

/// 资料夹条目双击：复用同一个编辑器窗口（负数编码来源，前端据此走 stash 读写）
#[tauri::command]
pub fn open_stash_editor(state: State<AppState>, id: i64) -> Result<(), String> {
    EDITOR_TARGET.store(-id, std::sync::atomic::Ordering::SeqCst);
    OVERLAY_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("entry-editor") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
            let _ = h.emit_to("entry-editor", "editor-open", ());
        } else {
            crate::log::log("[editor] 打开失败：entry-editor 窗口不存在");
        }
    }
    Ok(())
}

#[tauri::command]
pub fn close_entry_editor(state: State<AppState>) -> Result<(), String> {
    EDITOR_TARGET.store(0, std::sync::atomic::Ordering::SeqCst);
    OVERLAY_VISIBLE.store(false, std::sync::atomic::Ordering::SeqCst);
    use tauri::Manager;
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        if let Some(win) = h.get_webview_window("entry-editor") {
            let _ = win.hide();
        }
    }
    Ok(())
}

/// 一次性注入各类型测试历史：只 INSERT，绝不 clear_all。
/// release 构建直接返回错误（示例数据仅供开发/验收）；是否注入由 DB 侧的
/// `kv.demo_seeded_v1` / `total_count()` 判定，前端 localStorage 不参与。
pub fn reset_test_history(state: &AppState) -> Result<i64, String> {
    if !cfg!(debug_assertions) {
        return Err("示例数据仅 debug 构建可用".into());
    }
    // 磁盘标记强制注入（不再清空历史）：前端 localStorage 可能被历史版本写过。
    let marker = crate::paths::data_root().join("force_reseed");
    let forced = marker.exists();

    // DB 侧判定：已有数据或已标记注入过就跳过，绝不覆盖用户历史。
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let seeded = db.kv_get("demo_seeded_v1").ok().flatten().is_some();
        let total = db.total_count().unwrap_or(0);
        if !forced && (seeded || total > 0) {
            return Ok(0);
        }
    }
    if !forced && SEEDED_ONCE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Ok(0);
    }
    SEEDED_ONCE.store(true, std::sync::atomic::Ordering::SeqCst);

    // 准备一张测试图片：复制内置 128x128 图标到 images 目录
    let images_dir = crate::paths::images_dir();
    let _ = std::fs::create_dir_all(&images_dir);
    let test_img = images_dir.join("ic_clip_test_sample.png");
    let bundled = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("icons/128x128.png");
    if let Ok(bytes) = std::fs::read(&bundled) {
        let _ = std::fs::write(&test_img, bytes);
    }
    let test_img_str = test_img.to_string_lossy().into_owned();

    // 再准备一张大图样例：验证“贴图画面过大时自动等比缩小到工作区内”。
    let large_img = images_dir.join("ic_clip_test_large.png");
    let big_w = 2400u32;
    let big_h = 1500u32;
    let big = image::RgbaImage::from_fn(big_w, big_h, |x, y| {
        image::Rgba([
            (x % 256) as u8,
            (y % 256) as u8,
            ((x + y) % 256) as u8,
            255,
        ])
    });
    if image::save_buffer(
        &large_img,
        big.as_raw(),
        big_w,
        big_h,
        image::ColorType::Rgba8,
    )
    .is_err()
    {
        // 生成失败不影响其他样例
    }
    let large_img_str = large_img.to_string_lossy().into_owned();

    // (kind, text, html, image_path, files_json, source)
    let samples: Vec<(&str, &str, Option<&str>, Option<&str>, Option<&str>, &str)> = vec![
        ("text", "这是一条普通文本历史记录，用于测试双击编辑。", None, None, None, "测试"),
        ("rich", "加粗与标题的富文本样例", Some("<h2>富文本样例</h2><p>这一段包含 <strong>加粗</strong> 与 <em>斜体</em>，双击可用富文本编辑器打开。</p>"), None, None, "测试"),
        ("email", "zhangsan@example.com", None, None, None, "测试"),
        ("phone", "13800138000", None, None, None, "测试"),
        ("url", "https://www.microsoft.com/zh-cn/", None, None, None, "测试"),
        ("netdisk", "https://pan.baidu.com/s/1abcdefg 提取码: 8k2m", None, None, None, "测试"),
        ("code:javascript", "function greet(name) {\n  const msg = `Hello, ${name}!`;\n  console.log(msg);\n  return msg;\n}", None, None, None, "测试"),
        ("code:python", "def add(a, b):\n    # 计算两数之和\n    result = a + b\n    print(result)\n    return result", None, None, None, "测试"),
        ("token", "示例令牌（非真实凭证）ghp_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", None, None, None, "测试"),
        ("token", "示例凭证（非真实）Authorization: Bearer eyJXXXXXXXX.XXXXXXXX.XXXXXXXX", None, None, None, "测试"),
        ("image", "", None, Some(&test_img_str), None, "测试"),
        ("image", "", None, Some(&large_img_str), None, "测试"),
        ("file", "C:\\Users\\Public\\Documents\\report.pdf\nC:\\Users\\Public\\Documents\\notes.txt", None, None, Some("[\"C:\\\\Users\\\\Public\\\\Documents\\\\report.pdf\",\"C:\\\\Users\\\\Public\\\\Documents\\\\notes.txt\"]"), "测试"),
        ("text", "$$\\frac{a+b}{2} \\geq \\sqrt{ab}$$", None, None, None, "测试"),
    ];

    let now = Utc::now().timestamp_millis();
    let mut count = 0i64;
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        for (i, (kind, text, html, image, files, source)) in samples.iter().enumerate() {
            let hash = hash_text(text);
            let tags = crate::clipboard::classify_tags(text, *html, kind, source);
            let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into());
            let ts = now - (i as i64) * 1000; // 让样例按时间倒序错开
            if let Ok(Some(id)) = db.upsert_entry(
                kind, &hash, Some(text), *html, *image, *files, source, ts,
                text.len() as i64, &tags_json,
            ) {
                let _ = state.search.upsert(id, kind, text, html.unwrap_or(""));
                count += 1;
            }
        }
    }
    let _ = state.search.commit();
    // 写入 DB 侧标记：只注入一次，与 localStorage 解耦。
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let _ = db.kv_set("demo_seeded_v1", "1");
        let _ = db.kv_set("first_run_at", &Utc::now().to_rfc3339());
    }
    notify_clipboard(&state);
    if forced {
        let _ = std::fs::remove_file(&marker);
    }
    Ok(count)
}

#[tauri::command]
pub fn seed_test_entries(state: State<AppState>) -> Result<i64, String> {
    reset_test_history(&state)
}

#[tauri::command]
pub fn show_main_window(state: State<AppState>) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
            crate::nudge_repaint(&win);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn hide_main_window(state: State<AppState>, force: Option<bool>) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            // force：粘贴完成后的强制收起，跳过“置顶 / 刚刚改过尺寸”等软性豁免，
            // 保证“粘完就消失”的约定不会被常驻置顶状态破坏。
            let force = force.unwrap_or(false);
            // 标题栏拖动保护：拖动期间焦点会短暂离开主窗，此时绝不能收起。
            // 拖动结束后窗口保持可见（本次失焦直接作废），保护由后端事件/左键松开轮询清除。
            if !force && crate::DRAG_GUARD.load(std::sync::atomic::Ordering::SeqCst) {
                // 左键已松开说明拖动结束：顺手解除保护，避免下次点窗外仍被豁免
                #[cfg(windows)]
                {
                    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
                    let down = unsafe {
                        (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0
                    };
                    if !down {
                        crate::DRAG_GUARD.store(false, std::sync::atomic::Ordering::SeqCst);
                    }
                }
                return Ok(());
            }
            let recently_resized = crate::LAST_RESIZE
                .lock()
                .ok()
                .and_then(|t| *t)
                .map(|t| t.elapsed().as_millis() < 600)
                .unwrap_or(false);
            // 唤出后 400ms 内豁免失焦自动隐藏：后台激活可能尚未完成，
            // 此时 webview 易误判 blur，短窗口内收起会表现为「唤出一闪即没」。
            let recently_brought = crate::LAST_BRING
                .lock()
                .ok()
                .and_then(|t| *t)
                .map(|t| t.elapsed().as_millis() < 400)
                .unwrap_or(false);
            // 下列场景无论是否 force 都不收起：设置/编辑器/提示/截图仍在进行。
            // 弹层窗口（编辑器 / 新建资料）以「窗口实际可见」为准而不是静态标记：
            // 标记一旦漏复位就会让主窗永远不再自动隐藏（已踩过）。
            let overlay_really_open = ["entry-editor", "stash-new"].iter().any(|label| {
                h.get_webview_window(label)
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false)
            });
            if crate::SETTINGS_VISIBLE.load(std::sync::atomic::Ordering::SeqCst)
                || crate::TOAST_VISIBLE.load(std::sync::atomic::Ordering::SeqCst)
                || overlay_really_open
                || crate::shot::is_capturing()
            {
                return Ok(());
            }
            if !force
                && (win.is_always_on_top().unwrap_or(false) || recently_resized || recently_brought)
            {
                return Ok(());
            }
            let _ = win.hide();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn position_near_cursor(state: State<AppState>) -> Result<(), String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        crate::place_main_near_cursor(h);
    }
    Ok(())
}

#[tauri::command]
pub fn toggle_topmost(state: State<AppState>) -> Result<bool, String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            let is_top = win.is_always_on_top().map_err(|e| e.to_string())?;
            let _ = win.set_always_on_top(!is_top);
            return Ok(!is_top);
        }
    }
    Ok(false)
}

#[tauri::command]
pub fn get_topmost(state: State<AppState>) -> Result<bool, String> {
    let app = state.app_handle.lock().ok().and_then(|g| g.clone());
    if let Some(h) = app.as_ref() {
        use tauri::Manager;
        if let Some(win) = h.get_webview_window("main") {
            return win.is_always_on_top().map_err(|e| e.to_string());
        }
    }
    Ok(false)
}

/// 旧数据重分类：把历史 `url` 条目里的网盘分享链接改为独立 `netdisk` 类型，
/// 并按新类型重算标签（清除早期把 `pwd=/password=/提取码` 误判成「敏感信息·密码」的标签）。
///
/// 幂等；只扫 `kind IN ('url','netdisk')` 的文本条目，成本远小于全量 reclassify。
/// 在“重建索引”时先调用，保证旧数据在索引重建后立刻按新类型参与筛选/计数/搜索。
pub(crate) fn repair_netdisk_kinds(state: &AppState) -> Result<i64, String> {
    let rows = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.netdisk_reclass_candidates().map_err(|e| e.to_string())?
    };
    let mut changed = 0i64;
    let mut search_touched = false;
    for (id, kind, text, html, source, old_tags_json) in rows {
        let is_netdisk = crate::clipboard::is_netdisk_content(&text);
        // 普通 url 且不是网盘 → 不动；已经是 netdisk 的条目必须保持 netdisk（不能因为
        // 域名列表变化/文本被编辑过就降级回 url，否则敏感标签可能被重新加回来）。
        if kind != "netdisk" && !is_netdisk {
            continue;
        }
        let new_kind = if kind == "netdisk" || is_netdisk { "netdisk" } else { "url" };
        let tags = crate::clipboard::classify_tags(&text, html.as_deref(), new_kind, &source);
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into());
        if new_kind == kind && old_tags_json == tags_json {
            continue;
        }
        {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            db.set_kind(id, new_kind).map_err(|e| e.to_string())?;
            db.set_tags(id, &tags_json).map_err(|e| e.to_string())?;
        }
        state
            .search
            .upsert(id, new_kind, &text, html.as_deref().unwrap_or(""))
            .ok();
        search_touched = true;
        changed += 1;
    }
    if search_touched {
        state.search.commit().ok();
    }
    Ok(changed)
}

#[tauri::command]
pub fn rebuild_search_index(state: State<AppState>) -> Result<(), String> {
    // 需求：重建索引时把旧网盘 link 重分类为 netdisk，并清掉错误的敏感密码标签。
    let repaired = repair_netdisk_kinds(&state)?;
    if repaired > 0 {
        crate::log::log(&format!("[netdisk] reclassified {repaired} entries on rebuild"));
    }
    let db = state.db.lock().map_err(|e| e.to_string())?;
    state
        .search
        .force_rebuild_from_db(&db)
        .map_err(|e| e.to_string())?;
    state.search.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// 用当前分类逻辑重新识别所有历史条目的类型（修复旧版本误判），返回变更数量
#[tauri::command]
pub fn reclassify_all(state: State<AppState>) -> Result<i64, String> {
    let rows = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.reclassify_source().map_err(|e| e.to_string())?
    };
    let mut changed = 0i64;
    let mut needs_commit = false;
    for (id, kind, text, html, source) in rows {
        if kind == "image" || kind == "file" {
            continue;
        }
        let Some(t) = text else { continue };
        if t.trim().is_empty() {
            continue;
        }
        let new_kind = crate::clipboard::classify_kind(&t, html.as_deref(), &source);
        let tags = crate::clipboard::classify_tags(&t, html.as_deref(), &new_kind, &source);
        let tags_json =
            serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into());
        if new_kind != kind {
            {
                let db = state.db.lock().map_err(|e| e.to_string())?;
                db.set_kind(id, &new_kind).map_err(|e| e.to_string())?;
            }
            state.search.upsert(id, &new_kind, &t, "").ok();
            needs_commit = true;
            changed += 1;
        }
        {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            let old_tags = db.get_tags(id).unwrap_or_default();
            if old_tags != tags {
                db.set_tags(id, &tags_json).map_err(|e| e.to_string())?;
                if new_kind == kind {
                    changed += 1;
                }
            }
        }
    }
    if needs_commit {
        state.search.commit().ok();
    }
    crate::log::log(&format!("[reclassify] 重新分类 {changed} 条历史条目"));
    Ok(changed)
}

#[tauri::command]
pub fn get_image_edge_color(path: String) -> Result<String, String> {
    // 只允许读取应用数据目录内的图片：该命令只用于 UI 取色，
    // 无需要访问数据根之外的任意本地文件。
    let root = crate::paths::data_root();
    let root_canonical = root.canonicalize().unwrap_or_else(|_| root.clone());
    let target = std::path::Path::new(&path).canonicalize()
        .map_err(|_| "图片路径无效".to_string())?;
    if !target.starts_with(&root_canonical) {
        return Err("只允许读取应用数据目录内的图片".into());
    }
    let img = image::open(&target).map_err(|e| e.to_string())?;
    let img = img.to_rgb8();
    let (w, h) = img.dimensions();
    if w < 3 || h < 3 {
        return Ok("#808080".into());
    }
    let mut brightnesses: Vec<i32> = Vec::new();
    // 采样四条边，跳过最外圈1像素（压缩伪影）
    for x in 1..w - 1 {
        let px = img.get_pixel(x, 1);
        brightnesses.push(px[0] as i32 * 299 + px[1] as i32 * 587 + px[2] as i32 * 114);
        let px = img.get_pixel(x, h - 2);
        brightnesses.push(px[0] as i32 * 299 + px[1] as i32 * 587 + px[2] as i32 * 114);
    }
    for y in 2..h - 2 {
        let px = img.get_pixel(1, y);
        brightnesses.push(px[0] as i32 * 299 + px[1] as i32 * 587 + px[2] as i32 * 114);
        let px = img.get_pixel(w - 2, y);
        brightnesses.push(px[0] as i32 * 299 + px[1] as i32 * 587 + px[2] as i32 * 114);
    }
    brightnesses.sort_unstable();
    let median = brightnesses[brightnesses.len() / 2] / 1000;
    // 边缘接近灰色 → 切换对比色，否则保持灰色背景
    let color = if (median - 128).abs() < 35 {
        if median > 128 {
            "#2a2a2a"
        } else {
            "#e0e0e0"
        }
    } else {
        "#808080"
    };
    Ok(color.into())
}



/* ===================== 水印资源库（设置窗口管理，截图工具消费） ===================== */

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct WatermarkAsset {
    pub id: String,
    pub name: String,
    /// "text" | "image"
    pub kind: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
    /// 列表时临时填充：图片 data URL
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
}

fn wm_dir() -> std::path::PathBuf {
    let dir = crate::paths::images_dir().join("watermarks");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn wm_index_path() -> std::path::PathBuf {
    let base = crate::paths::images_dir();
    let path = base.join("watermarks-index.json");
    // 老版本索引在水印目录里，搬到上层，保证用户看到的文件夹只有图片
    let old = wm_dir().join("index.json");
    if old.is_file() {
        if !path.exists() {
            let _ = std::fs::rename(&old, &path);
        }
        if path.exists() {
            let _ = std::fs::remove_file(&old);
        }
    }
    path
}

fn wm_load() -> Vec<WatermarkAsset> {
    std::fs::read_to_string(wm_index_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<WatermarkAsset>>(&s).ok())
        .unwrap_or_default()
}

fn wm_save(list: &[WatermarkAsset]) -> Result<(), String> {
    let p = wm_index_path();
    let tmp = p.with_extension("json.tmp");
    let data = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

fn new_wm_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("wm_{}_{}", Utc::now().timestamp_millis(), n)
}

/// 列出文字/图片水印资源；图片资源附带 data URL 供前端预览与 canvas 使用。
#[tauri::command]
pub fn list_watermarks() -> Result<Vec<WatermarkAsset>, String> {
    let mut list = wm_load();
    // 文件被用户在资源管理器里删掉的图片条目直接跳过，避免列表里出现空图
    list.retain(|a| match (&a.kind, &a.file) {
        (k, Some(f)) if k == "image" => wm_dir().join(f).is_file(),
        _ => true,
    });
    for a in &mut list {
        if a.kind == "image" {
            if let Some(f) = &a.file {
                if let Ok(bytes) = std::fs::read(wm_dir().join(f)) {
                    a.data_url = Some(wm_data_url(&bytes));
                }
            }
        }
    }
    Ok(list)
}

#[tauri::command]
pub fn save_text_watermark(app: tauri::AppHandle, name: String, text: String) -> Result<WatermarkAsset, String> {
    let name = name.trim();
    let text = text.trim();
    if name.is_empty() {
        return Err("水印名称不能为空".into());
    }
    if text.is_empty() {
        return Err("水印文字不能为空".into());
    }
    let mut list = wm_load();
    if list.len() >= 80 {
        return Err("水印资源最多 80 个".into());
    }
    let asset = WatermarkAsset {
        id: new_wm_id(),
        name: name.to_string(),
        kind: "text".into(),
        text: Some(text.to_string()),
        file: None,
        data_url: None,
    };
    list.push(asset.clone());
    wm_save(&list)?;
    let _ = app.emit("wm-changed", ());
    Ok(asset)
}

#[tauri::command]
pub fn save_image_watermark(app: tauri::AppHandle, name: String, data_url: String) -> Result<WatermarkAsset, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("水印名称不能为空".into());
    }
    let payload = data_url
        .split_once(',')
        .map(|(_, b)| b)
        .unwrap_or(data_url.as_str());
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|e| format!("图片 base64 解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("图片为空".into());
    }
    if bytes.len() > 12 * 1024 * 1024 {
        return Err("图片不能超过 12MB".into());
    }
    // SVG 原样保存（矢量、任意尺寸清晰）；其他位图照旧转成 PNG 统一落盘
    let (ext, payload) = match wm_image_kind(&bytes) {
        Some("svg") => {
            if bytes.len() > 4 * 1024 * 1024 {
                return Err("SVG 不能超过 4MB".into());
            }
            svg_check(&bytes)?;
            ("svg", bytes)
        }
        _ => {
            let img = image::load_from_memory(&bytes).map_err(|e| format!("不支持的图片格式: {e}"))?;
            let mut png = Vec::new();
            img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
                .map_err(|e| format!("图片转码失败: {e}"))?;
            ("png", png)
        }
    };
    let mut list = wm_load();
    if list.len() >= 80 {
        return Err("水印资源最多 80 个".into());
    }
    let id = new_wm_id();
    let file = format!("{id}.{ext}");
    std::fs::write(wm_dir().join(&file), &payload).map_err(|e| e.to_string())?;
    let asset = WatermarkAsset {
        id,
        name: name.to_string(),
        kind: "image".into(),
        text: None,
        file: Some(file),
        data_url: None,
    };
    list.push(asset.clone());
    wm_save(&list)?;
    let _ = app.emit("wm-changed", ());
    Ok(asset)
}

/// 重命名水印资源（文字/图片均可，仅改显示名）。
#[tauri::command]
pub fn rename_watermark(app: tauri::AppHandle, id: String, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("水印名称不能为空".into());
    }
    if name.chars().count() > 60 {
        return Err("水印名称不能超过 60 个字符".into());
    }
    let mut list = wm_load();
    let item = list.iter_mut().find(|x| x.id == id).ok_or("水印不存在")?;
    item.name = name.to_string();
    wm_save(&list)?;
    let _ = app.emit("wm-changed", ());
    Ok(())
}

#[tauri::command]
pub fn delete_watermark(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let mut list = wm_load();
    let target = list.iter().find(|a| a.id == id).cloned();
    if let Some(a) = target {
        if let Some(f) = a.file {
            // 只允许删除水印目录内的普通文件名，防止被篡改的索引指向任意路径。
            let file = std::path::Path::new(&f);
            let safe = file.file_name().and_then(|n| n.to_str())
                .map(|n| {
                    let lower = n.to_ascii_lowercase();
                    n == f && !n.contains("..") && (lower.ends_with(".png") || lower.ends_with(".svg"))
                })
                .unwrap_or(false);
            if safe {
                let _ = std::fs::remove_file(wm_dir().join(file));
            }
        }
    }
    list.retain(|a| a.id != id);
    wm_save(&list)?;
    let _ = app.emit("wm-changed", ());
    Ok(())
}

// ============================ 资源目录扫描 ============================
// 背景图与水印都是「索引驱动」：只认 index.json 里登记过的文件。
// 用户把图片直接丢进目录时，靠这里的 rescan_* 把新文件补进索引、把失效条目清掉。

#[derive(serde::Serialize)]
pub struct RescanReport {
    pub added: i64,
    pub removed: i64,
    pub skipped: Vec<String>,
}

/// 判定图片类型：仅 PNG / SVG（水印必须是透明底，JPG/WebP 一律不收）
fn wm_image_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png");
    }
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]);
    let t = head.trim_start_matches('\u{feff}').trim_start();
    if t.starts_with("<svg") || t.starts_with("<?xml") {
        if String::from_utf8_lossy(bytes).contains("<svg") {
            return Some("svg");
        }
    }
    None
}

/// 只收纯图形 SVG：脚本、foreignObject、外链一律拒收。
/// 这些 SVG 只在 <img>/canvas 里栅格化使用，不注入 DOM，但仍按白名单过滤一遍。
fn svg_check(bytes: &[u8]) -> Result<(), String> {
    let text = String::from_utf8_lossy(bytes).to_ascii_lowercase();
    for bad in [
        "<script", "<foreignobject", "javascript:",
        "xlink:href=\"http", "xlink:href='http",
        "href=\"http", "href='http",
    ] {
        if text.contains(bad) {
            return Err("仅支持纯图形 SVG（不含脚本、外链、嵌入网页）".into());
        }
    }
    Ok(())
}

/// 按实际文件类型给 data URL 前缀，SVG 不能用 image/png，否则 WebView 解不出来
fn wm_data_url(bytes: &[u8]) -> String {
    use base64::Engine as _;
    let mime = match wm_image_kind(bytes) {
        Some("svg") => "image/svg+xml",
        _ => "image/png",
    };
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

fn dir_mtime_ms(p: &std::path::Path) -> i64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 打开水印资源目录（用户可直接往里放 PNG / SVG）
#[tauri::command]
pub fn open_watermark_dir() -> Result<(), String> {
    let dir = wm_dir();
    let _ = std::fs::create_dir_all(&dir);
    open_path_reliable(&dir)
}

/// 打开背景图目录（用户可直接往里放图片）
#[tauri::command]
pub fn open_background_dir() -> Result<(), String> {
    bg_migrate_legacy();
    let dir = bg_gallery_dir();
    let _ = std::fs::create_dir_all(&dir);
    open_path_reliable(&dir)
}

/// 扫描水印目录：新文件入索引、失联的图片条目移除。文字水印不受影响。
#[tauri::command]
pub fn rescan_watermarks(app: tauri::AppHandle) -> Result<RescanReport, String> {
    let dir = wm_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut list = wm_load();
    let mut report = RescanReport { added: 0, removed: 0, skipped: Vec::new() };

    // 1) 反向同步：图片条目对应的文件没了就移除
    let before = list.len();
    list.retain(|a| match (&a.kind, &a.file) {
        (k, Some(f)) if k == "image" => dir.join(f).is_file(),
        _ => true,
    });
    report.removed = (before - list.len()) as i64;

    // 2) 正向同步：目录里没登记的文件补进索引
    let mut known: std::collections::HashSet<String> =
        list.iter().filter_map(|a| a.file.clone()).collect();
    let mut paths: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| format!("读取水印目录失败：{e}"))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    paths.sort_by_key(|p| dir_mtime_ms(p));

    for path in paths {
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(|s| s.to_string()) else { continue };
        if name.starts_with('.') || name.eq_ignore_ascii_case("index.json") {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if ext != "png" && ext != "svg" {
            report.skipped.push(format!("{name}：只支持 PNG / SVG"));
            continue;
        }
        if known.contains(&name) {
            continue;
        }
        if list.len() >= 80 {
            report.skipped.push("水印资源已达 80 个上限，其余文件未导入".into());
            break;
        }
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(_) => {
                report.skipped.push(format!("{name}：读取失败（可能被占用）"));
                continue;
            }
        };
        let kind = match wm_image_kind(&bytes) {
            Some(k) => k,
            None => {
                report.skipped.push(format!("{name}：不是有效的 PNG / SVG"));
                continue;
            }
        };
        if kind == "svg" {
            if bytes.len() > 4 * 1024 * 1024 {
                report.skipped.push(format!("{name}：SVG 超过 4MB"));
                continue;
            }
            if svg_check(&bytes).is_err() {
                report.skipped.push(format!("{name}：仅支持纯图形 SVG（不含脚本 / 外链）"));
                continue;
            }
        } else if bytes.len() > 12 * 1024 * 1024 {
            report.skipped.push(format!("{name}：图片超过 12MB"));
            continue;
        }
        // 文件名本身就是 wm_xxx 时沿用，避免同一文件被重复登记成不同 id
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("水印").to_string();
        let mut id = if stem.starts_with("wm_") { stem.clone() } else { new_wm_id() };
        while list.iter().any(|a| a.id == id) {
            id = new_wm_id();
        }
        list.push(WatermarkAsset {
            id,
            name: stem,
            kind: "image".into(),
            text: None,
            file: Some(name.clone()),
            data_url: None,
        });
        known.insert(name);
        report.added += 1;
    }

    if report.added > 0 || report.removed > 0 {
        wm_save(&list)?;
        // 默认水印指向已失效的资源时回落到内置徽标（内置 id 以 builtin: 开头，不动）
        let cur = crate::settings::load().default_watermark_id;
        let stale = !cur.is_empty()
            && !cur.starts_with("builtin:")
            && !list.iter().any(|a| a.id == cur);
        if stale {
            let _ = crate::settings::update(|s| s.default_watermark_id = String::new());
        }
        let _ = app.emit("wm-changed", ());
    }
    Ok(report)
}

/// 扫描背景图目录：新文件入图库、失联条目移除，选中项失效时回落到最后一张。
#[tauri::command]
pub fn rescan_backgrounds(app: tauri::AppHandle) -> Result<RescanReport, String> {
    bg_migrate_legacy();
    let dir = bg_gallery_dir();
    let mut idx = bg_index_load();
    let mut report = RescanReport { added: 0, removed: 0, skipped: Vec::new() };

    let before = idx.items.len();
    idx.items.retain(|a| dir.join(&a.file).is_file());
    report.removed = (before - idx.items.len()) as i64;
    let selection_lost = report.removed > 0
        && !idx.items.iter().any(|x| x.id == idx.selected_id);
    if selection_lost {
        idx.selected_id = idx.items.last().map(|x| x.id.clone()).unwrap_or_default();
    }

    let mut known: std::collections::HashSet<String> =
        idx.items.iter().map(|a| a.file.clone()).collect();
    let mut paths: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
        .map_err(|e| format!("读取背景图目录失败：{e}"))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_file())
        .collect();
    paths.sort_by_key(|p| dir_mtime_ms(p));

    for path in paths {
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(|s| s.to_string()) else { continue };
        if name.starts_with('.') || name.eq_ignore_ascii_case("index.json") {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp") {
            report.skipped.push(format!("{name}：只支持 PNG / JPG / WebP"));
            continue;
        }
        if known.contains(&name) {
            continue;
        }
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(_) => {
                report.skipped.push(format!("{name}：读取失败（可能被占用）"));
                continue;
            }
        };
        if bytes.len() > 20 * 1024 * 1024 {
            report.skipped.push(format!("{name}：图片超过 20MB"));
            continue;
        }
        let is_png = bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let is_jpg = bytes.starts_with(&[0xFF, 0xD8, 0xFF]);
        let is_webp = bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP";
        if !is_png && !is_jpg && !is_webp {
            report.skipped.push(format!("{name}：不是有效的 PNG / JPG / WebP"));
            continue;
        }
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("背景").to_string();
        let mut id = if stem.starts_with("bg_") { stem.clone() } else { new_bg_id() };
        while idx.items.iter().any(|x| x.id == id) {
            id = new_bg_id();
        }
        idx.items.push(BackgroundAsset {
            id,
            file: name.clone(),
            size: bytes.len() as i64,
            name: stem,
            added_at: dir_mtime_ms(&path),
        });
        known.insert(name);
        report.added += 1;
    }

    if report.added > 0 || report.removed > 0 {
        bg_index_save(&idx)?;
        if selection_lost {
            if let Some(p) = bg_selected_path() {
                let _ = app.emit("bg-changed", serde_json::json!({
                    "kind": "image", "imagePath": p.to_string_lossy().to_string(), "version": 0,
                }));
            }
        }
    }
    Ok(report)
}

const SHORTCUT_PS: &str = r#"param([string]$IconPath,[string]$TargetPath)
$ErrorActionPreference = 'SilentlyContinue'
$sh = New-Object -ComObject WScript.Shell
$roots = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu'),
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu'),
  (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
)
$changed = 0
foreach ($root in $roots) {
  if (-not (Test-Path $root)) { continue }
  Get-ChildItem $root -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
    $s = $sh.CreateShortcut($_.FullName)
    if ($s.TargetPath -and $s.TargetPath -ieq $TargetPath) {
      $s.IconLocation = "$IconPath,0"
      try { $s.Save(); $changed++ } catch { }
    }
  }
}
Add-Type -Namespace IC -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);'
[IC.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output $changed
"#;

/// 最近一次已完整应用（含快捷方式）的品牌配色，用于多窗口重复调用去重。
static BRAND_APPLIED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 后台更新快捷方式图标；不阻塞配色切换 UI。
///
/// 关键点（治本）：图标文件名带内容哈希（`app-icon-<hash>.ico`）。
/// Windows 的资源管理器按“图标文件路径”缓存图标，同名覆盖不会刷新，
/// 覆盖安装后桌面仍旧显示旧图。路径随内容变化即可让缓存自然失效。
fn update_shortcut_icons(_app: tauri::AppHandle, key: &str, shortcut_bytes: &'static [u8], force: bool) {
    use std::hash::{Hash, Hasher};
    let target_exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            crate::log::log(&format!("[brand] current_exe failed: {e}"));
            return;
        }
    };
    let brand_dir = crate::paths::brand_dir();
    if let Err(e) = std::fs::create_dir_all(&brand_dir) {
        crate::log::log(&format!("[brand] create brand dir failed: {e}"));
        return;
    }
    let _ = key; // 品牌统一后不再按配色区分图标，key 仅保留签名兼容

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    shortcut_bytes.hash(&mut hasher);
    let tag = format!("{:08x}", (hasher.finish() & 0xFFFF_FFFF) as u32);

    let marker = brand_dir.join("applied.txt");
    let applied = std::fs::read_to_string(&marker).unwrap_or_default();
    let icon_path = brand_dir.join(format!("app-icon-{tag}.ico"));
    if !force && applied.trim() == tag && icon_path.exists() {
        return; // 图标内容没变，什么都不用做
    }

    // 先写临时文件再改名：目标文件可能正被资源管理器占用，直接覆盖会失败
    let tmp = brand_dir.join(format!("app-icon-{tag}.ico.tmp"));
    if let Err(e) = std::fs::write(&tmp, shortcut_bytes) {
        crate::log::log(&format!("[brand] 写图标失败: {e}"));
        return;
    }
    if let Err(e) = std::fs::rename(&tmp, &icon_path) {
        crate::log::log(&format!("[brand] 替换图标失败: {e}"));
        let _ = std::fs::remove_file(&tmp);
        return;
    }
    // 清掉旧版本的图标文件（含早期 shortcut-<palette>.ico），只留当前这份
    if let Ok(entries) = std::fs::read_dir(&brand_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let stale = (name.starts_with("app-icon-") && name.ends_with(".ico") && name != format!("app-icon-{tag}.ico"))
                || (name.starts_with("shortcut-") && name.ends_with(".ico"));
            if stale {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let _ = std::fs::write(&marker, &tag);
    // 只有图标内容变化（或用户手动修复）才会走到这里；缓存命中已在上方提前返回，不再刷日志。
    crate::log::log(&format!("[brand] icon updated tag={tag} force={force}"));

    let script_path = brand_dir.join("update-shortcuts.ps1");
    if let Err(e) = std::fs::write(&script_path, SHORTCUT_PS) {
        crate::log::log(&format!("[brand] 写脚本失败: {e}"));
    }

    let ps1 = script_path.to_string_lossy().to_string();
    let icon_s = icon_path.to_string_lossy().to_string();
    let target_s = target_exe.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                &ps1,
                "-IconPath",
                &icon_s,
                "-TargetPath",
                &target_s,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            Ok(out) => {
                let changed = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !out.status.success() {
                    crate::log::log(&format!(
                        "[brand] 快捷方式图标更新失败 status={} changed={changed}",
                        out.status
                    ));
                } else if changed != "0" && !changed.is_empty() {
                    crate::log::log(&format!(
                        "[brand] 快捷方式图标已更新 changed={changed}"
                    ));
                }
            }
            Err(e) => crate::log::log(&format!("[brand] shortcuts update failed: {e}")),
        }
        // 图标文件换了名字，仍要请 shell 重建一次图标缓存，覆盖安装后立即生效
        let _ = std::process::Command::new("ie4uinit.exe")
            .arg("-show")
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
}

/// 设置窗口 / 托盘图标为新版蓝色开口卡片标记，并确保桌面快捷方式指向该图标。
///
/// 图标不再随配色主题变化（palette 参数保留仅为兼容旧调用方）。
/// force=true 时强制重写快捷方式（用于设置页「修复图标」）。
#[tauri::command]
pub fn set_app_icon(
    app: tauri::AppHandle,
    _palette: String,
    force: Option<bool>,
) -> Result<(), String> {
    use tauri::Manager;
    const KEY: &str = "ic-v2";
    let force = force.unwrap_or(false);
    // 窗口 / 托盘与桌面快捷方式共用同一份打包图标。
    let icon_bytes: &[u8] = include_bytes!("../icons/icon.ico");
    let shortcut_bytes: &'static [u8] = include_bytes!("../icons/icon.ico");

    let image = tauri::image::Image::from_bytes(icon_bytes).map_err(|e| e.to_string())?;
    for (_label, win) in app.webview_windows() {
        let _ = win.set_icon(image.clone());
    }
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_icon(Some(image.clone()));
    }

    let already = !force
        && BRAND_APPLIED
            .lock()
            .map(|g| g.as_deref() == Some(KEY))
            .unwrap_or(false);
    if already {
        return Ok(());
    }
    if let Ok(mut guard) = BRAND_APPLIED.lock() {
        *guard = Some(KEY.to_string());
    }

    // 快捷方式写盘 + PowerShell 放到后台线程；启动/修复不被阻塞。
    let app2 = app.clone();
    std::thread::spawn(move || {
        update_shortcut_icons(app2, KEY, shortcut_bytes, force);
    });
    Ok(())
}

/// 前端可见性守卫通过后上报（不写日志，供主窗自愈判断；替代已删除的 App visible 日志）。
#[tauri::command]
pub fn mark_main_visible() {
    crate::MAIN_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// 最近一条 toast，供刚挂载的 toast 页补读，避免首次事件丢失。
static LAST_TOAST: std::sync::Mutex<Option<(String, String, i64)>> = std::sync::Mutex::new(None);
/// 上一次 toast 隐藏后抓到的真实屏幕底图（本次显示直接复用，不阻塞 IPC）。
static LAST_TOAST_BG: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

#[tauri::command]
pub fn get_last_toast() -> Option<(String, String)> {
    let now = chrono::Utc::now().timestamp_millis();
    LAST_TOAST
        .lock()
        .ok()
        .and_then(|g| {
            g.as_ref().and_then(|(m, k, at)| {
                if now - at < 2500 { Some((m.clone(), k.clone())) } else { None }
            })
        })
}

/// 主窗口外侧的浮动提示；不抢焦点、不进任务栏，自动消失。
#[tauri::command]
pub fn show_toast(app: tauri::AppHandle, message: String, kind: Option<String>) -> Result<(), String> {
    use tauri::Manager;
    let Some(toast) = app.get_webview_window("toast") else {
        return Ok(());
    };
    let (mut x, mut y) = (0i32, 0i32);
    if let Some(main) = app.get_webview_window("main") {
        if let Ok(mp) = main.outer_position() {
            use windows::Win32::Foundation::POINT;
            use windows::Win32::Graphics::Gdi::{
                GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
            };
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                rcMonitor: Default::default(),
                rcWork: Default::default(),
                dwFlags: 0,
            };
            let center = POINT { x: mp.x, y: mp.y };
            let got = unsafe {
                GetMonitorInfoW(MonitorFromPoint(center, MONITOR_DEFAULTTONEAREST), &mut mi)
            };
            if got.as_bool() {
                let r = mi.rcWork;
                let tw = 360i32;
                let th = 112i32;
                x = r.left + ((r.right - r.left) - tw) / 2;
                y = r.top + ((r.bottom - r.top) - th) / 2;
            }
        }
    }
    crate::TOAST_VISIBLE.store(true, std::sync::atomic::Ordering::SeqCst);
    if let Ok(mut g) = LAST_TOAST.lock() {
        *g = Some((message.clone(), kind.clone().unwrap_or_else(|| "info".into()), chrono::Utc::now().timestamp_millis()));
    }
    // 透明窗口的 backdrop-filter 采不到桌面像素 → 抓 Toast 将盖住的那块屏幕当底图。
    // 抓屏延到本次隐藏后执行，既不阻塞 IPC/UI，也不会把 Toast 自己拍进底图；
    // 本次先用上一次缓存的真实底图（无缓存时退化为中性玻璃）。
    let (tw_phys, th_phys) = toast
        .inner_size()
        .map(|s| (s.width, s.height))
        .unwrap_or((360, 112));
    let bg = LAST_TOAST_BG
        .lock()
        .ok()
        .map(|g| g.clone())
        .unwrap_or_default();
    let _ = toast.set_position(tauri::PhysicalPosition::new(x, y));
    let _ = toast.show();
    let _ = toast.set_always_on_top(true);
    // 同上：show/收藏会重算窗口样式，Toast 显示后再标一次工具窗口
    crate::mark_tool_window(&toast);
    let k = kind.unwrap_or_else(|| "info".into());
    let _ = app.emit_to("toast", "toast-message", (message, k, bg));

    static TOAST_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TOAST_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let app_hide = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(2200));
        // 若期间又弹出了新提示，放弃本次隐藏，避免旧定时器提前关掉新提示
        if TOAST_SEQ.load(std::sync::atomic::Ordering::SeqCst) != seq {
            return;
        }
        if let Some(t) = app_hide.get_webview_window("toast") {
            let _ = t.hide();
        }
        crate::TOAST_VISIBLE.store(false, std::sync::atomic::Ordering::SeqCst);
        // 隐藏后抓下一张底图；文件名带时间戳，避免 WebView 复用缓存图。
        // 截图会话进行中跳过：抓屏会占用 D3D/GPU 并与截图冻结帧争抢资源。
        if crate::shot::is_busy() {
            return;
        }
        let stamp = chrono::Utc::now().timestamp_millis();
        let bg_path = crate::paths::cache_dir().join(format!("infocard_toast_bg_{stamp}.png"));
        if crate::shot::capture_region_png(x, y, tw_phys, th_phys, &bg_path).is_ok() {
            if let Ok(mut g) = LAST_TOAST_BG.lock() {
                let old = g.clone();
                if !old.is_empty() {
                    let _ = std::fs::remove_file(old);
                }
                *g = bg_path.to_string_lossy().to_string();
            }
        }
    });
    Ok(())
}

// ---------------- 贴图浮窗（pin） ----------------
//
// 设计：每个贴图一个独立无边框透明 Tauri 窗口（label = "pin-<n>"），窗口物理尺寸 =
// 截图选区物理尺寸（紧贴图片，无透明留白）。
// 前端 PinPage 负责交互（拖动/边角缩放/滚轮缩放/右键菜单），窗口移动与改尺寸全部通过
// 下面的自定义命令完成，因此 pin 窗口不需要任何 core:window 能力。

/// 贴图窗口留白（逻辑像素，须与 src/styles/pin.css 的 --pin-pad 保持一致）。
/// 图片四周留 3px 极小透明边距，用于容纳 1px 描边与短投影（描边用 inset 不占布局）。
pub const PIN_PAD_LOGICAL: f64 = 3.0;
/// 贴图窗口最小显示宽度（逻辑像素）
const PIN_MIN_WIDTH_LOGICAL: f64 = 64.0;
/// 无显式选区时的“可读尺寸”下限（逻辑像素）：小图等比放大到这个量级，保证看得清。
const PIN_READABLE_MIN_W_LOGICAL: f64 = 360.0;
const PIN_READABLE_MIN_H_LOGICAL: f64 = 220.0;
/// 小图放大上限：避免极小图被放到糊。
const PIN_READABLE_MAX_UPSCALE: f64 = 5.0;
/// 无选区贴图默认占用的最大工作区比例：整图完整装入屏幕的 1/4，
/// 避免长条图按高度放大后宽度冲出屏幕（用户后续可自行拖动调节大小）。
const PIN_DEFAULT_MAX_RATIO: f64 = 0.25;

#[derive(Clone, Copy, PartialEq, Eq)]
enum PinKind {
    Image,
    Note,
}

struct PinData {
    kind: PinKind,
    /// 当前显示图（标注保存后直接替换为本图标注版，单图模型，不再保留原图切换）
    path: std::path::PathBuf,
    /// 是否为本次运行生成、可由本进程删除的临时文件
    owned: bool,
    /// 文字贴图（Note）的来源剪贴板条目 id；原条目被删后为 None（独立副本）
    entry_id: Option<i64>,
    /// 文字贴图（Note）的当前文本
    text: Option<String>,
}

impl PinData {
    fn image(path: std::path::PathBuf, owned: bool) -> Self {
        Self { kind: PinKind::Image, path, owned, entry_id: None, text: None }
    }
    fn note(entry_id: Option<i64>, text: String) -> Self {
        Self {
            kind: PinKind::Note,
            path: std::path::PathBuf::new(),
            owned: false,
            entry_id,
            text: Some(text),
        }
    }
}

fn pin_dir() -> std::path::PathBuf {
    crate::paths::pin_dir()
}

fn pin_store() -> &'static std::sync::Mutex<std::collections::HashMap<String, PinData>> {
    static STORE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, PinData>>,
    > = std::sync::OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

static PIN_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_pin_label() -> String {
    format!(
        "pin-{}",
        PIN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

fn is_pin_label(label: &str) -> bool {
    // tauri.conf.json 的静态窗口 "pin"（首个贴图复用）+ 运行时 "pin-<n>" 多实例。
    // pin-menu 是独立的置顶菜单窗，不能算贴图，否则会被 close_all_pins / 磁吸误伤。
    label == "pin" || (label.starts_with("pin-") && label != "pin-menu")
}

/// 预热池大小：常驻 1 个隐藏 WebView2，贴图直接复用（贴图快的关键）。
/// 2 → 1：每减少一个常驻页面省约 30–60MB，首个贴图仍可秒开，连续多贴图按需补建。
pub const PIN_POOL_SIZE: usize = 1;
const PIN_POOL_PREFIX: &str = "pin-pool-";
/// 当前是否处于截图会话（仅诊断用，池本身常驻不再随会话销毁）
static PIN_POOL_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 贴图池常驻开关：应用启动即开启
static PIN_POOL_ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
/// 延迟补池任务去重（避免连续贴图 spawn 多个补池线程）
static PIN_REFILL_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 造一个隐藏的 pin 窗口（池窗口与运行时窗口共用同一套属性）
fn build_pin_webview(app: &tauri::AppHandle, label: &str) -> Result<tauri::WebviewWindow, String> {
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::App("index.html".into()),
    );
    let builder = if let Some(directory) = crate::webview_data_directory() {
        builder.data_directory(directory)
    } else {
        builder
    };
    builder
        .title("InfoCard 贴图")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .visible(false)
        .inner_size(1.0, 1.0)
        .position(0.0, 0.0)
        .build()
        .map_err(|e| format!("创建贴图窗口失败: {e}"))
}

/// 当前空闲（未绑定任何贴图数据）的预热池窗口
fn idle_pin_pool(app: &tauri::AppHandle) -> Vec<String> {
    use tauri::Manager;
    let busy: Vec<String> = pin_store()
        .lock()
        .map(|s| s.keys().cloned().collect())
        .unwrap_or_default();
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with(PIN_POOL_PREFIX))
        .filter(|(label, _)| !busy.iter().any(|b| b == label))
        .map(|(label, _)| label)
        .collect()
}

/// 往预热池补到 target 个（只补不删，幂等）。池常驻，启动/贴图后均可调用。
pub fn refill_pin_pool(app: &tauri::AppHandle, target: usize) {
    if !PIN_POOL_ENABLED.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let idle = idle_pin_pool(app).len();
    for _ in idle..target {
        let label = format!(
            "{PIN_POOL_PREFIX}{}",
            PIN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        match build_pin_webview(app, &label) {
            Ok(win) => {
                crate::mark_tool_window(&win);
            }
            Err(e) => {
                crate::log::log(&format!("[pin] pool warm failed label={label} err={e}"));
                break;
            }
        }
    }
}

/// 主线程异步补池：不占贴图路径上的等待时间
pub fn schedule_pin_pool_refill(app: &tauri::AppHandle) {
    if !PIN_POOL_ENABLED.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || refill_pin_pool(&handle, PIN_POOL_SIZE));
}

/// 延迟补池：后台线程 sleep 后回主线程建窗，完全避开贴图/截图的关键路径。
/// 连续贴图只保留一个待执行任务（PIN_REFILL_PENDING 去重）。
pub fn schedule_delayed_refill(app: &tauri::AppHandle, delay_ms: u64) {
    if !PIN_POOL_ENABLED.load(std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    if PIN_REFILL_PENDING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        let h2 = handle.clone();
        if handle
            .run_on_main_thread(move || {
                PIN_REFILL_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
                refill_pin_pool(&h2, PIN_POOL_SIZE);
            })
            .is_err()
        {
            PIN_REFILL_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    });
}

/// 应用启动后预热贴图池：延迟执行，不与启动/截图争主线程。
pub fn warm_pin_pool(app: &tauri::AppHandle) {
    PIN_POOL_ENABLED.store(true, std::sync::atomic::Ordering::SeqCst);
    schedule_delayed_refill(app, 600);
}

/// 截图会话开始：只置诊断位（池已在启动时常驻预热，此处不建窗，避免拖慢截图激活）
pub fn begin_pin_pool(_app: &tauri::AppHandle) {
    PIN_POOL_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// 截图会话结束/取消：池常驻保留，下一次贴图直接复用预热窗口。
pub fn end_pin_pool(_app: &tauri::AppHandle) {
    PIN_POOL_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
}

fn pin_window(app: &tauri::AppHandle, label: &str) -> Result<tauri::WebviewWindow, String> {
    use tauri::Manager;
    if !is_pin_label(label) {
        return Err(format!("非法贴图窗口 label: {label}"));
    }
    app.get_webview_window(label)
        .ok_or_else(|| format!("贴图窗口不存在: {label}"))
}

fn pin_path_of(label: &str) -> Result<std::path::PathBuf, String> {
    let store = pin_store().lock().map_err(|e| e.to_string())?;
    let d = store.get(label).ok_or_else(|| format!("贴图不存在: {label}"))?;
    if d.kind != PinKind::Image {
        return Err("文字贴图没有图片文件".into());
    }
    Ok(d.path.clone())
}

/// 把 data URL / 绝对路径落成磁盘 PNG 文件。
/// 返回 (路径, 是否临时生成, 宽, 高)。
/// 性能：前端已用 canvas 合成 PNG，这里直接写原始字节，不再 load_from_memory + save 重编码一遍
/// （原先一次贴图要在后端多做一次完整 PNG 解码/编码，是 api 段耗时的大头之一）。
fn materialize_pin_image(input: &str) -> Result<(std::path::PathBuf, bool, u32, u32), String> {
    let input = input.trim();
    if input.is_empty() {
        return Err("贴图数据为空".into());
    }
    if let Some(rest) = input.strip_prefix("data:") {
        use base64::Engine as _;
        let (meta, b64) = rest
            .split_once(',')
            .ok_or_else(|| "无效的 data URL".to_string())?;
        if !meta.contains("base64") {
            return Err("仅支持 base64 data URL".into());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| format!("贴图 base64 解码失败: {e}"))?;
        // 与其余图片入口一致设置上限，避免超大 data URL 一次解码打满内存。
        if bytes.len() > 64 * 1024 * 1024 {
            return Err("贴图数据超过 64MB".into());
        }
        // 尺寸从 PNG IHDR 直接读（只读 24 字节头，不解码整图）
        let (w, h) = png_size(&bytes).ok_or_else(|| "贴图 PNG 数据无效".to_string())?;
        let dir = pin_dir();
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建贴图临时目录失败: {e}"))?;
        let path = dir.join(format!(
            "ic_pin_{}_{}.png",
            chrono::Utc::now().timestamp_millis(),
            PIN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::write(&path, &bytes).map_err(|e| format!("贴图写入失败: {e}"))?;
        Ok((path, true, w, h))
    } else {
        let path = std::path::PathBuf::from(input);
        if !path.is_file() {
            return Err(format!("贴图文件不存在: {}", path.display()));
        }
        let (w, h) = image::image_dimensions(&path)
            .map_err(|e| format!("读取贴图尺寸失败: {e}"))?;
        Ok((path, false, w, h))
    }
}

/// 读 PNG IHDR 的宽高（大端 u32，位于字节 16..24），避免为拿尺寸解码整图。
fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < 24 || bytes[..8] != SIG || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
    if w == 0 || h == 0 { None } else { Some((w, h)) }
}

#[derive(serde::Serialize)]
pub struct PinInfo {
    pub label: String,
    /// 当前显示图（单图模型：标注后即为标注版，不再区分原图/标注图）
    pub path: String,
    /// CSS 阴影留白（逻辑像素），前端据此定位图像区域
    pub pad: f64,
    /// "image" = 图片贴图；"note" = 可点击可编辑的文字贴图（迷你编辑器）
    pub kind: String,
    /// 文字贴图当前文本（图片贴图为 None）
    pub text: Option<String>,
    /// 文字贴图来源的剪贴板条目 id（原条目被删后为 None）
    pub entry_id: Option<i64>,
}

#[derive(serde::Serialize)]
pub struct PinBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// 把截图贴到桌面：创建独立收藏透明小窗，返回窗口 label。
///
/// `x/y/width/height` 均为**物理像素**（与 ShotWindowInfo / 截图选区几何一致）；
/// 传 null 时按图像 1:1 尺寸、贴到光标所在显示器工作区居中。
///
/// ⚠️ 必须是 async：Tauri v2 的同步命令在主线程执行，命令内
/// `WebviewWindowBuilder::build()`（运行时新建 pin-<n> 窗口）需要事件循环，
/// 二者互锁会让 invoke 永不返回（2026-10-15 在 `shot::pin_image` 上踩过同一个坑；
/// 复用静态 pin 窗口时不建新窗，所以此前只有“第二次及以后贴图”会卡死）。
#[tauri::command]
pub async fn show_pin(
    app: tauri::AppHandle,
    image: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    let (path, owned, img_w, img_h) = materialize_pin_image(&image)?;
    // 处于「隐藏所有贴图」状态时又贴了一张：先把之前的贴图恢复出来，
    // 否则用户只看到新贴的一张，其余像凭空消失。
    if pins_hidden() {
        show_all_pins(app.clone());
    }
    let cleanup = |owned: bool, path: &std::path::Path| {
        if owned {
            let _ = std::fs::remove_file(path);
        }
    };
    // 先取显示器与 DPI：无显式选区时要按逻辑像素判断“可读尺寸”。
    let (mut px, mut py) = (x.unwrap_or(f64::NAN), y.unwrap_or(f64::NAN));
    let probe = if px.is_finite() && py.is_finite() {
        (px, py)
    } else {
        (0.0, 0.0)
    };
    let monitor = app
        .monitor_from_point(probe.0, probe.1)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    let pad = (PIN_PAD_LOGICAL * scale).round();
    let work_area = monitor
        .as_ref()
        .map(|m| {
            let wa = m.work_area();
            (wa.size.width as f64, wa.size.height as f64)
        })
        .unwrap_or((1920.0 * scale, 1080.0 * scale));

    // 目标显示尺寸（物理像素）：
    // - 显式选区（截图贴到桌面）严格尊重用户选择；
    // - 无选区（双击条目图 / 导入图预览）：默认最多占工作区 1/4，整图完整装入屏幕，等比。
    //   小图放大到可读下限后，仍必须用工作区上限二次收敛——否则长条图按最小高度放大，
    //   宽度会冲出屏幕。用户后续可自行拖动调节，这里只管初始贴出尺寸。
    let explicit_w = width.filter(|v| v.is_finite() && *v >= 1.0);
    let mut disp_w = explicit_w.unwrap_or(img_w as f64);
    if explicit_w.is_none() && img_w > 0 && img_h > 0 {
        let min_w = PIN_READABLE_MIN_W_LOGICAL * scale;
        let min_h = PIN_READABLE_MIN_H_LOGICAL * scale;
        // 默认最大尺寸 = 工作区的 1/4（等比），保证长条图也完整落在屏幕内
        let max_w = work_area.0 * PIN_DEFAULT_MAX_RATIO;
        let max_h = work_area.1 * PIN_DEFAULT_MAX_RATIO;
        // 放大系数：把小图抬到可读下限，不超过放大上限
        let up = (min_w / img_w as f64)
            .max(min_h / img_h as f64)
            .min(PIN_READABLE_MAX_UPSCALE)
            .max(1.0);
        // 收敛系数：图缩放到 1/4 工作区所需的比例（cap 可能 >1 = 图本就小于 1/4 屏）。
        // factor 取 up 与 cap 的较小者：既抬到可读下限，又绝不越过 1/4 屏。
        // 长条图 cap < 1（受宽度约束），factor=cap，宽高都装进 1/4 屏，不再超屏。
        let cap = (max_w / img_w as f64).min(max_h / img_h as f64);
        let factor = up.min(cap);
        disp_w = img_w as f64 * factor;
    }
    let mut disp_h = height.filter(|v| v.is_finite() && *v >= 1.0).unwrap_or(0.0);
    if disp_h < 1.0 {
        disp_h = disp_w * img_h as f64 / img_w as f64;
    }
    if disp_w < 1.0 || disp_h < 1.0 {
        cleanup(owned, &path);
        return Err("贴图目标尺寸无效".into());
    }
    let win_w = disp_w + pad * 2.0;
    let win_h = disp_h + pad * 2.0;
    if !px.is_finite() || !py.is_finite() {
        let (mx, my, mw, mh) = monitor
            .as_ref()
            .map(|m| {
                let wa = m.work_area();
                (
                    wa.position.x as f64,
                    wa.position.y as f64,
                    wa.size.width as f64,
                    wa.size.height as f64,
                )
            })
            .unwrap_or((0.0, 0.0, 1920.0, 1080.0));
        px = mx + (mw - win_w) / 2.0;
        py = my + (mh - win_h) / 2.0;
    } else {
        // 传入的是截图选区左上角（物理像素），窗口整体需减去阴影留白
        px -= pad;
        py -= pad;
    }
    // 优先复用 tauri.conf.json 里的静态 "pin" 窗口（首个贴图；页面启动时已挂载，
    // 用 pin-attached 事件 + 轮询双通道感知），之后的贴图再运行时创建 pin-<n>。
    use tauri::Manager;
    let reuse_static = app.get_webview_window("pin").filter(|_| {
        pin_store()
            .lock()
            .map(|s| !s.contains_key("pin"))
            .unwrap_or(false)
    });
    // 先确定 label 并写入 pin_store，再建窗/复用之：
    // 运行时 pin-<n> 的页面可能在建窗后立刻 get_pin_info，若此时 store 里还没有数据，
    // PinPage 会误判为“贴图加载失败”并立即显示一个空白错误窗口（且不会重试）。
    let pool_label = idle_pin_pool(&app).into_iter().next();
    let label = if reuse_static.is_some() {
        "pin".to_string()
    } else if let Some(l) = pool_label {
        // 命中预热池：页面早已挂载，只换图 + 重新定位，无需建 WebView2（这是「贴图快」的关键）
        l
    } else {
        next_pin_label()
    };
    let is_pool = label.starts_with(PIN_POOL_PREFIX);
    if let Ok(mut store) = pin_store().lock() {
        store.insert(label.clone(), PinData::image(path.clone(), owned));
    }
    let (win, reused_static) = if let Some(win) = reuse_static {
        (win, true)
    } else if is_pool {
        match app.get_webview_window(&label) {
            Some(w) => (w, false),
            None => {
                if let Ok(mut store) = pin_store().lock() {
                    store.remove(&label);
                }
                cleanup(owned, &path);
                return Err("预热池窗口已失效".to_string());
            }
        }
    } else {
        match build_pin_webview(&app, &label) {
            Ok(w) => (w, false),
            Err(e) => {
                if let Ok(mut store) = pin_store().lock() {
                    store.remove(&label);
                }
                cleanup(owned, &path);
                return Err(e);
            }
        }
    };
    // 按物理像素精确定位（多屏混合 DPI 下避免逻辑坐标换算误差）
    // 贴图是辅助窗口：标记为工具窗口，不进任务栏、不出现在 Alt+Tab（运行时新建的
    // pin-<n> 不在启动时的 setup 标记范围内，这里逐个补标）。
    crate::mark_tool_window(&win);
    let _ = win.set_size(tauri::PhysicalSize::new(
        win_w.round() as u32,
        win_h.round() as u32,
    ));
    let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
    if reused_static || is_pool {
        // 页面早已挂载（静态窗口 / 预热池）；用事件唤醒立即读取 get_pin_info
        //（隐藏窗的定时器可能被系统节流，事件通道更快）
        let _ = app.emit_to(&label, "pin-attached", ());
    }
    // 不再后台补池：预热会抢主线程并拖慢下一次截图；贴图窗口本身保持复用。
    // 池窗口被用掉一个：后台延迟补回，保证下一张贴图仍命中预热窗口
    schedule_delayed_refill(&app, 1200);
    Ok(label)
}

/// 把短文本贴到桌面：创建独立的透明置顶小窗，页面里渲染「无窗口迷你编辑器」（kind=note）。
/// 不生成图片、不走图片标注；窗口 label 用 `pin-note-<n>`，与图片贴图共用同一套 pin 存储 /
/// 隐藏显示 / 关闭所有 / 右键菜单机制。
#[tauri::command]
pub async fn show_note_pin(
    app: tauri::AppHandle,
    entry_id: Option<i64>,
    text: String,
) -> Result<String, String> {
    if text.trim().is_empty() {
        return Err("没有可贴出的内容".into());
    }
    if pins_hidden() {
        show_all_pins(app.clone());
    }
    let monitor = app.primary_monitor().ok().flatten();
    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    let (wx, wy, ww, wh) = monitor
        .as_ref()
        .map(|m| {
            let wa = m.work_area();
            (
                wa.position.x as f64,
                wa.position.y as f64,
                wa.size.width as f64,
                wa.size.height as f64,
            )
        })
        .unwrap_or((0.0, 0.0, 1920.0, 1080.0));
    let w_css = 320.0_f64;
    let h_css = 132.0_f64;
    let win_w = (w_css * scale).round().max(16.0);
    let win_h = (h_css * scale).round().max(16.0);
    // 多张文字贴图稍微错开，避免完全重叠
    let note_count = pin_store()
        .lock()
        .map(|s| s.values().filter(|d| d.kind == PinKind::Note).count())
        .unwrap_or(0) as f64;
    let step = (note_count % 6.0) * 24.0 * scale;
    let px = wx + ((ww - win_w) / 2.0).max(0.0) + step;
    let py = wy + ((wh - win_h) / 2.0).max(0.0) + step;
    let label = format!(
        "pin-note-{}",
        PIN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    if let Ok(mut store) = pin_store().lock() {
        store.insert(label.clone(), PinData::note(entry_id, text));
    }
    let win = match build_pin_webview(&app, &label) {
        Ok(w) => w,
        Err(e) => {
            if let Ok(mut store) = pin_store().lock() {
                store.remove(&label);
            }
            return Err(e);
        }
    };
    crate::mark_tool_window(&win);
    let _ = win.set_size(tauri::PhysicalSize::new(win_w as u32, win_h as u32));
    let _ = win.set_position(tauri::PhysicalPosition::new(px.round() as i32, py.round() as i32));
    let _ = app.emit_to(&label, "pin-attached", ());
    Ok(label)
}

/// 文字贴图编辑保存：更新 pin_store 的文本；若来源剪贴板条目仍存在，则同步回写该条目
/// （复用编辑器保存链路：重新分类、hash、搜索索引、通知列表刷新）。返回更新后的条目 id；
/// 原条目已被删除时返回 None（贴图降级为独立副本，仍可编辑但不再回写）。
#[tauri::command]
pub fn save_pin_note(
    state: State<AppState>,
    label: String,
    text: String,
) -> Result<Option<i64>, String> {
    let (kind, entry_id) = {
        let store = pin_store().lock().map_err(|e| e.to_string())?;
        let d = store.get(&label).ok_or_else(|| format!("贴图不存在: {label}"))?;
        (d.kind, d.entry_id)
    };
    if kind != PinKind::Note {
        return Err("不是文字贴图".into());
    }
    let mut new_id = entry_id;
    if let Some(id) = entry_id {
        let exists = {
            let db = state.db.lock().map_err(|e| e.to_string())?;
            db.entry(id).map_err(|e| e.to_string())?.is_some()
        };
        if exists {
            let saved = save_entry_text(state, id, text.clone(), None, None)?;
            new_id = Some(saved);
        } else {
            new_id = None;
        }
    }
    {
        let mut store = pin_store().lock().map_err(|e| e.to_string())?;
        if let Some(d) = store.get_mut(&label) {
            if d.kind == PinKind::Note {
                d.text = Some(text);
                d.entry_id = new_id;
            }
        }
    }
    Ok(new_id)
}

/// 复制文字贴图的文本到系统剪贴板。
#[tauri::command]
pub fn copy_pin_text(label: String) -> Result<bool, String> {
    let text = {
        let store = pin_store().lock().map_err(|e| e.to_string())?;
        let d = store.get(&label).ok_or_else(|| format!("贴图不存在: {label}"))?;
        if d.kind != PinKind::Note {
            return Err("不是文字贴图".into());
        }
        d.text.clone().unwrap_or_default()
    };
    Ok(crate::clipboard::write_text_to_clipboard(&text))
}

/// 保存前端渲染好的导出 PNG（如短文本带水印图片）到「图片\InfoCard」，返回完整路径。
#[tauri::command]
pub fn save_export_png(data: String) -> Result<String, String> {
    use base64::Engine as _;
    if data.len() > 64 * 1024 * 1024 {
        return Err("导出图片过大（>64MB）".into());
    }
    let b64 = data
        .split_once(',')
        .map(|(_, body)| body)
        .ok_or("无效的图片数据")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("导出图片解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("导出图片为空".into());
    }
    let stem = format!("InfoCard_{}", chrono::Local::now().format("%Y%m%d_%H%M%S"));
    // 2026-12-28：默认保存到安装目录\exports\（不可写时回退数据目录\exports\）；
    // 不再写「图片\InfoCard」。真实目录由 export_dir_resolved 统一解析。
    let dir = export_dir_resolved();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {e}"))?;
    let mut dst = dir.join(format!("{stem}.png"));
    let mut n = 1;
    while dst.exists() {
        dst = dir.join(format!("{stem}_{n}.png"));
        n += 1;
        if n > 999 {
            return Err("保存文件名冲突过多".into());
        }
    }
    std::fs::write(&dst, &bytes).map_err(|e| format!("保存图片失败: {e}"))?;
    Ok(dst.to_string_lossy().into_owned())
}

/// PinPage 挂载/图片就绪后调用：显示窗口（保持不抢焦点）并强制重绘一帧。
#[tauri::command]
pub fn pin_ready(app: tauri::AppHandle, label: String) -> Result<(), String> {
    let win = pin_window(&app, &label)?;
    // ⚠️ 2026-11-25 实测根因：show() 之后再改 GWL_EXSTYLE / SetWindowPos(SWP_FRAMECHANGED)
    // 会让 WebView2 的合成层失效——窗口 IsWindowVisible=true、尺寸/置顶都正确，
    // 但屏幕上完全不绘制（只剩下面的窗口）。pin-menu 也曾因此“看不到”。
    // 所以工具窗口标记必须在 show() 之前完成；显示后只做置顶 + 强制重绘，不再动样式。
    crate::mark_tool_window(&win);
    let _ = win.set_always_on_top(true);
    let _ = win.show();
    let _ = win.set_always_on_top(true);
    crate::nudge_repaint(&win);
    Ok(())
}

#[tauri::command]
pub fn get_pin_info(label: String) -> Result<PinInfo, String> {
    let store = pin_store().lock().map_err(|e| e.to_string())?;
    let d = store.get(&label).ok_or_else(|| format!("贴图不存在: {label}"))?;
    let is_note = d.kind == PinKind::Note;
    Ok(PinInfo {
        label,
        path: if is_note { String::new() } else { d.path.to_string_lossy().into_owned() },
        pad: if is_note { 0.0 } else { PIN_PAD_LOGICAL },
        kind: if is_note { "note".to_string() } else { "image".to_string() },
        text: d.text.clone(),
        entry_id: d.entry_id,
    })
}

/// 把标注烘焙图（data URL）落盘并直接替换当前显示图（单图模型：原图不再保留供切换）。
#[tauri::command]
pub fn set_pin_annotation(
    app: tauri::AppHandle,
    label: String,
    data: String,
) -> Result<PinInfo, String> {
    use base64::Engine as _;
    if data.len() > 120 * 1024 * 1024 {
        return Err("标注图片过大（>120MB）".into());
    }
    let b64 = data
        .split_once(',')
        .map(|(_, body)| body)
        .ok_or("无效的图片数据")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("标注图解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("标注图片为空".into());
    }
    let dir = pin_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建贴图目录失败: {e}"))?;
    let path = dir.join(format!(
        "ic_pin_annot_{}_{}.png",
        chrono::Utc::now().timestamp_millis(),
        PIN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    std::fs::write(&path, &bytes).map_err(|e| format!("标注图写入失败: {e}"))?;
    {
        let mut store = pin_store().lock().map_err(|e| e.to_string())?;
        let d = store
            .get_mut(&label)
            .ok_or_else(|| format!("贴图不存在: {label}"))?;
        if d.kind != PinKind::Image {
            return Err("文字贴图不支持标注/水印".into());
        }
        // 单图模型：标注图直接替换当前图。旧图若是本进程生成的临时文件则删除；
        // 历史导入图（owned=false）不删用户原文件。标注产物落在 pin_dir，归本进程管理。
        if d.owned {
            let _ = std::fs::remove_file(&d.path);
        }
        d.path = path;
        d.owned = true;
    }
    // 唤醒页面读取新的展示路径（贴图窗口不重建）
    let _ = app.emit_to(&label, "pin-attached", ());
    get_pin_info(label)
}

#[tauri::command]
pub fn get_pin_bounds(app: tauri::AppHandle, label: String) -> Result<PinBounds, String> {
    let win = pin_window(&app, &label)?;
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    Ok(PinBounds {
        x: pos.x as f64,
        y: pos.y as f64,
        width: size.width as f64,
        height: size.height as f64,
    })
}

/// R5：软磁吸目标（物理像素）：屏幕工作区 + 其他可见贴图 + 其他可见窗口。
#[derive(serde::Serialize, Clone, Copy)]
pub struct SnapRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(serde::Serialize)]
pub struct SnapTargets {
    pub work_area: SnapRect,
    pub pins: Vec<SnapRect>,
    pub windows: Vec<SnapRect>,
}

#[tauri::command]
pub fn list_snap_targets(app: tauri::AppHandle, label: String) -> Result<SnapTargets, String> {
    use tauri::Manager;
    let win = pin_window(&app, &label)?;
    let work_area = win
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let wa = m.work_area();
            SnapRect {
                x: wa.position.x as f64,
                y: wa.position.y as f64,
                w: wa.size.width as f64,
                h: wa.size.height as f64,
            }
        })
        .unwrap_or(SnapRect { x: 0.0, y: 0.0, w: 1920.0, h: 1080.0 });
    let mut pins = Vec::new();
    for (l, w) in app.webview_windows() {
        if l == label || !is_pin_label(&l) {
            continue;
        }
        if !w.is_visible().unwrap_or(false) {
            continue;
        }
        if let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) {
            pins.push(SnapRect {
                x: p.x as f64,
                y: p.y as f64,
                w: s.width as f64,
                h: s.height as f64,
            });
        }
    }
    let windows = crate::shot::snap_external_window_rects()
        .into_iter()
        .map(|(x, y, w, h)| SnapRect { x, y, w, h })
        .collect();
    Ok(SnapTargets { work_area, pins, windows })
}

/// 定位/缩放贴图窗口（物理像素，左上角锚点）。前端拖动/边角缩放/滚轮缩放都走这里。
#[tauri::command]
pub fn set_pin_bounds(
    app: tauri::AppHandle,
    label: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return Err("贴图窗口坐标/尺寸无效".into());
    }
    let win = pin_window(&app, &label)?;
    let scale = win.scale_factor().unwrap_or(1.0).max(0.1);
    let min = (PIN_MIN_WIDTH_LOGICAL * scale).round().max(16.0);
    let w = width.max(min).round() as u32;
    let h = height.max(min).round() as u32;
    let _ = win.set_size(tauri::PhysicalSize::new(w, h));
    // 位置四舍五入到整数物理像素：吸附算出来的边对齐值若被截断，每次拖动会累积 1px 偏差
    let _ = win.set_position(tauri::PhysicalPosition::new(
        x.round() as i32,
        y.round() as i32,
    ));
    Ok(())
}

/// 关闭单个贴图（删除窗口 + 清理临时文件）。窗口已不存在时也返回成功（幂等）。
#[tauri::command]
pub fn close_pin(app: tauri::AppHandle, label: String) -> Result<(), String> {
    use tauri::Manager;
    if !is_pin_label(&label) {
        return Err(format!("非法贴图窗口 label: {label}"));
    }
    let data = pin_store()
        .lock()
        .ok()
        .and_then(|mut store| store.remove(&label));
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.destroy();
    }
    if let Some(d) = data {
        if d.owned {
            let _ = std::fs::remove_file(&d.path);
        }
    }
    // R4：截图会话期间才补池；非常驻（会话结束由 shot 收尾统一销毁）
    schedule_pin_pool_refill(&app);
    Ok(())
}

/// 全部贴图当前是否处于「隐藏」状态（Ctrl+O 双向切换的依据）。
/// 隐藏只是 hide()，窗口、位置、缩放、标注都在，再按一次原样回来。
static PINS_HIDDEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn pins_hidden() -> bool {
    PINS_HIDDEN.load(std::sync::atomic::Ordering::SeqCst)
}

/// 隐藏所有贴图（保留窗口与图片，可再次显示）。
#[tauri::command]
pub fn hide_all_pins(app: tauri::AppHandle) {
    use tauri::Manager;
    hide_pin_menu(&app);
    for (label, win) in app.webview_windows() {
        // 只动真正承载图片的贴图；预热池里空闲的隐藏窗口不能算，否则会闪出空白贴图
        if is_pin_label(&label) && pin_store().lock().map(|s| s.contains_key(&label)).unwrap_or(false) {
            let _ = win.hide();
        }
    }
    PINS_HIDDEN.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// 显示所有贴图：按隐藏前的位置/尺寸原样回来（不抢焦点、保持置顶）。
#[tauri::command]
pub fn show_all_pins(app: tauri::AppHandle) {
    use tauri::Manager;
    hide_pin_menu(&app);
    for (label, win) in app.webview_windows() {
        if !is_pin_label(&label) || !pin_store().lock().map(|s| s.contains_key(&label)).unwrap_or(false) {
            continue;
        }
        // 与 pin_ready 一致：先标工具窗口，再置顶、再 show，最后强制重绘，
        // 顺序反了会让 WebView2 合成层失效（窗口可见但完全不绘制）。
        crate::mark_tool_window(&win);
        let _ = win.set_always_on_top(true);
        let _ = win.show();
        let _ = win.set_always_on_top(true);
        crate::nudge_repaint(&win);
    }
    PINS_HIDDEN.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// Ctrl+O 的落点：有隐藏的就显示，否则全部隐藏。返回切换后是否处于隐藏状态。
#[tauri::command]
pub fn toggle_all_pins(app: tauri::AppHandle) -> Result<bool, String> {
    // 一张贴图都没有时不做任何事：否则会平白把「隐藏」状态翻一次，之后再贴图反而被吞
    let count = pin_store().lock().map(|s| s.len()).unwrap_or(0);
    if count == 0 {
        return Ok(false);
    }
    if pins_hidden() {
        show_all_pins(app);
    } else {
        hide_all_pins(app);
    }
    Ok(pins_hidden())
}

/// 关闭所有贴图并清理临时文件。
#[tauri::command]
pub fn close_all_pins(app: tauri::AppHandle) {
    use tauri::Manager;
    hide_pin_menu(&app);
    let labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|l| is_pin_label(l))
        .cloned()
        .collect();
    for label in &labels {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.destroy();
        }
    }
    if let Ok(mut store) = pin_store().lock() {
        for (_label, data) in store.drain() {
            if data.owned {
                let _ = std::fs::remove_file(&data.path);
            }
        }
    }
    PINS_HIDDEN.store(false, std::sync::atomic::Ordering::SeqCst);
    // 会话内补池（非常驻）；会话已结束时 schedule 内部会直接跳过
    schedule_pin_pool_refill(&app);
}

/// 复制贴图到系统剪贴板（复用现有图片剪贴板实现）。
#[tauri::command]
pub fn copy_pin_image(label: String) -> Result<bool, String> {
    let path = pin_path_of(&label)?;
    Ok(crate::clipboard::write_image_to_clipboard(
        &path.to_string_lossy(),
    ))
}

/// 保存贴图到“图片\InfoCard”目录，返回保存后的完整路径。
#[tauri::command]
pub fn save_pin_image(label: String) -> Result<String, String> {
    let src = pin_path_of(&label)?;
    let base = std::env::var_os("USERPROFILE")
        .map(std::path::PathBuf::from)
        .map(|p| p.join("Pictures"))
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("InfoCard");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {e}"))?;
    let stem = format!("InfoCard_{}", chrono::Local::now().format("%Y%m%d_%H%M%S"));
    let mut dst = dir.join(format!("{stem}.png"));
    let mut n = 1;
    while dst.exists() {
        dst = dir.join(format!("{stem}_{n}.png"));
        n += 1;
        if n > 999 {
            return Err("保存文件名冲突过多".into());
        }
    }
    std::fs::copy(&src, &dst).map_err(|e| format!("保存贴图失败: {e}"))?;
    Ok(dst.to_string_lossy().into_owned())
}

/* ---------------- 贴图右键菜单：独立置顶窗口 ----------------
   菜单过去渲染在贴图 WebView 内，CSS z-index 无法越出窗口边界：别的贴图/主窗盖上来
   时菜单就“落在贴图里面”。现在改成独立的 always-on-top 透明窗 pin-menu，永远在贴图之上。 */

fn pin_menu_target_store() -> &'static std::sync::Mutex<Option<String>> {
    static TARGET: std::sync::OnceLock<std::sync::Mutex<Option<String>>> = std::sync::OnceLock::new();
    TARGET.get_or_init(|| std::sync::Mutex::new(None))
}

/// 供截图启动时收起菜单，避免菜单混入截图会话。
pub fn hide_pin_menu(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(win) = app.get_webview_window("pin-menu") {
        let _ = win.hide();
    }
    if let Ok(mut t) = pin_menu_target_store().lock() {
        *t = None;
    }
}

/// 打开贴图右键菜单。x/y 为物理屏幕坐标（前端 screenX/Y × DPI）。
#[tauri::command]
pub fn open_pin_menu(app: tauri::AppHandle, label: String, x: f64, y: f64) -> Result<(), String> {
    use tauri::Manager;
    // 目标必须是仍然存在的贴图，避免菜单操作失效窗口。
    let _ = pin_window(&app, &label)?;
    let win = app
        .get_webview_window("pin-menu")
        .ok_or_else(|| "右键菜单窗口不存在".to_string())?;
    // 每次打开先隐藏：前端已按内容自适应过尺寸，隐藏态下定位不会留下旧位置的透明区。
    let _ = win.hide();
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let monitor = app
        .monitor_from_point(x, y)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let (px, py) = if let Some(m) = monitor {
        let wa = m.work_area();
        let left = wa.position.x as f64;
        let top = wa.position.y as f64;
        let right = left + wa.size.width as f64;
        let bottom = top + wa.size.height as f64;
        (
            x.max(left).min((right - size.width as f64).max(left)),
            y.max(top).min((bottom - size.height as f64).max(top)),
        )
    } else {
        (x.max(0.0), y.max(0.0))
    };
    // 1) 先写 target：前端任何动作都能通过 pinMenuTarget()（invoke，可靠）拿到目标，
    //    不再依赖跨窗 emit —— WebView2 下 emit 丢失会让菜单所有按钮失效。
    if let Ok(mut t) = pin_menu_target_store().lock() {
        *t = Some(label.clone());
    }
    // 2) 先改 exstyle（TOOLWINDOW），再置顶、再显示：show 之后改 exstyle 会破坏置顶 Z 序，
    //    导致菜单被贴图盖住（“看不到”）。
    crate::mark_tool_window(&win);
    let _ = win.set_position(tauri::PhysicalPosition::new(px, py));
    let _ = win.set_always_on_top(true);
    let _ = win.show();
    // show() 在部分 WebView2 场景会重置 Z 序，显示后重申一次置顶，确保菜单盖在贴图之上。
    let _ = win.set_always_on_top(true);
    let _ = win.set_focus();
    // 3) emit 仅作前端 info 快速刷新，不再是 label 的唯一来源。
    let _ = app.emit_to("pin-menu", "pin-menu-open", &label);
    Ok(())
}

/// 菜单动作由后端按当前 target 精确投递到目标贴图窗。
/// 前端只调这条命令，不再自己跨窗 emitTo（WebView2 下不可靠且错误被吞）。
#[tauri::command]
pub fn pin_menu_action(
    app: tauri::AppHandle,
    action: String,
    tool: Option<String>,
    value: Option<f64>,
) -> Result<(), String> {
    use tauri::Emitter;
    let target = pin_menu_target_store()
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "菜单目标已失效".to_string())?;
    let _ = pin_window(&app, &target)?;
    let payload = serde_json::json!({ "action": action, "tool": tool, "value": value });
    app.emit_to(&target, "pin-menu-action", payload)
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn close_pin_menu(app: tauri::AppHandle) -> Result<(), String> {
    hide_pin_menu(&app);
    Ok(())
}

/// 菜单页面挂载/重新打开时取当前目标贴图 label。
#[tauri::command]
pub fn pin_menu_target() -> Result<Option<String>, String> {
    Ok(pin_menu_target_store()
        .lock()
        .map_err(|e| e.to_string())?
        .clone())
}

/// 启动时清理上一进程遗留的贴图临时文件（只动 `ic_pin_` 命名，超过 24h 才删）。
pub fn pin_cleanup_stale() {
    let dir = pin_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if !name.starts_with("ic_pin_") {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| now.duration_since(t).ok())
            .map(|d| d.as_secs() > 24 * 3600)
            .unwrap_or(true);
        if stale {
            let _ = std::fs::remove_file(&p);
        }
    }
}

// ================= 资料夹（stash）：独立于剪贴板历史的用户资料 =================

#[derive(serde::Serialize)]
pub struct StashItem {
    pub id: i64,
    pub kind: String,
    pub text: Option<String>,
    pub image_path: Option<String>,
    pub files_json: Option<String>,
    pub favorite: bool,
    pub ord: f64,
    pub created_at: i64,
    /// 图片分类（证件照 / 身份证 / 银行卡 / 驾照 / 其他），空 = 未选择
    pub image_type: Option<String>,
    /// 所属分组（0 = 未分组）
    pub group_id: i64,
}

fn stash_copy_file(src: &str) -> Result<String, String> {
    let dir = crate::paths::stash_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let name = std::path::Path::new(src)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| format!("stash-{}", chrono::Utc::now().timestamp_millis()));
    let dst = dir.join(format!("{}-{}", chrono::Utc::now().timestamp_millis(), name));
    std::fs::copy(src, &dst).map_err(|e| e.to_string())?;
    Ok(dst.to_string_lossy().into_owned())
}

/// 备份导入写盘时清洗文件名：只保留安全字符，避免路径穿越。
fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' || ('\u{4e00}'..='\u{9fff}').contains(&c) { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_matches('.').to_string();
    if trimmed.is_empty() { "item".to_string() } else { trimmed.chars().take(80).collect() }
}

fn is_image_ext(p: &str) -> bool {
    let ext = std::path::Path::new(p)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp")
}

fn stash_cleanup_paths(image_path: &Option<String>, files_json: &Option<String>) {
    let dir = crate::paths::stash_dir();
    let root = dir.to_string_lossy().into_owned();
    if let Some(p) = image_path {
        if p.starts_with(&root) {
            let _ = std::fs::remove_file(p);
        }
    }
    if let Some(json) = files_json {
        if let Ok(items) = serde_json::from_str::<Vec<String>>(json) {
            for p in items {
                if p.starts_with(&root) {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
    }
}

#[tauri::command]
pub fn stash_list(state: State<AppState>) -> Result<Vec<StashItem>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let rows = db.stash_list().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(id, kind, text, image_path, files_json, favorite, ord, created_at, image_type, group_id)| StashItem {
            id,
            kind,
            text,
            image_path,
            files_json,
            favorite: favorite != 0,
            ord,
            created_at,
            image_type,
            group_id,
        })
        .collect())
}

#[tauri::command]
pub fn stash_add_text(state: State<AppState>, text: String) -> Result<i64, String> {
    if text.trim().is_empty() {
        return Err("内容为空".into());
    }
    let kind = crate::clipboard::classify_kind(&text, None, "");
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_add(&kind, Some(&text), None, None)
        .map_err(|e| e.to_string())
}

/// 从剪贴板条目收进资料夹（复制副本，删剪贴板条目不影响到资料夹）
#[tauri::command]
pub fn stash_add_entry(state: State<AppState>, id: i64) -> Result<i64, String> {
    let row = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.entry(id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "条目不存在".to_string())?
    };
    let (kind, text, image_path, files_json) = row;
    let img = match image_path.as_deref() {
        Some(p) if !p.is_empty() => Some(stash_copy_file(p)?),
        _ => None,
    };
    let files = match files_json.as_deref() {
        Some(j) => {
            let items: Vec<String> = serde_json::from_str(j).unwrap_or_default();
            let mut copied = Vec::new();
            for p in items {
                if std::path::Path::new(&p).is_file() {
                    copied.push(stash_copy_file(&p)?);
                }
            }
            Some(serde_json::to_string(&copied).unwrap_or_else(|_| "[]".into()))
        }
        None => None,
    };
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_add(&kind, text.as_deref(), img.as_deref(), files.as_deref())
        .map_err(|e| e.to_string())
}

/// 从外部路径导入（图片→图片资料，其他→文件资料）
/// `image_type`：导入时用户选的图片分类（仅作用于图片），空字符串 = 其他/未分类
#[tauri::command]
pub fn stash_add_paths(
    state: State<AppState>,
    paths: Vec<String>,
    image_type: Option<String>,
) -> Result<i64, String> {
    if paths.is_empty() {
        return Err("没有选择文件".into());
    }
    let mut last = 0i64;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    for p in paths {
        if !std::path::Path::new(&p).is_file() {
            continue;
        }
        let copied = stash_copy_file(&p)?;
        if is_image_ext(&p) {
            last = db
                .stash_add("image", None, Some(&copied), None)
                .map_err(|e| e.to_string())?;
            if let Some(t) = image_type.as_deref() {
                if !t.is_empty() && t != "other" {
                    let _ = db.stash_set_image_type(last, t);
                }
            }
        } else {
            let json = serde_json::to_string(&vec![copied]).unwrap_or_else(|_| "[]".into());
            last = db
                .stash_add("file", None, None, Some(&json))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(last)
}

/// 资料夹条目内容（双击进编辑器时加载，与剪贴板 EntryContent 同构）
#[tauri::command]
pub fn stash_get_content(state: State<AppState>, id: i64) -> Result<EntryContent, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let (kind, text, image_path, _files, _image_type) = db
        .stash_detail(id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "资料不存在".to_string())?;
    Ok(EntryContent {
        kind,
        text: text.unwrap_or_default(),
        html: None,
        image_path,
        on_top: false,
    })
}

/// 修改图片分类（导入后可重新选择）
#[tauri::command]
pub fn stash_set_image_type(state: State<AppState>, id: i64, image_type: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_set_image_type(id, &image_type)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stash_update_text(state: State<AppState>, id: i64, text: String) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_update_text(id, &text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn stash_delete(state: State<AppState>, id: i64) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    if let Some((_, _, image_path, files_json)) = db.stash_row(id).map_err(|e| e.to_string())? {
        stash_cleanup_paths(&image_path, &files_json);
    }
    db.stash_delete(id).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn stash_reorder(state: State<AppState>, id: i64, ord: f64) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_reorder(id, ord).map_err(|e| e.to_string())
}

/// 批量收进多条文本（新建面板拆分结果 / 一次粘贴多行）：单事务插入
#[tauri::command]
pub fn stash_add_many(state: State<AppState>, texts: Vec<String>) -> Result<Vec<i64>, String> {
    let mut rows: Vec<(String, String)> = Vec::new();
    for t in texts {
        let text = t.trim().to_string();
        if text.is_empty() {
            continue;
        }
        let kind = crate::clipboard::classify_kind(&text, None, "");
        rows.push((kind, text));
    }
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_bulk_add(&rows).map_err(|e| e.to_string())
}

/// 资料夹分组：列表（id / 名称 / 排序，按对象返回给前端）
#[tauri::command]
pub fn stash_groups(state: State<AppState>) -> Result<Vec<serde_json::Value>, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let rows = db.stash_groups().map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|(id, name, ord)| serde_json::json!({ "id": id, "name": name, "ord": ord }))
        .collect())
}

/// 新建分组（返回新分组 id）
#[tauri::command]
pub fn stash_group_create(state: State<AppState>, name: String) -> Result<i64, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("分组名不能为空".into());
    }
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_group_add(name).map_err(|e| e.to_string())
}

/// 重命名分组
#[tauri::command]
pub fn stash_group_rename(state: State<AppState>, id: i64, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("分组名不能为空".into());
    }
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_group_rename(id, name).map_err(|e| e.to_string())
}

/// 删除分组：组内条目回落到「未分组」，不删条目
#[tauri::command]
pub fn stash_group_delete(state: State<AppState>, id: i64) -> Result<(), String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_group_delete(id).map_err(|e| e.to_string())
}

/// 把条目移入分组（gid = 0 表示移出分组）
#[tauri::command]
pub fn stash_group_assign(state: State<AppState>, ids: Vec<i64>, group_id: i64) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let db = state.db.lock().map_err(|e| e.to_string())?;
    db.stash_group_assign(&ids, group_id).map_err(|e| e.to_string())
}

/// 切换星标（资料夹源内的「星标」筛选依赖这一列）
#[tauri::command]
pub fn stash_toggle_favorite(state: State<AppState>, id: i64, favorite: Option<bool>) -> Result<bool, String> {
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let cur = db
        .stash_list()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|r| r.0 == id)
        .map(|r| r.5 != 0)
        .ok_or_else(|| "资料条目不存在".to_string())?;
    let next = favorite.unwrap_or(!cur);
    db.stash_set_favorite(id, next).map_err(|e| e.to_string())?;
    Ok(next)
}

/// 批量删除（先清理 stash 目录下的副本文件，再单事务删行）
#[tauri::command]
pub fn stash_delete_many(state: State<AppState>, ids: Vec<i64>) -> Result<i64, String> {
    if ids.is_empty() {
        return Ok(0);
    }
    {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        for id in &ids {
            if let Some((_, _, image_path, files_json)) = db.stash_row(*id).map_err(|e| e.to_string())? {
                stash_cleanup_paths(&image_path, &files_json);
            }
        }
        db.stash_delete_many(&ids).map_err(|e| e.to_string())?;
    }
    Ok(ids.len() as i64)
}

/// 资料夹的日期聚合：日期选择面板在资料夹源下显示资料夹自己的分布
#[tauri::command]
pub fn stash_history_days(state: State<AppState>) -> Result<Vec<(String, i64)>, String> {
    use chrono::TimeZone;
    let db = state.db.lock().map_err(|e| e.to_string())?;
    let rows = db.stash_list().map_err(|e| e.to_string())?;
    let mut map: std::collections::BTreeMap<String, i64> = std::collections::BTreeMap::new();
    for r in rows {
        let ts = r.7;
        let d = chrono::Local
            .timestamp_millis_opt(ts)
            .single()
            .map(|x| x.format("%Y-%m-%d").to_string())
            .unwrap_or_default();
        if d.is_empty() {
            continue;
        }
        *map.entry(d).or_insert(0) += 1;
    }
    Ok(map.into_iter().collect())
}

/// 应用内自定义快捷键：Win+W 默认，可改任意组合并支持关闭
#[tauri::command]
pub fn get_stash_hotkey() -> Result<(String, bool), String> {
    // 读运行中的注册状态，设置文件与热键模块不一致时以实际生效者为准
    Ok((crate::hotkey::stash_shortcut(), crate::hotkey::stash_enabled()))
}

#[tauri::command]
pub fn set_stash_hotkey(state: State<AppState>, binding: String, enabled: bool) -> Result<(), String> {
    let mut s = crate::settings::load();
    s.stash_shortcut = binding.clone();
    s.stash_shortcut_enabled = enabled;
    crate::settings::save(&s).map_err(|e| e.to_string())?;
    crate::hotkey::set_stash_shortcut(&binding, enabled)?;
    let _ = &state;
    Ok(())
}

/// 信息卡片快捷键：窄版默认 Alt+W、宽版默认 Alt+E，可改任意组合并分别关闭
#[tauri::command]
pub fn get_card_hotkey(kind: u8) -> Result<(String, bool), String> {
    let k = kind as usize;
    Ok((crate::hotkey::card_shortcut(k), crate::hotkey::card_enabled(k)))
}

#[tauri::command]
pub fn set_card_hotkey(
    state: State<AppState>,
    kind: u8,
    binding: String,
    enabled: bool,
) -> Result<(), String> {
    let mut s = crate::settings::load();
    if kind == crate::hotkey::CARD_WIDE as u8 {
        s.card_wide_shortcut = binding.clone();
        s.card_wide_shortcut_enabled = enabled;
    } else {
        s.card_shortcut = binding.clone();
        s.card_shortcut_enabled = enabled;
    }
    crate::settings::save(&s).map_err(|e| e.to_string())?;
    crate::hotkey::set_card_shortcut(kind as usize, &binding, enabled)?;
    let _ = &state;
    Ok(())
}

/// 批量复制：只写系统剪贴板，不向目标窗口粘贴（批量操作不该误贴到别的窗口）
#[tauri::command]
pub fn stash_copy_many(state: State<AppState>, ids: Vec<i64>) -> Result<i64, String> {
    let rows = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for id in &ids {
            if let Some(r) = db.stash_row(*id).map_err(|e| e.to_string())? {
                out.push(r);
            }
        }
        out
    };
    if rows.is_empty() {
        return Ok(0);
    }
    // 单条：保持原类型（图片/文件拖放/文本）；多条：文本用换行拼接
    if rows.len() == 1 {
        let (kind, text, image_path, files_json) = &rows[0];
        if kind == "image" {
            if let Some(p) = image_path {
                crate::clipboard::write_image_to_clipboard(p);
            }
        } else if kind == "file" {
            if let Some(j) = files_json {
                let files: Vec<String> = serde_json::from_str(j).unwrap_or_default();
                let refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
                crate::clipboard::write_file_drop_to_clipboard(&refs);
            }
        } else {
            crate::clipboard::write_text_to_clipboard(text.as_deref().unwrap_or(""));
        }
        return Ok(1);
    }
    let mut parts = Vec::new();
    for (kind, text, image_path, files_json) in &rows {
        if let Some(t) = text {
            if !t.trim().is_empty() {
                parts.push(t.clone());
                continue;
            }
        }
        if kind == "image" {
            if let Some(p) = image_path {
                parts.push(p.clone());
            }
        }
        if let Some(j) = files_json {
            let files: Vec<String> = serde_json::from_str(j).unwrap_or_default();
            parts.extend(files);
        }
    }
    crate::clipboard::write_text_to_clipboard(&parts.join("\n"));
    Ok(rows.len() as i64)
}

/// 点击资料条目：写系统剪贴板并向目标窗口粘贴（与剪贴板条目同一套手感）
#[tauri::command]
pub fn stash_paste(state: State<AppState>, id: i64, mode: Option<String>) -> Result<bool, String> {
    let row = {
        let db = state.db.lock().map_err(|e| e.to_string())?;
        db.stash_row(id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "资料条目不存在".to_string())?
    };
    let (kind, text, image_path, files_json) = row;
    let mode = mode.as_deref().unwrap_or("paste");
    if kind == "image" {
        if let Some(path) = image_path {
            match mode {
                "path" => crate::clipboard::write_text_to_clipboard(&path),
                "filename" => {
                    let name = std::path::Path::new(&path)
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| path.clone());
                    crate::clipboard::write_text_to_clipboard(&name)
                }
                _ => crate::clipboard::write_image_to_clipboard(&path),
            };
        }
    } else if kind == "file" && mode == "file" {
        if let Some(json) = files_json {
            let files: Vec<String> = serde_json::from_str(&json).unwrap_or_default();
            let refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
            crate::clipboard::write_file_drop_to_clipboard(&refs);
        }
    } else {
        crate::clipboard::write_text_to_clipboard(text.as_deref().unwrap_or(""));
    }
    let target = state.target_hwnd.load(std::sync::atomic::Ordering::SeqCst);
    if target != 0 {
        return Ok(crate::paste::paste_into(target));
    }
    Ok(false)
}

#[cfg(test)]
mod seed_tests {
    use super::*;

    fn tmp_root(tag: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("ic_seed_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn builtin_wallpaper_seeded_once_then_stays_deleted() {
        let dir = tmp_root("bg");
        assert!(bg_seed_builtin_into(&dir), "首次应播种");
        let idx: BackgroundIndex =
            serde_json::from_str(&std::fs::read_to_string(dir.join("gallery-index.json")).unwrap()).unwrap();
        assert_eq!(idx.items.len(), 1);
        assert_eq!(idx.items[0].name, "初音未来・冬日");
        assert!(idx.items[0].file.ends_with(".webp"));
        assert!(idx.selected_id.is_empty(), "内置图不得自动成为当前背景");
        let img = dir.join("gallery").join(&idx.items[0].file);
        assert_eq!(
            std::fs::metadata(&img).unwrap().len(),
            BUILTIN_BG.len() as u64,
            "落盘字节必须与编进 exe 的一致"
        );
        assert!(dir.join(".gallery-seeded").exists(), "标记要写在 gallery 之外");

        // 模拟用户删除后重启：不得复活
        std::fs::remove_file(&img).unwrap();
        assert!(!bg_seed_builtin_into(&dir), "标记存在时不再播种");
        assert!(!img.exists(), "用户删掉的图不能复活");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn seed_keeps_existing_gallery_and_selection() {
        let dir = tmp_root("keep");
        std::fs::create_dir_all(dir.join("gallery")).unwrap();
        std::fs::write(dir.join("gallery").join("bg_old.webp"), b"old").unwrap();
        std::fs::write(
            dir.join("gallery-index.json"),
            r#"{"items":[{"id":"bg_old","file":"bg_old.webp","size":3,"name":"旧图","added_at":1}],"selected_id":"bg_old"}"#,
        )
        .unwrap();
        assert!(bg_seed_builtin_into(&dir));
        let idx: BackgroundIndex =
            serde_json::from_str(&std::fs::read_to_string(dir.join("gallery-index.json")).unwrap()).unwrap();
        assert_eq!(idx.items.len(), 2, "内置图追加在用户已有图之后");
        assert_eq!(idx.selected_id, "bg_old", "不能改动用户已选的背景");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn log_levels_classify_error_warn_and_info() {
        assert_eq!(classify_log_level("shot", "finish fail: boom"), "error");
        assert_eq!(classify_log_level("app", "main 自愈失败：仍未挂载"), "error");
        assert_eq!(classify_log_level("hotkey", "贴图快捷键无效，回退默认: bad"), "warn");
        assert_eq!(classify_log_level("shot-ui", "finish slow copy total=2600"), "warn");
        assert_eq!(classify_log_level("app", "启动 version=2.1.0 root=C:\\InfoCard\\data"), "info");
        assert_eq!(classify_log_level("clear_all", "已清空全部：条目 + 搜索索引"), "info");
    }

    #[test]
    fn legacy_log_noise_is_filtered_but_real_errors_survive() {
        let noise = [
            "[2026-12-28 11:49:51.539] [导航] 水印资源",
            "[2026-12-28 11:50:06.289] [js] [shot-ui] finish copy bitmap=14 draw=14 encode=49 api=355 total=356",
            "[2026-12-28 11:57:05.519] [brand] app icon fixed=ic-v2 targets=11",
            "[2026-12-27 12:06:36.022] [page] label=main event=Started url=http://tauri.localhost/",
            "[2026-12-27 12:06:44.056] [hotkey] alt-paste registered=false fullscreen=true rev=1",
            "[2026-12-27 12:06:36.992] [js] App mounted label=shot",
            "[2026-12-27 12:06:36.374] [pin] pool warm label=pin-pool-1",
            "[2026-12-28 11:50:31.946] [js] [shot-ui] finish error: boom (draw=1)",
        ];
        for raw in &noise[..7] {
            assert!(is_legacy_log_noise(&parse_log_line(raw)), "应过滤旧噪声: {raw}");
        }
        assert!(!is_legacy_log_noise(&parse_log_line(noise[7])), "真正的失败日志必须保留");

        let keep = [
            "[2026-12-28 12:06:20.344] [app] 启动 version=2.1.0 root=C:\\InfoCard\\data",
            "[2026-12-28 12:06:24.794] [app] main 停在空白页，导航到 devUrl（仅这一次）",
            "[2026-12-28 12:00:00.000] [shot] finish fail: boom total_ms=12",
            "[2026-12-28 12:00:00.000] [hotkey] 贴图快捷键无效，回退默认: bad",
            "[2026-12-28 12:00:00.000] [brand] icon updated tag=abc force=false",
            "[2026-12-28 12:00:00.000] [clear_all] 已清空全部：条目 + 搜索索引",
            "[2026-12-28 12:00:00.000] [js] [shot-ui] finish slow copy total=2600",
        ];
        for raw in &keep {
            assert!(!is_legacy_log_noise(&parse_log_line(raw)), "有效日志不能被误过滤: {raw}");
        }
    }
}
