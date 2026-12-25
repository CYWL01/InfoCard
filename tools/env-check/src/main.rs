// InfoCard 环境自检 —— 检查新电脑是否具备从源码构建/运行本项目的条件
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const RESET: &str = "\x1b[0m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const GREEN: &str = "\x1b[92m";
const YELLOW: &str = "\x1b[93m";
const RED: &str = "\x1b[91m";
const CYAN: &str = "\x1b[96m";

static VT: AtomicBool = AtomicBool::new(false);

#[link(name = "kernel32")]
extern "system" {
    fn GetStdHandle(n_std_handle: i32) -> *mut core::ffi::c_void;
    fn GetConsoleMode(h: *mut core::ffi::c_void, mode: *mut u32) -> i32;
    fn SetConsoleMode(h: *mut core::ffi::c_void, mode: u32) -> i32;
    fn GetDiskFreeSpaceExW(
        dir: *const u16,
        avail: *mut u64,
        total: *mut u64,
        free: *mut u64,
    ) -> i32;
    fn SetConsoleTitleW(title: *const u16) -> i32;
}

fn set_title(t: &str) {
    let w = width_str(OsStr::new(t));
    unsafe {
        SetConsoleTitleW(w.as_ptr());
    }
}

fn enable_vt() -> bool {
    unsafe {
        let h = GetStdHandle(-11);
        if h.is_null() {
            return false;
        }
        let mut mode: u32 = 0;
        if GetConsoleMode(h, &mut mode) == 0 {
            return false;
        }
        SetConsoleMode(h, mode | 0x0004) != 0
    }
}

fn paint(code: &str, text: &str) -> String {
    if VT.load(Ordering::Relaxed) {
        format!("{code}{text}{RESET}")
    } else {
        text.to_string()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Lv {
    Ok,
    Warn,
    Fail,
    Info,
}

struct Item {
    lv: Lv,
    name: String,
    detail: String,
    hint: Option<String>,
}

impl Item {
    fn new(lv: Lv, name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            lv,
            name: name.into(),
            detail: detail.into(),
            hint: None,
        }
    }
    fn hint(mut self, h: impl Into<String>) -> Self {
        self.hint = Some(h.into());
        self
    }
}

fn disp_width(s: &str) -> usize {
    s.chars()
        .map(|c| {
            let u = c as u32;
            if u >= 0x1100
                && (u <= 0x115F
                    || (0x2E80..=0xA4CF).contains(&u)
                    || (0xAC00..=0xD7A3).contains(&u)
                    || (0xF900..=0xFAFF).contains(&u)
                    || (0xFE30..=0xFE6F).contains(&u)
                    || (0xFF00..=0xFF60).contains(&u)
                    || (0xFFE0..=0xFFE6).contains(&u)
                    || (0x1F300..=0x1FAFF).contains(&u))
            {
                2
            } else {
                1
            }
        })
        .sum()
}

fn pad_name(name: &str, target: usize) -> String {
    let w = disp_width(name);
    let mut s = name.to_string();
    if w < target {
        s.push_str(&" ".repeat(target - w));
    } else {
        s.push(' ');
    }
    s
}

fn print_item(it: &Item) {
    let (tag, color) = match it.lv {
        Lv::Ok => ("✔", GREEN),
        Lv::Warn => ("!", YELLOW),
        Lv::Fail => ("✘", RED),
        Lv::Info => ("·", DIM),
    };
    println!(
        "  {} {} {}",
        paint(color, tag),
        pad_name(&it.name, 20),
        it.detail
    );
    if let Some(h) = &it.hint {
        for (i, line) in h.lines().enumerate() {
            let mark = if i == 0 { "→" } else { " " };
            println!("    {} {}", paint(DIM, mark), paint(DIM, line));
        }
    }
}

fn flush(items: &[Item], printed: &mut usize) {
    for it in &items[*printed..] {
        print_item(it);
    }
    *printed = items.len();
}

fn run(exe: &str, args: &[&str]) -> Option<(bool, String)> {
    let out = Command::new(exe)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let mut s = String::new();
    s.push_str(&String::from_utf8_lossy(&out.stdout));
    s.push_str(&String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), s.trim().to_string()))
}

