//! 数据目录决策（用户约束 2026-11-28）：
//!
//! 持久化数据只允许两个位置：
//!   1. 安装根目录（exe 同级）的 `data\`；
//!   2. 用户在设置中自定义的绝对路径（记录在 `data\custom-root.txt`，重启后生效）。
//! 不再写入 `%APPDATA%` / `%LOCALAPPDATA%` / 系统 TEMP；Web 视图配置、设置文件、
//! 日志、壁纸、品牌图标、截图缓存也一并放在数据根内。
//!
//! 数据分类：`db\`（infocard.db）、`index\`、`images\`、`clips\`、`editor\`、
//! `wallpapers\`、`brand-icons\`、`cache\`、`local\`（WebView2 profile）。
//!
//! 一次性迁移（[`migrate_content`]）把旧 `exe\data` 内容复制到自定义根，成功后写
//! `.migrated` 标记；旧目录保留作回滚备份，不主动删除。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Clone)]
pub struct Paths {
    /// 兼容字段：现在恒等于 data_root（不再指向 AppData）
    pub app_data: PathBuf,
    /// 安装根 data\ 或用户在设置中自定义的绝对路径
    pub data_root: PathBuf,
    pub db_path: PathBuf,
    pub index_path: PathBuf,
    pub images_dir: PathBuf,
    pub clips_dir: PathBuf,
    pub editor_dir: PathBuf,
}

static PATHS: OnceLock<Paths> = OnceLock::new();

/// 旧 release 布局根：exe 同级 `data\`（当前安装位置，F2 迁移源）
fn exe_data_root() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("data")))
}

/// 目录可写探测：创建目录 + 写探针文件（Program Files 下普通用户会失败）
fn is_writable_dir(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write_probe");
    match std::fs::write(&probe, b"1") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

impl Paths {
    /// app_data 参数仅为兼容旧调用；release 一律用 exe 同级 data 或设置里的自定义根。
    pub fn resolve(_app_data: PathBuf) -> Paths {
        let data_root = resolve_data_root();
        Paths {
            db_path: data_root.join("db").join("infocard.db"),
            index_path: data_root.join("index"),
            images_dir: data_root.join("images"),
            clips_dir: data_root.join("clips"),
            editor_dir: data_root.join("editor"),
            data_root: data_root.clone(),
            app_data: data_root,
        }
    }

    pub fn set(p: Paths) {
        let _ = PATHS.set(p);
    }
}

/// 数据根：安装根 data\ → 用户在设置里指定的绝对路径（custom-root.txt）。
/// 用 eprintln 输出（此时 `log::init` 之前，日志文件尚未打开）。
pub fn default_data_root() -> PathBuf {
    exe_data_root().unwrap_or_else(|| PathBuf::from("data"))
}

/// 仅供一次性迁移读取；运行时绝不写入这些位置。
fn legacy_localappdata_data_root() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(|v| PathBuf::from(v).join("com.infocard.desktop").join("data"))
}

fn legacy_appdata_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA")
        .filter(|v| !v.is_empty())
        .map(|v| PathBuf::from(v).join("com.infocard.desktop"))
}

fn resolve_data_root() -> PathBuf {
    let base = default_data_root();
    let _ = std::fs::create_dir_all(&base);
    let pointer = base.join("custom-root.txt");
    if let Ok(raw) = std::fs::read_to_string(&pointer) {
        let custom = PathBuf::from(raw.trim());
        if custom.is_absolute() && is_writable_dir(&custom) {
            eprintln!("[paths] data root = {:?} (设置自定义)", custom);
            return custom;
        }
        eprintln!("[paths] 自定义数据目录不可用，回退安装根 data\\: {:?}", custom);
    }
    eprintln!("[paths] data root = {:?} (安装根 data\\)", base);
    base
}

