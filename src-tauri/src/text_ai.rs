//! 文本结构整理：以一个本地小模型（GGUF）为 sidecar，把用户粘贴的任意文本
//! 整理成结构化 JSON（字段 / 列表 / 摘要），排版交给前端渲染。
//!
//! 设计要点：
//! - 与 OCR 引擎完全隔离：独立端口、独立模型、独立进程，互不影响。
//! - 模型不随包分发，由用户选择一个本地 .gguf（路径记在设置 `text_ai_model`）。
//! - 运行时复用 OCR 组件里的 `llama-server.exe`，不额外分发二进制。
//! - 无状态：不读历史、不写库，只对本次输入的文本负责。

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use tauri::Manager;

const HOST: &str = "127.0.0.1";
const PORT: u16 = 18766;
const REQ_TIMEOUT: Duration = Duration::from_secs(180);

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static SERVER: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static IN_FLIGHT: AtomicBool = AtomicBool::new(false);

fn server_slot() -> &'static Mutex<Option<Child>> {
    SERVER.get_or_init(|| Mutex::new(None))
}

#[derive(serde::Serialize)]
pub struct TextAiStatus {
    pub installed: bool,
    pub running: bool,
    pub model: String,
    pub model_mb: u64,
    /// true = 用的是随包内置模型（用户没指定自定义模型）
    pub builtin: bool,
}

/// 随包内置的模型：`<安装目录>/textai/models/*.gguf`
fn bundled_model(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        roots.push(dir.join("textai").join("models"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(p) = exe.parent() {
            roots.push(p.join("textai").join("models"));
            roots.push(p.join("resources").join("textai").join("models"));
        }
    }
    for r in roots {
        let Ok(rd) = std::fs::read_dir(&r) else { continue };
        let mut best: Option<(u64, PathBuf)> = None;
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().map(|x| x.eq_ignore_ascii_case("gguf")).unwrap_or(false) {
                let sz = e.metadata().map(|m| m.len()).unwrap_or(0);
                if best.as_ref().map(|(s, _)| sz > *s).unwrap_or(true) {
                    best = Some((sz, p));
                }
            }
        }
        if let Some((_, p)) = best {
            return Some(p);
        }
    }
    None
}

/// 模型选择顺序：设置里手动指定的优先，其次随包内置。
fn model_path(app: &tauri::AppHandle, settings: &crate::settings::Settings) -> Option<PathBuf> {
    let p = settings.text_ai_model.trim();
    if !p.is_empty() {
        let path = PathBuf::from(p);
        if path.is_file() {
            return Some(path);
        }
    }
    bundled_model(app)
}

/// 找 llama-server.exe：优先 OCR 组件的 bin，其次 exe 同级。
fn server_bin(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        cands.push(dir.join("vlm"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            cands.push(parent.join("vlm"));
            cands.push(parent.join("resources").join("vlm"));
        }
    }
    cands.push(PathBuf::from(r"C:\InfoCard\vlm"));
    for c in cands {
        let b = c.join("bin").join("llama-server.exe");
        if b.is_file() {
            return Ok(b);
        }
    }
    Err("未找到本地推理运行时（llama-server），请安装完整版 InfoCard".to_string())
}

/// 就绪探活：TCP 通了不代表模型加载完，必须问 /health 拿到 status=ok。
fn health() -> bool {
    let addr = match (HOST, PORT).to_socket_addrs() {
        Ok(mut it) => match it.next() {
            Some(a) => a,
            None => return false,
        },
        Err(_) => return false,
    };
    let mut s = match TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(900)));
    if s.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = Vec::new();
    if s.read_to_end(&mut buf).is_err() {
        return false;
    }
    String::from_utf8_lossy(&buf).contains("\"status\":\"ok\"")
}

fn ensure_server(app: &tauri::AppHandle, model: &Path) -> Result<(), String> {
    if health() {
        return Ok(());
    }
    let bin = server_bin(app)?;
    let mut slot = server_slot()
        .lock()
        .map_err(|e| format!("文本引擎状态异常: {e}"))?;
    if let Some(child) = slot.as_mut() {
        let _ = child.kill();
        let _ = child.wait();
    }
    *slot = None;

    let mut cmd = Command::new(&bin);
    cmd.arg("-m")
        .arg(model)
        .arg("-t")
        .arg("6")
        .arg("-c")
        .arg("4096")
        .arg("--port")
        .arg(PORT.to_string())
        .arg("--host")
        .arg(HOST)
        .current_dir(bin.parent().unwrap_or(Path::new(".")))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd
        .spawn()
        .map_err(|e| format!("启动文本引擎失败: {e}"))?;
    *slot = Some(child);

    // 轮询端口，最多 30 秒（小模型加载通常 1-3 秒，冷启动磁盘慢时更久）
    for _ in 0..120 {
        std::thread::sleep(Duration::from_millis(250));
        if health() {
            return Ok(());
        }
    }
    let _ = shut_server();
    Err("文本引擎启动超时，请检查模型文件是否完整".to_string())
}

fn shut_server() -> Result<(), String> {
    if let Ok(mut slot) = server_slot().lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        *slot = None;
    }
    Ok(())
}

