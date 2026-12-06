//! OCR：基于 paddle-ocr-rs（PP-OCRv5）识别图片文字，结果写入系统剪贴板（由 watcher 入库）。
//!
//! 两种模式：
//! - 单语言：`lang = "ch" | "japan" | ...`，按指定模型识别，行为与旧版一致；
//! - 自动多语言：`lang = "auto"`，先用 `ch`（中英混合）识别，若平均置信度不足
//!   （阈值 [`AUTO_CONF_THRESHOLD`]）或结果疑似有问题，再按 [`AUTO_FALLBACK_LANGS`]
//!   顺序尝试其他模型，最后按质量分（平均分 × 字符数量 × 乱码惩罚）取最佳结果。
//!
//! 引擎按语言做小容量 LRU 缓存：同一时刻最多驻留 [`ENGINE_CACHE_CAP`] 个语言模型
//! （审计 C3：auto 在 ch 与回退语言之间来回切换时不再每次重新 init 三个 onnx），
//! 超容量淘汰最久未用的引擎；初始化失败做短期负缓存（审计 C4），模型损坏/内存不足
//! 时不会每次点击都重新尝试加载。自动模式另受 [`AUTO_TIME_BUDGET`] 总耗时预算约束，
//! 超预算即停止尝试。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

/// 引擎 LRU 容量（审计 C3）：3 个语言≈45MB 模型，兼顾 auto 回退命中率与内存峰值。
const ENGINE_CACHE_CAP: usize = 3;

/// 初始化失败负缓存 TTL（审计 C4）：失败后短时间内重复请求直接返回上次错误，
/// 避免每次点击都花数秒重新 init 损坏的模型。
const INIT_FAIL_TTL: Duration = Duration::from_secs(120);

struct OcrEngine {
    lang: String,
    ocr: paddle_ocr_rs::ocr_lite::OcrLite,
}

/// 按语言缓存的引擎（最近使用在队尾，LRU 淘汰队首）
static ENGINE_CACHE: std::sync::OnceLock<std::sync::Mutex<VecDeque<OcrEngine>>> =
    std::sync::OnceLock::new();

/// 初始化失败负缓存：(语言, 失败时间, 错误文案)
static INIT_FAIL: std::sync::OnceLock<std::sync::Mutex<Vec<(String, Instant, String)>>> =
    std::sync::OnceLock::new();

fn engine_cache() -> &'static std::sync::Mutex<VecDeque<OcrEngine>> {
    ENGINE_CACHE.get_or_init(|| std::sync::Mutex::new(VecDeque::new()))
}

fn init_fail_cache() -> &'static std::sync::Mutex<Vec<(String, Instant, String)>> {
    INIT_FAIL.get_or_init(|| std::sync::Mutex::new(Vec::new()))
}

/// 查询某语言的初始化失败负缓存（顺带清理过期项）
fn recent_init_failure(lang: &str) -> Option<String> {
    let mut fails = init_fail_cache().lock().unwrap_or_else(|e| e.into_inner());
    fails.retain(|(_, at, _)| at.elapsed() < INIT_FAIL_TTL);
    fails
        .iter()
        .find(|(l, _, _)| l == lang)
        .map(|(_, _, err)| err.clone())
}

fn record_init_failure(lang: &str, err: &str) {
    let mut fails = init_fail_cache().lock().unwrap_or_else(|e| e.into_inner());
    fails.retain(|(l, at, _)| l != lang && at.elapsed() < INIT_FAIL_TTL);
    fails.push((lang.to_string(), Instant::now(), err.to_string()));
}

fn clear_init_failure(lang: &str) {
    let mut fails = init_fail_cache().lock().unwrap_or_else(|e| e.into_inner());
    fails.retain(|(l, _, _)| l != lang);
}

/// 重入/并发保护（审计 C1）：已有 OCR 在跑时立即拒绝新请求，避免连点导致排队叠加。
/// 用 RAII guard 保证任何返回路径（含 panic/未来被取消）都会复位标记。
static OCR_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 取消标志（审计 C4）：前端/命令可请求取消当前识别。
///
/// 只能在「步骤之间」生效（逐语言计划、每次 detect 前后），单个模型 init 或单次
/// `detect` 是同步 C 调用无法中断；对 auto 模式最坏 15s 的串行尝试已经足够有用。
static OCR_CANCEL: AtomicBool = AtomicBool::new(false);

/// 请求取消当前 OCR（供命令/热键/前端调用；命令注册见报告建议）。
#[allow(dead_code)] // 等待 lib.rs 注册 ocr_cancel / 前端接线（本批写范围禁改 lib.rs）
pub fn request_cancel() {
    OCR_CANCEL.store(true, Ordering::SeqCst);
}

/// 步骤间检查取消标志；已取消则返回稳定错误文案。
fn check_cancelled() -> Result<(), String> {
    if OCR_CANCEL.load(Ordering::SeqCst) {
        Err("OCR 识别已取消".to_string())
    } else {
        Ok(())
    }
}

/// 发送进度事件（审计 C4）：事件名 `ocr-progress`，payload 为
/// `{phase, lang, attempt, total, elapsedMs, ...}`；前端监听后即可显示真实进度
/// （命令注册/前端监听属于本批写范围之外，见报告建议）。
/// 当前 det/rec 识别的 requestId。det/rec 由 `OCR_IN_FLIGHT` 全局锁串行化，
/// 同一时刻只有一个任务在跑，故用全局槽保存即可安全附加到进度事件。
static CURRENT_REQUEST_ID: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn set_current_request_id(id: Option<String>) {
    if let Ok(mut guard) = CURRENT_REQUEST_ID.lock() {
        *guard = id;
    }
}

