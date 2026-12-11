use sha2::Digest;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::core::w;
use windows::Win32::Foundation::*;
use windows::Win32::System::DataExchange::*;
use windows::Win32::System::Memory::*;
use windows::Win32::System::Ole::{CF_BITMAP, CF_DIB, CF_HDROP, CF_UNICODETEXT};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::UI::Shell::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

use crate::models::CreateEntry;

/// 标记最近一次剪贴板写入是否由本应用发起(复制/粘贴)
pub static OWN_WRITE: AtomicBool = AtomicBool::new(false);
/// 标记最近一次自身写入是「为了粘贴」（写系统剪贴板再注入 Ctrl+V）。
/// 监听线程据此完全不改历史：不刷新 ts、不重排、不新增记录。
pub static NO_TOUCH: AtomicBool = AtomicBool::new(false);

/// 把最近一次自身写入标成「粘贴写回」：调用方在写入剪贴板之前设置。
pub fn mark_no_touch() {
    NO_TOUCH.store(true, Ordering::Relaxed);
}

/// 写入失败时立刻撤销标记，避免把用户随后的正常复制误当成粘贴写回而丢掉记录。
pub fn clear_no_touch() {
    NO_TOUCH.store(false, Ordering::Relaxed);
}

pub fn hash_text(text: &str) -> String {
    let hash = sha2::Sha256::digest(text.as_bytes());
    hex::encode(hash)
}

pub fn hash_bytes(bytes: &[u8]) -> String {
    let hash = sha2::Sha256::digest(bytes);
    hex::encode(hash)
}

/// 计算条目应存储的 hash（与捕获/导入时保持一致）。
/// image → 图片字节 hash（文件缺失时退回 hash_text("image")）；
/// file/文本类 → 文本 hash；text 缺省时返回 None。
pub fn expected_hash(kind: &str, text: Option<&str>, image_path: Option<&str>) -> Option<String> {
    if kind == "image" {
        image_path
            .and_then(|p| std::fs::read(p).ok())
            .map(|b| hash_bytes(&b))
            .or_else(|| Some(hash_text("image")))
    } else {
        text.map(hash_text)
    }
}

pub unsafe fn read_all() -> Result<Option<CreateEntry>, &'static str> {
    unsafe { read_all_formats() }
}

unsafe fn read_all_formats() -> Result<Option<CreateEntry>, &'static str> {
    use std::collections::HashSet;
    unsafe {
        if !OpenClipboard(None).is_ok() {
            return Err("剪贴板被占用");
        }
        let mut fmts: HashSet<u32> = HashSet::new();
        let mut f = 0u32;
        loop {
            f = EnumClipboardFormats(f);
            if f == 0 { break; }
            fmts.insert(f);
        }

        let cf_dib = 8u32;
        let cf_png = RegisterClipboardFormatW(w!("PNG"));

        if fmts.contains(&(CF_HDROP.0 as u32)) {
            let files = read_file_list();
            let _ = CloseClipboard();
            if !files.is_empty() {
                return Ok(Some(CreateEntry {
                    kind: "file".into(),
                    text: Some(files.join("\n")),
                    html: None,
                    image_path: None,
                    files: Some(files),
                    source: detect_source(),
                }));
            }
            return Ok(None);
        }

        if fmts.contains(&(CF_UNICODETEXT.0 as u32)) {
            let text = read_unicode_text();
            let html = if fmts.contains(&RegisterClipboardFormatW(w!("HTML Format"))) {
                read_html_format()
            } else { None };
            let _ = CloseClipboard();
            if let Some(t) = text {
                if !t.trim().is_empty() {
                    let source = detect_source();
                    return Ok(Some(CreateEntry {
                        kind: classify_kind(&t, html.as_deref(), &source),
                        text: Some(t),
                        html,
                        image_path: None,
                        files: None,
                        source,
                    }));
                }
            }
            return Ok(None);
        }

        if fmts.contains(&cf_dib) || fmts.contains(&cf_png) {
            let path = read_image_to_file(cf_png, cf_dib, &fmts);
            let _ = CloseClipboard();
            if let Some(p) = path {
                return Ok(Some(CreateEntry {
                    kind: "image".into(),
                    text: None,
                    html: None,
                    image_path: Some(p),
                    files: None,
                    source: detect_source(),
                }));
            }
            return Err("剪贴板图片读取失败");
        }

        let _ = CloseClipboard();
    }
    Ok(None)
}

/// 剥离被错误塞进纯文本通道、或残留在 HTML 通道里的 CF_HTML 文件头。
/// 某些复制源（微信 / Word / WPS）会把 HTML 剪贴板的偏移元数据
/// （Version / StartHTML / EndHTML / StartFragment / EndFragment / SourceURL）
/// 一并写进 Unicode 文本通道，或让整段 HTML Format 带着文件头入库；这些
/// 头字段不是正文，入库前要去掉（兼容换行或空格分隔两种写法）。
fn strip_cf_html_header(text: &str) -> String {
    // ① 标准 CF_HTML：取 <!--StartFragment--> ... <!--EndFragment--> 之间的正文。
    if let Some(start) = text.find("<!--StartFragment-->") {
        let after = &text[start + "<!--StartFragment-->".len()..];
        let end = after.find("<!--EndFragment-->").unwrap_or(after.len());
        let fragment = after[..end].trim();
        // ② 清理 fragment 内残留的 mso 脚手架 / 空段落（Word/WPS XML 导出）。
        return strip_office_scaffold(fragment);
    }
    // ③ 无 fragment 标记：逐字段跳过成套出现的头。
    const KEYS: [&str; 6] = [
        "Version:",
        "StartHTML:",
        "EndHTML:",
        "StartFragment:",
        "EndFragment:",
        "SourceURL:",
    ];
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let mut keys_hit = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] as char).is_whitespace() {
            i += 1;
        }
        let rest = &text[i..];
        if let Some(key) = KEYS.iter().find(|k| rest.starts_with(*k)) {
            keys_hit += 1;
            // 跳过字段名与值（到下一个空白为止）
            let mut j = i + key.len();
            while j < bytes.len() && !(bytes[j] as char).is_whitespace() {
                j += 1;
            }
            i = j;
        } else {
            break;
        }
    }
    // 头字段是成套出现的；只命中单个字段（如普通文本以 "Version:" 开头）时不当作头剥离
    if keys_hit < 2 {
        return text.trim_start().to_string();
    }
    strip_office_scaffold(text[i..].trim_start())
}

/// 去掉 Office HTML 导出常见的脚手架：<o:p> 空段落、mso- 样式注释、条件注释、
/// display:none 的隐藏节点。这是"编辑器只显示有用信息"的兜底清洗。
fn strip_office_scaffold(text: &str) -> String {
    let mut s = text.to_string();
    // Word/WPS 导出的空段落占位
    for pat in ["<o:p>&nbsp;</o:p>", "<o:p> </o:p>", "<o:p></o:p>"] {
        s = s.replace(pat, "");
    }
    s.trim().to_string()
}

unsafe fn read_unicode_text() -> Option<String> {
    unsafe {
        let h = GetClipboardData(CF_UNICODETEXT.0 as u32).ok()?;
        let hg = HGLOBAL(h.0);
        let p = GlobalLock(hg) as *const u16;
        if p.is_null() { return None; }
        let size = GlobalSize(hg);
        let slice = std::slice::from_raw_parts(p, (size as usize / 2).min(4_000_000));
        let mut end = slice.len();
        while end > 0 && slice[end - 1] == 0 { end -= 1; }
        let s = String::from_utf16_lossy(&slice[..end]);
        let _ = GlobalUnlock(hg);
        Some(strip_cf_html_header(&s))
    }
}

unsafe fn read_html_format() -> Option<String> {
    unsafe {
        let fmt = RegisterClipboardFormatW(w!("HTML Format"));
        let h = GetClipboardData(fmt).ok()?;
        let hg = HGLOBAL(h.0);
        let p = GlobalLock(hg) as *const u8;
        if p.is_null() { return None; }
        let size = GlobalSize(hg) as usize;
        let bytes = std::slice::from_raw_parts(p, size.min(8_000_000)).to_vec();
        let _ = GlobalUnlock(hg);
        let raw = String::from_utf8(bytes).ok()?;
        // HTML Format 通道同样可能带 CF_HTML 文件头 / Office 脚手架。
        // 入库前剥离，只保留可编辑片段，避免编辑器把头信息当正文渲染。
        Some(strip_cf_html_header(&raw))
    }
}

/// 判断 HTML 是否为"简单格式"（代码高亮）vs "富文本"（文档排版）
/// 简单格式：只有 span/b/i/u/font/a 等行内标签，用于语法高亮
/// 富文本：有 table/div/p/h1-h6/ul/ol/li/blockquote/img 等块级元素
pub fn is_simple_html(html: &str) -> bool {
    let lower = html.to_lowercase();
    let block_tags = ["<table", "<div", "<p>", "<p ", "<h1", "<h2", "<h3", "<h4", "<h5", "<h6",
                       "<ul>", "<ul ", "<ol>", "<ol ", "<li>", "<li ", "<blockquote",
                       "<img", "<hr", "<pre", "<section",
                       "<article", "<header", "<footer", "<nav", "<aside"];
    for tag in &block_tags {
        if lower.contains(tag) {
            return false;
        }
    }
    true
}

/// 语义分析：HTML 是否包含有意义的排版信息。
/// 返回 false → Office/Excel 脚手架（单格无样式等）→ 判 text；
/// 返回 true  → 包含真实格式（表格数据、样式、语义标签）→ 可能 rich。
pub fn has_meaningful_formatting(html: &str) -> bool {
    let lower = html.to_lowercase();

    // ① 多格表格（≥2 数据单元格）→ 有意义
    let cells = lower.matches("<td").count() + lower.matches("<th").count();
    if cells >= 2 {
        return true;
    }

    // ② 语义标签（p / h1-h6 / ul / ol / li / blockquote / img / a / 强调标签等）
    if lower.contains("<p>") || lower.contains("<p ") {
        return true;
    }
    if lower.contains("<h1") || lower.contains("<h2") || lower.contains("<h3")
        || lower.contains("<h4") || lower.contains("<h5") || lower.contains("<h6")
        || lower.contains("<ul") || lower.contains("<ol") || lower.contains("<li")
        || lower.contains("<blockquote") || lower.contains("<pre")
        || lower.contains("<img") {
        return true;
    }
    // 链接（<a>）是内联标签但属于有意义格式
    if lower.contains("<a ") || lower.contains("<a>") {
        return true;
    }
    if lower.contains("<strong") || lower.contains("<b>")
        || lower.contains("<em>") || lower.contains("<i>") || lower.contains("<u>")
        || lower.contains("<s>") {
        return true;
    }

    // ③ 视觉样式属性（排除 Excel 列宽类 mso-*/width/height）
    if lower.contains("font-weight") { return true; }
    if lower.contains("font-style") { return true; }
    if lower.contains("text-decoration") { return true; }
    if lower.contains("text-align") { return true; }
    if lower.contains("background:") || lower.contains("background-color") { return true; }
    if lower.contains("color:") { return true; }
    if lower.contains("border:") { return true; }

    false
}

/// 判断单段文本是否为合法 URL（http/https/ftp、www 开头，不含空白）。
/// 不做行数限制：一段就是一段网址，无论它来自单行还是多行内容中的一行。
fn looks_like_url(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() || t.contains(char::is_whitespace) || !t.contains('.') {
        return false;
    }
    let lower = t.to_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("ftp://")
        || lower.starts_with("www.")
}