fn run_first(cands: &[&str], args: &[&str]) -> Option<(bool, String)> {
    for c in cands {
        if let Some(r) = run(c, args) {
            return Some(r);
        }
    }
    None
}

fn nums(s: &str) -> Vec<u32> {
    let mut v = Vec::new();
    for tok in s.split(|c: char| !c.is_ascii_digit()) {
        if tok.is_empty() {
            continue;
        }
        // 只取合理的短数字，避免把提交哈希里的长串当版本号
        if tok.len() <= 3 {
            v.push(tok.parse::<u32>().unwrap_or(0));
        }
    }
    v
}

fn width_str(bytes: &OsStr) -> Vec<u16> {
    let mut w: Vec<u16> = bytes.encode_wide().collect();
    w.push(0);
    w
}

fn avail_gb(dir: &Path) -> Option<u64> {
    let w = width_str(dir.as_os_str());
    let mut avail: u64 = 0;
    let mut total: u64 = 0;
    let mut free: u64 = 0;
    let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut avail, &mut total, &mut free) };
    if ok == 0 {
        None
    } else {
        Some(avail / (1024 * 1024 * 1024))
    }
}

fn find_project() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(c) = std::env::current_dir() {
        starts.push(c);
    }
    if let Ok(p) = std::env::current_exe() {
        if let Some(d) = p.parent() {
            starts.push(d.to_path_buf());
        }
    }
    for s in starts {
        let mut cur: Option<&Path> = Some(&s);
        for _ in 0..5 {
            match cur {
                Some(d) => {
                    if d.join("package.json").exists() && d.join("src-tauri").exists() {
                        return Some(d.to_path_buf());
                    }
                    cur = d.parent();
                }
                None => break,
            }
        }
    }
    None
}

fn first_sub_dir_exe(dir: &Path, exe: &str) -> Option<(String, PathBuf)> {
    let rd = fs::read_dir(dir).ok()?;
    let mut best: Option<(Vec<u32>, String, PathBuf)> = None;
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if p.join(exe).exists() {
            let n = nums(&name);
            let cand = (n, name, p.clone());
            if best.as_ref().map(|b| cand.0 > b.0).unwrap_or(true) {
                best = Some(cand);
            }
        }
    }
    best.map(|(_, n, p)| (n, p))
}

fn webview2() -> Option<String> {
    let roots = [
        r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application",
        r"C:\Program Files\Microsoft\EdgeWebView\Application",
        r"C:\Program Files (x86)\Microsoft\Edge\Application",
        r"C:\Program Files\Microsoft\Edge\Application",
    ];
    for r in roots {
        if let Some((ver, _)) = first_sub_dir_exe(Path::new(r), "msedgewebview2.exe") {
            return Some(ver);
        }
        if let Some((ver, _)) = first_sub_dir_exe(Path::new(r), "msedge.exe") {
            return Some(format!("{ver}（仅 Edge）"));
        }
    }
    None
}