fn emit_progress(app: &tauri::AppHandle, mut payload: serde_json::Value) {
    if let Ok(guard) = CURRENT_REQUEST_ID.lock() {
        if let Some(id) = guard.as_ref() {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("requestId".to_string(), serde_json::json!(id));
            }
        }
    }
    let _ = app.emit("ocr-progress", payload);
}

struct OcrInflightGuard;

impl OcrInflightGuard {
    fn acquire() -> Option<Self> {
        if OCR_IN_FLIGHT.swap(true, Ordering::SeqCst) {
            None
        } else {
            // 新请求开始：清除上一次可能残留的取消标志
            OCR_CANCEL.store(false, Ordering::SeqCst);
            Some(Self)
        }
    }
}

impl Drop for OcrInflightGuard {
    fn drop(&mut self) {
        OCR_IN_FLIGHT.store(false, Ordering::SeqCst);
        OCR_CANCEL.store(false, Ordering::SeqCst);
    }
}

// ---------------------------------------------------------------------------
// 自动多语言策略常量（阈值均可按需调整）
// ---------------------------------------------------------------------------

/// 自动模式首选语言：PP-OCRv5 中文模型同时覆盖中英文，适合做第一轮探测。
pub(crate) const AUTO_PRIMARY_LANG: &str = "ch";

/// 平均置信度阈值：≥ 该值视为结果可靠，不再继续尝试其他语言。
pub(crate) const AUTO_CONF_THRESHOLD: f32 = 0.75;

/// 自动模式的候选回退顺序（`ch` 之后依次尝试，实际只跑模型目录里存在的语言）。
pub(crate) const AUTO_FALLBACK_LANGS: &[&str] = &[
    "japan",
    "korean",
    "latin",
    "arabic",
    "cyrillic",
    "devanagari",
    "el",
    "th",
    "eslav",
    "ta",
    "te",
    "chinese_cht",
];

/// 自动模式单行最低分：低于该分数的行直接丢弃，避免极端噪声行参与平均。
pub(crate) const AUTO_LINE_MIN_SCORE: f32 = 0.25;

/// 自动模式总耗时预算：超预算后不再尝试新语言（首轮不受限）。
pub(crate) const AUTO_TIME_BUDGET: Duration = Duration::from_millis(15_000);

/// 质量分达到该值即提前结束（已明显优于阈值，继续尝试收益小、开销大）。
pub(crate) const AUTO_EARLY_EXIT_QUALITY: f32 = 0.9;

/// 乱码字符占比超过该值即使平均分高也判定为不可信。
pub(crate) const MAX_GARBLE_RATIO: f32 = 0.15;

/// 乱码/替换字符对质量分的惩罚系数（0 = 不惩罚，1 = 全惩罚）。
const GARBLE_PENALTY: f32 = 0.8;

// ---------------------------------------------------------------------------
// 纯函数：文本质量分析与候选选择（不依赖 AppHandle，便于单测）
// ---------------------------------------------------------------------------

/// 一次识别结果的质量统计。
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct TextStats {
    /// 按字符数加权的平均 `text_score`（0~1）。
    pub avg_score: f32,
    /// 非空白字符数。
    pub chars: usize,
    /// 乱码字符占比（0~1）。
    pub garble_ratio: f32,
    /// 综合质量分（0~1），用于跨语言比较。
    pub quality: f32,
    /// 按行拼接后的文本。
    pub text: String,
}

/// 语言名是否为自动模式（大小写、空白不敏感）。
pub(crate) fn is_auto_lang(lang: &str) -> bool {
    lang.trim().eq_ignore_ascii_case("auto")
}

/// 按行拼接文本（跳过空行，用 `\n` 连接）。
fn join_lines(lines: &[(String, f32)]) -> String {
    let mut out = String::new();
    for (line, _) in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    out
}

/// 判定单个字符是否属于「乱码」：替换符、控制符、私用区以及常见缺字方框。
fn is_garbage_char(c: char) -> bool {
    if c.is_whitespace() {
        return false;
    }
    if c == '\u{FFFD}' || c == '\u{25A1}' || c == '\u{25A0}' {
        // 替换符 / □ / ■
        return true;
    }
    if c.is_control() {
        return true;
    }
    // 私用区 / 补充私用区：识别模型偶尔吐出的无意义码位。
    matches!(c as u32, 0xE000..=0xF8FF | 0xF_0000..=0xF_FFFD | 0x10_0000..=0x10_FFFD)
}

/// 文本的乱码占比（分母为非空白字符数；空文本为 0）。
pub(crate) fn garble_ratio(text: &str) -> f32 {
    let mut total = 0usize;
    let mut bad = 0usize;
    for c in text.chars() {
        if c.is_whitespace() {
            continue;
        }
        total += 1;
        if is_garbage_char(c) {
            bad += 1;
        }
    }
    if total == 0 {
        0.0
    } else {
        bad as f32 / total as f32
    }
}

/// 字符数量因子：过短的结果不可靠（常见于语言不匹配时的零星输出）。
fn length_factor(chars: usize) -> f32 {
    match chars {
        0 => 0.0,
        1 => 0.75,
        2..=3 => 0.9,
        _ => 1.0,
    }
}

/// 综合质量分：平均置信度 × 长度因子 × 乱码惩罚。
pub(crate) fn compose_quality(avg_score: f32, chars: usize, garble_ratio: f32) -> f32 {
    if chars == 0 {
        return 0.0;
    }
    let penalty = (1.0 - GARBLE_PENALTY * garble_ratio.clamp(0.0, 1.0)).max(0.05);
    (avg_score.clamp(0.0, 1.0) * length_factor(chars) * penalty).clamp(0.0, 1.0)
}