/// 设置页写入自定义路径；空字符串 = 回到安装根 data\。
pub fn set_custom_root(path: &str) -> Result<PathBuf, String> {
    let base = default_data_root();
    std::fs::create_dir_all(&base).map_err(|e| format!("创建 data 目录失败: {e}"))?;
    let pointer = base.join("custom-root.txt");
    if path.trim().is_empty() {
        std::fs::remove_file(&pointer).ok();
        return Ok(base);
    }
    let custom = PathBuf::from(path.trim());
    if !custom.is_absolute() {
        return Err("数据目录必须是绝对路径".into());
    }
    std::fs::create_dir_all(&custom).map_err(|e| format!("目录不可写: {e}"))?;
    if !is_writable_dir(&custom) {
        return Err("目录不可写".into());
    }
    std::fs::write(&pointer, path.trim()).map_err(|e| format!("写入配置失败: {e}"))?;
    Ok(custom)
}

/// 当前数据根（未初始化时回退安装根 data\）。
pub fn data_root() -> PathBuf {
    PATHS
        .get()
        .map(|p| p.data_root.clone())
        .unwrap_or_else(default_data_root)
}

/// 图片落盘目录；未初始化（单元测试）时回退安装根 data\images
pub fn images_dir() -> PathBuf {
    PATHS
        .get()
        .map(|p| p.images_dir.clone())
        .unwrap_or_else(|| default_data_root().join("images"))
}

/// 壁纸 / 品牌图标 / 缓存 / 贴图临时文件：全部位于数据根内
pub fn wallpapers_dir() -> PathBuf { data_root().join("wallpapers") }
pub fn brand_dir() -> PathBuf { data_root().join("brand-icons") }
pub fn cache_dir() -> PathBuf { data_root().join("cache") }
pub fn pin_dir() -> PathBuf { data_root().join("pin") }
/// 资料夹（stash）文件副本目录
pub fn stash_dir() -> PathBuf { data_root().join("stash") }

/// 日志目录；未初始化（单元测试）时回退安装根 data\logs
pub fn log_dir() -> PathBuf {
    PATHS
        .get()
        .map(|p| p.log_dir().clone())
        .unwrap_or_else(|| default_data_root().join("logs"))
}

impl Paths {
    /// 日志目录：release = data\logs；debug = AppData\logs
    pub fn log_dir(&self) -> PathBuf {
        if cfg!(debug_assertions) {
            self.app_data.join("logs")
        } else {
            self.data_root.join("logs")
        }
    }
}