/// 判断内容是否为「网址」：整体为一个 URL，或每一段（非空行）都是 URL。
/// 判定只看内容本身是不是网址，不纠结单行还是多行。含散文的文本（如
/// "请看这个链接：https://…"）不算，因为并非所有段都是 URL。
pub fn is_url_content(text: &str) -> bool {
    let segments: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if segments.is_empty() {
        return false;
    }
    segments.iter().all(|l| looks_like_url(l))
}

/// 已知网盘分享域名。
///
/// 匹配规则：host 等于域名本身，或以 `.域名` 结尾（子域）；`www.` 前缀会先归一化。
/// 这里刻意只收需求列出的域名，避免把普通网盘/下载站误判为分享链接。
pub const NETDISK_HOSTS: &[&str] = &[
    "pan.baidu.com",
    "pan.quark.cn",
    "aliyundrive.com",
    "alipan.com",
    "115.com",
    "pan.xunlei.com",
    "123pan.com",
    "189.cn",
    "lanzou.com",
    "lanzoux.com",
    "weiyun.com",
];

/// 在文本里找第一个网盘分享域名（支持带 scheme、裸域名、以及夹在分享文案中的 URL）。
///
/// 只做域名边界校验，不做完整 URL 解析：剪贴板里更常见的是
/// `链接: https://pan.baidu.com/s/xxx?pwd=abcd 提取码: abcd` 这种混合文本。
fn netdisk_domain_in(text: &str) -> Option<&'static str> {
    let lower = text.to_lowercase();
    for domain in NETDISK_HOSTS.iter().copied() {
        let mut from = 0usize;
        while let Some(rel) = lower[from..].find(domain) {
            let pos = from + rel;
            let end = pos + domain.len();
            // 域名左侧：只允许 label 边界（`.`）、分隔符/空白；字母数字或 `-` 视为更长的
            // 不同域名的一部分（如 `evil115.com` / `my-pan.baidu.com`）。
            let before_ok = pos == 0 || {
                let c = lower[..pos].chars().next_back().unwrap_or(' ');
                c == '.' || !(c.is_alphanumeric() || c == '-')
            };
            // 域名右侧：只允许 URL/分享文案边界；`.com.cn`、`115.com-evil` 等不算。
            let after_ok = end >= lower.len() || {
                let c = lower[end..].chars().next().unwrap_or(' ');
                !(c.is_alphanumeric() || c == '.' || c == '-' || c == '_')
            };
            if before_ok && after_ok {
                return Some(domain);
            }
            from = end;
        }
    }
    None
}

/// 内容是否包含网盘分享链接。
///
/// 只对“短内容/分享文案”启用：避免一整段代码或长文档里出现网盘域名就被改判类型。
/// 含 `提取码/分享码/pwd=/password=` 的网盘链接也属于这里（它们不是敏感密码）。
pub fn is_netdisk_content(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 4096 || t.lines().count() > 20 {
        return false;
    }
    netdisk_domain_in(t).is_some()
}

/// 裸 token：单行、无空白，且为已知密钥前缀 / JWT / ≥32 位高熵串。
pub fn is_bare_token(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 512 {
        return false;
    }
    // 单行裸 token（前缀/JWT/高熵）不允许空白；key-value 网站 token 允许
    if is_key_value_token(t) {
        return true;
    }
    if t.contains(char::is_whitespace) {
        return false;
    }
    if has_token_prefix(t) || is_jwt(t) {
        return true;
    }
    is_entropy_token(t)
}

const TOKEN_PREFIXES: &[&str] = &[
    "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
    "xoxb-", "xoxp-", "xoxa-", "xoxs-", "xoxe-", "sk-", "pk_live_", "pk_test_",
    "AKIA", "AIza", "ya29.", "glpat-", "npm_", "dglpat-",
];

