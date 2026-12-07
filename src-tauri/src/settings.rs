//! 设置持久化：数据根 `settings.json`（安装根 data\ 或用户自定义目录）
//!
//! 设置类数据不进根目录 `data\`（那里只放剪贴板/信息卡片内容）。
//! 首次运行时从内容库 kv 表导出并从 kv 中删除这些键。

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    /// 敏感内容显示时打码（点击眼睛查看）；旧键 capture_sensitive（不入库语义）作废
    #[serde(default = "default_true")]
    pub mask_sensitive: bool,
    /// 资料区（资料夹）默认打码；筛选栏右侧的眼睛按钮可直接切换这一项
    #[serde(default = "default_true")]
    pub stash_mask_sensitive: bool,
    #[serde(default = "default_true")]
    pub autohide: bool,
    #[serde(default = "default_true")]
    pub winv_takeover: bool,
    #[serde(default)]
    pub winv_prev: Option<String>,
    /// OCR 识别来源标记：auto / vlm（默认 auto，用于界面显示与旧数据迁移）
    #[serde(default = "default_ocr_lang")]
    pub ocr_lang: String,
    /// 智能整理所用本地小模型（GGUF 绝对路径，空 = 未安装组件）
    #[serde(default)]
    pub text_ai_model: String,
    /// OCR 自定义主模型（GGUF 绝对路径，空 = 用随包内置）
    #[serde(default)]
    pub ocr_vlm_model: String,
    /// OCR 自定义视觉投影 mmproj（GGUF 绝对路径，必须与主模型成对）
    #[serde(default)]
    pub ocr_vlm_mmproj: String,
    /// 强制只用 CPU 推理（默认关闭：有独显就自动上显卡）
    #[serde(default)]
    pub engine_force_cpu: bool,
    /// 自定义术语表：每行 `原文=译法`，翻译时作为强约束下发
    #[serde(default)]
    pub translate_glossary: String,
    #[serde(default)]
    pub data_migrated: bool,
    /// 截图热键，如 Alt+Q
    #[serde(default = "default_shot_shortcut")]
    pub shot_shortcut: String,
    /// 唤出剪贴板热键，如 Win+V
    #[serde(default = "default_show_shortcut")]
    pub show_shortcut: String,
    /// 打开资料夹热键，如 Win+W（默认 Win+W；可改成任意组合）
    #[serde(default = "default_stash_shortcut")]
    pub stash_shortcut: String,
    #[serde(default = "default_true")]
    pub stash_shortcut_enabled: bool,
    /// 截图热键开关（关闭后 Alt+Q 不再被拦截）
    #[serde(default = "default_true")]
    pub shot_shortcut_enabled: bool,
    /// 打开窄版信息卡片热键，如 Alt+W
    #[serde(default = "default_card_shortcut")]
    pub card_shortcut: String,
    #[serde(default = "default_true")]
    pub card_shortcut_enabled: bool,
    /// 打开宽版信息卡片热键，如 Alt+E
    #[serde(default = "default_card_wide_shortcut")]
    pub card_wide_shortcut: String,
    #[serde(default = "default_true")]
    pub card_wide_shortcut_enabled: bool,
    /// Alt+1 ~ Alt+0：直接粘贴剪贴板历史第 1~10 条。
    /// 默认关闭——开启后会抢占其他软件的 Alt+数字，需要用户显式同意。
    #[serde(default)]
    pub alt_paste_enabled: bool,
    /// Alt+数字快速粘贴的 10 个键位（第 1~10 条）。空字符串 = 该位停用。
    /// 老配置没有这个字段时走默认 Alt+1…Alt+9、Alt+0。
    #[serde(default = "default_alt_paste_keys")]
    pub alt_paste_keys: Vec<String>,
    /// 隐藏 / 显示所有贴图的热键（一个键双向切换），默认 Ctrl+O
    #[serde(default = "default_pin_shortcut")]
    pub pin_shortcut: String,
    #[serde(default = "default_true")]
    pub pin_shortcut_enabled: bool,
    /// 贴图拖到屏幕/窗口边缘时自动吸附
    #[serde(default = "default_true")]
    pub pin_snap_enabled: bool,
    /// 截图水印默认资源 id（空字符串 = 内置 InfoCard 文字水印）
    #[serde(default)]
    pub default_watermark_id: String,
    /// 截图水印默认模式："tile" = 文档式平铺排列 / "single" = 单独一个
    #[serde(default = "default_watermark_mode")]
    pub default_watermark_mode: String,
    /// 窗口尺寸（逻辑像素）：三态平铺字段，首次安装就落具体默认值。
    /// 剪贴板页
    #[serde(default = "default_clipboard_w")]
    pub clipboard_w: Option<i64>,
    #[serde(default = "default_clipboard_h")]
    pub clipboard_h: Option<i64>,
    /// 信息卡片 · 窄列
    #[serde(default = "default_narrow_w")]
    pub infocard_narrow_w: Option<i64>,
    #[serde(default = "default_narrow_h")]
    pub infocard_narrow_h: Option<i64>,
    /// 信息卡片 · 宽版
    #[serde(default = "default_wide_w")]
    pub infocard_wide_w: Option<i64>,
    #[serde(default = "default_wide_h")]
    pub infocard_wide_h: Option<i64>,
}