/// release 首启一次性迁移，必须在打开任何数据库/索引之前调用。
///
/// 迁移源（按优先级，目标库已存在则整体跳过）：
/// 1. 旧 release 布局 `exe\data\`（`db\`、`images\`、`clips\`、`editor\`）；
/// 2. 更早的 AppData 扁平布局（`infocard.db`、`tantivy_index\`、`editor\`、`clips\`）。
///
/// 返回 `Some(旧图片目录)` = 发生了内容迁移、调用方需据此重定位 `image_path`；
/// `None` = 无需迁移/已迁移/失败（失败不写标记，下次启动重试）。
pub fn migrate_content(p: &Paths) -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        return None;
    }
    let stamp = p.data_root.join(".migrated");
    if stamp.exists() {
        return None;
    }

    let db_dir = p.db_path.parent().unwrap_or(&p.data_root);
    let _ = std::fs::create_dir_all(db_dir);
    let _ = std::fs::create_dir_all(&p.index_path);
    let _ = std::fs::create_dir_all(&p.images_dir);
    let _ = std::fs::create_dir_all(&p.clips_dir);

    // 已有目标库（异常/重复）→ 认定已迁移
    if p.db_path.exists() {
        let _ = std::fs::write(&stamp, b"1");
        return None;
    }

    let mut legacy_images: Option<PathBuf> = None;
    let mut migrated = false;

    // ⓪ 2026-11-28 之前版本的 LOCALAPPDATA 数据根 → 安装根 data\
    if let Some(old) = legacy_localappdata_data_root() {
        if old != p.data_root && old.join("db").join("infocard.db").exists() {
            match migrate_nested_root(&old, p) {
                Ok(()) => {
                    migrated = true;
                    let images = old.join("images");
                    if images.exists() {
                        legacy_images = Some(images);
                    }
                    eprintln!("[migrate] LOCALAPPDATA\\data → {:?} 完成（旧目录保留作备份）", p.data_root);
                }
                Err(e) => {
                    eprintln!("[migrate] LOCALAPPDATA\\data 迁移失败: {e}");
                    return None;
                }
            }
        }
    }

    // 设置文件：从旧 AppData 复制到数据根（不删除旧文件）
    let settings_dst = p.data_root.join("settings.json");
    if !settings_dst.exists() {
        if let Some(old_appdata) = legacy_appdata_dir() {
            let src = old_appdata.join("settings.json");
            if src.exists() {
                let _ = std::fs::create_dir_all(&p.data_root);
                if let Err(e) = std::fs::copy(&src, &settings_dst) {
                    eprintln!("[migrate] settings.json 复制失败: {e}");
                }
            }
        }
    }

    // ① 旧 release 布局：exe 同级 data\
    if let Some(old) = exe_data_root() {
        if old != p.data_root && old.join("db").join("infocard.db").exists() {
            match migrate_nested_root(&old, p) {
                Ok(()) => {
                    migrated = true;
                    let images = old.join("images");
                    if images.exists() {
                        legacy_images = Some(images);
                    }
                    eprintln!("[migrate] exe\\data → {:?} 完成（旧目录保留作备份）", p.data_root);
                }
                Err(e) => {
                    // 不写标记，下次启动重试
                    eprintln!("[migrate] exe\\data 迁移失败: {e}");
                    return None;
                }
            }
        }
    }

    // ② 更早的 AppData 扁平布局
    if p.app_data != p.data_root && p.app_data.join("infocard.db").exists() {
        match migrate_flat_appdata(&p.app_data, p) {
            Ok(()) => {
                migrated = true;
                eprintln!("[migrate] AppData 旧库 → {:?} 完成", p.data_root);
            }
            Err(e) => {
                eprintln!("[migrate] AppData 迁移失败: {e}");
                return None;
            }
        }
    }

    let _ = std::fs::write(&stamp, b"1");
    if !migrated {
        // 全新安装
        return None;
    }
    legacy_images
}

/// 旧 release 布局（`db\infocard.db`、`images\`、`clips\`、`editor\`）→ 新数据根。
/// 索引不复制：启动时本来就会 `rebuild_from_db`，复制只增加失败面。
fn migrate_nested_root(old: &Path, p: &Paths) -> Result<(), String> {
    let db_dir = p.db_path.parent().ok_or("无效的 db 路径")?;
    std::fs::create_dir_all(db_dir).map_err(|e| format!("创建数据库目录失败: {e}"))?;
    // 复制库（只复制 db+wal；shm 是共享内存镜像，复制不一致态会导致打开失败，由 SQLite 自建）
    for name in ["infocard.db", "infocard.db-wal"] {
        let src = old.join("db").join(name);
        if src.exists() {
            let dst = db_dir.join(name);
            std::fs::copy(&src, &dst).map_err(|e| format!("复制 {name} 失败: {e}"))?;
        }
    }
    // 清掉可能残留的目标 shm（上次异常中断的半成品）
    let _ = std::fs::remove_file(db_dir.join("infocard.db-shm"));

    let src_images = old.join("images");
    if src_images.exists() {
        copy_dir(&src_images, &p.images_dir);
    }
    move_dir(&old.join("clips"), &p.clips_dir);
    move_dir(&old.join("editor"), &p.editor_dir);
    let _ = std::fs::create_dir_all(&p.clips_dir);
    Ok(())
}