/// 分析一次识别的所有行；没有任何非空行时返回 `None`。
pub(crate) fn analyze_lines(lines: &[(String, f32)]) -> Option<TextStats> {
    let mut weighted = 0.0f32;
    let mut weight = 0u32;
    let mut text = String::new();
    for (line, score) in lines {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let n = line.chars().count() as u32;
        weighted += score.clamp(0.0, 1.0) * n as f32;
        weight += n;
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(line);
    }
    if weight == 0 {
        return None;
    }
    let avg_score = weighted / weight as f32;
    let chars = text.chars().filter(|c| !c.is_whitespace()).count();
    let gr = garble_ratio(&text);
    Some(TextStats {
        avg_score,
        chars,
        garble_ratio: gr,
        quality: compose_quality(avg_score, chars, gr),
        text,
    })
}

/// 结果是否可信：平均分达标、文本非空且乱码不足以影响判断。
pub(crate) fn is_confident(stats: &TextStats, threshold: f32) -> bool {
    stats.chars > 0 && stats.avg_score >= threshold && stats.garble_ratio <= MAX_GARBLE_RATIO
}

/// 候选是否优于当前最佳：先比质量分，质量相近时文本更多的胜出。
pub(crate) fn better_than(candidate: &TextStats, current: &TextStats) -> bool {
    if (candidate.quality - current.quality).abs() > 1e-4 {
        candidate.quality > current.quality
    } else {
        candidate.chars > current.chars
    }
}

/// 生成尝试计划：首选语言（若模型存在）在前，其余按给定顺序过滤 + 去重。
pub(crate) fn plan_candidates(
    available: &[String],
    primary: &str,
    fallbacks: &[&str],
) -> Vec<String> {
    let mut plan: Vec<String> = Vec::new();
    if available.iter().any(|l| l == primary) {
        plan.push(primary.to_string());
    }
    for lang in fallbacks {
        if plan.iter().any(|l| l == lang) {
            continue;
        }
        if available.iter().any(|l| l == lang) {
            plan.push((*lang).to_string());
        }
    }
    plan
}

// ---------------------------------------------------------------------------
// 模型目录 / 引擎生命周期
// ---------------------------------------------------------------------------

/// 解析 OCR 模型目录：优先 exe 同级 `ocr/`，其次资源目录，最后开发期源目录。
fn models_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let d = dir.join("ocr");
            if d.join("det.onnx").exists() {
                return Some(d);
            }
        }
    }
    if let Ok(rd) = app.path().resource_dir() {
        let d = rd.join("ocr");
        if d.join("det.onnx").exists() {
            return Some(d);
        }
    }
    let d = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("ocr");
    if d.join("det.onnx").exists() {
        return Some(d);
    }
    None
}

/// 返回模型目录中可用的识别语言（rec_<lang>.onnx）。
fn available_langs(dir: &std::path::Path) -> Vec<String> {
    let mut langs = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix("rec_") {
                if let Some(lang) = rest.strip_suffix(".onnx") {
                    langs.push(lang.to_string());
                }
            }
        }
    }
    langs.sort();
    langs
}

fn rec_path(dir: &std::path::Path, lang: &str) -> std::path::PathBuf {
    dir.join(format!("rec_{lang}.onnx"))
}

fn num_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().min(4))
        .unwrap_or(2)
}

/// 确保目标语言的引擎可用（已缓存则复用 + LRU touch，否则加载后入缓存）。
///
/// - 审计 C2：**显式语言缺少 `rec_<lang>.onnx` 时直接报错**，不再静默回退
///   `rec_ch.onnx`（旧实现会“成功”返回中文模型结果却按目标语言标记，用户完全无感）。
/// - 审计 C3：按语言 LRU 缓存最多 [`ENGINE_CACHE_CAP`] 个引擎，重复语言/来回切换不重载。
/// - 审计 C4：init 失败写入 [`INIT_FAIL_TTL`] 负缓存，短时间内重复请求直接返回上次错误。
fn ensure_engine(app: &tauri::AppHandle, lang: &str) -> Result<String, String> {
    let lang = lang.trim();
    if lang.is_empty() {
        return Err("未指定 OCR 语言".to_string());
    }
    let dir = models_dir(app).ok_or_else(|| "OCR 模型未安装".to_string())?;
    let rec = rec_path(&dir, lang);
    if !rec.exists() {
        crate::log::log(&format!(
            "[ocr] missing model lang={lang} path={}",
            rec.display()
        ));
        return Err(format!(
            "缺少识别模型 rec_{lang}.onnx（OCR 模型未安装或不完整）"
        ));
    }

    {
        let mut cache = engine_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = cache.iter().position(|e| e.lang == lang) {
            // LRU touch：移到队尾（最近使用）
            if let Some(engine) = cache.remove(pos) {
                cache.push_back(engine);
            }
            return Ok(lang.to_string());
        }
    }

    if let Some(err) = recent_init_failure(lang) {
        crate::log::log(&format!("[ocr] init negative cache hit lang={lang}"));
        return Err(err);
    }

    let det = dir.join("det.onnx");
    let cls = dir.join("cls.onnx");
    let t0 = Instant::now();
    let mut ocr = paddle_ocr_rs::ocr_lite::OcrLite::new();
    if let Err(e) = ocr.init_models(
        &det.to_string_lossy(),
        &cls.to_string_lossy(),
        &rec.to_string_lossy(),
        num_threads(),
    ) {
        let msg = format!("初始化 OCR 模型失败: {e}");
        record_init_failure(lang, &msg);
        crate::log::log(&format!(
            "[ocr] engine init fail lang={lang} ms={} err={e}",
            t0.elapsed().as_millis()
        ));
        return Err(msg);
    }
    clear_init_failure(lang);

    let mut cache = engine_cache().lock().unwrap_or_else(|e| e.into_inner());
    // 并发/重入保护下仍可能重复加载同一语言（极端），去重后入队。
    if let Some(pos) = cache.iter().position(|e| e.lang == lang) {
        cache.remove(pos);
    }
    cache.push_back(OcrEngine {
        lang: lang.to_string(),
        ocr,
    });
    while cache.len() > ENGINE_CACHE_CAP {
        if let Some(evicted) = cache.pop_front() {
            crate::log::log(&format!("[ocr] engine evict lang={}", evicted.lang));
        }
    }
    crate::log::log(&format!(
        "[ocr] engine loaded lang={lang} ms={} cached={}",
        t0.elapsed().as_millis(),
        cache.len()
    ));
    Ok(lang.to_string())
}

