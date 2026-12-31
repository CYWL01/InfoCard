//! VLM OCR 引擎：以 llama-server（Xiaomi-OCR-0 Q4_K_M + bf16 mmproj）为 sidecar，
//! 通过 OpenAI 兼容 HTTP API 在本地离线识别图片文字，输出保留排版/表格的 Markdown。
//!
//! 设计要点：
//! - 模型与运行时随安装包分发到 `$RESOURCE/vlm/{models,bin}`，完全离线。
//! - 单一 server 进程常驻复用（首次加载约 2s，后续免加载），全局串行避免多贴图并发卡顿。
//! - 手写 HTTP 客户端（std::net），不引入新依赖，规避 MSVC 链接问题。
//! - 进度通过 `vlm-progress` 事件按阶段投递，UI 显示阶段 + 进度条。

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

use crate::ocr_common::OcrDoc;

const HOST: &str = "127.0.0.1";
const PORT: u16 = 18765;
// First CUDA launch can spend over a minute compiling kernels (PTX JIT).
const STARTUP_TIMEOUT: Duration = Duration::from_secs(180);
const REQ_TIMEOUT: Duration = Duration::from_secs(180);

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static SERVER: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static CANCEL: AtomicBool = AtomicBool::new(false);
/// 自定义模型启动失败后已回退内置（设置页据此提示「已回退内置」）
static CUSTOM_FALLBACK: AtomicBool = AtomicBool::new(false);

/// 空闲自动卸载：最近一次引擎使用时间 + 在途请求计数。
/// 识别引擎（llama-server + 0.8B 模型）加载后常驻数百 MB；空闲超时后主动回收。
static LAST_ACTIVE: Mutex<Option<Instant>> = Mutex::new(None);
static ACTIVE_USERS: AtomicUsize = AtomicUsize::new(0);
const IDLE_UNLOAD_AFTER: Duration = Duration::from_secs(300);

fn touch_active() {
    if let Ok(mut g) = LAST_ACTIVE.lock() {
        *g = Some(Instant::now());
    }
}

/// 作用域内标记「引擎正在被使用」，Drop 时刷新活动时间并减少在途计数。
struct EngineActivity;
impl EngineActivity {
    fn enter() -> Self {
        ACTIVE_USERS.fetch_add(1, Ordering::SeqCst);
        touch_active();
        EngineActivity
    }
}
impl Drop for EngineActivity {
    fn drop(&mut self) {
        touch_active();
        ACTIVE_USERS.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 引擎是否空闲超时且没有请求在途（供后台看门狗判断能否卸载）。
pub fn idle_expired() -> bool {
    if ACTIVE_USERS.load(Ordering::SeqCst) != 0 {
        return false;
    }
    LAST_ACTIVE
        .lock()
        .ok()
        .and_then(|g| *g)
        .map(|t| t.elapsed() >= IDLE_UNLOAD_AFTER)
        .unwrap_or(false)
}

/// 内置模型文件名（随包分发）
const BUNDLED_MODEL: &str = "Xiaomi-OCR-0.Q4_K_M.gguf";
const BUNDLED_MMPROJ: &str = "Xiaomi-OCR-0.mmproj-bf16.gguf";

/// Official Xiaomi-OCR-0 links shown on the OCR model card.
const OCR_PROJECT_URL: &str = "https://github.com/xiaomi-research/Xiaomi-OCR-0";
const OCR_HF_URL: &str = "https://huggingface.co/xiaomi-research/Xiaomi-OCR-0";
const OCR_COMMITS_API: &str =
    "https://api.github.com/repos/xiaomi-research/Xiaomi-OCR-0/commits?per_page=1";
const OCR_RELEASES_API: &str =
    "https://api.github.com/repos/xiaomi-research/Xiaomi-OCR-0/releases?per_page=1";
const OCR_HF_API: &str = "https://huggingface.co/api/models/xiaomi-research/Xiaomi-OCR-0";

/// Baseline of the bundled Xiaomi-OCR-0 weights: latest public repository
/// commit and file hashes when this release was built (2026-12-22, 0.8B).
const OCR_BASELINE_COMMIT: &str = "e6443f2ac6eada4b8ebb505d8c13d180037f6b83";
const OCR_BASELINE_DATE: &str = "2026-12-22";
const OCR_BASELINE_LABEL: &str = "Xiaomi-OCR-0 0.8B · Q4_K_M + mmproj-bf16";
const BUNDLED_MODEL_BYTES: u64 = 529_297_664;
const BUNDLED_MMPROJ_BYTES: u64 = 207_346_624;
const BUNDLED_MODEL_SHA256: &str =
    "1e497ff06b91a3d822c543066df3e9ef69c62c5423be09d739dfa1db55630d3a";
const BUNDLED_MMPROJ_SHA256: &str =
    "634d6bc95781ebf4a3f06570a59859fa5082d488db540fd474bc6b4061aec90e";

fn server_slot() -> &'static Mutex<Option<Child>> {
    SERVER.get_or_init(|| Mutex::new(None))
}

/// 请求取消当前识别（在阶段边界生效；单次 HTTP 请求受 REQ_TIMEOUT 约束）。
pub fn request_cancel() {
    CANCEL.store(true, Ordering::SeqCst);
}

fn check_cancel() -> Result<(), String> {
    if CANCEL.load(Ordering::SeqCst) {
        Err("OCR 识别已取消".to_string())
    } else {
        Ok(())
    }
}

struct Guard;
impl Guard {
    fn acquire() -> Option<Self> {
        if IN_FLIGHT.swap(true, Ordering::SeqCst) {
            None
        } else {
            CANCEL.store(false, Ordering::SeqCst);
            Some(Self)
        }
    }
}
impl Drop for Guard {
    fn drop(&mut self) {
        IN_FLIGHT.store(false, Ordering::SeqCst);
        CANCEL.store(false, Ordering::SeqCst);
    }
}

fn emit(
    app: &tauri::AppHandle,
    phase: &str,
    stage: &str,
    progress: u32,
    elapsed_ms: u64,
    request_id: Option<&str>,
) {
    let _ = app.emit(
        "vlm-progress",
        serde_json::json!({
            "phase": phase,
            "stage": stage,
            "progress": progress,
            "elapsedMs": elapsed_ms,
            "requestId": request_id,
        }),
    );
}

/// 定位 vlm 运行时目录：只要含 `bin/llama-server.exe` 即可（模型可以是自定义的）。
fn locate_vlm_runtime(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join("vlm"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("vlm"));
            candidates.push(parent.join("resources").join("vlm"));
        }
    }
    candidates.push(PathBuf::from(r"C:\InfoCard\vlm"));
    for c in candidates {
        if c.join("bin").join("llama-server.exe").is_file() {
            return Ok(c);
        }
    }
    Err("OCR 推理运行时缺失：请在「设置 → 模型 → 下载与管理模型」下载默认 OCR 包，或安装轻量版 / 完整版（也可把 vlm.zip 解压到安装目录）".to_string())
}