fn default_true() -> bool {
    true
}

// 窗口尺寸默认值：与前端 window-size-config.ts 的 DEFAULT_SIZE 保持一致。
// 首次安装就落盘成具体数字，用户不用再去设置页点一遍「保存」。
fn default_clipboard_w() -> Option<i64> {
    Some(400)
}
fn default_clipboard_h() -> Option<i64> {
    Some(808)
}
fn default_narrow_w() -> Option<i64> {
    Some(400)
}
fn default_narrow_h() -> Option<i64> {
    Some(808)
}
fn default_wide_w() -> Option<i64> {
    Some(1180)
}
fn default_wide_h() -> Option<i64> {
    Some(800)
}

fn default_watermark_mode() -> String {
    "tile".to_string()
}

fn default_ocr_lang() -> String {
    "auto".to_string()
}

fn default_shot_shortcut() -> String {
    "Alt+Q".to_string()
}

fn default_show_shortcut() -> String {
    "Win+V".to_string()
}

fn default_stash_shortcut() -> String {
    "Win+W".to_string()
}

fn default_card_shortcut() -> String {
    "Alt+W".to_string()
}

fn default_card_wide_shortcut() -> String {
    "Alt+E".to_string()
}

fn default_pin_shortcut() -> String {
    "Ctrl+O".to_string()
}

/// 快速粘贴默认键位：Alt+1 … Alt+9、Alt+0（第 1~10 条）。
pub fn default_alt_paste_keys() -> Vec<String> {
    (1..=9)
        .map(|n| format!("Alt+{n}"))
        .chain(std::iter::once("Alt+0".to_string()))
        .collect()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            mask_sensitive: true,
            stash_mask_sensitive: true,
            autohide: true,
            winv_takeover: true,
            winv_prev: None,
            ocr_lang: default_ocr_lang(),
            text_ai_model: String::new(),
            ocr_vlm_model: String::new(),
            ocr_vlm_mmproj: String::new(),
            engine_force_cpu: false,
            translate_glossary: String::new(),
            data_migrated: false,
            shot_shortcut: default_shot_shortcut(),
            shot_shortcut_enabled: true,
            show_shortcut: default_show_shortcut(),
            stash_shortcut: default_stash_shortcut(),
            stash_shortcut_enabled: true,
            card_shortcut: default_card_shortcut(),
            card_shortcut_enabled: true,
            card_wide_shortcut: default_card_wide_shortcut(),
            card_wide_shortcut_enabled: true,
            alt_paste_enabled: false,
            alt_paste_keys: default_alt_paste_keys(),
            pin_shortcut: default_pin_shortcut(),
            pin_shortcut_enabled: true,
            pin_snap_enabled: true,
            default_watermark_id: String::new(),
            default_watermark_mode: default_watermark_mode(),
            clipboard_w: default_clipboard_w(),
            clipboard_h: default_clipboard_h(),
            infocard_narrow_w: default_narrow_w(),
            infocard_narrow_h: default_narrow_h(),
            infocard_wide_w: default_wide_w(),
            infocard_wide_h: default_wide_h(),
        }
    }
}

static PATH: OnceLock<PathBuf> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());

/// 设置文件路径（setup 时注入；未注入时回退 Temp，保证测试可用）
fn path() -> PathBuf {
    PATH.get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("ic_settings_test.json"))
}

/// setup 中调用：指定 settings.json 位置
pub fn init_path(p: PathBuf) {
    let _ = PATH.set(p);
}