/// 用指定语言识别一次，返回过滤后的（文本, 分数）行，不参与任何自动选择。
fn detect_lines(
    app: &tauri::AppHandle,
    img: &image::RgbImage,
    lang: &str,
    min_score: f32,
) -> Result<Vec<(String, f32)>, String> {
    Ok(detect_blocks(app, img, lang, min_score)?
        .into_iter()
        .map(|b| (b.text, b.score))
        .collect())
}

/// 结构化识别行（含包围盒，物理像素坐标；供 R7 段落/表格重建）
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

fn detect_blocks(
    app: &tauri::AppHandle,
    img: &image::RgbImage,
    lang: &str,
    min_score: f32,
) -> Result<Vec<OcrLine>, String> {
    check_cancelled()?;
    let used_lang = ensure_engine(app, lang)?;
    // engine init 是秒级同步调用、不可中断；加载完成后再给取消一次机会
    check_cancelled()?;
    let mut cache = engine_cache().lock().unwrap_or_else(|e| e.into_inner());
    let engine = cache
        .iter_mut()
        .find(|e| e.lang == used_lang)
        .ok_or_else(|| "OCR 引擎未就绪".to_string())?;
    let res = engine
        .ocr
        .detect(img, 50, 1024, 0.5, 0.3, 1.6, true, false)
        .map_err(|e| format!("OCR 识别失败: {e}"))?;
    let mut out: Vec<OcrLine> = Vec::new();
    for b in res.text_blocks {
        let t = b.text.trim();
        if t.is_empty() || b.text_score < min_score {
            continue;
        }
        let xs: Vec<i32> = b.box_points.iter().map(|p| p.x as i32).collect();
        let ys: Vec<i32> = b.box_points.iter().map(|p| p.y as i32).collect();
        let (x0, x1) = (
            xs.iter().copied().min().unwrap_or(0),
            xs.iter().copied().max().unwrap_or(0),
        );
        let (y0, y1) = (
            ys.iter().copied().min().unwrap_or(0),
            ys.iter().copied().max().unwrap_or(0),
        );
        out.push(OcrLine {
            text: t.to_string(),
            score: b.text_score,
            x: x0,
            y: y0,
            w: (x1 - x0).max(1),
            h: (y1 - y0).max(1),
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// 对外识别入口
// ---------------------------------------------------------------------------

/// 识别 RgbImage，返回按行拼接的文本。
///
/// `lang = "auto"`（大小写不敏感）时走自动多语言流程，此时忽略调用方传入的
/// `min_score`，改用 [`AUTO_LINE_MIN_SCORE`] 以保留低分行的信息。
pub fn recognize(
    app: &tauri::AppHandle,
    img: &image::RgbImage,
    lang: &str,
    min_score: f32,
) -> Result<String, String> {
    check_cancelled()?;
    if is_auto_lang(lang) {
        return recognize_auto(app, img);
    }
    let lines = detect_lines(app, img, lang.trim(), min_score)?;
    let text = join_lines(&lines);
    if text.is_empty() {
        return Err("未识别到文字".to_string());
    }
    Ok(text)
}

/// 结构化识别（R7）：返回文本 + 每行包围盒，不写剪贴板。
///
/// `lang = "auto"` 时按现有自动流程挑选最佳语言/结果，但保留该轮的包围盒。
pub fn recognize_doc(
    app: &tauri::AppHandle,
    img: &image::RgbImage,
    lang: &str,
    min_score: f32,
) -> Result<OcrDoc, String> {
    check_cancelled()?;
    let requested = lang.trim();
    if !is_auto_lang(requested) {
        let blocks = detect_blocks(app, img, requested, min_score)?;
        let lines: Vec<(String, f32)> =
            blocks.iter().map(|b| (b.text.clone(), b.score)).collect();
        let text = join_lines(&lines);
        if text.is_empty() {
            return Err("未识别到文字".to_string());
        }
        return Ok(OcrDoc {
            text,
            lang: requested.to_string(),
            lines: blocks,
        });
    }

    let dir = models_dir(app).ok_or_else(|| "OCR 模型未安装".to_string())?;
    let available = available_langs(&dir);
    let plan = plan_candidates(&available, AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS);
    if plan.is_empty() {
        return Err("缺少可用的 OCR 识别模型".to_string());
    }
    let started = Instant::now();
    let mut best: Option<(String, Vec<OcrLine>, TextStats)> = None;
    let mut last_err: Option<String> = None;
    for (i, candidate) in plan.iter().enumerate() {
        check_cancelled()?;
        if i > 0 {
            if let Some((_, _, stats)) = best.as_ref() {
                if is_confident(stats, AUTO_CONF_THRESHOLD) {
                    break;
                }
            }
            if started.elapsed() >= AUTO_TIME_BUDGET {
                break;
            }
        }
        match detect_blocks(app, img, candidate, AUTO_LINE_MIN_SCORE) {
            Ok(blocks) => {
                let lines: Vec<(String, f32)> =
                    blocks.iter().map(|b| (b.text.clone(), b.score)).collect();
                if let Some(stats) = analyze_lines(&lines) {
                    let better = best
                        .as_ref()
                        .map_or(true, |(_, _, cur)| better_than(&stats, cur));
                    if better {
                        best = Some((candidate.clone(), blocks, stats));
                    }
                    if best
                        .as_ref()
                        .map_or(false, |(_, _, s)| s.quality >= AUTO_EARLY_EXIT_QUALITY)
                    {
                        break;
                    }
                }
            }
            Err(e) => last_err = Some(e),
        }
    }
    match best {
        Some((lang, lines, stats)) => Ok(OcrDoc {
            text: stats.text,
            lang,
            lines,
        }),
        None => Err(last_err.unwrap_or_else(|| "未识别到文字".to_string())),
    }
}

/// 自动多语言识别：首轮 `ch`，按置信度决定是否回退，按质量分选最佳。
fn recognize_auto(app: &tauri::AppHandle, img: &image::RgbImage) -> Result<String, String> {
    let dir = models_dir(app).ok_or_else(|| "OCR 模型未安装".to_string())?;
    let available = available_langs(&dir);
    let plan = plan_candidates(&available, AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS);
    if plan.is_empty() {
        return Err("缺少可用的 OCR 识别模型".to_string());
    }

    let started = Instant::now();
    let mut best: Option<(String, TextStats)> = None;
    let mut last_err: Option<String> = None;
    let mut attempts = 0usize;
    crate::log::log(&format!(
        "[ocr] auto start available={} plan={} threshold={:.2}",
        available.len(),
        plan.join(","),
        AUTO_CONF_THRESHOLD
    ));
    emit_progress(
        app,
        serde_json::json!({
            "phase": "start",
            "lang": "auto",
            "attempt": 0,
            "total": plan.len(),
            "elapsedMs": 0,
        }),
    );

    for (i, candidate) in plan.iter().enumerate() {
        // 审计 C4：每个语言尝试之间检查取消，让 auto 模式 15s 预算可被提前终止
        check_cancelled()?;
        if i > 0 {
            // 首轮已足够可信：无需回退。
            if let Some((lang, stats)) = best.as_ref() {
                if is_confident(stats, AUTO_CONF_THRESHOLD) {
                    crate::log::log(&format!(
                        "[ocr] auto first-round confident lang={lang} avg={:.3} quality={:.3}, skip fallback",
                        stats.avg_score, stats.quality
                    ));
                    break;
                }
            }
            // 总耗时兜底，避免在低质量图片上无限加载模型。
            if started.elapsed() >= AUTO_TIME_BUDGET {
                crate::log::log(&format!(
                    "[ocr] auto budget {}ms exhausted after {} attempts, stop",
                    AUTO_TIME_BUDGET.as_millis(),
                    attempts
                ));
                break;
            }
        }

        let t0 = Instant::now();
        emit_progress(
            app,
            serde_json::json!({
                "phase": "attempt",
                "lang": candidate,
                "attempt": i + 1,
                "total": plan.len(),
                "elapsedMs": started.elapsed().as_millis() as u64,
            }),
        );
        match detect_lines(app, img, candidate, AUTO_LINE_MIN_SCORE) {
            Ok(lines) => {
                let elapsed_ms = t0.elapsed().as_millis();
                match analyze_lines(&lines) {
                    Some(stats) => {
                        crate::log::log(&format!(
                            "[ocr] auto try lang={candidate} {elapsed_ms}ms avg={:.3} chars={} garble={:.2} quality={:.3}",
                            stats.avg_score, stats.chars, stats.garble_ratio, stats.quality
                        ));
                        let better = best
                            .as_ref()
                            .map_or(true, |(_, cur)| better_than(&stats, cur));
                        if better {
                            best = Some((candidate.clone(), stats));
                        }
                        if best
                            .as_ref()
                            .map_or(false, |(_, s)| s.quality >= AUTO_EARLY_EXIT_QUALITY)
                        {
                            crate::log::log(&format!(
                                "[ocr] auto early exit lang={candidate} quality={:.3}",
                                best.as_ref().map(|(_, s)| s.quality).unwrap_or_default()
                            ));
                            break;
                        }
                    }
                    None => {
                        crate::log::log(&format!(
                            "[ocr] auto try lang={candidate} {elapsed_ms}ms no-text"
                        ));
                    }
                }
            }
            Err(e) => {
                let elapsed_ms = t0.elapsed().as_millis();
                crate::log::log(&format!(
                    "[ocr] auto try lang={candidate} {elapsed_ms}ms error: {e}"
                ));
                last_err = Some(e);
            }
        }
        attempts += 1;
    }

    match best {
        Some((lang, stats)) => {
            crate::log::log(&format!(
                "[ocr] auto selected lang={lang} total={}ms attempts={attempts} avg={:.3} chars={} quality={:.3}",
                started.elapsed().as_millis(),
                stats.avg_score,
                stats.chars,
                stats.quality
            ));
            Ok(stats.text)
        }
        None => Err(last_err.unwrap_or_else(|| "未识别到文字".to_string())),
    }
}

fn to_rgb(img: image::DynamicImage) -> image::RgbImage {
    img.to_rgb8()
}

/// OCR 图片文件（剪贴板图片条目）→ 文本写入剪贴板
///
/// `lang = Some("auto")` 时自动多语言识别；其余取值按指定语言识别；`None` 默认 `ch`。
///
/// 性能（审计 C1）：识别是秒级 CPU/磁盘 IO（auto 最坏 15s），**不能**放在同步
/// Tauri command 里跑（同步命令在 UI 主线程执行会冻结窗口）。这里改为 `async`
/// 命令 + `spawn_blocking`，命令名/参数/返回值保持不变，IPC 完全兼容。
/// 引擎本身是单例 `Mutex`，并发请求会互相排队；再加一个 `OCR_IN_FLIGHT` 原子标记
/// 做重入保护：已有识别在进行时立即返回明确错误，避免用户连点导致排队叠加。
#[tauri::command]
pub async fn ocr_image_path(
    app: tauri::AppHandle,
    path: String,
    lang: Option<String>,
) -> Result<String, String> {
    let _guard = match OcrInflightGuard::acquire() {
        Some(g) => g,
        None => {
            crate::log::log("[ocr] reject: 已有识别在进行中");
            return Err("OCR 识别进行中，请稍候再试".to_string());
        }
    };

    let lang = lang.unwrap_or_else(|| "ch".to_string());
    let started = Instant::now();
    crate::log::log(&format!("[ocr] request path={path} lang={lang}"));
    emit_progress(
        &app,
        serde_json::json!({
            "phase": "start",
            "lang": lang,
            "attempt": 0,
            "total": 1,
            "elapsedMs": 0,
        }),
    );

    let app2 = app.clone();
    let path2 = path.clone();
    let lang2 = lang.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        check_cancelled()?;
        let img = image::open(&path2).map_err(|e| format!("打开图片失败: {e}"))?;
        let text = recognize(&app2, &to_rgb(img), &lang2, 0.4)?;
        // 识别完成但已请求取消：不要覆盖用户剪贴板
        check_cancelled()?;
        crate::clipboard::write_text_to_clipboard(&text);
        Ok::<String, String>(text)
    })
    .await
    .map_err(|e| format!("OCR 任务异常: {e}"));

    let result = result?;
    match &result {
        Ok(text) => {
            crate::log::log(&format!(
                "[ocr] done lang={lang} chars={} total={}ms",
                text.chars().count(),
                started.elapsed().as_millis()
            ));
            emit_progress(
                &app,
                serde_json::json!({
                    "phase": "done",
                    "lang": lang,
                    "attempt": 1,
                    "total": 1,
                    "chars": text.chars().count(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
        Err(e) => {
            crate::log::log(&format!(
                "[ocr] fail lang={lang} total={}ms err={e}",
                started.elapsed().as_millis()
            ));
            emit_progress(
                &app,
                serde_json::json!({
                    "phase": "fail",
                    "lang": lang,
                    "attempt": 0,
                    "total": 1,
                    "error": e,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
    }
    result
}

/// 列出可用的 OCR 语言。
#[tauri::command]
pub fn ocr_langs(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = models_dir(&app).ok_or_else(|| "OCR 模型未安装".to_string())?;
    Ok(available_langs(&dir))
}

/// R7：识别图片文件并返回结构化结果（**不写剪贴板**）。
#[tauri::command]
pub async fn ocr_image_doc(
    app: tauri::AppHandle,
    path: String,
    lang: Option<String>,
    request_id: Option<String>,
) -> Result<OcrDoc, String> {
    let _guard = OcrInflightGuard::acquire()
        .ok_or_else(|| "OCR 识别进行中，请稍候再试".to_string())?;
    set_current_request_id(request_id);
    let lang = lang.unwrap_or_else(|| "ch".to_string());
    let lang_for_log = lang.clone();
    let started = Instant::now();
    emit_progress(
        &app,
        serde_json::json!({ "phase": "start", "lang": lang, "attempt": 0, "total": 1, "elapsedMs": 0 }),
    );
    let app2 = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let img = image::open(&path).map_err(|e| format!("打开图片失败: {e}"))?;
        let doc = recognize_doc(&app2, &to_rgb(img), &lang, 0.4)?;
        check_cancelled()?;
        Ok::<OcrDoc, String>(doc)
    })
    .await
    .map_err(|e| format!("OCR 任务异常: {e}"))?;
    match &result {
        Ok(doc) => {
            crate::log::log(&format!(
                "[ocr] doc done lang={} chars={} lines={} total={}ms",
                doc.lang,
                doc.text.chars().count(),
                doc.lines.len(),
                started.elapsed().as_millis()
            ));
            emit_progress(
                &app,
                serde_json::json!({
                    "phase": "done",
                    "lang": doc.lang,
                    "attempt": 1,
                    "total": 1,
                    "chars": doc.text.chars().count(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
        Err(e) => {
            crate::log::log(&format!(
                "[ocr] doc fail total={}ms err={e}",
                started.elapsed().as_millis()
            ));
            emit_progress(
                &app,
                serde_json::json!({
                    "phase": "fail",
                    "lang": lang_for_log,
                    "attempt": 0,
                    "total": 1,
                    "error": e,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
    }
    result
}

/// R7：识别 data URL（截图框选 / 贴图标注 OCR 工具），**不写剪贴板**。
#[tauri::command]
pub async fn ocr_data_url_doc(
    app: tauri::AppHandle,
    data: String,
    lang: Option<String>,
    request_id: Option<String>,
) -> Result<OcrDoc, String> {
    use base64::Engine as _;
    if data.len() > 60 * 1024 * 1024 {
        return Err("OCR 图片过大（>60MB）".into());
    }
    let b64 = data
        .split_once(',')
        .map(|(_, body)| body)
        .ok_or("无效的图片数据")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let img = image::load_from_memory(&bytes).map_err(|e| format!("图片解码失败: {e}"))?;
    let _guard = OcrInflightGuard::acquire()
        .ok_or_else(|| "OCR 识别进行中，请稍候再试".to_string())?;
    set_current_request_id(request_id);
    let lang = lang.unwrap_or_else(|| "ch".to_string());
    let started = Instant::now();
    emit_progress(
        &app,
        serde_json::json!({ "phase": "start", "lang": lang, "attempt": 0, "total": 1, "elapsedMs": 0 }),
    );
    let app2 = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let doc = recognize_doc(&app2, &to_rgb(img), &lang, 0.4)?;
        check_cancelled()?;
        Ok::<OcrDoc, String>(doc)
    })
    .await
    .map_err(|e| format!("OCR 任务异常: {e}"))?;
    if let Ok(doc) = &result {
        crate::log::log(&format!(
            "[ocr] data-url doc lang={} chars={} lines={} total={}ms",
            doc.lang,
            doc.text.chars().count(),
            doc.lines.len(),
            started.elapsed().as_millis()
        ));
    }
    result
}

/// 仅返回文字行的包围盒（供大模型 OCR 在贴图上定位可选文本层；文本本身丢弃，
/// 识别内容全部来自 VLM）。坐标按阅读顺序（从上到下、从左到右）返回。
#[tauri::command]
pub async fn ocr_det_boxes(app: tauri::AppHandle, data: String) -> Result<Vec<OcrLine>, String> {
    use base64::Engine as _;
    if data.len() > 60 * 1024 * 1024 {
        return Err("图片过大（>60MB）".into());
    }
    let b64 = data
        .split_once(',')
        .map(|(_, body)| body)
        .ok_or("无效的图片数据")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let img = image::load_from_memory(&bytes).map_err(|e| format!("图片解码失败: {e}"))?;
    let _guard = OcrInflightGuard::acquire()
        .ok_or_else(|| "OCR 识别进行中，请稍候再试".to_string())?;
    let app2 = app.clone();
    let mut lines = tauri::async_runtime::spawn_blocking(move || {
        detect_blocks(&app2, &to_rgb(img), "ch", 0.4)
    })
    .await
    .map_err(|e| format!("OCR 任务异常: {e}"))??;
    lines.sort_by_key(|b| (b.y / 8, b.x));
    Ok(lines)
}

/// R7：最近一次 OCR 结果（由结果窗口拉取，拉取即清空）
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

/// OCR 导出落盘：前端负责生成文件内容，后端写入用户选定路径。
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
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64.as_bytes())
        .map_err(|e| format!("导出数据解码失败: {e}"))?;

    // 用户在「另存为」对话框里选定的完整路径：直接写入，不再避同名。
    if let Some(ref p) = target_path {
        let p = p.trim();
        if !p.is_empty() {
            let target = std::path::PathBuf::from(p);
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
            .map(|p| std::path::PathBuf::from(p).join("Downloads"))
            .unwrap_or_else(|| std::path::PathBuf::from("."))
    });
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败: {e}"))?;

    let path = std::path::Path::new(&filename);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("ocr");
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

/// 取消当前 OCR（审计 C4）。
///
/// 注意：命令名 `ocr_cancel` 目前**尚未注册**到 `lib.rs` 的 `invoke_handler`
/// （本批写范围禁止改 lib.rs），前端/快捷键暂时无法直接调用；注册一行
/// `ocr::ocr_cancel,` 即可启用（见报告 C4 残余）。
#[allow(dead_code)] // 尚未在 lib.rs 注册（本批写范围禁改 lib.rs）
#[tauri::command]
pub fn ocr_cancel() -> Result<(), String> {
    request_cancel();
    crate::log::log("[ocr] cancel requested");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(items: &[(&str, f32)]) -> Vec<(String, f32)> {
        items.iter().map(|(t, s)| ((*t).to_string(), *s)).collect()
    }

    fn stats(avg: f32, chars: usize, garble: f32) -> TextStats {
        TextStats {
            avg_score: avg,
            chars,
            garble_ratio: garble,
            quality: compose_quality(avg, chars, garble),
            text: "x".repeat(chars),
        }
    }

    #[test]
    fn is_auto_lang_is_case_and_space_insensitive() {
        assert!(is_auto_lang("auto"));
        assert!(is_auto_lang(" Auto "));
        assert!(is_auto_lang("AUTO"));
        assert!(!is_auto_lang("ch"));
        assert!(!is_auto_lang("autox"));
        assert!(!is_auto_lang(""));
    }

    #[test]
    fn analyze_uses_char_weighted_average_and_joins_text() {
        let s = analyze_lines(&lines(&[("hello", 0.9), ("world!!", 0.5)])).unwrap();
        assert_eq!(s.text, "hello\nworld!!");
        assert_eq!(s.chars, 12);
        let expected = (0.9 * 5.0 + 0.5 * 7.0) / 12.0;
        assert!((s.avg_score - expected).abs() < 1e-6);
        assert_eq!(s.garble_ratio, 0.0);
        assert!(s.quality > 0.0 && s.quality <= 1.0);
    }

    #[test]
    fn analyze_returns_none_without_non_empty_lines() {
        assert!(analyze_lines(&[]).is_none());
        assert!(analyze_lines(&lines(&[("   ", 0.9), ("", 0.8)])).is_none());
    }

    #[test]
    fn garbage_characters_are_detected() {
        assert_eq!(garble_ratio("hello"), 0.0);
        assert!(garble_ratio("he\u{FFFD}lo") > 0.0);
        assert!(garble_ratio("\u{25A1}\u{25A0}") == 1.0);
        // 控制符算乱码，空白不算。
        assert!(garble_ratio("a\u{7}b") > 0.0);
        assert_eq!(garble_ratio("a b\tc"), 0.0);
        assert_eq!(garble_ratio(""), 0.0);
    }

    #[test]
    fn garble_lowers_quality() {
        let clean = compose_quality(0.9, 10, 0.0);
        let garbled = compose_quality(0.9, 10, 0.5);
        assert!(garbled < clean);
        assert!(compose_quality(0.9, 10, 1.0) < 0.2);
    }

    #[test]
    fn short_text_is_penalized() {
        assert_eq!(compose_quality(0.9, 0, 0.0), 0.0);
        assert!(compose_quality(0.9, 1, 0.0) < compose_quality(0.9, 10, 0.0));
        assert!(compose_quality(0.9, 2, 0.0) < compose_quality(0.9, 10, 0.0));
        assert_eq!(compose_quality(0.9, 10, 0.0), 0.9);
    }

    #[test]
    fn confidence_threshold_boundary() {
        assert!(is_confident(&stats(0.75, 5, 0.0), AUTO_CONF_THRESHOLD));
        assert!(!is_confident(&stats(0.74, 5, 0.0), AUTO_CONF_THRESHOLD));
        // 平均分高但乱码多 → 不可信。
        assert!(!is_confident(&stats(0.95, 5, 0.5), AUTO_CONF_THRESHOLD));
        // 空文本不可信。
        assert!(!is_confident(&stats(0.99, 0, 0.0), AUTO_CONF_THRESHOLD));
    }

    #[test]
    fn better_than_prefers_quality_then_longer_text() {
        let high = stats(0.9, 10, 0.0); // quality 0.9
        let low = stats(0.6, 10, 0.0); // quality 0.6
        assert!(better_than(&high, &low));
        assert!(!better_than(&low, &high));

        // 质量相同 → 字符更多者胜出。
        let short = stats(0.9, 10, 0.0);
        let long = stats(0.9, 10, 0.0);
        let mut longer = long.clone();
        longer.chars = 11;
        assert!(better_than(&longer, &short));
        assert!(!better_than(&short, &longer));
        // 完全相同则保留已有结果。
        assert!(!better_than(&short, &long));
    }

    #[test]
    fn plan_candidates_orders_primary_then_fallbacks_and_filters() {
        let available: Vec<String> = ["ch", "latin", "japan", "arabic", "xx"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let plan = plan_candidates(&available, AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS);
        let got: Vec<&str> = plan.iter().map(|s| s.as_str()).collect();
        assert_eq!(got, vec!["ch", "japan", "latin", "arabic"]);
    }

    #[test]
    fn plan_candidates_skips_missing_primary() {
        let available: Vec<String> = ["japan", "korean"].iter().map(|s| s.to_string()).collect();
        let plan = plan_candidates(&available, AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS);
        let got: Vec<&str> = plan.iter().map(|s| s.as_str()).collect();
        assert_eq!(got, vec!["japan", "korean"]);
    }

    #[test]
    fn plan_candidates_empty_without_models() {
        assert!(plan_candidates(&[], AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS).is_empty());
        // 只有不在候选列表里的模型 → 计划为空（调用方报「缺少可用的 OCR 识别模型」）。
        let available: Vec<String> = ["xx"].iter().map(|s| s.to_string()).collect();
        assert!(plan_candidates(&available, AUTO_PRIMARY_LANG, AUTO_FALLBACK_LANGS).is_empty());
    }

    #[test]
    fn init_failure_cache_is_per_language_and_clearable() {
        // 审计 C4：失败负缓存只命中对应语言，清空后不再命中。
        record_init_failure("japan", "boom");
        assert_eq!(recent_init_failure("japan").as_deref(), Some("boom"));
        assert!(recent_init_failure("ch").is_none());
        assert!(recent_init_failure("korean").is_none());
        clear_init_failure("japan");
        assert!(recent_init_failure("japan").is_none());
        // 重新记录会覆盖旧错误
        record_init_failure("korean", "first");
        record_init_failure("korean", "second");
        assert_eq!(recent_init_failure("korean").as_deref(), Some("second"));
        clear_init_failure("korean");
    }

    #[test]
    fn best_result_selection_across_languages() {
        // ch 结果低分，japan 结果高分为最佳；chinese_cht 平均分更高但乱码多，不应胜出。
        let ch = stats(0.55, 8, 0.0);
        let japan = stats(0.88, 10, 0.0);
        let cht = stats(0.95, 10, 0.4);
        assert!(better_than(&japan, &ch));
        assert!(better_than(&japan, &cht));
        assert!(!better_than(&cht, &japan));
    }

    #[test]
    fn cancel_flag_is_cleared_by_new_request() {
        // 审计 C4：取消标志可在步骤间被检查，新请求开始必须清除残留
        request_cancel();
        assert!(check_cancelled().is_err(), "取消后应返回稳定错误");
        let guard = OcrInflightGuard::acquire().expect("首个请求应能获得重入锁");
        assert!(check_cancelled().is_ok(), "新请求开始应清除取消标志");
        drop(guard);
        assert!(
            check_cancelled().is_ok(),
            "请求结束（含取消/失败路径）也应清除取消标志"
        );
    }

    #[test]
    fn inflight_guard_rejects_concurrent_requests() {
        // 审计 C1：同一时刻只允许一个 OCR 请求，第二个立即拒绝
        let first = OcrInflightGuard::acquire().expect("首个请求");
        assert!(OcrInflightGuard::acquire().is_none(), "并发请求必须被拒绝");
        drop(first);
        assert!(OcrInflightGuard::acquire().is_some(), "上一个请求结束后可再次获取");
    }
}