/// 运行时是否就位（含 `bin/llama-server.exe`）。
pub(crate) fn runtime_ready(app: &tauri::AppHandle) -> bool {
    locate_vlm_runtime(app).is_ok()
}

/// 默认 OCR 完整包是否就位：运行时 + 内置默认那对模型文件都在。
pub(crate) fn default_package_ready(app: &tauri::AppHandle) -> bool {
    let Ok(root) = locate_vlm_runtime(app) else {
        return false;
    };
    root.join("bin").join("llama-server.exe").is_file()
        && root.join("models").join(BUNDLED_MODEL).is_file()
        && root.join("models").join(BUNDLED_MMPROJ).is_file()
}

/// 用户自定义的 OCR 模型对：(主权重, 视觉投影)。两项都必须是存在的文件才算数。
fn custom_model_pair() -> Option<(PathBuf, PathBuf)> {
    let s = crate::settings::load();
    let m = s.ocr_vlm_model.trim();
    let p = s.ocr_vlm_mmproj.trim();
    if m.is_empty() || p.is_empty() {
        return None;
    }
    let mp = PathBuf::from(m);
    let pp = PathBuf::from(p);
    if mp.is_file() && pp.is_file() {
        Some((mp, pp))
    } else {
        None
    }
}

/// 选定本次要启动的模型：自定义优先，否则内置。
/// （`app` 保留参数位：内置模型的定位将来可能从资源目录扩展到其它位置）
fn resolve_models(_app: &tauri::AppHandle, root: &PathBuf) -> (PathBuf, PathBuf, bool) {
    if let Some((m, p)) = custom_model_pair() {
        return (m, p, false);
    }
    (
        root.join("models").join(BUNDLED_MODEL),
        root.join("models").join(BUNDLED_MMPROJ),
        true,
    )
}

fn health() -> bool {
    let addr = match (HOST, PORT).to_socket_addrs() {
        Ok(mut it) => match it.next() {
            Some(a) => a,
            None => return false,
        },
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(400)).is_ok()
}

/// 确保 server 就绪：健康则复用，否则（重）启动并轮询端口。
/// 自定义模型启动失败时自动回退内置模型，保证功能始终可用。
fn ensure_server(app: &tauri::AppHandle) -> Result<(), String> {
    let _activity = EngineActivity::enter();
    if health() {
        return Ok(());
    }
    let root = locate_vlm_runtime(app)?;
    let bin = root.join("bin").join("llama-server.exe");
    let (model, mmproj, builtin) = resolve_models(app, &root);
    if !model.is_file() || !mmproj.is_file() {
        return Err("OCR 模型文件缺失：请在「设置 → 模型 → 下载与管理模型」下载默认 OCR 包，或在 OCR 卡片里更换模型".to_string());
    }
    match spawn_and_wait(app, &root, &bin, &model, &mmproj) {
        Ok(()) => Ok(()),
        Err(e) if !builtin => {
            // 自定义模型起不来：回退内置，并把原因留在日志里
            crate::log::log(&format!("[vlm] custom model failed: {e}; fallback to bundled"));
            CUSTOM_FALLBACK.store(true, Ordering::SeqCst);
            let m = root.join("models").join(BUNDLED_MODEL);
            let p = root.join("models").join(BUNDLED_MMPROJ);
            if !m.is_file() || !p.is_file() {
                return Err(format!("{e}（内置模型也不完整，请重新安装）"));
            }
            spawn_and_wait(app, &root, &bin, &m, &p)
                .map_err(|e2| format!("自定义模型启动失败（{e}），回退内置也失败：{e2}"))
        }
        Err(e) => Err(e),
    }
}

/// 启动互斥：并发 OCR 请求冷启动时只允许一个线程拉起引擎，其余线程等锁后复用。
static STARTUP_LOCK: Mutex<()> = Mutex::new(());