/// 数据目录（settings.json 所在目录）：术语表等外置文件都放这里
pub fn dir() -> PathBuf {
    path()
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(std::env::temp_dir)
}

/// 读取设置（文件缺失/损坏 → 默认值）
pub fn load() -> Settings {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    load_unlocked()
}

fn load_unlocked() -> Settings {
    std::fs::read_to_string(path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// 保存设置（tmp + rename 原子写）
#[allow(dead_code)]
pub fn save(s: &Settings) -> Result<(), String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    save_unlocked(s)
}

fn save_unlocked(s: &Settings) -> Result<(), String> {
    let p = path();
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = p.with_extension("json.tmp");
    let data = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// 读改写：对 settings 做一次原子的修改
pub fn update<F: FnOnce(&mut Settings)>(f: F) -> Result<Settings, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut s = load_unlocked();
    f(&mut s);
    save_unlocked(&s)?;
    Ok(s)
}

const SETTING_KEYS: [&str; 7] = [
    "capture_sensitive", // 旧键（敏感不入库），作废清理
    "mask_sensitive",
    "autohide",
    "shot_hotkey", // 旧键（截图快捷键，功能已移除），作废清理
    "winv_takeover",
    "winv_prev",
    "data_migrated",
];

/// 老版本 settings.json 里三个尺寸字段是 null：补齐成默认值并落盘一次。
/// 返回是否发生了修改。
pub fn normalize_sizes(s: &mut Settings) -> bool {
    let mut changed = false;
    macro_rules! fill {
        ($w:ident, $h:ident, $dw:expr, $dh:expr) => {
            if s.$w.is_none() {
                s.$w = Some($dw);
                changed = true;
            }
            if s.$h.is_none() {
                s.$h = Some($dh);
                changed = true;
            }
        };
    }
    fill!(clipboard_w, clipboard_h, 400, 808);
    fill!(infocard_narrow_w, infocard_narrow_h, 400, 808);
    fill!(infocard_wide_w, infocard_wide_h, 1180, 800);
    changed
}

/// 初始化 settings.json 并从内容库 kv 中清除设置键（一次性）
pub fn init(db: &crate::db::Db) {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if path().exists() {
        // 文件已有但 kv 里还有接管记录（异常切换）→ 合并进来，避免恢复原值丢失
        let mut s = load_unlocked();
        let mut dirty = normalize_sizes(&mut s);
        if let Ok(Some(prev)) = db.kv_get("winv_prev") {
            if s.winv_prev.is_none() {
                s.winv_prev = Some(prev);
                dirty = true;
            }
        }
        if dirty {
            let _ = save_unlocked(&s);
        }
        for k in SETTING_KEYS {
            let _ = db.kv_del(k);
        }
        return;
    }

    let get = |k: &str| db.kv_get(k).ok().flatten();
    let mut s = Settings::default();
    if let Some(v) = get("autohide") {
        s.autohide = v == "1";
    }
    if let Some(v) = get("winv_takeover") {
        s.winv_takeover = v == "1";
    }
    s.winv_prev = get("winv_prev");
    if let Some(v) = get("data_migrated") {
        s.data_migrated = v == "1";
    }
    let _ = save_unlocked(&s);

    for k in SETTING_KEYS {
        let _ = db.kv_del(k);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_exports_kv_and_cleans_content_db() {
        let dir = std::env::temp_dir().join(format!("icsettest_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::db::Db::open(&dir.join("t.db")).unwrap();
        db.kv_set("autohide", "0").unwrap();
        db.kv_set("shot_hotkey", "Ctrl+Shift+S").unwrap();
        db.kv_set("winv_prev", "absent").unwrap();
        db.kv_set("capture_sensitive", "1").unwrap(); // 旧键应被清理且不导出
        db.kv_set("schema_tags", "1").unwrap();

        init_path(dir.join("settings.json"));
        init(&db);

        let s = load();
        assert!(s.mask_sensitive); // 新键默认开，不从旧键继承
        assert!(!s.autohide);
        assert_eq!(s.winv_prev.as_deref(), Some("absent"));

        // 设置键从内容库清除，结构标记保留
        assert!(db.kv_get("capture_sensitive").unwrap().is_none());
        assert!(db.kv_get("shot_hotkey").unwrap().is_none());
        assert!(db.kv_get("winv_prev").unwrap().is_none());
        assert_eq!(db.kv_get("schema_tags").unwrap().as_deref(), Some("1"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