fn main() {
    VT.store(enable_vt(), Ordering::Relaxed);
    set_title("InfoCard 环境自检");
    let no_pause = std::env::args().any(|a| a == "--no-pause");

    let arch = std::env::consts::ARCH;
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let project = find_project();

    println!();
    println!(
        " {}  v1.1   {}",
        paint(BOLD, "InfoCard 环境自检"),
        paint(DIM, "检查这台电脑能否构建并运行本项目")
    );
    println!(
        " {}",
        paint(
            DIM,
            "────────────────────────────────────────────────────────────────────────"
        )
    );
    println!(
        "  架构 {}    目录 {}",
        arch,
        project
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| cwd.display().to_string())
    );
    println!();

    let mut items: Vec<Item> = Vec::new();
    let mut printed: usize = 0;

    // ── 1. 系统 ────────────────────────────────────────────────
    println!("{}", paint(CYAN, "1  系统"));
    if arch != "x86_64" {
        items.push(
            Item::new(
                Lv::Fail,
                "CPU 架构",
                format!("当前为 {arch}，项目只支持 x64"),
            )
            .hint("请在 64 位 Intel/AMD 电脑上构建，ARM 版 Windows 无法直接编译"),
        );
    } else {
        items.push(Item::new(Lv::Ok, "CPU 架构", "x64，符合要求"));
    }
    flush(&items, &mut printed);

    // ── 2. 编译环境 ────────────────────────────────────────────
    println!();
    println!("{}", paint(CYAN, "2  编译环境（缺一项就打不出安装包）"));

    // Node.js
    match run_first(&["node.exe", "node"], &["-v"]) {
        Some((true, out)) => {
            let v = nums(&out);
            let s = out.trim().to_string();
            let major = v.first().copied().unwrap_or(0);
            if major >= 20 {
                items.push(Item::new(Lv::Ok, "Node.js", format!("{s}  需要 ≥ 20")));
            } else if major >= 18 {
                items.push(
                    Item::new(Lv::Warn, "Node.js", format!("{s}  偏低（建议 22 LTS）"))
                        .hint("官方：https://nodejs.org 下载 LTS 覆盖安装\n\
                               国内：https://npmmirror.com/mirrors/node/ 或 https://mirrors.huaweicloud.com/nodejs/"),
                );
            } else {
                items.push(
                    Item::new(Lv::Fail, "Node.js", format!("{s}  版本过低，需要 ≥ 18"))
                        .hint("官方：https://nodejs.org 点绿色 LTS\n\
                               国内：https://npmmirror.com/mirrors/node/v22.20.0/node-v22.20.0-x64.msi\n\
                               （版本号可换最新的 v22.x；装完重开终端）"),
                );
            }
        }
        _ => items.push(
            Item::new(Lv::Fail, "Node.js", "未安装或不在 PATH")
                .hint("官方：https://nodejs.org 点绿色 LTS\n\
                       国内镜像：https://npmmirror.com/mirrors/node/ （选 v22.x 的 -x64.msi）\n\
                       装完必须重开终端才生效"),
        ),
    }

    // npm
    match run_first(&["npm.cmd", "npm"], &["-v"]) {
        Some((true, out)) => {
            let s = out.trim().to_string();
            let major = nums(&s).first().copied().unwrap_or(0);
            if major >= 9 {
                items.push(Item::new(Lv::Ok, "npm", s));
            } else {
                items.push(
                    Item::new(Lv::Warn, "npm", format!("{s}  偏低"))
                        .hint("npm install -g npm@latest --registry=https://registry.npmmirror.com"),
                );
            }
        }
        _ => items.push(
            Item::new(Lv::Fail, "npm", "未找到（通常随 Node.js 一起安装）")
                .hint("重装 Node.js 即可，勾选 npm 相关选项"),
        ),
    }

    // Rust
    let mut rustc_ok = false;
    match run_first(&["rustc.exe", "rustc"], &["-V"]) {
        Some((true, out)) => {
            rustc_ok = true;
            let s = out.trim().to_string();
            let v = nums(&s);
            let minor = v.get(1).copied().unwrap_or(0);
            let major = v.first().copied().unwrap_or(0);
            if major > 1 || (major == 1 && minor >= 77) {
                items.push(Item::new(Lv::Ok, "Rust rustc", s));
            } else {
                items.push(
                    Item::new(Lv::Warn, "Rust rustc", format!("{s}  版本偏旧（建议 ≥ 1.77）"))
                        .hint("rustup update stable"),
                );
            }
        }
        _ => items.push(
            Item::new(Lv::Fail, "Rust rustc", "未安装或不在 PATH")
                .hint("官方：https://rustup.rs 下载 rustup-init.exe，默认选项一路回车\n\
                       国内（推荐）：https://rsproxy.cn/rustup-init.exe\n\
                       装完重开终端；国内建议同时设镜像：\n\
                       setx RUSTUP_DIST_SERVER https://rsproxy.cn\n\
                       setx RUSTUP_UPDATE_ROOT https://rsproxy.cn/rustup"),
        ),
    }

    match run_first(&["cargo.exe", "cargo"], &["-V"]) {
        Some((true, out)) => items.push(Item::new(Lv::Ok, "Rust cargo", out.trim().to_string())),
        _ => items.push(
            Item::new(Lv::Fail, "Rust cargo", "未找到")
                .hint("同上，通过 rustup 安装；装完重开终端"),
        ),
    }

    if rustc_ok {
        match run("rustc", &["-vV"]) {
            Some((true, out)) => {
                let host = out
                    .lines()
                    .find(|l| l.starts_with("host:"))
                    .map(|l| l.trim_start_matches("host:").trim().to_string())
                    .unwrap_or_default();
                if host.contains("msvc") {
                    items.push(Item::new(Lv::Ok, "Rust 目标", host));
                } else if !host.is_empty() {
                    items.push(
                        Item::new(Lv::Warn, "Rust 目标", format!("{host}（不是 msvc）"))
                            .hint("rustup default stable-x86_64-pc-windows-msvc"),
                    );
                }
            }
            _ => {}
        }
    }

    // MSVC 构建工具（link.exe 的来源）
    let mut vc = false;
    let mut sdk = false;
    if let Some(vswhere) = vswhere_path() {
        let args = [
            "-latest",
            "-products",
            "*",
            "-requires",
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "-property",
            "installationPath",
        ];
        let out = Command::new(&vswhere)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .ok();
        if let Some(o) = out {
            let p = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if !p.is_empty() {
                vc = true;
                let msvc = Path::new(&p).join("VC\\Tools\\MSVC");
                let has_linker = fs::read_dir(&msvc)
                    .map(|rd| {
                        rd.flatten().any(|e| {
                            e.path()
                                .join("bin\\Hostx64\\x64\\link.exe")
                                .exists()
                        })
                    })
                    .unwrap_or(false);
                if !has_linker {
                    items.push(
                        Item::new(
                            Lv::Warn,
                            "C++ 编译工具",
                            format!("已装 VS（{p}），但没找到 x64 的 link.exe"),
                        )
                        .hint("在 VS Installer 里给该实例补勾「使用 C++ 的桌面开发」"),
                    );
                    vc = false;
                }
            }
        }
    }
    if vc {
        items.push(Item::new(Lv::Ok, "C++ 编译工具", "MSVC x64 link.exe 就绪"));
    } else if items.iter().all(|i| i.name != "C++ 编译工具") {
        items.push(
            Item::new(Lv::Fail, "C++ 编译工具", "未找到 MSVC（Visual Studio / Build Tools）")
                .hint("官方：https://visualstudio.microsoft.com/visual-cpp-build-tools/ 下载 Build Tools\n\
                       命令：winget install Microsoft.VisualStudio.2022.BuildTools\n\
                       安装时勾选「使用 C++ 的桌面开发」（含 MSVC + Windows SDK）"),
        );
    }

    // Windows SDK
    let sdk_root = Path::new(r"C:\Program Files (x86)\Windows Kits\10\Include");
    if let Ok(rd) = fs::read_dir(sdk_root) {
        sdk = rd.flatten().any(|e| {
            e.path().join("um\\windows.h").exists() && e.path().join("ucrt").exists()
        });
    }
    if sdk {
        items.push(Item::new(Lv::Ok, "Windows SDK", "已安装"));
    } else {
        items.push(
            Item::new(Lv::Warn, "Windows SDK", "未检测到（链接阶段可能失败）")
                .hint("在 VS Installer 的「单个组件」里勾选 Windows 10/11 SDK"),
        );
    }

    // Python（构建末尾的导出回归测试要用）
    let mut py = false;
    for cand in ["python.exe", "python", "py.exe", "py"] {
        if let Some((true, out)) = run(cand, &["--version"]) {
            if out.to_lowercase().contains("python 3") {
                py = true;
                items.push(Item::new(
                    Lv::Ok,
                    "Python",
                    format!("{}  构建校验必用", out.trim()),
                ));
                break;
            }
        }
    }
    if !py {
        items.push(
            Item::new(Lv::Fail, "Python 3", "未安装或不在 PATH（npm run build 会在这里中断）")
                .hint("官方：https://www.python.org/downloads/ 安装时务必勾选「Add python.exe to PATH」\n\
                       国内：https://mirrors.huaweicloud.com/python/ （选 3.12.x 的 -amd64.exe）\n\
                       装完重开终端；只用到标准库，不需要 pip 装东西"),
        );
    }

    // Inno Setup 6（打包工具，缺它 npm run installer 直接退出）
    let iscc = find_iscc();
    match iscc {
        Some(p) => items.push(Item::new(
            Lv::Ok,
            "Inno Setup 6",
            format!("ISCC 就绪（{}）", p.display()),
        )),
        None => items.push(
            Item::new(
                Lv::Fail,
                "Inno Setup 6",
                "没找到 ISCC.exe（打不出安装包）",
            )
            .hint("官方：https://jrsoftware.org/isdl.php 下载 innosetup-6.x.exe\n\
                   命令（推荐，国内可用）：winget install JRSoftware.InnoSetup\n\
                   装完重开终端；默认装在 %LOCALAPPDATA%\\Programs\\Inno Setup 6"),
        ),
    }

    // WebView2
    match webview2() {
        Some(v) if v.contains("仅 Edge") => {
            let ver = v.replace("（仅 Edge）", "");
            items.push(
                Item::new(Lv::Warn, "WebView2 运行时", format!("只看到 Edge {ver}，未确认独立运行时"))
                    .hint("官方：https://aka.ms/webview2 装 Evergreen Runtime（国内可直连）\n\
                           一般 Win10 21H2 / Win11 已自带，应用白屏时才需要补"),
            );
        }
        Some(v) => items.push(Item::new(Lv::Ok, "WebView2 运行时", v)),
        None => items.push(
            Item::new(Lv::Fail, "WebView2 运行时", "未检测到（应用会白屏/起不来）")
                .hint("官方：https://aka.ms/webview2 下载 Evergreen Bootstrapper 安装（国内可直连）"),
        ),
    }

    // 内存
    if let Some((true, out)) = run(
        "powershell",
        &[
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB)",
        ],
    ) {
        if let Ok(gb) = out.trim().parse::<f64>() {
            let round = gb.round() as u32;
            if round < 8 {
                items.push(
                    Item::new(Lv::Warn, "内存", format!("约 {round} GB，编译会很吃紧"))
                        .hint("建议 16 GB；不足时关掉浏览器再编译"),
                );
            } else if round < 16 {
                items.push(Item::new(
                    Lv::Info,
                    "内存",
                    format!("约 {round} GB，够编译；跑 VLM 识别会慢"),
                ));
            } else {
                items.push(Item::new(Lv::Ok, "内存", format!("约 {round} GB")));
            }
        }
    }

    // 磁盘
    let disk_target = project.clone().unwrap_or_else(|| cwd.clone());
    match avail_gb(&disk_target) {
        Some(gb) => {
            let need = 25;
            if gb < 12 {
                items.push(
                    Item::new(Lv::Fail, "磁盘可用空间", format!("{gb} GB，编译会中途写满"))
                        .hint("模型约 2.2 GB + 编译产物约 15 GB + 安装包约 2.6 GB，请至少留 25 GB"),
                );
            } else if gb < need {
                items.push(
                    Item::new(Lv::Warn, "磁盘可用空间", format!("{gb} GB，偏紧（建议 ≥ {need} GB）"))
                        .hint("模型 2.2 GB + 编译中间产物 + 2.6 GB 安装包，中途满了会构建失败"),
                );
            } else {
                items.push(Item::new(Lv::Ok, "磁盘可用空间", format!("{gb} GB")));
            }
        }
        None => items.push(Item::new(Lv::Info, "磁盘可用空间", "读取失败，跳过")),
    }

    flush(&items, &mut printed);

    // ── 3. 网络 ────────────────────────────────────────────────
    println!();
    println!("{}", paint(CYAN, "3  网络（首次装依赖和编译必须联网，国内镜像可兜底）"));
    let hosts = [
        ("npm 官方源", "registry.npmjs.org", 443),
        ("npm 国内镜像", "registry.npmmirror.com", 443),
        ("crates.io 官方", "index.crates.io", 443),
        ("Rust 国内镜像", "rsproxy.cn", 443),
        ("GitHub", "github.com", 443),
        ("模型镜像 ModelScope", "modelscope.cn", 443),
    ];
    let mut net_bad = 0;
    for (label, host, port) in hosts {
        let addr = format!("{host}:{port}");
        let ok = addr
            .to_socket_addrs()
            .ok()
            .and_then(|mut it| it.next())
            .map(|a| TcpStream::connect_timeout(&a, Duration::from_secs(4)).is_ok())
            .unwrap_or(false);
        if ok {
            print_item(&Item::new(Lv::Ok, label, "可访问"));
        } else {
            net_bad += 1;
            let mut it = Item::new(Lv::Warn, label, "连接超时/失败（代理或防火墙可能拦了）");
            if label.contains("npm") {
                it = it.hint("卡住时切国内源：npm config set registry https://registry.npmmirror.com");
            } else if label.contains("crates") || label.contains("Rust") {
                it = it.hint(
                    "cargo 拉包慢时，在 %USERPROFILE%\\.cargo\\config.toml 写：\n\
                     [source.crates-io]\n\
                     replace-with = 'rsproxy-sparse'\n\
                     [source.rsproxy-sparse]\n\
                     registry = \"sparse+https://rsproxy.cn/index/\"",
                );
            } else if label.contains("模型") {
                it = it.hint("模型走魔搭直链；连不上可换手机热点，或改用 GitHub Release 分卷");
            } else {
                it = it.hint("GitHub 慢时可换镜像加速站，或直接下 Release 里的模型分卷");
            }
            print_item(&it);
        }
    }

    // ── 4. 项目与模型 ──────────────────────────────────────────
    println!();
    println!("{}", paint(CYAN, "4  项目文件（模型与运行时不在仓库里，需手工放置）"));
    match &project {
        Some(root) => {
            print_item(&Item::new(
                Lv::Ok,
                "项目目录",
                root.display().to_string(),
            ));
            let nm = root.join("node_modules");
            if nm.exists() {
                print_item(&Item::new(Lv::Info, "node_modules", "已存在（要清干净可删掉再 npm ci）"));
            } else {
                print_item(&Item::new(Lv::Info, "node_modules", "尚未安装，需要先跑 npm ci"));
            }
            let res = root.join("src-tauri").join("resources");
            let text_model = res
                .join("textai")
                .join("models")
                .join("MiniCPM5-2B-Q4_K_M.gguf");
            let vlm_bin = res.join("vlm").join("bin").join("llama-server.exe");
            let vlm_m1 = res.join("vlm").join("models").join("Xiaomi-OCR-0.Q4_K_M.gguf");
            let vlm_m2 = res
                .join("vlm")
                .join("models")
                .join("Xiaomi-OCR-0.mmproj-bf16.gguf");

            if text_model.exists() {
                print_item(&Item::new(Lv::Ok, "智能整理模型", "已就位（MiniCPM5-2B）"));
            } else {
                print_item(
                    &Item::new(Lv::Warn, "智能整理模型", "未放（翻译、智能整理不可用）")
                        .hint("放到 src-tauri\\resources\\textai\\models\\MiniCPM5-2B-Q4_K_M.gguf"),
                );
            }
            if vlm_bin.exists() && vlm_m1.exists() && vlm_m2.exists() {
                print_item(&Item::new(Lv::Ok, "OCR 模型与运行时", "已就位（Xiaomi-OCR-0 + llama.cpp）"));
            } else {
                let mut miss = Vec::new();
                if !vlm_bin.exists() {
                    miss.push("vlm\\bin\\llama-server.exe");
                }
                if !vlm_m1.exists() {
                    miss.push("vlm\\models\\Xiaomi-OCR-0.Q4_K_M.gguf");
                }
                if !vlm_m2.exists() {
                    miss.push("vlm\\models\\Xiaomi-OCR-0.mmproj-bf16.gguf");
                }
                print_item(
                    &Item::new(
                        Lv::Warn,
                        "OCR 模型与运行时",
                        format!("缺 {} 项（截图识别不可用，其余功能正常）", miss.len()),
                    )
                    .hint(format!(
                        "缺：{}\n整个 vlm 目录（bin + models）放到 src-tauri\\resources\\vlm",
                        miss.join("、")
                    )),
                );
            }
        }
        None => {
            print_item(&Item::new(
                Lv::Info,
                "项目目录",
                "当前位置没找到 package.json + src-tauri（不影响环境检查）",
            ));
        }
    }

    // Git
    match run_first(&["git.exe", "git"], &["--version"]) {
        Some((true, out)) => print_item(&Item::new(Lv::Ok, "Git", out.trim().to_string())),
        _ => print_item(
            &Item::new(Lv::Warn, "Git", "未安装（用 ZIP 下源码也能构建，但没法 git clone / 更新）")
                .hint("官方：https://git-scm.com/download/win\n\
                       国内镜像：https://mirrors.huaweicloud.com/git-for-windows/\n\
                       或命令：winget install Git.Git"),
        ),
    }

    // ── 5. 结论 ────────────────────────────────────────────────
    println!();
    println!(
        "{}",
        paint(
            DIM,
            "────────────────────────────────────────────────────────────────────────"
        )
    );

    // 统计（网络异常单独计数，不与必需项混在一起）
    let fails = items.iter().filter(|i| i.lv == Lv::Fail).count();
    let warns = items.iter().filter(|i| i.lv == Lv::Warn).count();

    if fails == 0 {
        println!("  {} 环境齐了，可以开始构建。", paint(GREEN, "结论"));
    } else {
        println!(
            "  {} 还差 {} 项必需环境，先按上面的提示装完，然后重跑本工具。",
            paint(RED, "结论"),
            paint(RED, &fails.to_string())
        );
    }
    if warns > 0 || net_bad > 0 {
        println!(
            "      {} 项提示、{} 项网络异常；模型没放只影响 OCR/翻译，不影响把安装包打出来。",
            paint(YELLOW, &warns.to_string()),
            paint(YELLOW, &net_bad.to_string())
        );
    }

    // 已经在项目目录里就不再让人 git clone；版本号从 package.json 读，升级后不用改源码重编
    let ver = project
        .as_ref()
        .and_then(|p| std::fs::read_to_string(p.join("package.json")).ok())
        .and_then(|s| {
            let i = s.find("\"version\"")?;
            let rest = &s[i + "\"version\"".len()..];
            let rest = &rest[rest.find(':')? + 1..];
            let rest = &rest[rest.find('"')? + 1..];
            rest.find('"').map(|q| rest[..q].to_string())
        })
        .unwrap_or_else(|| "2.1.0".to_string());

    println!();
    match &project {
        Some(dir) => {
            println!("{}", paint(BOLD, "  当前就在项目目录，接着依次执行："));
            println!("      cd \"{}\"", dir.display());
        }
        None => {
            println!("{}", paint(BOLD, "  环境齐了之后，依次执行："));
            println!("      git clone https://github.com/CYWL01/InfoCard.git");
            println!("      cd InfoCard");
        }
    }
    println!("      npm ci                                   安装前端依赖");
    println!("      npm run check                            类型检查 + 导出回归 + 单测");
    println!("      npm run installer                        构建并打包，产物在桌面");
    println!(
        "      {}",
        paint(
            DIM,
            "跑得慢时先切镜像：npm config set registry https://registry.npmmirror.com"
        )
    );
    println!(
        "      {}",
        paint(
            DIM,
            &format!("安装包：dist-installer\\InfoCard_{ver}_x64_setup.exe，并会复制一份到桌面")
        )
    );
    println!();

    if !no_pause {
        print!("  {}", paint(DIM, "按回车键关闭…"));
        let _ = io::stdout().flush();
        let mut line = String::new();
        let _ = io::stdin().read_line(&mut line);
    }

    std::process::exit(if fails == 0 { 0 } else { 1 });
}

fn vswhere_path() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe",
        r"C:\Program Files\Microsoft Visual Studio\Installer\vswhere.exe",
    ];
    for c in candidates {
        if Path::new(c).exists() {
            return Some(PathBuf::from(c));
        }
    }
    None
}

/// 找 ISCC.exe：winget 装在用户目录，也兼容手工装的 Program Files
fn find_iscc() -> Option<PathBuf> {
    let mut v: Vec<PathBuf> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        v.push(
            Path::new(&local)
                .join("Programs")
                .join("Inno Setup 6")
                .join("ISCC.exe"),
        );
    }
    v.push(PathBuf::from(r"C:\Program Files (x86)\Inno Setup 6\ISCC.exe"));
    v.push(PathBuf::from(r"C:\Program Files\Inno Setup 6\ISCC.exe"));
    v.into_iter().find(|p| p.exists())
}