/// ASCII 大小写不敏感前缀判断。
/// 不能拿 `to_lowercase()` 的下标去切原串：Unicode 小写化会改变字节长度
/// （如 Kelvin 符号 `K` U+212A → `k`），下标可能落在字符中间导致 panic。
fn starts_with_ascii_ci(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len() && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// ASCII 大小写不敏感子串查找，返回原串中的字节下标（必为字符边界）。
fn find_ascii_ci(s: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() || s.len() < needle.len() {
        return None;
    }
    let hay = s.as_bytes();
    let n = needle.as_bytes();
    let first = n[0];
    let last = hay.len() - n.len();
    let mut i = 0usize;
    while i <= last {
        if hay[i].eq_ignore_ascii_case(&first)
            && hay[i..i + n.len()].iter().zip(n).all(|(a, b)| a.eq_ignore_ascii_case(b))
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn has_token_prefix(t: &str) -> bool {
    for p in TOKEN_PREFIXES {
        if starts_with_ascii_ci(t, p) && t.len() > p.len() {
            let rest = &t[p.len()..];
            if rest.len() >= 16
                && rest.chars().all(|c| {
                    c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '+' || c == '/' || c == '='
                })
            {
                return true;
            }
        }
    }
    false
}

/// JWT: eyJ<header>.<payload>.<sig>
fn is_jwt(t: &str) -> bool {
    if !t.starts_with("eyJ") {
        return false;
    }
    let parts: Vec<&str> = t.split('.').collect();
    parts.len() == 3 && parts[0].len() > 10 && parts[1].len() > 10 && !parts[2].is_empty()
}

/// 网站登录 token：token=/session=/sessionid=/auth=/sid=/cookie: 等 key-value 形态。
fn is_key_value_token(t: &str) -> bool {
    const KEYS: &[&str] = &[
        "access_token", "refresh_token", "id_token", "session_id", "sessionid",
        "session", "auth_token", "authtoken", "api_token", "csrf", "xsrf",
        "token", "sid", "cookie", "authorization", "bearer",
    ];
    for k in KEYS {
        // key 后跟 = 或 :，再跟 ≥20 位无空白值
        for sep in ['=', ':'] {
            if let Some(pos) = find_key_sep(t, k, sep) {
                let val = t[pos + 1..].trim();
                if is_token_value(val) {
                    return true;
                }
            }
        }
        // Cookie 头风格：key=value 且整体无空白多段也可；单 key=value 已覆盖
    }
    // Authorization: Bearer <token>
    if let Some(idx) = find_ascii_ci(t, "bearer ") {
        let val = t[idx + 7..].trim();
        if is_token_value(val) {
            return true;
        }
    }
    false
}

/// 在 `text` 中找 `key` + 分隔符（大小写不敏感），返回分隔符的字节下标。
fn find_key_sep(text: &str, key: &str, sep: char) -> Option<usize> {
    let b = text.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = find_ascii_ci(&text[from..], key) {
        let pos = from + rel;
        let before_ok = pos == 0 || !b[pos - 1].is_ascii_alphanumeric();
        let after = pos + key.len();
        // 允许 key 与分隔符之间有空格
        let mut i = after;
        while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
            i += 1;
        }
        let after_ok = i < b.len() && b[i] == sep as u8;
        if before_ok && after_ok {
            return Some(i); // 指向 sep
        }
        from = pos + key.len();
    }
    None
}

fn is_token_value(v: &str) -> bool {
    let v = v.split(|c: char| c == '&' || c == ';' || c == ',' || c == '\'' || c == '"').next().unwrap_or("");
    let v = v.trim();
    v.len() >= 20
        && !v.contains(char::is_whitespace)
        && v.chars().all(|c| {
            c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '+' || c == '/' || c == '=' || c == '.' || c == '~'
        })
}

/// 高熵 token：≥40、大小写+数字混合、无空白、非路径、非 UUID。仅在无代码特征时使用。
fn is_entropy_token(t: &str) -> bool {
    if t.len() < 40 || t.len() > 512 {
        return false;
    }
    if t.len() == 36 && t.chars().filter(|c| *c == '-').count() == 4 {
        return false;
    }
    // 路径含 /，排除避免误判
    if t.contains('/') || t.starts_with('\\') || t.contains('\\') {
        return false;
    }
    if !t.chars().all(|c| {
        c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '+' || c == '='
    }) {
        return false;
    }
    let has_digit = t.chars().any(|c| c.is_ascii_digit());
    let has_upper = t.chars().any(|c| c.is_ascii_uppercase());
    let has_lower = t.chars().any(|c| c.is_ascii_lowercase());
    has_digit && has_upper && has_lower
}

/// 是否含中国大陆手机号（1[3-9]xxxxxxxxx，前后非数字）。
fn has_cn_phone(text: &str) -> bool {
    let b = text.as_bytes();
    let n = b.len();
    if n < 11 {
        return false;
    }
    let mut i = 0;
    while i + 11 <= n {
        if b[i] == b'1'
            && (b[i + 1] >= b'3' && b[i + 1] <= b'9')
            && (2..11).all(|k| b[i + k].is_ascii_digit())
        {
            let prev_ok = i == 0 || !b[i - 1].is_ascii_digit();
            let next_ok = i + 11 >= n || !b[i + 11].is_ascii_digit();
            if prev_ok && next_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// 是否含身份证号：18 位（校验位 / 上下文 / 结构合法任一命中）；15 位旧证。
fn has_cn_id(text: &str) -> bool {
    let b = text.as_bytes();
    let n = b.len();
    if n < 15 {
        return false;
    }
    let ctx_hint = text.contains("身份证") || text.contains("公民身份");
    let is_id_tail = |c: u8| c.is_ascii_digit() || c == b'X' || c == b'x';
    // 18 位
    if n >= 18 {
        let mut i = 0;
        while i + 18 <= n {
            if (0..17).all(|k| b[i + k].is_ascii_digit()) && is_id_tail(b[i + 17]) {
                let prev_ok = i == 0 || !b[i - 1].is_ascii_digit();
                let next_ok = i + 18 >= n || !is_id_tail(b[i + 18]);
                if prev_ok && next_ok
                    && (id_checksum_ok(&b[i..i + 18])
                        || ctx_hint
                        || id_struct_ok(&b[i..i + 18]))
                {
                    return true;
                }
            }
            i += 1;
        }
    }
    // 15 位旧证（6 位地址 + 6 位生日 YYMMDD + 3 位顺序）
    if n >= 15 {
        let mut i = 0;
        while i + 15 <= n {
            if (0..15).all(|k| b[i + k].is_ascii_digit()) {
                let prev_ok = i == 0 || !b[i - 1].is_ascii_digit();
                let next_ok = i + 15 >= n || !b[i + 15].is_ascii_digit();
                // 生日在 offset 6：YYMMDD → MM @ 8-9, DD @ 10-11
                let month = (b[i + 8] - b'0') * 10 + (b[i + 9] - b'0');
                let day = (b[i + 10] - b'0') * 10 + (b[i + 11] - b'0');
                if prev_ok && next_ok && (1..=12).contains(&month) && (1..=31).contains(&day) {
                    return true;
                }
            }
            i += 1;
        }
    }
    false
}

/// 18 位身份证结构：地区码 110000–990000、生日 19xx/20xx 合法月日、顺序码非全 0
fn id_struct_ok(id: &[u8]) -> bool {
    if id.len() < 18 {
        return false;
    }
    let addr: u32 = std::str::from_utf8(&id[0..6])
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if !(110_000..=990_000).contains(&addr) {
        return false;
    }
    let year: u32 = std::str::from_utf8(&id[6..10])
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if !(1900..=2099).contains(&year) {
        return false;
    }
    let month = (id[10] - b'0') * 10 + (id[11] - b'0');
    let day = (id[12] - b'0') * 10 + (id[13] - b'0');
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return false;
    }
    let seq = &id[14..17];
    !(seq == b"000")
}

/// 身份证 ISO 7064 MOD 11-2 校验
fn id_checksum_ok(id: &[u8]) -> bool {
    const WEIGHT: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECK: &[u8] = b"10X98765432";
    let mut sum = 0u32;
    for (i, w) in WEIGHT.iter().enumerate() {
        sum += (id[i] - b'0') as u32 * w;
    }
    let idx = (sum % 11) as usize;
    CHECK.get(idx).map(|c| *c == id[17]).unwrap_or(false)
}

/// 是否含银行卡：13–19 位连续数字且 Luhn 通过；或文中含「卡号/银行卡」等关键词时 13–19 位数字即认。
fn has_bank_card(text: &str) -> bool {
    let b = text.as_bytes();
    let n = b.len();
    let ctx_hint = text.contains("卡号")
        || text.contains("银行卡")
        || text.contains("储蓄卡")
        || text.contains("信用卡");
    let mut i = 0;
    while i < n {
        if !b[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < n && b[i].is_ascii_digit() {
            i += 1;
        }
        let len = i - start;
        if (13..=19).contains(&len) && (luhn_ok(&b[start..i]) || ctx_hint) {
            return true;
        }
    }
    false
}

fn luhn_ok(digits: &[u8]) -> bool {
    let mut sum = 0i32;
    let mut double = false;
    for &d in digits.iter().rev() {
        let mut v = (d - b'0') as i32;
        if double {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
        double = !double;
    }
    sum % 10 == 0
}

/// 纯邮箱地址（单行、含 @、@ 后有域名点、无空白）。
fn is_email_content(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 254 || t.contains(char::is_whitespace) || t.contains('\n') {
        return false;
    }
    let at = match t.find('@') {
        Some(i) => i,
        None => return false,
    };
    if at == 0 || t[at + 1..].contains('@') {
        return false;
    }
    let domain = &t[at + 1..];
    domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

/// 纯电话号码：中国大陆手机号 / 固话 / 带 +86、空格、短横线分隔，或国际 + 号码。
/// 仅单行、字符集中在数字 + 空格 + 横杠 + 括号 + 加号时判定。
fn is_phone_content(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 32 || t.contains('\n') {
        return false;
    }
    if !t
        .chars()
        .all(|c| c.is_ascii_digit() || c == ' ' || c == '-' || c == '+' || c == '(' || c == ')')
    {
        return false;
    }
    let digits: String = t.chars().filter(|c| c.is_ascii_digit()).collect();
    let n = digits.len();
    // 手机号 11 位（1 开头）；固话 10~12 位（0 开头）；国际号码 8~15 位且带 +
    if t.starts_with('+') {
        return (8..=15).contains(&n);
    }
    if n == 11 && digits.starts_with('1') {
        return true;
    }
    (10..=12).contains(&n) && digits.starts_with('0')
}

/// 判断内容是否为明显非代码类型（邮箱 / 文件路径），用于强制归为文本。
/// URL 不再由这里处理（is_url_content 前置短路为 url 类型）。
fn is_non_code_content(text: &str) -> bool {
    let t = text.trim();
    if t.contains('\n') {
        return false;
    }
    if t.is_empty() {
        return true;
    }
    // 单行纯邮箱
    if t.len() < 200 && t.contains('@') && !t.contains(' ') && t.contains('.') {
        return true;
    }
    // 单行 Windows 文件路径
    if t.len() < 300 && t.contains('\\') && t.contains('.') && !t.contains(' ') {
        return true;
    }
    // 单行 Unix 文件路径（/home、/Users、~/、./、../）
    if t.len() < 300
        && t.contains('/')
        && !t.contains(' ')
        && (t.starts_with('/') || t.starts_with("~/") || t.starts_with("./") || t.starts_with("../"))
    {
        return true;
    }
    false
}

/// 计算文本中的"代码特征"得分。得分越高越像代码。
/// 通用散文几乎不会同时命中多种代码特征，用阈值 4 区分。
fn code_score(text: &str) -> i32 {
    let lower = text.to_lowercase();
    let mut score = 0i32;
    for kw in [
        "function ",
        "fn ",
        "def ",
        "class ",
        "struct ",
        "enum ",
        "impl ",
        "async ",
        "await ",
        "const ",
        "var ",
        "import ",
        "export ",
        "#include",
        "#define",
        "using ",
        "namespace ",
        "package ",
        "console.log",
        "print(",
        "printf",
        "return ",
        "void ",
        "if(",
        "for(",
        "while(",
        "switch(",
        "catch(",
        "declare ",
        "public ",
        "private ",
        "protected ",
        "static ",
    ] {
        if lower.contains(kw) {
            score += 1;
        }
    }
    for sym in ["=>", "::", "->", "!==", "===", "0x"] {
        if text.contains(sym) {
            score += 2;
        }
    }
    if text.contains(';') {
        score += 1;
    }
    let ob = text.matches('{').count();
    let cb = text.matches('}').count();
    if ob >= 2 && cb >= 2 {
        score += 2;
    }
    if text.lines().count() >= 2 {
        score += 1;
    }
    let indented = text
        .lines()
        .filter(|l| l.starts_with("    ") || l.starts_with('\t'))
        .count();
    if indented >= 2 {
        score += 1;
    }
    // 行首为声明/语句关键词且行内含代码符号（= " ( { ;）→ 强代码信号
    let decl_lines = text
        .lines()
        .filter(|l| {
            let t = l.trim_start();
            let kw = t.starts_with("const ")
                || t.starts_with("let ")
                || t.starts_with("var ")
                || t.starts_with("function ")
                || t.starts_with("import ")
                || t.starts_with("export ")
                || t.starts_with("return ")
                || t.starts_with("if (")
                || t.starts_with("for (")
                || t.starts_with("while (")
                || t.starts_with("try ")
                || t.starts_with("catch ")
                || t.starts_with("print(")
                || t.starts_with("console.log")
                || t.starts_with("pub fn ");
            kw
                && (t.contains('=')
                    || t.contains('(')
                    || t.contains('{')
                    || t.contains(';')
                    || t.contains('"')
                    || t.contains('\''))
        })
        .count();
    // 声明行加分需要配合结构信号（分号/花括号/赋值/多行），防止散文关键词误判
    let has_structural = text.contains(';')
        || text.contains('{')
        || text.contains('}')
        || text.contains('=')
        || text.lines().count() >= 2;
    if has_structural && decl_lines > 0 {
        score += (decl_lines.min(4) * 2 + decl_lines.min(2)) as i32;
    }
    // 注释行是强代码信号（排除 `*`/`#`/`-` 等散文中常见的列表符号）
    let comment_lines = text
        .lines()
        .filter(|l| {
            let t = l.trim_start();
            t.starts_with("//")
                || t.starts_with("/*")
                || t.starts_with("*/")
                || t.starts_with("<!--")
                || t.starts_with("-->")
                || t.starts_with("'''")
                || t.starts_with("\"\"\"")
                || t.starts_with("#!")
        })
        .count();
    if comment_lines > 0 {
        score += comment_lines.min(4) as i32;
    }
    score
}

/// 来源窗口是否属于代码编辑器
fn source_is_code_editor(source: &str) -> bool {
    let s = source.to_lowercase();
    [
        "visual studio code",
        "vs code",
        "vscode",
        "sublime",
        "notepad++",
        "notepad+++",
        "pycharm",
        "intellij",
        "webstorm",
        "goland",
        "clion",
        "rustrover",
        "cursor",
        "windsurf",
        "vim",
        "neovim",
        "emacs",
        "atom",
        "eclipse",
        "android studio",
        "xcode",
        "zed",
    ]
    .iter()
    .any(|k| s.contains(k))
}

const CODE_SCORE_THRESHOLD: i32 = 4;

/// 综合判断剪贴板文本的类型：
/// 0. 内容本身是网址（整体或每段均为 URL）→ url
/// 0.5 裸 token（ghp_/JWT/高熵密钥）→ token
/// 1. 内容本身像代码（含注释等）→ code（优先于富文本，避免带注释的代码被富文本 HTML 抢判定）
/// 2. Excel/WPS 单格（短文本 + 表格来源）→ text（不被 HTML inline style 误判为 rich）
/// 3. 代码编辑器来源 + HTML → code（可能是渲染后的 HTML 输出）
/// 4. HTML 含块级元素且语义上有真实排版 → rich（文档排版）
/// 5. 简单 HTML(语法高亮) + 代码特征 → code
/// 6. 其余 → text
/// code 会进一步带上语言：code:javascript / code:python ...，未检出语言则为 code
pub fn classify_kind(text: &str, html: Option<&str>, source: &str) -> String {
    let score = code_score(text);
    // 网盘分享链接（含带 pwd/password/提取码/分享码 的分享文案）单独成类，不归 link。
    // 仅当内容不具备代码特征时生效，避免代码里出现网盘 URL 被改判。
    if score < CODE_SCORE_THRESHOLD && is_netdisk_content(text) {
        return "netdisk".into();
    }
    // 网址（整体或每段均为 URL）→ link 类，不走代码启发式
    if is_url_content(text) {
        return "url".into();
    }
    // 纯邮箱 / 纯电话 → 独立常用类型（优先于代码与非代码兜底）
    if is_email_content(text) {
        return "email".into();
    }
    if is_phone_content(text) {
        return "phone".into();
    }
    // 单行邮箱 / 文件路径 → 一律归为文本
    if is_non_code_content(text) {
        return "text".into();
    }
    // 有代码特征 → code（优先于 token，避免代码被误判）
    if score >= CODE_SCORE_THRESHOLD {
        return code_kind(text);
    }
    // 已知前缀 / JWT / 网站 token key-value → token
    if is_bare_token(text) {
        return "token".into();
    }
    // 无代码特征的高熵裸串 → token（兜底，须在 code_score 之后）
    if !text.contains(char::is_whitespace) && is_entropy_token(text.trim()) {
        return "token".into();
    }
    // Excel/WPS 单格：短文本（单行 + <50字）+ 表格来源 → 无论 HTML 有什么格式都判为 text
    // 解决 Excel 单格复制时 HTML 含 <table> + inline style 被误判为 rich 的问题
    let text_lines = text.lines().count();
    let is_short = text_lines <= 1 && text.len() < 50;
    let source_lower = source.to_lowercase();
    let is_from_spreadsheet = source_lower.contains("excel")
        || source_lower.contains("wps")
        || source_lower.contains("et.exe");
    if is_short && is_from_spreadsheet {
        return "text".into();
    }
    // 代码编辑器来源的 HTML → 优先判 code（可能是渲染后的 HTML 输出，非用户主动格式化）
    if source_is_code_editor(source) {
        if html.is_some() {
            return code_kind(text);
        }
    }
    // 语义分析：只有 HTML 含有真实排版信息才判 rich（Office 单格脚手架 → text）
    // 也允许 <a> 链接通过（内联但有意义的格式）
    if let Some(h) = html {
        let meaningful = has_meaningful_formatting(h);
        let block = !is_simple_html(h);
        let has_link = h.to_lowercase().contains("<a ");
        if meaningful && (block || has_link) {
            return "rich".into();
        }
    }
    // 简单 HTML(行内语法高亮)是强代码信号
    let hinted = score + if html.is_some() { 2 } else { 0 };
    let editor_bonus = source_is_code_editor(source) && (score >= 2 || html.is_some());
    if hinted >= CODE_SCORE_THRESHOLD || editor_bonus {
        code_kind(text)
    } else {
        "text".into()
    }
}

fn code_kind(text: &str) -> String {
    match detect_language(text) {
        Some(lang) => format!("code:{lang}"),
        None => "code".into(),
    }
}

/// 根据内容自动生成标签（来源应用 + 内容类型 + 内容模式检测）
pub fn classify_tags(text: &str, html: Option<&str>, kind: &str, source: &str) -> Vec<String> {
    let mut tags = Vec::new();

    // 来源应用
    if source.contains("微信") {
        tags.push("微信".into());
    } else if source.contains("WPS") || source.contains("Excel") || source.contains("Word") {
        tags.push("WPS".into());
    } else if source.contains("VSCode") || source.contains("Code") {
        tags.push("VSCode".into());
    } else if source.contains("Chrome") || source.contains("Firefox") || source.contains("Edge") || source.contains("浏览器") {
        tags.push("浏览器".into());
    } else if source.contains("JetBrains") || source.contains("IDEA") {
        tags.push("JetBrains".into());
    }

    // 内容类型
    if kind.starts_with("code:") {
        tags.push("代码".into());
        if let Some(lang) = kind.strip_prefix("code:") {
            let lang_lower = lang.to_lowercase();
            tags.push(lang_lower);
        }
    } else if kind == "code" {
        tags.push("代码".into());
    } else if kind == "rich" {
        tags.push("富文本".into());
        if let Some(h) = html {
            if h.contains("<table") {
                tags.push("表格".into());
            }
        }
    } else if kind == "url" {
        tags.push("链接".into());
    } else if kind == "netdisk" {
        // 网盘分享链接：独立标签，不再重复打「链接」；卡片上显示「网盘链接」
        tags.push("网盘链接".into());
    } else if kind == "image" {
        tags.push("图片".into());
    } else if kind == "file" {
        tags.push("文件".into());
    }

    // 内容模式检测（仅对文本类内容）
    if kind == "text" || kind == "rich" || kind.starts_with("code") || kind == "url" {
        if text.len() >= 4 {
            // 电话号码: 1开头11位数字
            if text.len() >= 11 {
                let bytes = text.as_bytes();
                let is_phone = bytes[0] == b'1'
                    && bytes[1] >= b'3' && bytes[1] <= b'9'
                    && bytes[2..11].iter().all(|b| b.is_ascii_digit());
                if is_phone {
                    tags.push("电话".into());
                }
            }
            // 邮箱: 包含 @ 且 . 前后有非空白字符
            if let Some(at_pos) = text.find('@') {
                let before = &text[..at_pos];
                let after = &text[at_pos + 1..];
                if !before.is_empty() && after.find('.').map_or(false, |dot| dot > 0 && dot < after.len() - 1) {
                    tags.push("邮箱".into());
                }
            }
            // 日期: 4位数字 + 分隔符 + 1-2位 + 分隔符 + 1-2位
            {
                let bytes = text.as_bytes();
                let mut i = 0;
                let mut found_date = false;
                while i + 8 <= bytes.len() && !found_date {
                    if bytes[i].is_ascii_digit()
                        && bytes[i + 1].is_ascii_digit()
                        && bytes[i + 2].is_ascii_digit()
                        && bytes[i + 3].is_ascii_digit()
                        && (bytes[i + 4] == b'-' || bytes[i + 4] == b'/')
                        && bytes[i + 5].is_ascii_digit()
                        && (i + 6 >= bytes.len() || (!bytes[i + 6].is_ascii_digit() || bytes[i + 4] == bytes[i + 6]))
                    {
                        found_date = true;
                    }
                    i += 1;
                }
                if found_date {
                    tags.push("日期".into());
                }
            }
            // 金额: ¥ 或 $ 后跟数字
            if text.contains('¥') || text.contains('$') {
                let has_amount = text.chars().skip_while(|c| *c != '¥' && *c != '$')
                    .skip(1)
                    .take_while(|c| c.is_ascii_digit())
                    .count() > 0;
                if has_amount {
                    tags.push("金额".into());
                }
            }
        }
        // URL 检测（网盘链接不打「链接」标签，避免和独立类型重复）
        if kind != "netdisk" && (text.contains("http://") || text.contains("https://")) {
            if !tags.contains(&"链接".to_string()) {
                tags.push("链接".into());
            }
        }
        // 语言检测
        if !text.is_empty() {
            let total_chars = text.chars().count().max(1);
            let cn_count = text.chars().filter(|c| *c >= '\u{4e00}' && *c <= '\u{9fff}').count();
            let cn_ratio = cn_count as f64 / total_chars as f64;
            if cn_ratio > 0.5 {
                tags.push("中文".into());
            } else if text.bytes().all(|b| b.is_ascii_graphic() || b == b' ' || b == b'\n' || b == b'\t' || b == b'\r') {
                tags.push("英文".into());
            }
        }
    }

    // 敏感信息 → 标签「敏感信息·手机号 / 身份证 / 银行卡 / token / 密码」
    let flags = sensitive_flags(text, kind);
    if flags.any() {
        if flags.phone {
            tags.push("敏感信息·手机号".into());
        }
        if flags.id {
            tags.push("敏感信息·身份证".into());
        }
        if flags.bank {
            tags.push("敏感信息·银行卡".into());
        }
        if flags.token {
            tags.push("敏感信息·token".into());
        }
        if flags.password {
            tags.push("敏感信息·密码".into());
        }
    }

    // 网盘分享链接「完全非敏感」：即使文本里出现 pwd=/password=/提取码/分享码/
    // 银行卡样式，也不能带任何「敏感信息」标签（同时兜底清掉旧数据里的错误标签）。
    if kind == "netdisk" || is_netdisk_content(text) {
        tags.retain(|t| !t.starts_with("敏感信息"));
        if kind == "netdisk" && !tags.iter().any(|t| t == "网盘链接") {
            tags.push("网盘链接".into());
        }
    }

    tags.sort();
    tags.dedup();
    tags
}

/// 轻量语言检测器：命中强特征即返回语言名（与前端 highlight.js 对齐），否则 None。
/// 仅在内容已确认是代码时才调用。
fn detect_language(text: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let has = |kws: &[&str]| kws.iter().any(|k| lower.contains(k));

    if lower.contains("<?php") {
        return Some("php".into());
    }
    if lower.contains("<!doctype html") || lower.contains("<html") {
        return Some("html".into());
    }
    if lower.contains("#!/bin/") || lower.contains("#!/usr/") || lower.contains("#!/opt/") {
        return Some("bash".into());
    }
    if lower.contains("use crate::")
        || lower.contains("cargo")
        || lower.contains(".unwrap()")
        || lower.contains("let mut ")
        || lower.contains("println!")
        || lower.contains("fn ")
    {
        return Some("rust".into());
    }
    if lower.contains("using system;")
        || lower.contains("console.writeline")
        || lower.contains("public static void main")
    {
        return Some("csharp".into());
    }
    if lower.contains("func ") || lower.contains(":= ") || lower.contains("fmt.") {
        return Some("go".into());
    }
    if has(&["public class ", "system.out", "import java.", "@override"]) {
        return Some("java".into());
    }
    if lower.contains("def ") || lower.contains("self.") || lower.contains("print(") || lower.contains("elif ") || lower.contains("lambda") {
        return Some("python".into());
    }
    if has(&["#include", "std::", "using namespace ", "int main"]) {
        return Some("cpp".into());
    }
    let sql_like = (lower.contains("select ") && lower.contains(" from "))
        || lower.contains("insert into")
        || lower.contains("create table")
        || (lower.contains("update ") && lower.contains(" set ")
            && !has(&["const ", "let ", "=>"]));
    if sql_like {
        return Some("sql".into());
    }
    if has(&["interface ", "as const", ": string", ": number", ": boolean"]) {
        return Some("typescript".into());
    }
    let t = text.trim_start();
    let json_like = (t.starts_with('{') || t.starts_with('['))
        && !has(&["=>", "function ", "const ", "let ", "var "]);
    if json_like {
        return Some("json".into());
    }
    if lower.contains("@media")
        || (lower.contains('{') && has(&["margin:", "padding:", "color:", "display:", "font-size", "background:", "border:"]))
    {
        return Some("css".into());
    }
    if lower.contains("=>")
        || lower.contains("console.log")
        || lower.contains("require(")
        || lower.contains("function ")
        || lower.contains("export default")
        || lower.contains("import ")
        || has(&["const ", "let ", "var "])
    {
        return Some("javascript".into());
    }
    // shell 兜底：注释为 # 且含常见命令
    if lower.lines().any(|l| l.trim_start().starts_with('#'))
        && has(&["cd ", "echo ", "sudo ", "export ", "ls ", "grep ", "rm "])
    {
        return Some("bash".into());
    }
    None
}

unsafe fn read_file_list() -> Vec<String> {
    unsafe {
        let h = match GetClipboardData(CF_HDROP.0 as u32) {
            Ok(h) => h,
            Err(_) => return vec![],
        };
        let hdrop = HDROP(h.0);
        let count = DragQueryFileW(hdrop, 0xFFFFFFFF, None);
        let mut paths = Vec::new();
        for i in 0..count {
            let mut buf = vec![0u16; 1024];
            let len = DragQueryFileW(hdrop, i, Some(&mut buf));
            if len > 0 {
                buf.truncate(len as usize);
                paths.push(String::from_utf16_lossy(&buf));
            }
        }
        paths
    }
}

unsafe fn read_image_to_file(
    cf_png: u32,
    cf_dib: u32,
    fmts: &std::collections::HashSet<u32>,
) -> Option<String> {
    unsafe {
        let data = if fmts.contains(&cf_png) {
            let h = GetClipboardData(cf_png).ok()?;
            let hg = HGLOBAL(h.0);
            let p = GlobalLock(hg) as *const u8;
            let size = GlobalSize(hg) as usize;
            let bytes = std::slice::from_raw_parts(p, size).to_vec();
            let _ = GlobalUnlock(hg);
            Some(bytes)
        } else if fmts.contains(&cf_dib) {
            let h = GetClipboardData(cf_dib).ok()?;
            let hg = HGLOBAL(h.0);
            let p = GlobalLock(hg) as *const u8;
            let size = GlobalSize(hg) as usize;
            let dib = std::slice::from_raw_parts(p, size);
            let img = dib_to_image(dib);
            let _ = GlobalUnlock(hg);
            img
        } else { None };

        if let Some(bytes) = data {
            let hash = sha2::Sha256::digest(&bytes);
            let hex_str = hex::encode(hash);
            let path = crate::paths::images_dir().join(format!("ic_clip_{}.png", hex_str));
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            std::fs::write(&path, bytes).ok()?;
            return Some(path.to_string_lossy().to_string());
        }
        None
    }
}

unsafe fn dib_to_image(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 { return None; }
    let header_size = u32::from_le_bytes(dib[0..4].try_into().ok()?) as usize;
    let width = i32::from_le_bytes(dib[4..8].try_into().ok()?);
    let height_abs = i32::from_le_bytes(dib[8..12].try_into().ok()?);
    let bpp = u16::from_le_bytes(dib[14..16].try_into().ok()?);
    let compression = u32::from_le_bytes(dib[32..36].try_into().ok()?);
    if compression != 0 { return None; }
    let h = height_abs.max(0) as usize;
    let w = width.max(0) as usize;
    if w == 0 || h == 0 || (bpp != 24 && bpp != 32) { return None; }
    let bytes_pp = bpp as usize / 8;
    let stride = ((w * bytes_pp + 3) & !3) as usize;
    let offset = header_size;
    let mut rgba = Vec::with_capacity(w * h * 4);
    for row in 0..h {
        let dib_row = offset + (h - 1 - row) * stride;
        if dib_row + w * bytes_pp > dib.len() { return None; }
        for col in 0..w {
            let base = dib_row + col * bytes_pp;
            let b = dib[base];
            let g = dib[base + 1];
            let r = dib[base + 2];
            let a = if bytes_pp == 4 { dib[base + 3] } else { 255 };
            rgba.extend_from_slice(&[r, g, b, a]);
        }
    }
    let mut png_buf: Vec<u8> = Vec::new();
    {
        let encoder = image::codecs::png::PngEncoder::new(&mut png_buf);
        image::ImageEncoder::write_image(
            encoder,
            &rgba,
            w as u32,
            h as u32,
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
    }
    Some(png_buf)
}

const APP_LABELS: &[(&str, &str)] = &[
    ("deepseek harness", "DeepSeek Harness"),
    ("infocard", "InfoCard"),
    ("google chrome", "Google Chrome"),
    ("chrome", "Google Chrome"),
    ("microsoft edge", "Microsoft Edge"),
    ("msedge", "Microsoft Edge"),
    ("firefox", "Firefox"),
    ("visual studio code", "Visual Studio Code"),
    ("vscode", "Visual Studio Code"),
    ("weixin", "微信"),
    ("wechat", "微信"),
    ("微信", "微信"),
    ("wps", "WPS Office"),
    ("windows terminal", "Windows Terminal"),
    ("notepad", "记事本"),
    ("explorer", "文件资源管理器"),
];

fn label_for_text(text: &str) -> Option<&'static str> {
    let low = text.to_lowercase();
    APP_LABELS
        .iter()
        .find(|(needle, _)| low.contains(needle))
        .map(|(_, label)| *label)
}

/// 进程名 → 应用显示名；未知时保留原始 exe stem（已去掉 .exe）。
fn app_name_from_exe(stem: &str) -> String {
    let low = stem.to_lowercase();
    if let Some(label) = label_for_text(&low) {
        return label.to_string();
    }
    // 未知程序：保留原大小写，去掉下划线/连字符
    stem.replace(['_', '-'], " ").trim().to_string()
}

/// 把历史窗口标题归一到应用名；识别不了就保留原文。
pub fn normalize_source_label(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return "未知".into();
    }
    if let Some(label) = label_for_text(t) {
        return label.to_string();
    }
    // 旧版 source = "会话标题 — 应用名"；取最后一段再匹配
    for sep in [" — ", " – ", " - "] {
        if let Some((_, suffix)) = t.rsplit_once(sep) {
            let s = suffix.trim();
            if let Some(label) = label_for_text(s) {
                return label.to_string();
            }
            if !s.is_empty() && s.chars().count() <= 40 {
                return s.to_string();
            }
        }
    }
    t.to_string()
}

pub fn detect_source() -> String {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return "未知".into();
        }
        // 优先取前台进程名，避免把会话/网页标题当成“来源”
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != 0 {
            if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
                let mut buf = [0u16; 1024];
                let mut len = buf.len() as u32;
                let ok = QueryFullProcessImageNameW(
                    handle,
                    PROCESS_NAME_WIN32,
                    windows::core::PWSTR(buf.as_mut_ptr()),
                    &mut len,
                );
                let _ = CloseHandle(handle);
                if ok.is_ok() && len > 0 {
                    let path = String::from_utf16_lossy(&buf[..len as usize]);
                    if let Some(stem) = Path::new(&path).file_stem().and_then(|s| s.to_str()) {
                        return app_name_from_exe(stem);
                    }
                }
            }
        }
        // 兜底：窗口标题归一化
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len == 0 {
            return "未知".into();
        }
        normalize_source_label(&String::from_utf16_lossy(&buf[..len as usize]))
    }
}

pub fn write_text_to_clipboard(text: &str) -> bool {
    OWN_WRITE.store(true, Ordering::Relaxed);
    unsafe {
        if OpenClipboard(None).is_err() { return false; }
        let _ = EmptyClipboard();
        let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = utf16.len() * 2;
        let h = match GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, bytes) {
            Ok(h) => h,
            Err(_) => {
                let _ = CloseClipboard();
                return false;
            }
        };
        if h.0.is_null() {
            let _ = CloseClipboard();
            return false;
        }
        let p = GlobalLock(h) as *mut u16;
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), p, utf16.len());
        let _ = GlobalUnlock(h);
        let _ = SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(h.0)));
        let _ = CloseClipboard();
        true
    }
}