/// 更早的 AppData 扁平布局（`infocard.db`、`tantivy_index\`、`editor\`、`clips\`）→ 新数据根。
fn migrate_flat_appdata(root: &Path, p: &Paths) -> Result<(), String> {
    let db_dir = p.db_path.parent().ok_or("无效的 db 路径")?;
    std::fs::create_dir_all(db_dir).map_err(|e| format!("创建数据库目录失败: {e}"))?;
    for name in ["infocard.db", "infocard.db-wal"] {
        let src = root.join(name);
        if src.exists() {
            let dst = db_dir.join(name);
            if !dst.exists() {
                std::fs::copy(&src, &dst).map_err(|e| format!("复制 {name} 失败: {e}"))?;
            }
        }
    }
    let _ = std::fs::remove_file(db_dir.join("infocard.db-shm"));

    let old_idx = root.join("tantivy_index");
    if old_idx.exists() && !p.index_path.exists() {
        if !copy_dir(&old_idx, &p.index_path) {
            eprintln!("[migrate] 复制全文索引失败（启动时会从 DB 重建）");
        }
    }
    move_dir(&root.join("editor"), &p.editor_dir);
    move_dir(&root.join("clips"), &p.clips_dir);
    let _ = std::fs::create_dir_all(&p.clips_dir);

    // 旧库改名留底，防止被旧路径再次读取/重复迁移
    for name in ["infocard.db", "infocard.db-wal", "infocard.db-shm"] {
        let src = root.join(name);
        if src.exists() {
            let _ = std::fs::rename(&src, root.join(format!("{name}.bak")));
        }
    }
    if old_idx.exists() {
        let _ = std::fs::rename(&old_idx, root.join("tantivy_index.bak"));
    }
    Ok(())
}

fn copy_dir(src: &Path, dst: &Path) -> bool {
    if std::fs::create_dir_all(dst).is_err() {
        return false;
    }
    let entries = match std::fs::read_dir(src) {
        Ok(e) => e,
        Err(_) => return false,
    };
    for entry in entries.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            if !copy_dir(&from, &to) {
                return false;
            }
        } else if let Err(e) = std::fs::copy(&from, &to) {
            eprintln!("[migrate] 复制 {:?} 失败: {e}", from);
            return false;
        }
    }
    true
}

fn move_dir(src: &Path, dst: &Path) {
    if !src.exists() {
        return;
    }
    if !dst.exists() {
        if let Err(e) = std::fs::rename(src, dst) {
            eprintln!("[migrate] 移动 {:?} 失败: {e}", src);
        }
        return;
    }
    // 目标已存在 → 逐项合并
    if let Ok(entries) = std::fs::read_dir(src) {
        for entry in entries.flatten() {
            let from = entry.path();
            let to = dst.join(entry.file_name());
            if from.is_dir() {
                move_dir(&from, &to);
            } else if !to.exists() {
                let _ = std::fs::rename(&from, &to);
            }
        }
    }
    let _ = std::fs::remove_dir(src);
}