/// 取出并结束 slot 里的子进程；kill/wait 在锁外进行，避免持锁阻塞其它线程。
fn stop_slot_child() {
    let old = server_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(mut child) = old {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn spawn_and_wait(
    _app: &tauri::AppHandle,
    root: &PathBuf,
    bin: &PathBuf,
    model: &PathBuf,
    mmproj: &PathBuf,
) -> Result<(), String> {
    let _startup = STARTUP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // 等锁期间可能已被别的线程拉起并就绪，直接复用
    if health() {
        return Ok(());
    }
    // Port closed but a stale child may still exist: clean it first.
    stop_slot_child();

    let force_cpu = crate::settings::load().engine_force_cpu;
    let model_bytes = std::fs::metadata(model).map(|m| m.len()).unwrap_or(0)
        + std::fs::metadata(mmproj).map(|m| m.len()).unwrap_or(0);
    let threads = crate::engine::cpu_threads();
    let plans = crate::engine::plan_candidates(bin, force_cpu, model_bytes, 4096);
    let mut last_err: Option<String> = None;

    for plan in &plans {
        let mut cmd = Command::new(bin);
        cmd.arg("-m")
            .arg(model)
            .arg("--mmproj")
            .arg(mmproj)
            .arg("-t")
            .arg(threads.to_string())
            .arg("-c")
            .arg("4096");
        // Keep the vision projector on CPU for CPU-only or hybrid plans so the
        // limited VRAM goes to the text layers first.
        if plan.backend == "cpu" || plan.hybrid {
            cmd.arg("--no-mmproj-offload");
        }
        for a in &plan.args {
            cmd.arg(a);
        }
        cmd.arg("--port")
            .arg(PORT.to_string())
            .arg("--host")
            .arg(HOST)
            .current_dir(bin.parent().unwrap_or(root))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                last_err = Some(format!("启动 OCR 引擎失败: {e}"));
                continue;
            }
        };
        {
            let mut g = server_slot().lock().unwrap_or_else(|e| e.into_inner());
            *g = Some(child);
        }

        let started = Instant::now();
        let mut ready = false;
        let mut exited_early = false;
        // 轮询期间不持有 server_slot 锁：早期版本在持锁状态下二次加锁导致自死锁。
        while started.elapsed() < STARTUP_TIMEOUT {
            // Cancellation during startup should abort instead of trying fallbacks.
            if check_cancel().is_err() {
                stop_slot_child();
                return Err("OCR 识别已取消".to_string());
            }
            if health() {
                ready = true;
                break;
            }
            // Fail fast when the server exits early (bad backend/driver) so the
            // next fallback plan starts right away.
            let early = {
                let mut guard = server_slot().lock().unwrap_or_else(|e| e.into_inner());
                let status = guard.as_mut().and_then(|c| c.try_wait().ok().flatten());
                if status.is_some() {
                    *guard = None;
                }
                status
            };
            if let Some(st) = early {
                last_err = Some(format!("OCR 引擎进程提前退出（{st}）"));
                exited_early = true;
                crate::log::log(&format!(
                    "[vlm] plan {} exited early: {st}; trying next fallback",
                    plan.label
                ));
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if ready {
            return Ok(());
        }
        // Timeout: kill the process and try the next fallback plan.
        stop_slot_child();
        crate::log::log(&format!(
            "[vlm] plan {} failed to become ready; trying next fallback",
            plan.label
        ));
        if !exited_early {
            last_err = Some("OCR 引擎启动超时（模型可能与该运行时版本不匹配）".to_string());
        }
    }
    Err(last_err.unwrap_or_else(|| "OCR 引擎启动失败".to_string()))
}

/// 去掉近白边并按 2 倍放大（小图/公式截图专用），降低小字号与抗锯齿导致的 VLM 误识别。
fn preprocess_for_vlm(mut img: image::DynamicImage) -> image::DynamicImage {
    let rgb = img.to_rgb8();
    let (w, h) = rgb.dimensions();
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    for y in 0..h {
        for x in 0..w {
            let p = rgb.get_pixel(x, y);
            if p[0] < 242 || p[1] < 242 || p[2] < 242 {
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }
            }
        }
    }
    if min_x >= max_x || min_y >= max_y {
        return img;
    }
    let pad = 12u32;
    let left = min_x.saturating_sub(pad);
    let top = min_y.saturating_sub(pad);
    let right = (max_x + pad + 1).min(w);
    let bottom = (max_y + pad + 1).min(h);
    let cropped = img.crop(left, top, right - left, bottom - top);
    if cropped.width() >= 1400 {
        return cropped;
    }
    let (nw, nh) = (cropped.width() * 2, cropped.height() * 2);
    cropped.resize_exact(nw, nh, image::imageops::FilterType::Lanczos3)
}

/// 将文件路径或 data URL 统一转成可直接投递的 data URL（PNG，带去白边 + 放大预处理）。
fn to_data_url(source: &str) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = if let Some((_head, b64)) = source.split_once(',') {
        if source.starts_with("data:") {
            base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("图片 Base64 解码失败: {e}"))?
        } else {
            std::fs::read(source).map_err(|e| format!("打开图片失败: {e}"))?
        }
    } else {
        std::fs::read(source).map_err(|e| format!("打开图片失败: {e}"))?
    };
    let img = image::load_from_memory(&bytes).map_err(|e| format!("图片解码失败: {e}"))?;
    let img = preprocess_for_vlm(img);
    let mut buf = Vec::new();
    img.write_to(
        &mut std::io::Cursor::new(&mut buf),
        image::ImageFormat::Png,
    )
    .map_err(|e| format!("图片转码失败: {e}"))?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    Ok(format!("data:image/png;base64,{b64}"))
}