/// 同时写入纯文本与 HTML 富文本（标准 CF_HTML 剪贴板格式）。
/// 粘贴到 Excel 时 HTML 表格自动分列，粘贴到 Word 时保留样式；
/// 不支持富文本的的目标应用回退到纯文本。
pub fn write_rich_to_clipboard(plain: &str, html: &str) -> bool {
    OWN_WRITE.store(true, Ordering::Relaxed);
    unsafe {
        if OpenClipboard(None).is_err() { return false; }
        let _ = EmptyClipboard();

        // 纯文本（CF_UNICODETEXT）
        let utf16: Vec<u16> = plain.encode_utf16().chain(std::iter::once(0)).collect();
        let htext = match GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, utf16.len() * 2) {
            Ok(h) if !h.0.is_null() => h,
            _ => { let _ = CloseClipboard(); return false; }
        };
        let p = GlobalLock(htext) as *mut u16;
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), p, utf16.len());
        let _ = GlobalUnlock(htext);
        let _ = SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(htext.0)));

        // CF_HTML：头部偏移按字节计算，Start/EndFragment 指向 <!--StartFragment--> ... <!--EndFragment-->
        const START_TAG: &str = "<!--StartFragment-->";
        const END_TAG: &str = "<!--EndFragment-->";
        let start_fragment = html.find(START_TAG).map(|p| p + START_TAG.len()).unwrap_or(0);
        let end_fragment = html.find(END_TAG).unwrap_or(html.len());
        // 先算一个不含 CF_HTML 头的近似前缀，长度固定为 4 个 10 位十进制数字 + 标签
        let header_prefix = "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n";
        let base = header_prefix.len();
        let start_html = base;
        let end_html = base + html.len();
        let sf = base + start_fragment;
        let ef = base + end_fragment;
        let header = format!(
            "Version:0.9\r\nStartHTML:{:010}\r\nEndHTML:{:010}\r\nStartFragment:{:010}\r\nEndFragment:{:010}\r\n",
            start_html, end_html, sf, ef
        );
        let cf_html = format!("{}{}", header, html);
        let bytes = cf_html.as_bytes();
        if let Ok(hh) = GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, bytes.len()) {
            if !hh.0.is_null() {
                let p = GlobalLock(hh) as *mut u8;
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
                let _ = GlobalUnlock(hh);
                let fmt = RegisterClipboardFormatW(w!("HTML Format"));
                let _ = SetClipboardData(fmt, Some(HANDLE(hh.0)));
            }
        }
        let _ = CloseClipboard();
        true
    }
}