/// 清理 images 目录里没有被任何条目引用的孤儿图片（审计 B2 / B9 配套）。
///
/// 只处理本应用自己生成的 `ic_clip_*.png` 命名（见 `clipboard.rs`），
/// debug 模式下 `images_dir` 是系统 TEMP，必须严格限定前缀，绝不删其它文件。
/// `referenced` 为仍被 DB 引用的完整路径集合。返回删除数量，幂等。
pub fn gc_orphan_images(dir: &Path, referenced: &std::collections::HashSet<String>) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("ic_clip_") {
            continue;
        }
        if referenced.iter().any(|r| Path::new(r) == path.as_path()) {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 启动时清扫模型/资源下载失败残留的 `*.part` 临时文件（下载均不在应用启动前发生，
/// 启动时存在的 `.part` 必为上次中断遗留）。递归深度上限 6，返回删除数量。
pub fn sweep_part_files(root: &Path) -> usize {
    fn walk(dir: &Path, depth: u8, removed: &mut usize) {
        if depth > 6 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let ft = entry.file_type();
            if ft.as_ref().map(|t| t.is_dir()).unwrap_or(false) {
                walk(&path, depth + 1, removed);
                continue;
            }
            let is_part = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".part"))
                .unwrap_or(false);
            if is_part && std::fs::remove_file(&path).is_ok() {
                *removed += 1;
            }
        }
    }
    let mut removed = 0usize;
    walk(root, 0, &mut removed);
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gc_orphan_images_only_touches_own_prefix() {
        let dir = std::env::temp_dir().join(format!("ic_paths_gc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let keep_ref = dir.join("ic_clip_keep.png");
        let orphan = dir.join("ic_clip_orphan.png");
        let foreign = dir.join("other_app.png");
        for f in [&keep_ref, &orphan, &foreign] {
            std::fs::write(f, b"x").unwrap();
        }
        let mut referenced = std::collections::HashSet::new();
        referenced.insert(keep_ref.to_string_lossy().into_owned());

        let n = gc_orphan_images(&dir, &referenced);
        assert_eq!(n, 1, "只应删除未被引用的 ic_clip_* 文件");
        assert!(keep_ref.exists(), "被引用文件必须保留");
        assert!(!orphan.exists(), "孤儿图片应被删除");
        assert!(foreign.exists(), "非本应用命名的文件绝不能删");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gc_orphan_images_missing_dir_is_noop() {
        let missing = std::env::temp_dir().join("ic_paths_gc_missing_dir_xyz");
        assert_eq!(
            gc_orphan_images(&missing, &std::collections::HashSet::new()),
            0
        );
    }

    #[test]
    fn is_writable_dir_detects_writable_temp() {
        let dir = std::env::temp_dir().join(format!("ic_paths_wr_{}", std::process::id()));
        assert!(is_writable_dir(&dir), "临时目录应可写");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_nested_copies_db_and_marks_images() {
        // 模拟旧 exe\data 布局 → 新数据根，验证 db/图片复制
        let base = std::env::temp_dir().join(format!("ic_paths_mig_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let old = base.join("old");
        std::fs::create_dir_all(old.join("db")).unwrap();
        std::fs::create_dir_all(old.join("images")).unwrap();
        std::fs::write(old.join("db").join("infocard.db"), b"db-content").unwrap();
        std::fs::write(old.join("images").join("ic_clip_a.png"), b"png").unwrap();
        let new_root = base.join("new");
        let p = Paths {
            app_data: base.join("appdata"),
            data_root: new_root.clone(),
            db_path: new_root.join("db").join("infocard.db"),
            index_path: new_root.join("index"),
            images_dir: new_root.join("images"),
            clips_dir: new_root.join("clips"),
            editor_dir: new_root.join("editor"),
        };
        std::fs::create_dir_all(&p.app_data).unwrap();
        migrate_nested_root(&old, &p).unwrap();
        assert_eq!(
            std::fs::read(p.db_path.clone()).unwrap(),
            b"db-content",
            "旧库应复制到新数据根"
        );
        assert!(
            p.images_dir.join("ic_clip_a.png").exists(),
            "旧图片应复制到新图片目录"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
    #[test]
    fn sweep_part_files_removes_nested_parts() {
        let base = std::env::temp_dir().join(format!("infocard_part_test_{}", std::process::id()));
        let sub = base.join("models").join("vlm");
        std::fs::create_dir_all(&sub).unwrap();
        let _ = std::fs::write(base.join("a.bin"), b"keep");
        let _ = std::fs::write(base.join("x.part"), b"1");
        let _ = std::fs::write(sub.join("y.gguf.part"), b"2");
        let removed = sweep_part_files(&base);
        assert_eq!(removed, 2);
        assert!(base.join("a.bin").exists());
        assert!(!sub.join("y.gguf.part").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

}