/// 与 llama-server 的一次非流式对话（纯文本）。
fn chat(prompt: &str, max_tokens: u32) -> Result<String, String> {
    let payload = serde_json::json!({
        "model": "text-ai",
        "messages": [
            { "role": "system", "content": SYSTEM_PROMPT },
            { "role": "user", "content": prompt }
        ],
        "temperature": 0,
        "top_p": 0.9,
        "max_tokens": max_tokens,
        "stream": false,
        // MiniCPM5 默认带思维链，会先把 token 全花在思考上；结构化标注不需要推理。
        "chat_template_kwargs": { "enable_thinking": false },
        "response_format": { "type": "json_object" }
    });
    let body = serde_json::to_string(&payload).map_err(|e| format!("请求序列化失败: {e}"))?;
    let addr = (HOST, PORT)
        .to_socket_addrs()
        .map_err(|e| format!("地址解析失败: {e}"))?
        .next()
        .ok_or_else(|| "地址解析失败".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, REQ_TIMEOUT)
        .map_err(|e| format!("连接文本引擎失败: {e}"))?;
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
        .ok_or_else(|| "文本引擎响应格式错误".to_string())?;
    let value: serde_json::Value =
        serde_json::from_str(json_str).map_err(|e| format!("解析响应失败: {e}"))?;
    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .ok_or_else(|| "文本引擎未返回内容".to_string())?
        .to_string();
    Ok(content)
}

const SYSTEM_PROMPT: &str = r#"你是信息整理助手。用户会给你一段文字，你只做一件事：把它整理成结构化 JSON。

严格规则：
1. 所有字段值必须是原文中连续出现的片段，逐字复制。禁止改写、补全、纠错、加标签、加序号。
2. 原文没有明确标题时 title 用空字符串；没有明确标签时 label 用「信息1」「信息2」。
3. 判断类型：
   - record：描述同一个对象的多个字段（姓名、电话、地址等）
   - list：多条彼此独立的条目（一串号码、一串链接、一串待办）
   - prose：一整段叙述，没有明显字段或列表
   - mixed：既有字段又有散落信息
4. 明显无用的客套、寒暄、重复说明放进 junk 数组，其余不要丢。
5. 只输出 JSON 对象本身，不要解释、不要 Markdown 代码围栏。

输出格式：
{"kind":"record","title":"","fields":[{"label":"姓名","value":"张三"}],"junk":[]}
{"kind":"list","title":"","items":["条目一","条目二"],"junk":[]}
{"kind":"prose","title":"","summary":"一句话概括","points":["关键信息"],"junk":[]}

示例输入：张三 13800000000 陕西省榆林市榆阳区
示例输出：{"kind":"record","title":"","fields":[{"label":"信息1","value":"张三"},{"label":"信息2","value":"13800000000"},{"label":"信息3","value":"陕西省榆林市榆阳区"}],"junk":[]}

示例输入：13800000001 13800000002 13800000003
示例输出：{"kind":"list","title":"","items":["13800000001","13800000002","13800000003"],"junk":[]}"#;

/// 状态：是否已配置模型、引擎是否在跑。
#[tauri::command]
pub fn text_ai_status(app: tauri::AppHandle) -> TextAiStatus {
    let s = crate::settings::load();
    let model = model_path(&app, &s);
    TextAiStatus {
        installed: model.is_some(),
        running: health(),
        builtin: s.text_ai_model.trim().is_empty(),
        model: model
            .as_ref()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_default(),
        model_mb: model
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len() / (1024 * 1024))
            .unwrap_or(0),
    }
}

/// 把一段文本整理成结构化 JSON（字符串原样返回给前端解析与校验）。
#[tauri::command]
pub async fn text_ai_structurize(app: tauri::AppHandle, text: String) -> Result<String, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("没有内容可整理".to_string());
    }
    if trimmed.chars().count() > 6000 {
        return Err("内容太长，请分段整理（单次上限约 6000 字）".to_string());
    }
    let settings = crate::settings::load();
    let model = model_path(&app, &settings).ok_or_else(|| {
        "没有可用的智能整理模型：请重新安装完整版 InfoCard，或在「设置 → 资料区」里指定一个本地 GGUF 模型".to_string()
    })?;

    if IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return Err("上一次整理还没结束".to_string());
    }
    let result = (|| -> Result<String, String> {
        ensure_server(&app, &model)?;
        let prompt = format!("请整理下面这段文字：\n\n{trimmed}");
        chat(&prompt, 900)
    })();
    IN_FLIGHT.store(false, Ordering::SeqCst);
    match result {
        Ok(raw) => Ok(raw),
        Err(e) => {
            crate::log::log(&format!("[text-ai] structurize failed: {e}"));
            Err(e)
        }
    }
}

/// 指定（或清除）智能整理所用的本地模型文件。
#[tauri::command]
pub fn text_ai_set_model(path: Option<String>) -> Result<(), String> {
    let mut s = crate::settings::load();
    let p = path.unwrap_or_default().trim().to_string();
    if !p.is_empty() {
        let pb = PathBuf::from(&p);
        if !pb.is_file() {
            return Err("文件不存在".to_string());
        }
        let ext = pb
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if ext != "gguf" {
            return Err("请选择 .gguf 模型文件".to_string());
        }
    }
    s.text_ai_model = p;
    crate::settings::save(&s)?;
    let _ = shut_server();
    Ok(())
}

/// 卸载文本引擎（释放内存）。设置里可手动触发，应用退出时也会调用。
#[tauri::command]
pub fn text_ai_unload() -> Result<(), String> {
    shut_server()
}

pub fn shutdown() {
    let _ = shut_server();
}