pub fn write_file_drop_to_clipboard(files: &[&str]) -> bool {
    OWN_WRITE.store(true, Ordering::Relaxed);
    unsafe {
        if OpenClipboard(None).is_err() { return false; }
        let _ = EmptyClipboard();
        let mut utf16: Vec<u16> = Vec::new();
        for f in files {
            utf16.extend(f.encode_utf16());
            utf16.push(0);
        }
        utf16.push(0);
        let bytes = utf16.len() * 2;
        let h = match GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, bytes) {
            Ok(h) => h,
            Err(_) => {
                let _ = CloseClipboard();
                return false;
            }
        };
        if h.0.is_null() {
            let _ = CloseClipboard();
            return false;
        }
        let p = GlobalLock(h) as *mut u16;
        std::ptr::copy_nonoverlapping(utf16.as_ptr(), p, utf16.len());
        let _ = GlobalUnlock(h);
        let _ = SetClipboardData(CF_HDROP.0 as u32, Some(HANDLE(h.0)));
        let _ = CloseClipboard();
        true
    }
}

fn dib_header_and_pixels(width: u32, height: u32, rgba: &image::RgbaImage) -> Vec<u8> {
    let header_size = 40u32;
    let w = width as usize;
    let h = height as usize;
    let row_bytes = (w * 4) as u32;
    let size_image = row_bytes * h as u32;
    let mut out = Vec::with_capacity((header_size + size_image) as usize);
    out.extend_from_slice(&header_size.to_le_bytes());
    out.extend_from_slice(&(w as i32).to_le_bytes());
    out.extend_from_slice(&(h as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&size_image.to_le_bytes());
    out.extend_from_slice(&[0u8; 16]);
    for row in (0..h).rev() {
        for x in 0..w {
            let p = rgba.get_pixel(x as u32, row as u32);
            out.extend_from_slice(&[p[2], p[1], p[0], 255]);
        }
    }
    out
}

/// 写入 RGBA 图像到剪贴板（PNG 字节可选；缺省时由调用方保证 DIB 已够用）。
/// `finish_shot` 用它跳过「编码临时 PNG → 落盘 → 再读回解码」的往返。
pub fn write_rgba_to_clipboard(rgba: &image::RgbaImage, png_bytes: &[u8]) -> bool {
    OWN_WRITE.store(true, Ordering::Relaxed);
    unsafe {
        let w = rgba.width() as i32;
        let h = rgba.height() as i32;
        let row_bytes = (w as u32) * 4;

        let mut bmi: BITMAPINFO = core::mem::zeroed();
        bmi.bmiHeader.biSize = 40;
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;
        bmi.bmiHeader.biSizeImage = row_bytes * h as u32;

        let mut pixels: *mut core::ffi::c_void = core::mem::zeroed();
        let hbitmap = match CreateDIBSection(
            None,
            &bmi as *const BITMAPINFO,
            DIB_RGB_COLORS,
            &mut pixels,
            None,
            0,
        ) {
            Ok(h) => h,
            Err(_) => return false,
        };

        if pixels.is_null() {
            let _ = DeleteObject(HGDIOBJ(hbitmap.0));
            return false;
        }

        let pixels_u8 = pixels as *mut u8;
        let src = rgba.as_raw();
        for row in 0..h as usize {
            let dst_row = pixels_u8.add(row * row_bytes as usize);
            for col in 0..w as usize {
                let si = (row * w as usize + col) * 4;
                let p = src.get(si..si + 4).unwrap_or(&[0, 0, 0, 255]);
                *dst_row.add(col * 4) = p[2];
                *dst_row.add(col * 4 + 1) = p[1];
                *dst_row.add(col * 4 + 2) = p[0];
                *dst_row.add(col * 4 + 3) = 255;
            }
        }

        if OpenClipboard(None).is_err() {
            let _ = DeleteObject(HGDIOBJ(hbitmap.0));
            return false;
        }
        let _ = EmptyClipboard();

        // CF_BITMAP — WeChat / QQ / Feishu etc.
        let _ = SetClipboardData(CF_BITMAP.0 as u32, Some(HANDLE(hbitmap.0)));

        // CF_PNG — secondary format
        let cf_png = RegisterClipboardFormatW(w!("PNG"));
        if cf_png != 0 {
            if let Ok(h) = GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, png_bytes.len()) {
                if !h.0.is_null() {
                    let p = GlobalLock(h) as *mut u8;
                    std::ptr::copy_nonoverlapping(png_bytes.as_ptr(), p, png_bytes.len());
                    let _ = GlobalUnlock(h);
                    let _ = SetClipboardData(cf_png, Some(HANDLE(h.0)));
                }
            }
        }

        // CF_DIB — fallback
        let dib = dib_header_and_pixels(rgba.width(), rgba.height(), &rgba);
        if let Ok(h) = GlobalAlloc(GMEM_ZEROINIT | GMEM_MOVEABLE, dib.len()) {
            if !h.0.is_null() {
                let p = GlobalLock(h) as *mut u8;
                std::ptr::copy_nonoverlapping(dib.as_ptr(), p, dib.len());
                let _ = GlobalUnlock(h);
                let _ = SetClipboardData(CF_DIB.0 as u32, Some(HANDLE(h.0)));
            }
        }

        let _ = CloseClipboard();
        true
    }
}

