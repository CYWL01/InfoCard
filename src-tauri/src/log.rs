//! 简单文件日志：eprintln 同步写入 `logs\app.log`（release: data\logs；debug: AppData\logs）
//!
//! GUI 程序 stderr 不可见，出问题靠这个文件定位（截图热键、迁移、注册表接管等）。
//!
//! 审计 F3：日志按大小轮转，限制单文件 [`MAX_LOG_BYTES`]、保留 [`MAX_BACKUPS`] 份
//! （`app.log.1` 最新 … `app.log.N` 最旧），长期运行不会把用户数据盘写满。

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// 单个日志文件大小上限（超过即轮转）
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
/// 保留的历史日志份数（app.log.1 … app.log.N）
const MAX_BACKUPS: usize = 3;

static FILE: Mutex<Option<std::fs::File>> = Mutex::new(None);
static LOG_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
/// 当前 app.log 已写入字节数（含启动时既有大小），避免每行都 stat 文件
static BYTES: AtomicU64 = AtomicU64::new(0);

fn open_log(dir: &Path) -> Option<std::fs::File> {
    match std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("app.log"))
    {
        Ok(f) => Some(f),
        Err(e) => {
            eprintln!("[log] 打开日志文件失败: {e}");
            None
        }
    }
}

/// 轮转日志文件：app.log → app.log.1 → … → app.log.N，最旧的丢弃。
fn rotate_files(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(format!("app.log.{MAX_BACKUPS}")));
    for i in (1..MAX_BACKUPS).rev() {
        let from = dir.join(format!("app.log.{i}"));
        if from.exists() {
            let _ = std::fs::rename(&from, dir.join(format!("app.log.{}", i + 1)));
        }
    }
    let _ = std::fs::rename(dir.join("app.log"), dir.join("app.log.1"));
}

fn current_len(dir: &Path) -> u64 {
    std::fs::metadata(dir.join("app.log"))
        .map(|m| m.len())
        .unwrap_or(0)
}

/// 关闭并重新打开 app.log（轮转/首次打开后调用，调用方需已持有 FILE 锁）
fn reopen_locked(g: &mut Option<std::fs::File>, dir: &Path) {
    *g = open_log(dir);
    BYTES.store(current_len(dir), Ordering::Relaxed);
}

pub fn init(dir: &Path) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    {
        let mut d = LOG_DIR.lock().unwrap_or_else(|e| e.into_inner());
        *d = Some(dir.to_path_buf());
    }
    // 启动时先补一次轮转：上次退出前可能刚好越过阈值
    if current_len(dir) >= MAX_LOG_BYTES {
        rotate_files(dir);
    }
    let mut g = FILE.lock().unwrap_or_else(|e| e.into_inner());
    reopen_locked(&mut g, dir);
    if g.is_some() {
        eprintln!(
            "[log] file={} rotate_at={}B keep={}",
            dir.join("app.log").display(),
            MAX_LOG_BYTES,
            MAX_BACKUPS
        );
    }
}

pub fn log(msg: &str) {
    eprintln!("{msg}");
    let mut g = FILE.lock().unwrap_or_else(|e| e.into_inner());
    // 首次写入（init 未调用/打开失败）时懒打开
    if g.is_none() {
        let dir = LOG_DIR.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(dir) = dir {
            reopen_locked(&mut g, &dir);
        }
    }
    // 达到阈值：先关闭句柄再轮转，避免 Windows 上占用导致 rename 失败
    if g.is_some() && BYTES.load(Ordering::Relaxed) >= MAX_LOG_BYTES {
        let dir = LOG_DIR
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(dir) = dir {
            *g = None;
            rotate_files(&dir);
            reopen_locked(&mut g, &dir);
        }
    }
    if let Some(f) = g.as_mut() {
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let line = format!("[{ts}] {msg}\n");
        if f.write_all(line.as_bytes()).is_ok() {
            BYTES.fetch_add(line.len() as u64, Ordering::Relaxed);
        }
        // 热路径不强制 flush：交给 BufWriter 缓冲，退出/轮转时统一落盘。
    }
}

/// 强制把缓冲中的日志落盘（关键操作后调用，避免崩溃/退出时丢尾部日志）。
pub fn flush() {
    let mut g = FILE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(f) = g.as_mut() {
        let _ = f.flush();
    }
}

/// 退出时刷新日志缓冲；异常退出最多丢尾部少量日志，换取 IPC 热路径零刷盘。
pub fn shutdown() {
    let mut g = FILE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(f) = g.as_mut() {
        let _ = f.flush();
    }
    *g = None;
}

#[cfg(test)]
mod tests {
    use super::{rotate_files, MAX_BACKUPS};

    #[test]
    fn rotate_files_cascades_and_drops_oldest() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        std::fs::write(p.join("app.log"), "newest").unwrap();
        for i in 1..=MAX_BACKUPS {
            std::fs::write(p.join(format!("app.log.{i}")), format!("old{i}")).unwrap();
        }
        rotate_files(p);
        // app.log 已被移走（由调用方重新创建），app.log.1 是原 app.log 内容
        assert!(!p.join("app.log").exists());
        assert_eq!(std::fs::read_to_string(p.join("app.log.1")).unwrap(), "newest");
        // 原 app.log.N 被丢弃，app.log.N 属于原 app.log.(N-1)
        assert!(!p.join(format!("app.log.{}", MAX_BACKUPS + 1)).exists());
        assert_eq!(
            std::fs::read_to_string(p.join(format!("app.log.{MAX_BACKUPS}"))).unwrap(),
            format!("old{}", MAX_BACKUPS - 1)
        );
    }

    #[test]
    fn rotate_files_on_empty_dir_is_noop() {
        let dir = tempfile::tempdir().unwrap();
        rotate_files(dir.path());
        assert!(!dir.path().join("app.log").exists());
    }
}
