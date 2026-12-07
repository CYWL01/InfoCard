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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

use crate::ocr_common::OcrDoc;

const HOST: &str = "127.0.0.1";
const PORT: u16 = 18765;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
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

/// 内置模型文件名（随包分发）
const BUNDLED_MODEL: &str = "Xiaomi-OCR-0.Q4_K_M.gguf";
const BUNDLED_MMPROJ: &str = "Xiaomi-OCR-0.mmproj-bf16.gguf";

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
    Err("OCR 推理运行时缺失，请重新运行安装包安装完整版".to_string())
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
    if health() {
        return Ok(());
    }
    let root = locate_vlm_runtime(app)?;
    let bin = root.join("bin").join("llama-server.exe");
    let (model, mmproj, builtin) = resolve_models(app, &root);
    if !model.is_file() || !mmproj.is_file() {
        return Err("OCR 模型文件缺失：请在「设置 → 模型」里更换模型或重新安装".to_string());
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

fn spawn_and_wait(
    _app: &tauri::AppHandle,
    root: &PathBuf,
    bin: &PathBuf,
    model: &PathBuf,
    mmproj: &PathBuf,
) -> Result<(), String> {
    let mut slot = server_slot()
        .lock()
        .map_err(|e| format!("OCR 引擎状态异常: {e}"))?;
    // 端口不通但可能残留僵死进程：先清理
    if let Some(child) = slot.as_mut() {
        let _ = child.kill();
        let _ = child.wait();
    }
    *slot = None;

    let mut cmd = Command::new(bin);
    cmd.arg("-m")
        .arg(model)
        .arg("--mmproj")
        .arg(mmproj)
        .arg("-t")
        .arg("8")
        .arg("-c")
        .arg("4096");
    // 有独显就走 Vulkan 加速（视觉塔一起上卡）；纯 CPU 时保持原来的 mmproj 不上卡
    let force_cpu = crate::settings::load().engine_force_cpu;
    let accel = crate::engine::launch_args(bin, force_cpu);
    let on_gpu = accel.iter().any(|a| a == "99");
    if !on_gpu {
        cmd.arg("--no-mmproj-offload");
    }
    for a in &accel {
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

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 OCR 引擎失败: {e}"))?;
    *slot = Some(child);

    let started = Instant::now();
    while started.elapsed() < STARTUP_TIMEOUT {
        // 启动等待期间用户可能已经取消，别把取消当成启动失败
        if check_cancel().is_err() {
            return Err("OCR 识别已取消".to_string());
        }
        if health() {
            crate::log::log(&format!(
                "[vlm] server ready in {}ms",
                started.elapsed().as_millis()
            ));
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    // 超时：杀掉这次起的进程，交给上层决定回退还是报错
    if let Some(child) = slot.as_mut() {
        let _ = child.kill();
        let _ = child.wait();
    }
    *slot = None;
    Err("OCR 引擎启动超时（模型可能与该运行时版本不匹配）".to_string())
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
            crate::log::log(&format!("[vlm] resp no content, json head: {}", &json_str[..json_str.len().min(600)]));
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
    if let Ok(mut slot) = server_slot().lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        *slot = None;
    }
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
    if let Ok(mut slot) = server_slot().lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        *slot = None;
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
    crate::log::log("[vlm] cancel requested");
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
        for attempt in 0..15 {
            match chat(&data_url, prompt) {
                Ok(t) if !t.is_empty() => {
                    text = t;
                    break;
                }
                Ok(_) => last_err = "OCR 引擎返回空结果".to_string(),
                Err(e) => last_err = e,
            }
            check_cancel()?;
            if attempt == 0 {
                crate::log::log(&format!("[vlm] wait for model ready: {last_err}"));
            }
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
            crate::log::log("[vlm] table-like result, retry with table prompt");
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
            crate::log::log("[vlm] math-like result looks broken, retry with math prompt");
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
            if looks_like_broken_math(&text) {
                crate::log::log("[vlm] math result still suspicious after retries; keep normalized text and allow manual edit");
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
        Ok(doc) => crate::log::log(&format!(
            "[vlm] done mode={} chars={} total={}ms",
            mode,
            doc.text.chars().count(),
            started.elapsed().as_millis()
        )),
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