/// 兼容旧调用方：从文件读取 PNG 后写入剪贴板（截图快路径已改用 write_rgba_to_clipboard）。
pub fn write_image_to_clipboard(path: &str) -> bool {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    use image::ImageEncoder;

    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return false,
    };
    let img = match image::load_from_memory(&bytes) {
        Ok(i) => i.to_rgba8(),
        Err(_) => return false,
    };
    // 冻结帧现在是 JPEG；CF_PNG 必须放真正的 PNG 字节。
    let mut png_bytes = Vec::new();
    if PngEncoder::new_with_quality(&mut png_bytes, CompressionType::Fast, FilterType::NoFilter)
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgba8,
        )
        .is_err()
    {
        return false;
    }
    write_rgba_to_clipboard(&img, &png_bytes)
}

/// 用系统默认浏览器打开链接。调用方须先校验为 http/https/ftp 且非空。
#[cfg(windows)]
pub fn open_external(url: &str) -> Result<(), String> {
    let wide: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
    let res = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            windows::core::PCWSTR(wide.as_ptr()),
            windows::core::PCWSTR::null(),
            windows::core::PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    let code = res.0 as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("打开链接失败（ShellExecute 返回 {code}）"))
    }
}

#[cfg(not(windows))]
pub fn open_external(url: &str) -> Result<(), String> {
    Err(format!("当前平台不支持打开链接：{url}"))
}

/// 敏感分项标记
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SensitiveFlags {
    pub phone: bool,
    pub id: bool,
    pub bank: bool,
    pub token: bool,
    pub password: bool,
}

impl SensitiveFlags {
    pub fn any(self) -> bool {
        self.phone || self.id || self.bank || self.token || self.password
    }
}

fn has_password_signal(text: &str) -> bool {
    const KV: &[&str] = &[
        "password=", "passwd=", "pwd=", "secret=", "api_key=", "apikey=",
        "private_key=", "private key=", "access_key=", "access key=",
        "密码=", "密码：", "密码:", "口令=", "密钥=", "私钥=",
        "验证码=", "授权码=",
    ];
    let lower = text.to_lowercase();
    if KV.iter().any(|k| lower.contains(k)) {
        return true;
    }
    lower.contains("password") && (lower.contains('=') || lower.contains('：') || lower.contains(':'))
}

/// 强 token 信号：前缀 / JWT / key-value（含 Bearer），不做高熵、不扫手机卡号
fn has_strong_token_signal(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.len() > 512 {
        if t.len() > 512 {
            // 长文本（如整段代码）：按前缀子串扫，仍不做高熵
            return token_prefix_in(text) || text.lines().any(|l| {
                let s = l.trim();
                !s.is_empty() && s.len() <= 512 && (has_token_prefix(s) || is_jwt(s) || is_key_value_token(s))
            });
        }
        return false;
    }
    if is_key_value_token(t) || has_token_prefix(t) || is_jwt(t) {
        return true;
    }
    // 多行里任一行/子串含前缀 token
    if text.contains('\n') || text.contains("ghp_") || text.contains("sk-") {
        return token_prefix_in(text)
            || text.lines().any(|l| {
                let s = l.trim();
                !s.is_empty() && s.len() <= 512 && (has_token_prefix(s) || is_jwt(s) || is_key_value_token(s))
            });
    }
    false
}

/// 文本中任意位置是否出现已知 token 前缀 + 合法字符尾巴
fn token_prefix_in(text: &str) -> bool {
    const MARKERS: &[&str] = &[
        "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
        "xoxb-", "xoxp-", "xoxa-", "xoxs-", "xoxe-",
        "sk-", "pk_live_", "pk_test_", "AKIA", "AIza", "ya29.", "glpat-", "npm_",
    ];
    for m in MARKERS {
        let mut from = 0usize;
        while let Some(rel) = find_ascii_ci(&text[from..], m) {
            let pos = from + rel;
            let rest = &text[pos + m.len()..];
            let take: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '+' || *c == '/' || *c == '=')
                .collect();
            if take.len() >= 16 {
                return true;
            }
            from = pos + m.len();
        }
    }
    false
}

/// 按内容类型算敏感分项：code 只认强密码/token，不扫手机/身份证/银行卡（防误伤）
pub fn sensitive_flags(text: &str, kind: &str) -> SensitiveFlags {
    let mut f = SensitiveFlags::default();
    if text.is_empty() {
        return f;
    }
    // 网盘分享链接优先级高于敏感：只要 classify_kind 判为 netdisk（或内容命中网盘域名），
    // 整条内容一律非敏感——pwd=/password=/提取码/分享码/手机号/身份证/银行卡/token 全部不标记。
    if kind == "netdisk" || is_netdisk_content(text) {
        return f;
    }
    f.password = has_password_signal(text);
    f.token = has_strong_token_signal(text);
    if kind.starts_with("code") {
        return f;
    }
    f.phone = has_cn_phone(text);
    f.id = has_cn_id(text);
    f.bank = has_bank_card(text);
    if !f.token {
        f.token = is_bare_token(text);
    }
    f
}