/// 把模型常见的 \[...\] / \(...\) 定界符规范成应用约定的 $$...$$ / $...$，
/// 并把拆成三行的公式块合并成单个 Markdown 数学块。
fn normalize_math_delimiters(text: &str) -> String {
    let flat = text
        .replace("\\[", "$$")
        .replace("\\]", "$$")
        .replace("\\(", "$")
        .replace("\\)", "$");
    let lines: Vec<&str> = flat.lines().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < lines.len() {
        if lines[i].trim() == "$$" {
            let mut buf: Vec<String> = Vec::new();
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim() != "$$" {
                buf.push(lines[j].trim().to_string());
                j += 1;
            }
            if j < lines.len() {
                out.push(format!("$${}$$", buf.join(" ")));
                i = j + 1;
                continue;
            }
        }
        out.push(lines[i].to_string());
        i += 1;
    }
    out.join("\n")
}

/// 修复 Q4 模型把数学分组写成 \{...\} 的常见错误（只作用于含 \frac/\sqrt 的公式行）。
fn repair_common_math_artifacts(text: &str) -> String {
    text.lines()
        .map(|line| {
            if (line.contains("\\frac") || line.contains("\\sqrt"))
                && (line.contains("\\{") || line.contains("\\}"))
            {
                line.replace("\\{", "{").replace("\\}", "}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 公式可疑检测：定界符不合规、花括号不平衡、错误的转义花括号。
fn looks_like_broken_math(text: &str) -> bool {
    if text.contains("\\[") || text.contains("\\]") || text.contains("\\(") || text.contains("\\)") {
        return true;
    }
    for line in text.lines() {
        let math_line = line.contains("\\frac")
            || line.contains("\\sqrt")
            || line.contains("\\sum")
            || line.contains("$$")
            || (line.contains('$') && !line.trim_start().starts_with("公式源码"));
        if line.contains("\\{") || line.contains("\\}") {
            if math_line {
                return true;
            }
            continue;
        }
        let mut depth = 0i32;
        for ch in line.chars() {
            if ch == '{' {
                depth += 1;
            } else if ch == '}' {
                depth -= 1;
                if depth < 0 {
                    return true;
                }
            }
        }
        if depth != 0 && math_line {
            return true;
        }
    }
    false
}

fn prompt_for(mode: &str) -> &'static str {
    match mode {
        "math" => "请把图片中的文字逐行转录为 Markdown。数学公式必须用行内 $...$ 或独立 $$...$$ 包裹，严禁输出 \\[ \\] 或 \\( \\) 定界符。分式必须写成 \\frac{分子}{分母}，根号写成 \\sqrt{...括号内容...}，所有花括号成对闭合，不要在分组花括号前加反斜杠。保留原有标题、段落、列表与表格。只输出结果，不要解释，不要代码围栏。",
        "table" => "请把图片中的表格转换成 Markdown 表格，保留全部行列与文字。只输出表格本身，不要任何解释或代码围栏。",
        // 有样式才表达样式：原图有标题/列表/加粗才输出对应 Markdown 标记，
        // 纯文字段落保持纯文本（实测纯段落图不会误加 #）。表格吐 <fcel> 内部标记时
        // 由下方二次 table 识别兜底。
        "markdown" | "faithful" => "请识别图片中的全部文字，保留原有的标题、段落、项目符号列表、编号列表、加粗等排版格式，用 Markdown 表达这些样式（标题用 #，加粗用 **，列表用 - 或 1.）。纯文字段落不加任何标记。表格用 Markdown 表格语法。数学公式用 LaTeX：行内公式用 $...$，独立公式用 $$...$$，不要输出公式解释。只输出结果，不要解释，不要代码围栏。",
        _ => "请识别图片中的全部文字，保留原有的标题、段落、项目符号列表、编号列表、加粗等排版格式，用 Markdown 表达这些样式（标题用 #，加粗用 **，列表用 - 或 1.）。纯文字段落不加任何标记。表格用 Markdown 表格语法。数学公式用 LaTeX：行内公式用 $...$，独立公式用 $$...$$，不要输出公式解释。只输出结果，不要解释，不要代码围栏。",
    }
}

/// 忠实模式遇到表格图时，模型会退化成描述性文字或吐出内部布局标记。
/// 检测到这些特征后改用 table 提示词重识别，保证结果仍是可导出的 Markdown 表格。
fn looks_like_table_description(text: &str) -> bool {
    text.contains("表格列标题")
        || text.contains("表格行数据")
        || text.starts_with("图像中的文字内容如下")
        || text.contains("<fcel>")
        || text.contains("<nl>")
}

/// 向本地 llama-server 发一次 chat/completions（非流式），返回 content 文本。
fn chat(data_url: &str, prompt: &str) -> Result<String, String> {
    let _activity = EngineActivity::enter();
    let payload = serde_json::json!({
        "model": "xiaomi-ocr",
        "messages": [{
            "role": "user",
            "content": [
                { "type": "text", "text": prompt },
                { "type": "image_url", "image_url": { "url": data_url } }
            ]
        }],
        "temperature": 0,
        "top_p": 0.8,
        "max_tokens": 1024,
        "stream": false
    });
    let body = serde_json::to_string(&payload).map_err(|e| format!("请求序列化失败: {e}"))?;
    let addr = (HOST, PORT)
        .to_socket_addrs()
        .map_err(|e| format!("地址解析失败: {e}"))?
        .next()
        .ok_or_else(|| "地址解析失败".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, REQ_TIMEOUT)
        .map_err(|e| format!("连接 OCR 引擎失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(REQ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQ_TIMEOUT));

    let req = format!(
        "POST /v1/chat/completions HTTP/1.1\r\nHost: {HOST}:{PORT}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求失败: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取响应失败: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let json_str = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .ok_or_else(|| "OCR 引擎响应格式错误".to_string())?;
    let value: serde_json::Value =
        serde_json::from_str(json_str).map_err(|e| format!("解析 OCR 响应失败: {e}"))?;
    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| {
            crate::log::log(&format!("[vlm] resp no content json_len={}", json_str.len()));
            "OCR 引擎未返回识别内容".to_string()
        })?;
    // 去掉模型常见的包裹标记（```markdown ... ``` / <md> ... </md>）。
    // 按行过滤比只处理首尾更稳：模型偶尔会在围栏前后多带空行或写成 ~~~。
    const FENCES: [&str; 4] = ["```", "```markdown", "```md", "~~~"];
    let joined = content
        .lines()
        .filter(|line| !FENCES.iter().any(|f| line.trim() == *f))
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = joined.trim();
    if out.starts_with("<md>") && out.ends_with("</md>") {
        out = out[4..out.len() - 5].trim();
    }
    Ok(out.to_string())
}

/// 关闭 server 进程（应用退出时调用）。
pub fn shutdown() {
    stop_slot_child();
}

/// server 是否已在运行（设置面板显示状态）。
#[tauri::command]
pub fn ocr_vlm_status() -> bool {
    health()
}

/// OCR 组件是否「已就位」：运行时 + 选定的一套模型都在，才算装齐。
/// `ocr_vlm_status` 只回答「进程在不在跑」，模型缺失时它也是 false，
/// 设置页要区分「未加载」和「未安装」，必须看文件。
#[tauri::command]
pub fn ocr_vlm_files_ready(app: tauri::AppHandle) -> bool {
    let Ok(root) = locate_vlm_runtime(&app) else {
        return false;
    };
    let (m, p, _) = resolve_models(&app, &root);
    m.is_file() && p.is_file()
}

/// Result of checking the official Xiaomi-OCR-0 upstream for a possible update.
/// The backend only reports hints; bundled files are never replaced automatically.
#[derive(serde::Serialize)]
pub struct OcrUpdateCheck {
    pub ok: bool,
    pub has_update: bool,
    pub current: String,
    pub latest: String,
    pub latest_date: String,
    pub url: String,
    pub hf_url: String,
    pub builtin_model: String,
    pub builtin_mmproj: String,
    pub builtin_model_sha256: String,
    pub builtin_mmproj_sha256: String,
    pub builtin_bytes: u64,
    pub message: String,
}

fn json_str_field(body: &str, key: &str) -> Option<String> {
    let pat = format!("\"{}\":\"", key);
    let start = body.find(&pat)? + pat.len();
    let rest = &body[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn curl_get(url: &str, timeout_secs: &str) -> Result<String, String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-sL",
        "--ssl-no-revoke",
        "--max-time",
        timeout_secs,
        "-H",
        "User-Agent: InfoCard-OCRLatestCheck",
        url,
    ])
    .stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd
        .output()
        .map_err(|e| format!("无法调用 curl：{e}"))?;
    if !out.status.success() {
        return Err(format!("请求失败（curl 退出码 {:?}）", out.status.code()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Parse the first commit entry returned by the GitHub commits API.
fn parse_github_commit(body: &str) -> Option<(String, String, String)> {
    let sha = json_str_field(body, "sha")?;
    if sha.is_empty() {
        return None;
    }
    let date = json_str_field(body, "date")
        .unwrap_or_default()
        .chars()
        .take(10)
        .collect::<String>();
    let message = json_str_field(body, "message").unwrap_or_default();
    Some((sha, date, message))
}

/// Parse the first release tag; GitHub returns `[]` when there is no release.
fn parse_github_release(body: &str) -> Option<String> {
    let trimmed = body.trim_start();
    if !trimmed.starts_with('[') || trimmed.starts_with("[]") {
        return None;
    }
    json_str_field(body, "tag_name").filter(|t| !t.is_empty())
}

/// Parse the HuggingFace model API fallback (`sha` + `lastModified`).
fn parse_hf_model(body: &str) -> Option<(String, String)> {
    let sha = json_str_field(body, "sha")?;
    if sha.is_empty() {
        return None;
    }
    let date = json_str_field(body, "lastModified")
        .unwrap_or_default()
        .chars()
        .take(10)
        .collect::<String>();
    Some((sha, date))
}

fn ocr_update_failure(message: String) -> OcrUpdateCheck {
    OcrUpdateCheck {
        ok: false,
        has_update: false,
        current: format!(
            "{}（基线 {}）",
            OCR_BASELINE_LABEL, OCR_BASELINE_DATE
        ),
        latest: String::new(),
        latest_date: String::new(),
        url: OCR_PROJECT_URL.to_string(),
        hf_url: OCR_HF_URL.to_string(),
        builtin_model: BUNDLED_MODEL.to_string(),
        builtin_mmproj: BUNDLED_MMPROJ.to_string(),
        builtin_model_sha256: BUNDLED_MODEL_SHA256.to_string(),
        builtin_mmproj_sha256: BUNDLED_MMPROJ_SHA256.to_string(),
        builtin_bytes: BUNDLED_MODEL_BYTES + BUNDLED_MMPROJ_BYTES,
        message,
    }
}

fn ocr_update_result(
    ok: bool,
    has_update: bool,
    latest: String,
    latest_date: String,
    message: String,
) -> OcrUpdateCheck {
    OcrUpdateCheck {
        ok,
        has_update,
        current: format!(
            "{}（基线 {}）",
            OCR_BASELINE_LABEL, OCR_BASELINE_DATE
        ),
        latest,
        latest_date,
        url: OCR_PROJECT_URL.to_string(),
        hf_url: OCR_HF_URL.to_string(),
        builtin_model: BUNDLED_MODEL.to_string(),
        builtin_mmproj: BUNDLED_MMPROJ.to_string(),
        builtin_model_sha256: BUNDLED_MODEL_SHA256.to_string(),
        builtin_mmproj_sha256: BUNDLED_MMPROJ_SHA256.to_string(),
        builtin_bytes: BUNDLED_MODEL_BYTES + BUNDLED_MMPROJ_BYTES,
        message,
    }
}

fn check_ocr_update_blocking() -> OcrUpdateCheck {
    let github_err = match curl_get(OCR_COMMITS_API, "15") {
        Ok(body) => match parse_github_commit(&body) {
            Some((sha, date, message)) => {
                let release = curl_get(OCR_RELEASES_API, "10")
                    .ok()
                    .and_then(|b| parse_github_release(&b));
                let short = sha.chars().take(8).collect::<String>();
                if let Some(tag) = release {
                    return ocr_update_result(
                        true,
                        true,
                        tag.clone(),
                        date,
                        format!(
                            "检测到上游发布了新 Release {tag}，建议前往项目主页确认模型权重与推理配套是否更新；内置模型不会自动替换，如需更换请同时准备主模型与配套 mmproj。"
                        ),
                    );
                }
                if sha != OCR_BASELINE_COMMIT {
                    let msg_snippet = if message.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", message.chars().take(60).collect::<String>())
                    };
                    return ocr_update_result(
                        true,
                        true,
                        short.clone(),
                        date.clone(),
                        format!(
                            "上游仓库有新提交 {short}（{}）{msg_snippet}，可能是代码、文档或模型更新。请前往项目主页确认权重是否变化；内置模型不会自动替换。",
                            if date.is_empty() { "日期未知" } else { &date }
                        ),
                    );
                }
                return ocr_update_result(
                    true,
                    false,
                    format!(
                        "{short}（{}）",
                        if date.is_empty() {
                            OCR_BASELINE_DATE
                        } else {
                            &date
                        }
                    ),
                    date,
                    format!(
                        "当前内置 OCR 模型与上游公开最新提交基线一致（{OCR_BASELINE_DATE}，无新 Release），暂未发现新版本迹象。项目主页：{OCR_PROJECT_URL}；若上游后续发布新权重，本检测会提示「可能有更新」，需手动在官网下载并成对更换主模型与 mmproj。"
                    ),
                );
            }
            None => Some(
                json_str_field(&body, "message")
                    .unwrap_or_else(|| "GitHub 接口返回内容无法解析（可能是频率限制或网络受限）".to_string()),
            ),
        },
        Err(e) => Some(e),
    };

    // GitHub unreachable: try the official HuggingFace API as a fallback hint.
    match curl_get(OCR_HF_API, "15").ok().and_then(|b| parse_hf_model(&b)) {
        Some((sha, date)) => {
            let short = sha.chars().take(8).collect::<String>();
            let has_update = !date.is_empty() && date.as_str() > OCR_BASELINE_DATE;
            let reason = github_err.unwrap_or_else(|| "网络不可用".to_string());
            let message = if has_update {
                format!(
                    "GitHub 直连失败（{reason}），已从 HuggingFace 读取到模型仓库最近更新 {date}（{short}），晚于内置基线 {OCR_BASELINE_DATE}，可能有更新。请前往项目主页确认权重；内置模型不会自动替换。"
                )
            } else {
                format!(
                    "GitHub 直连失败（{reason}），已从 HuggingFace 读取到模型仓库最近更新 {}，未晚于内置基线 {OCR_BASELINE_DATE}，暂未发现新版本迹象。GitHub 访问可能需要自备代理或加速环境；也可手动打开项目主页查看。",
                    if date.is_empty() { "未知" } else { &date }
                )
            };
            return ocr_update_result(true, has_update, short, date, message);
        }
        None => {
            let reason = github_err.unwrap_or_else(|| "网络不可用".to_string());
            return ocr_update_failure(format!(
                "无法连接 GitHub 检查更新（{reason}）。GitHub / HuggingFace 在部分网络环境下可能需要自备代理或加速工具；也可以点击「项目主页」手动查看最新版本。"
            ));
        }
    }
}

/// Check the official Xiaomi-OCR-0 repository for a possible newer commit / release.
/// Only reports a hint; the bundled model is never replaced automatically.
#[tauri::command]
pub async fn ocr_model_check_update() -> OcrUpdateCheck {
    match tauri::async_runtime::spawn_blocking(check_ocr_update_blocking).await {
        Ok(res) => res,
        Err(e) => ocr_update_failure(format!("检查更新任务异常：{e}")),
    }
}

/// 设置页「模型」分区用的完整状态。
#[derive(serde::Serialize)]
pub struct OcrModelInfo {
    /// 运行时是否完整（bin/llama-server.exe）
    pub runtime_ready: bool,
    /// 模型文件是否就位
    pub files_ready: bool,
    /// 引擎进程是否在跑（= 已载入内存）
    pub running: bool,
    /// true = 用随包内置模型；false = 用户自定义
    pub builtin: bool,
    /// 当前生效的主模型（文件名，自定义时为绝对路径的文件名）
    pub model: String,
    /// 主模型绝对路径（自定义时前端需要回显）
    pub model_path: String,
    /// 视觉投影文件名
    pub mmproj: String,
    pub mmproj_path: String,
    /// 主模型大小（MB）
    pub model_mb: u64,
    /// 自定义模型启动失败后已回退内置
    pub fallback: bool,
}

#[tauri::command]
pub fn ocr_vlm_info(app: tauri::AppHandle) -> OcrModelInfo {
    let root = locate_vlm_runtime(&app).ok();
    let runtime_ready = root.is_some();
    let (m, p, builtin) = match &root {
        Some(r) => resolve_models(&app, r),
        None => (PathBuf::new(), PathBuf::new(), true),
    };
    let name_of = |x: &PathBuf| {
        x.file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    OcrModelInfo {
        runtime_ready,
        files_ready: m.is_file() && p.is_file(),
        running: health(),
        builtin,
        model: name_of(&m),
        model_path: if builtin { String::new() } else { m.to_string_lossy().into_owned() },
        mmproj: name_of(&p),
        mmproj_path: if builtin { String::new() } else { p.to_string_lossy().into_owned() },
        model_mb: std::fs::metadata(&m).map(|x| x.len() / (1024 * 1024)).unwrap_or(0),
        fallback: CUSTOM_FALLBACK.load(Ordering::SeqCst),
    }
}

/// 指定自定义 OCR 模型（主权重 + 视觉投影，必须两个都给）。
#[tauri::command]
pub fn ocr_vlm_set_model(model: String, mmproj: String) -> Result<(), String> {
    let m = model.trim().to_string();
    let p = mmproj.trim().to_string();
    if m.is_empty() || p.is_empty() {
        return Err("需要同时选择主模型与视觉投影（mmproj）两个文件".to_string());
    }
    for (path, label) in [(&m, "主模型"), (&p, "视觉投影")] {
        let pb = PathBuf::from(path);
        if !pb.is_file() {
            return Err(format!("{label}文件不存在：{path}"));
        }
        let ext = pb
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if ext != "gguf" {
            return Err(format!("{label}必须是 .gguf 文件"));
        }
    }
    let mut s = crate::settings::load();
    s.ocr_vlm_model = m;
    s.ocr_vlm_mmproj = p;
    crate::settings::save(&s)?;
    CUSTOM_FALLBACK.store(false, Ordering::SeqCst);
    let _ = shutdown_server();
    Ok(())
}

/// 恢复内置 OCR 模型。
#[tauri::command]
pub fn ocr_vlm_clear_model() -> Result<(), String> {
    let mut s = crate::settings::load();
    s.ocr_vlm_model.clear();
    s.ocr_vlm_mmproj.clear();
    crate::settings::save(&s)?;
    CUSTOM_FALLBACK.store(false, Ordering::SeqCst);
    let _ = shutdown_server();
    Ok(())
}

/// 卸载 OCR 引擎（释放内存），设置页手动触发。
#[tauri::command]
pub fn ocr_vlm_unload() -> Result<(), String> {
    shutdown_server()
}

fn shutdown_server() -> Result<(), String> {
    stop_slot_child();
    // 已卸载：清掉活动时间，避免看门狗反复触发空卸载
    if let Ok(mut g) = LAST_ACTIVE.lock() {
        *g = None;
    }
    Ok(())
}

/// 把文本写入系统剪贴板（结果窗口「复制」用，避开前端 clipboard 插件依赖）。
#[tauri::command]
pub fn ocr_copy_text(text: String) -> Result<(), String> {
    crate::clipboard::write_text_to_clipboard(&text);
    Ok(())
}

/// 按格式写入剪贴板：同时提供纯文本与 HTML 富文本。
/// plain 为纯文本（表格用制表符分隔），html 为带 <table>/<strong> 等的片段。
#[tauri::command]
pub fn ocr_copy_rich(plain: String, html: String) -> Result<(), String> {
    if html.is_empty() {
        crate::clipboard::write_text_to_clipboard(&plain);
    } else if !crate::clipboard::write_rich_to_clipboard(&plain, &html) {
        return Err("写入剪贴板失败".to_string());
    }
    Ok(())
}

/// 取消当前 VLM 识别。
#[tauri::command]
pub fn ocr_vlm_cancel() -> Result<(), String> {
    request_cancel();
    Ok(())
}

/// 用大模型识别图片（文件路径或 data URL），返回结构化结果（text 为 Markdown）。
/// mode: text（默认）/ table / markdown，决定提示词与排版策略。
#[tauri::command]
pub async fn ocr_vlm_recognize(
    app: tauri::AppHandle,
    source: String,
    mode: Option<String>,
    request_id: Option<String>,
) -> Result<OcrDoc, String> {
    let _guard = Guard::acquire().ok_or_else(|| "OCR 识别进行中，请稍候再试".to_string())?;
    let mode = mode.unwrap_or_else(|| "text".to_string());
    let started = Instant::now();
    emit(&app, "start", "准备识别", 2, 0, request_id.as_deref());

    let app2 = app.clone();
    let mode_for_task = mode.clone();
    let req_for_task = request_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let req_ref = req_for_task.as_deref();
        check_cancel()?;
        let data_url = to_data_url(&source)?;
        emit(
            &app2,
            "loading",
            "加载 OCR 引擎",
            8,
            started.elapsed().as_millis() as u64,
            req_ref,
        );
        check_cancel()?;
        ensure_server(&app2)?;
        emit(
            &app2,
            "generating",
            "正在识别并排版",
            20,
            started.elapsed().as_millis() as u64,
            req_ref,
        );
        check_cancel()?;
        // 端口监听 != 模型加载完成：llama-server 在 warmup 阶段会返回 503 Loading model。
        // 原来只等 500ms 重试一次，导致启动后首次点击 OCR 必定失败；改为带退避轮询。
        let prompt = prompt_for(&mode_for_task);
        let mut text = String::new();
        let mut last_err = "OCR 引擎返回空结果".to_string();
        for _attempt in 0..15 {
            match chat(&data_url, prompt) {
                Ok(t) if !t.is_empty() => {
                    text = t;
                    break;
                }
                Ok(_) => last_err = "OCR 引擎返回空结果".to_string(),
                Err(e) => last_err = e,
            }
            check_cancel()?;
            std::thread::sleep(Duration::from_millis(800));
        }
        if text.is_empty() {
            return Err(last_err);
        }
        // 第一轮结果统一规范化公式定界符与常见分组错误。
        text = repair_common_math_artifacts(&normalize_math_delimiters(&text));
        check_cancel()?;
        // 表格图兜底：用专门验证过的 table 提示词重识别，避免把表格写成描述文字。
        if looks_like_table_description(&text) {
            for _ in 0..5 {
                match chat(&data_url, prompt_for("table")) {
                    Ok(t) if !t.is_empty() => {
                        text = repair_common_math_artifacts(&normalize_math_delimiters(&t));
                        break;
                    }
                    _ => {}
                }
                check_cancel()?;
                std::thread::sleep(Duration::from_millis(600));
            }
        }
        // 公式兜底：定界符/花括号可疑时用数学专用提示词重识别，取第一份结构有效的结果。
        if looks_like_broken_math(&text) {
            for _ in 0..3 {
                match chat(&data_url, prompt_for("math")) {
                    Ok(t) if !t.is_empty() => {
                        let candidate = repair_common_math_artifacts(&normalize_math_delimiters(&t));
                        text = candidate.clone();
                        if !looks_like_broken_math(&candidate) {
                            break;
                        }
                    }
                    _ => {}
                }
                check_cancel()?;
                std::thread::sleep(Duration::from_millis(500));
            }
        }
        // Markdown 表格每行可能有前导空格，统一收掉，不影响纯文本段落的原有缩进。
        if text.contains('|') {
            text = text
                .lines()
                .map(|l| l.trim())
                .collect::<Vec<_>>()
                .join("\n");
        }
        // 按需求：识别文本同步写入系统剪贴板（由 watcher 入库），格式即排版后的 Markdown。
        if !text.is_empty() {
            crate::clipboard::write_text_to_clipboard(&text);
        }
        emit(
            &app2,
            "done",
            "识别完成",
            100,
            started.elapsed().as_millis() as u64,
            req_ref,
        );
        Ok::<OcrDoc, String>(OcrDoc {
            text,
            lang: "vlm".to_string(),
            lines: Vec::new(),
        })
    })
    .await
    .map_err(|e| format!("OCR 任务异常: {e}"))?;

    match &result {
        Ok(_) => {}
        Err(e) => {
            emit(
                &app,
                "fail",
                e,
                0,
                started.elapsed().as_millis() as u64,
                request_id.as_deref(),
            );
            crate::log::log(&format!("[vlm] fail mode={mode} err={e}"));
        }
    }
    result
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn parses_github_commit_payload() {
        let body = r#"[{"sha":"e6443f2ac6eada4b8ebb505d8c13d180037f6b83","commit":{"author":{"date":"2026-12-22T09:46:22Z"},"message":"Send images before text"}}]"#;
        let (sha, date, msg) = parse_github_commit(body).unwrap();
        assert_eq!(sha, OCR_BASELINE_COMMIT);
        assert_eq!(date, "2026-12-22");
        assert_eq!(msg, "Send images before text");
        assert!(parse_github_commit(r#"{"message":"rate limit"}"#).is_none());
    }

    #[test]
    fn parses_release_payload_optional() {
        assert!(parse_github_release("[]").is_none());
        let body = r#"[{"tag_name":"v0.2.0","html_url":"https://example.com"}]"#;
        assert_eq!(parse_github_release(body).as_deref(), Some("v0.2.0"));
    }

    #[test]
    fn parses_huggingface_fallback_payload() {
        let body = r#"{"id":"xiaomi-research/Xiaomi-OCR-0","sha":"abc123def","lastModified":"2026-12-22T09:46:22.000Z"}"#;
        let (sha, date) = parse_hf_model(body).unwrap();
        assert_eq!(sha, "abc123def");
        assert_eq!(date, "2026-12-22");
        assert!(parse_hf_model(r#"{"error":"not found"}"#).is_none());
    }
}