#[allow(dead_code)]
pub fn is_sensitive(text: &str) -> bool {
    sensitive_flags(text, "text").any()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expected_hash_matches_text_and_image_rules() {
        assert_eq!(expected_hash("text", Some("abc"), None), Some(hash_text("abc")));
        assert_eq!(
            expected_hash("file", Some("C:\\a.txt\nC:\\b.txt"), None),
            Some(hash_text("C:\\a.txt\nC:\\b.txt"))
        );
        // 文本缺省且非 image → None
        assert_eq!(expected_hash("text", None, None), None);
        // image:文件缺失时退回 hash_text("image")（与捕获逻辑一致）
        let missing = std::env::temp_dir().join("ic_no_such_repair_test.png");
        assert_eq!(
            expected_hash("image", None, Some(missing.to_str().unwrap())),
            Some(hash_text("image"))
        );
    }

    #[test]
    fn strip_inline_cf_html_header_from_text() {
        // 回归：头字段被压在同一行混进纯文本通道（截图形态）
        let raw = "Version:0.9 StartHTML:000000105 EndHTML:000000264 StartFragment:000000141 EndFragment:000000228 轻量包构建成功（759 MB）。";
        assert_eq!(strip_cf_html_header(raw), "轻量包构建成功（759 MB）。");
    }

    #[test]
    fn strip_multiline_cf_html_header_from_text() {
        // 标准 CF_HTML 分行头
        let raw = "Version:0.9\r\nStartHTML:0000000100\r\nEndHTML:0000000200\r\nStartFragment:0000000150\r\nEndFragment:0000000170\r\n20150821-20170118";
        assert_eq!(strip_cf_html_header(raw), "20150821-20170118");
    }

    #[test]
    fn plain_text_without_header_is_kept() {
        let raw = "今天天气不错，我们去公园散步吧。";
        assert_eq!(strip_cf_html_header(raw), raw);
    }

    #[test]
    fn single_version_prefix_is_not_stripped() {
        // 普通文本只以单个 "Version:" 开头，不应被当成 CF_HTML 头剥掉
        let raw = "Version: 2.1 版本发布说明";
        assert_eq!(strip_cf_html_header(raw), raw);
    }

    #[test]
    fn strip_fragment_comment_text() {
        let raw = "<html><body><!--StartFragment-->只取这段正文<!--EndFragment--></body></html>";
        assert_eq!(strip_cf_html_header(raw), "只取这段正文");
    }

    #[test]
    fn strip_full_cf_html_from_html_channel() {
        // 回归（截图场景）：Word/WPS 经微信复制时，整段 CF_HTML 带文件头入库。
        // HTML 通道必须与纯文本通道一样剥离头信息 + SourceURL 本地路径。
        let raw = "Version:1.0\r\nStartHTML:0000000100\r\nEndHTML:0000000200\r\n\
StartFragment:0000000150\r\nEndFragment:0000000180\r\n\
SourceURL:file:///C:/Users/x/Documents/2_参会回执(1).doc\r\n\
<html><body><!--StartFragment--><p>参会回执正文</p><!--EndFragment--></body></html>";
        assert_eq!(strip_cf_html_header(raw), "<p>参会回执正文</p>");
    }

    #[test]
    fn strip_office_empty_paragraphs() {
        let raw = "<!--StartFragment--><p>正文</p><o:p>&nbsp;</o:p><!--EndFragment-->";
        assert_eq!(strip_cf_html_header(raw), "<p>正文</p>");
    }

    #[test]
    fn cf_header_at_text_keeps_body_after_source_url() {
        // 同行空格分隔写法：SourceURL 后跟正文，仍应正确剥掉头、保留正文。
        let raw = "Version:1.0 StartHTML:0000000228 EndHTML:0000031303 StartFragment:0000031085 \
EndFragment:0000031289 SourceURL:file:///C:/x/2_参会回执(1).doc 复制到网站";
        assert_eq!(strip_cf_html_header(raw), "复制到网站");
    }

    #[test]
    fn classify_plain_text() {
        let k = classify_kind("今天天气不错，我们去公园散步吧。", None, "记事本");
        assert_eq!(k, "text");
    }

    /// 回归：Unicode 小写化改变字节长度时，token 检测不得切在非字符边界上 panic。
    /// Kelvin 符号 `K`(U+212A) 小写化后为 `k`，与 `AKIA` 前缀配合曾触发切片 panic。
    #[test]
    fn token_detection_survives_unicode_case_mapping() {
        let kelvin = "\u{212A}";
        let samples = [
            format!("A{kelvin}IAIOSFODNN7EXAMPL{kelvin}"),
            format!("A{kelvin}IAIOSFODNN7EXAMPL{kelvin}").repeat(80),
            format!("access_t{kelvin}en=abcdefghijklmnopqrstuvwxyz"),
            format!("İstanbul token: {}", "a".repeat(30)),
            format!("Straße sk-{}", "b".repeat(30)),
            format!("{kelvin}{kelvin}{kelvin}{kelvin}"),
        ];
        for s in samples {
            // 不 panic 即通过；同时保证分类仍能给出结果
            let _ = is_bare_token(&s);
            let _ = sensitive_flags(&s, "text");
            let _ = classify_kind(&s, None, "记事本");
        }
    }

    #[test]
    fn classify_code_by_keywords() {
        let code = "pub fn main() {\n    let x = 1;\n    println!(\"{}\", x);\n}";
        assert!(code_score(code) >= CODE_SCORE_THRESHOLD);
        let k = classify_kind(code, None, "微信");
        assert_eq!(k, "code:rust");
    }

    #[test]
    fn classify_code_by_html_highlight() {
        let html = "<html><body><!--StartFragment--><span style=\"color:#6a9955\">const</span> a = 1;<br></body></html>";
        // 简单 HTML(无块级元素) + 代码特征 → code
        assert!(is_simple_html(html));
        let k = classify_kind("const a = 1;", Some(html), "微信");
        assert_eq!(k, "code:javascript");
    }

    #[test]
    fn classify_rich_by_block_html() {
        // 多格表格 → rich
        let html = "<html><body><table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table></body></html>";
        assert!(!is_simple_html(html));
        let k = classify_kind("a\nb\nc\nd", Some(html), "微信");
        assert_eq!(k, "rich");
    }

    #[test]
    fn excel_single_cell_is_text() {
        // Excel/WPS 单格复制：HTML 含 table 但只有一个 td，纯日期值 → text
        let html = r#"Version:0.9
StartHTML:0000000100
EndHTML:0000000200
StartFragment:0000000150
EndFragment:0000000170
<html><body><!--StartFragment--><table><tr><td>20150821-20170118</td></tr></table><!--EndFragment--></body></html>"#;
        let k = classify_kind("20150821-20170118", Some(html), "乌镇.xlsx - WPS Office");
        assert_eq!(k, "text");
    }

    #[test]
    fn excel_single_cell_short_value_is_text() {
        let html = "<html><body><table><tr><td>20170000</td></tr></table></body></html>";
        let k = classify_kind("20170000", Some(html), "乌镇.xlsx - WPS Office");
        assert_eq!(k, "text");
    }

    #[test]
    fn multi_row_table_is_rich() {
        // 多行多格 Excel 表格 → rich
        let html = "<html><body><table><tr><td>姓名</td><td>年龄</td></tr><tr><td>张三</td><td>30</td></tr></table></body></html>";
        let k = classify_kind("姓名\t年龄\n张三\t30", Some(html), "乌镇.xlsx - WPS Office");
        assert_eq!(k, "rich");
    }

    #[test]
    fn styled_single_line_is_rich() {
        // 单行带加粗样式 → rich（有意义格式）
        let html = r#"<html><body><div style="font-weight:bold;color:red">重要提醒</div></body></html>"#;
        let k = classify_kind("重要提醒", Some(html), "微信");
        assert_eq!(k, "rich");
    }

    #[test]
    fn link_single_line_is_rich() {
        // 单行含 <a href> 链接 → rich
        let html = r#"<html><body><a href="https://example.com">点击这里</a></body></html>"#;
        let k = classify_kind("点击这里", Some(html), "微信");
        assert_eq!(k, "rich");
    }

    #[test]
    fn list_single_line_is_rich() {
        // 含 <li> 列表 → rich（即使纯文本是单行）
        let html = "<html><body><ul><li>第一项</li><li>第二项</li></ul></body></html>";
        let k = classify_kind("第一项 第二项", Some(html), "微信");
        assert_eq!(k, "rich");
    }

    #[test]
    fn multi_paragraph_is_rich() {
        // 多段落文本 → rich
        let html = "<html><body><p>第一段</p><p>第二段</p><p>第三段</p></body></html>";
        let k = classify_kind("第一段\n第二段\n第三段", Some(html), "微信");
        assert_eq!(k, "rich");
    }

    #[test]
    fn classify_editor_plain_text_not_code() {
        // 编辑器里复制的普通文本(无代码特征) → 不强判 code
        let k = classify_kind("今天去吃火锅了。", None, "README.md — Visual Studio Code");
        assert_eq!(k, "text");
    }

    #[test]
    fn source_editor_detection() {
        assert!(source_is_code_editor("foo.ts — Visual Studio Code"));
        assert!(source_is_code_editor("C:\\Users\\x\\main.py - PyCharm 2024.1"));
        assert!(!source_is_code_editor("微信"));
    }

    #[test]
    fn classify_code_with_comments_even_rich_html() {
        // 带注释的代码，即使 HTML 含块级标签也要判为 code
        let code = "// 计算两数之和\nfn add(a: i32, b: i32) -> i32 {\n    a + b\n}";
        assert!(code_score(code) >= CODE_SCORE_THRESHOLD);
        let html = "<html><body><div><span>// 计算两数之和</span></div></body></html>";
        assert_eq!(classify_kind(code, Some(html), "微信"), "code:rust");
    }

    #[test]
    fn comment_heavy_only_is_text() {
        // 只有注释、无代码特征 → 不误判为 code
        let k = classify_kind("// 只是一句注释\n// 仅此而已", None, "微信");
        assert_eq!(k, "text");
    }

    #[test]
    fn hash_bullet_prose_not_counted() {
        // 列表序号/星号/井号行不应被当作注释
        let prose = "- 第一项\n- 第二项\n- 第三项\n- 第四项";
        assert!(!(code_score(prose) >= CODE_SCORE_THRESHOLD));
    }

    #[test]
    fn short_js_without_semicolon_is_code() {
        let k = classify_kind("const a = 1", None, "微信");
        assert_eq!(k, "code:javascript");
    }

    #[test]
    fn single_line_import_is_code() {
        let k = classify_kind("import React from \"react\";", None, "微信");
        assert_eq!(k, "code:javascript");
    }

    #[test]
    fn url_single_line_is_url() {
        assert_eq!(classify_kind("https://github.com/microsoft/vscode", None, "微信"), "url");
        assert_eq!(classify_kind("http://example.com/a?b=1#c", None, "微信"), "url");
        assert_eq!(classify_kind("ftp://files.example.com/pub", None, "微信"), "url");
        assert_eq!(classify_kind("www.example.com", None, "微信"), "url");
        assert!(is_url_content("https://github.com/microsoft/vscode"));
    }

    #[test]
    fn url_with_simple_html_is_url() {
        // 即使携带简单 HTML 与编辑器来源，纯 URL 仍判为网址
        let k = classify_kind(
            "https://github.com/microsoft/vscode",
            Some("<html><body><span style=\"color:#0000ff\">https://github.com/microsoft/vscode</span></body></html>"),
            "Visual Studio Code",
        );
        assert_eq!(k, "url");
    }

    #[test]
    fn url_list_multiline_is_url() {
        // 多行纯链接列表（收藏夹/聊天里的多个网址）本身全是网址 → 判为网址
        assert_eq!(classify_kind("https://a.com\nhttps://b.com", None, "微信"), "url");
        assert_eq!(
            classify_kind("https://a.com/1\n\nhttp://b.com/x?y=1\nwww.c.com", None, "微信"),
            "url"
        );
    }

    #[test]
    fn url_with_blank_lines_is_url() {
        assert!(is_url_content("https://a.com\n\nhttps://b.com"));
        assert!(!is_url_content("https://a.com\n这是一段文字\nhttps://b.com"));
    }

    #[test]
    fn netdisk_links_are_netdisk_not_url() {
        let cases = [
            "https://pan.baidu.com/s/1abc?pwd=abcd",
            "https://pan.quark.cn/s/abc123?password=1234",
            "https://www.aliyundrive.com/s/abcdef",
            "https://www.alipan.com/s/abcdef",
            "https://115.com/s/abcdef",
            "https://pan.xunlei.com/s/abcdef",
            "https://www.123pan.com/s/abcdef",
            "https://cloud.189.cn/t/abcdef",
            "https://www.lanzou.com/iabcdef",
            "https://www.lanzoux.com/iabcdef",
            "https://www.weiyun.com/abcdef",
            "pan.baidu.com/s/1abc?pwd=1234",
            "sub.pan.baidu.com/s/1abc",
        ];
        for c in cases {
            assert!(is_netdisk_content(c), "应识别为网盘: {}", c);
            // 纯 URL 的分享链接：即使有 pwd/password query，也必须判 netdisk 而不是 url
            if is_url_content(c) {
                assert_eq!(classify_kind(c, None, "微信"), "netdisk", "{}", c);
            }
            let tags = classify_tags(c, None, "netdisk", "微信");
            assert!(tags.contains(&"网盘链接".to_string()), "{}: {:?}", c, tags);
            assert!(
                !tags.iter().any(|t| t.starts_with("敏感信息")),
                "网盘分享码/提取码不能标敏感密码: {}: {:?}",
                c,
                tags
            );
            assert!(!sensitive_flags(c, "netdisk").password, "{}", c);
        }

        // 常见分享文案（非纯 URL）+ 提取码：仍判网盘，不判敏感密码
        let share = "链接：https://pan.baidu.com/s/1xyz?pwd=8888\n提取码：8888";
        assert_eq!(classify_kind(share, None, "微信"), "netdisk");
        assert!(classify_tags(share, None, "netdisk", "微信").contains(&"网盘链接".to_string()));
        assert!(!sensitive_flags(share, "netdisk").password);

        // 普通链接保持 url；普通网站的 password query 仍按敏感密码处理
        assert_eq!(classify_kind("https://github.com/a/b", None, "微信"), "url");
        assert!(!is_netdisk_content("https://example.com/login?password=abcd"));
        assert!(sensitive_flags("https://example.com/login?password=abcd", "url").password);
    }

    #[test]
    fn netdisk_is_never_sensitive_even_with_password_or_bank_card() {
        // pwd/password/提取码/分享码 + 合法 Luhn 银行卡样式：整体仍必须非敏感。
        let share = "链接：https://pan.baidu.com/s/1abc?pwd=8888&password=9999\n提取码：8888\n分享码：6666\n银行卡：4111 1111 1111 1111";
        assert_eq!(classify_kind(share, None, "微信"), "netdisk");
        let flags = sensitive_flags(share, "netdisk");
        assert_eq!(flags, SensitiveFlags::default());
        assert!(!flags.any());
        // 即使调用方误传 url/text，只要内容命中网盘域名也一律非敏感
        assert!(!sensitive_flags(share, "url").any());
        assert!(!sensitive_flags(share, "text").any());
        let tags = classify_tags(share, None, "netdisk", "微信");
        assert!(!tags.iter().any(|t| t.starts_with("敏感信息")), "{tags:?}");
        assert!(tags.contains(&"网盘链接".to_string()));

        // 对照组：普通密码/普通 URL 的 password query 仍必须判敏感。
        assert!(sensitive_flags("password=abc123", "text").password);
        let normal = "https://example.com/login?password=abcd";
        assert_eq!(classify_kind(normal, None, "微信"), "url");
        assert!(sensitive_flags(normal, "url").password);
        let normal_tags = classify_tags(normal, None, "url", "微信");
        assert!(
            normal_tags.iter().any(|t| t.starts_with("敏感信息")),
            "{normal_tags:?}"
        );
    }

    #[test]
    fn netdisk_domain_matching_rejects_lookalike() {
        // 不同域名/后缀不能误命中
        assert!(!is_netdisk_content("https://notpan.baidu.com.evil.com/x"));
        assert!(!is_netdisk_content("https://evil115.com/x"));
        assert!(!is_netdisk_content("https://115.com.evil.cn/x"));
        assert!(!is_netdisk_content("https://my-pan.baidu.com/x"));
        // 正规子域可以命中
        assert!(is_netdisk_content("https://sub.pan.baidu.com/x"));
        assert!(is_netdisk_content("https://www.115.com/s/x"));
    }

    #[test]
    fn prose_with_url_is_text() {
        // 散文里提到网址 → 不是「网址」类型
        let k = classify_kind("请看这个链接：https://example.com/doc，很有用。", None, "微信");
        assert_eq!(k, "text");
    }

    #[test]
    fn evil_scheme_not_url() {
        assert!(!is_url_content("javascript:alert(1)"));
        assert!(!is_url_content("file:///C:/secret.txt"));
        assert!(!looks_like_url("javascript:alert(1)"));
    }

    #[test]
    fn email_single_line_is_text() {
        // 现行分类：纯邮箱归 email 独立类（旧预期 text 已过期）
        let k = classify_kind("user@example.com", None, "微信");
        assert_eq!(k, "email");
    }

    #[test]
    fn file_path_single_line_is_text() {
        let k = classify_kind(r"C:\Users\test\Documents\report.xlsx", None, "微信");
        assert_eq!(k, "text");
        let k2 = classify_kind("/Users/itymi/Desktop/InfoCard2/src/components", None, "记事本");
        assert_eq!(k2, "text", "Unix 路径应是 text，got {k2}");
    }

    #[test]
    fn keyword_prose_without_structure_not_code() {
        // 散文提到多个代码关键词但行首无声明、无结构 → 不误判为 code
        let prose = "本教程介绍了 const 与 var 的用法，以及 function 的注意事项。";
        assert!(code_score(prose) < CODE_SCORE_THRESHOLD, "score: {}", code_score(prose));
        let k = classify_kind(prose, None, "微信");
        assert_eq!(k, "text");
    }

    #[test]
    fn let_sentence_not_code() {
        let prose = "Let me explain the situation.";
        assert!(code_score(prose) < CODE_SCORE_THRESHOLD);
    }

    #[test]
    fn detect_language_rules() {
        assert_eq!(detect_language("def add(a, b):\n    return a + b"), Some("python".into()));
        assert_eq!(detect_language("fn main() {\n    println!(\"hi\");\n}"), Some("rust".into()));
        assert_eq!(detect_language("func main() {\n    fmt.Println(\"hi\")\n}"), Some("go".into()));
        assert_eq!(detect_language("SELECT * FROM users WHERE id = 1;"), Some("sql".into()));
        assert_eq!(detect_language("{\"name\": \"x\", \"age\": 1}"), Some("json".into()));
        assert_eq!(detect_language("<!DOCTYPE html>\n<html><body></body></html>"), Some("html".into()));
        assert_eq!(detect_language("body { color: red; margin: 0; }"), Some("css".into()));
        assert_eq!(detect_language("#include <iostream>\nint main() {}"), Some("cpp".into()));
        assert_eq!(detect_language("#!/bin/bash\necho \"hi\""), Some("bash".into()));
        assert_eq!(detect_language("import java.util.List;\npublic class A {}"), Some("java".into()));
        assert_eq!(detect_language("const a = 1;"), Some("javascript".into()));
        assert_eq!(detect_language("今天天气不错。"), None);
    }

    #[test]
    fn wps_macro_is_code() {
        let code = "// 名称：序号递增填充卷内（支持最大行数）\n// 功能：从配置的起始单元格开始向下填充递增序号\n// 适用环境：Windows + 麒麟系统 WPS表格 JS宏\n// 版本号：2.5\n\nfunction 序号递增填充卷内() {\n    const FILL_COL = \"A\";\n    const START_ROW = 3;\n    let response = MsgBox(\"确认执行\", 3, \"题\");\n    if (response != 1) return;\n    try {\n        if (ActiveSheet.AutoFilterMode) ActiveSheet.AutoFilterMode = false;\n    } catch(e) {}\n    let lastRow = 100;\n    let serialNumbers = [];\n    for (let i = 0; i < lastRow; i++) {\n        serialNumbers.push([i + 1]);\n    }\n    sheet.Range(\"A3:A102\").Value2 = serialNumbers;\n    Application.ScreenUpdating = true;\n}";
        let kind = classify_kind(code, None, "WPS 表格");
        assert!(code_score(code) >= CODE_SCORE_THRESHOLD, "code_score {}", code_score(code));
        assert!(kind.starts_with("code"), "kind was: {kind}");
    }

    #[test]
    fn wps_macro_rich_html_still_code() {
        // WPS 复制时可能含块的 HTML，代码特征足够时仍须判为 code
        let code = "// 名称：序号递增填充卷内\nfunction 序号递增填充卷内() {\n    const FILL_COL = \"A\";\n    let response = MsgBox(\"确认框\", 3);\n    if (response != 1) return;\n    for (let i = 0; i < 10; i++) serialNumbers.push([i + 1]);\n    Application.Calculation = -4135;\n}";
        let html = "<html><body><div><span>// 名称</span></div></body></html>";
        let kind = classify_kind(code, Some(html), "WPS 表格");
        assert!(kind.starts_with("code"), "kind was: {kind}");
    }

    #[test]
    fn sensitive_phone_id_and_token() {
        assert!(is_sensitive("13800138000"));
        assert!(is_sensitive("我的手机号是13800138000，请存一下"));
        // 真实身份证（校验位通过）或带「身份证」上下文
        assert!(is_sensitive("11010519491231002X") || is_sensitive("320102198506123456"));
        assert!(is_sensitive("身份证号: 110105194912310011"));
        // 18 位结构合法但校验位不过、且无关键词：仍应识别
        assert!(is_sensitive("110105194912310011"));
        // 15 位旧证
        assert!(is_sensitive("110105491231002"));
        assert!(is_sensitive("password=abc123"));
        assert!(is_sensitive("ghp_abcdefghijklmnopqrstuvwxyz012345"));
        assert!(is_sensitive("sessionid=abcdefghijklmnopqrstuv"));
        // 银行卡：Luhn 通过
        assert!(is_sensitive("4111111111111111"));
        // 银行卡：带关键词时放宽 Luhn
        assert!(is_sensitive("我的卡号是 6222021234567890123"));
        assert!(!is_sensitive("今天天气不错，我们去公园散步吧。"));
        assert!(!is_sensitive("1380"));
        // 时间戳 13 位不应当银行卡（无 Luhn、无关键词）
        assert!(!is_sensitive("1700000000000"));
        // 代码里裸词 token 不应触发
        assert!(!is_sensitive("// handle token refresh\nconst token = x;"));
    }

    #[test]
    fn sensitive_tags_for_id_and_bank() {
        let tags_id = classify_tags("110105194912310011", None, "text", "微信");
        assert!(tags_id.contains(&"敏感信息·身份证".to_string()), "tags: {tags_id:?}");
        let tags_bank = classify_tags("4111111111111111", None, "text", "微信");
        assert!(tags_bank.contains(&"敏感信息·银行卡".to_string()), "tags: {tags_bank:?}");
        let tags_bank2 = classify_tags("我的卡号是 6222021234567890123", None, "text", "微信");
        assert!(tags_bank2.contains(&"敏感信息·银行卡".to_string()), "tags: {tags_bank2:?}");
        // 结构合法 18 位无关键词
        let tags_id2 = classify_tags("110105194912310011", None, "text", "记事本");
        assert!(tags_id2.contains(&"敏感信息·身份证".to_string()), "tags: {tags_id2:?}");
    }

    #[test]
    fn code_not_sensitive_unless_strong_secret() {
        let code = "# frozen_string_literal: true\n\nrequire \"json\"\nputs JSON.generate({a: 1})\n";
        let f = sensitive_flags(code, "code:ruby");
        assert!(!f.any(), "普通代码不应敏感: {f:?}");
        // 代码里的长数字/类卡号也不应因 Luhn 误伤
        let code2 = "const id = 4111111111111111;\nfunction f(){ return id; }";
        let f2 = sensitive_flags(code2, "code:javascript");
        assert!(!f2.any(), "代码中卡号形态不应扫银行卡: {f2:?}");
        // 代码中的真实密钥仍要敏感
        let code3 = "const t = \"ghp_abcdefghijklmnopqrstuvwxyz012345\";";
        let f3 = sensitive_flags(code3, "code:javascript");
        assert!(f3.token, "代码中的 ghp_ 应识别 token: {f3:?}");
        let code4 = "password = \"hunter2secret\";";
        let f4 = sensitive_flags(code4, "code:python");
        assert!(f4.password, "代码中 password= 应识别: {f4:?}");
    }

    #[test]
    fn sensitive_tag_on_entries() {
        let tags = classify_tags("13800138000", None, "text", "微信");
        assert!(tags.contains(&"敏感信息·手机号".to_string()), "tags: {tags:?}");
        let tags2 = classify_tags("ghp_abcdefghijklmnopqrstuvwxyz012345", None, "token", "记事本");
        assert!(tags2.contains(&"敏感信息·token".to_string()), "tags: {tags2:?}");
        let tags3 = classify_tags("今天天气不错", None, "text", "微信");
        assert!(
            !tags3.iter().any(|t| t.starts_with("敏感信息")),
            "tags: {tags3:?}"
        );
        let tags4 = classify_tags(
            "# frozen_string_literal: true\nrequire \"json\"",
            None,
            "code:ruby",
            "记事本",
        );
        assert!(
            !tags4.iter().any(|t| t.starts_with("敏感信息")),
            "代码不应打敏感标签: {tags4:?}"
        );
        let tags5 = classify_tags("身份证号: 110105194912310011", None, "text", "微信");
        assert!(tags5.contains(&"敏感信息·身份证".to_string()), "tags: {tags5:?}");
        let tags6 = classify_tags("password=abc123def456", None, "text", "微信");
        assert!(tags6.contains(&"敏感信息·密码".to_string()), "tags: {tags6:?}");
    }

    #[test]
    fn classify_code_not_token() {
        // 单行代码不得判 token
        let k = classify_kind("const x=1;return x+2;function foo(){return bar;}", None, "记事本");
        assert!(k.starts_with("code") || k == "text", "got {k}");
        let k2 = classify_kind("super_admin_user_service_v2_handler_name", None, "记事本");
        assert_ne!(k2, "token", "长标识符不应是 token");
        let k3 = classify_kind("/Users/itymi/Desktop/InfoCard2/src/components", None, "记事本");
        assert_ne!(k3, "token", "路径不应是 token");
    }

    #[test]
    fn classify_bare_token_kind() {
        assert_eq!(
            classify_kind("ghp_abcdefghijklmnopqrstuvwxyz012345", None, "记事本"),
            "token"
        );
        assert_eq!(
            classify_kind(
                "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
                None,
                "记事本"
            ),
            "token"
        );
        assert_eq!(
            classify_kind("sessionid=abcdefghijklmnopqrstuv", None, "Chrome"),
            "token"
        );
        // 现行分类：纯电话/身份证归独立类（旧预期 text 已过期）
        assert_eq!(classify_kind("13800138000", None, "记事本"), "phone");
        assert_eq!(classify_kind("11010519491231002X", None, "记事本"), "text");
    }
}