# InfoCard：复制过的一切，都值得被留住

**Windows 上的剪贴板管理器 + 截图标注 + 贴图 + 企业信息卡片，一个窗口全搞定。**

按 `Win+V` 弹剪贴板历史，`Win+W` 打开资料夹，`Alt+Q` 截图标注，`Alt+W` / `Alt+E` 开信息卡片（窄版 / 宽版），`Ctrl+O` 收起或放回全部贴图。
默认本地离线运行、不上传数据；仅在主动检查更新（含 OCR 卡片的「检测模型更新」）或下载模型时联网访问 GitHub / ModelScope / HuggingFace。

![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue) ![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-lightgrey) ![Tauri](https://img.shields.io/badge/Tauri-2.x-24C8D8)

> A local-first clipboard manager with screenshot annotation, image pinning and
> business-info card editing for Windows. Built with Tauri 2 + Rust + React 18.

**这份 README 只讲一件事：一台干净的 Windows 电脑，怎么把它编译成安装包。**
功能怎么用不在这里——装好之后从开始菜单「使用说明」或软件内「设置 → 关于 → 使用说明」看 `infocard-guide.html`。

---

## 一、先看这里：整个流程长什么样

```
干净电脑
  ↓ 0. 双击 tools\环境自检.exe，缺什么补什么
  ↓ 1-6. Git / Node.js / Rust+MSVC / Python 3 / Inno Setup 6 / WebView2
  ↓ 7. git clone → npm ci
  ↓ 8. 把模型与 llama.cpp 运行时放进 src-tauri\resources\
  ↓ 9. npm run installer                     # 完整版
       npm run installer -- --lite            # 轻量版（发 GitHub 用这个）
桌面得到 InfoCard_2.1.0_x64_setup.exe（完整版，约 2.6 GB）
     或 InfoCard_2.1.0_x64_setup_lite.exe（轻量版，约 1.1 GB）
```

全程约 40～90 分钟，绝大部分时间在下载和首次编译。

> 只支持 **Windows 10 / 11 x64**。ARM 版 Windows、macOS、Linux 都编不出来。

**关于下载速度**：每一步都给了「官方地址 + 国内镜像/加速」两条路，任选一条，效果完全一样。国内网络建议直接用镜像。

---

## 二、从零开始，一步不漏

### 第 0 步：先体检，别自己猜

仓库里的 `tools\环境自检.exe` 是单文件程序（约 380 KB，静态链接，不依赖 .NET / VC++ 运行库），双击就开跑，逐项检查：

- 系统：CPU 架构
- 编译环境：Node.js、npm、rustc / cargo、MSVC 链接器、Windows SDK、Python 3、**Inno Setup 6**、WebView2
- 资源：内存、磁盘可用空间（低于 25 GB 会提示）
- 网络：npm 官方源 / 国内镜像、crates.io / rsproxy、GitHub、ModelScope
- 项目文件：`node_modules`、智能整理模型、OCR 模型与 `vlm\bin` 运行时

每条没通过的都会直接写出「装什么、去哪装、装完怎么验证」，国内镜像地址也在里面。结尾会打印下一步该敲的命令。

```
tools\环境自检.exe              # 双击，或命令行运行
tools\环境自检.exe --no-pause   # 不等人按键，退出码 0 = 全绿
```

> 还没克隆仓库？在 GitHub 页面打开 `tools/环境自检.exe`，点右上角 **Download raw file** 单独下这一个文件即可。它会自动向上层目录找 `package.json` + `src-tauri` 判断项目位置，找不到也不影响环境检查。

底部绿字「环境齐了」→ 直接从第 7 步开始；红字「还差 N 项」→ 照着做完再跑一次。

---

### 第 1 步：Git（用来克隆仓库）

| 下载方式 | 地址 / 命令 |
| --- | --- |
| 官方 | <https://git-scm.com/download/win> |
| 国内镜像 | <https://mirrors.huaweicloud.com/git-for-windows/> |
| 命令行 | `winget install Git.Git` |

验证：

```
git --version
```

> 不想装 Git 也行：GitHub 页面 **Code → Download ZIP** 解压，后面命令照常。但以后拿更新要重新下载整包。

---

### 第 2 步：Node.js（前端构建）

要求 **≥ 20**，推荐 22 LTS。

| 下载方式 | 地址 / 命令 |
| --- | --- |
| 官方 | <https://nodejs.org/> → 点绿色 LTS |
| 国内镜像（推荐） | <https://npmmirror.com/mirrors/node/> → 选 `v22.x/node-v22.x-x64.msi` |
| 备选镜像 | <https://mirrors.huaweicloud.com/nodejs/> |
| 命令行 | `winget install OpenJS.NodeJS.LTS` |

装完**必须关掉所有终端再开新的**（PATH 才会生效）。验证：

```
node -v
npm -v
```

---

### 第 3 步：Rust + MSVC 编译工具（后端）

**3.1 Rust**（要求 ≥ 1.77，任意 stable，目标必须是 `x86_64-pc-windows-msvc`）

| 下载方式 | 地址 |
| --- | --- |
| 官方 | <https://rustup.rs/> → 下载 `rustup-init.exe` |
| 国内镜像（推荐） | <https://rsproxy.cn/rustup-init.exe> |

国内网络建议装完先设镜像（省几十分钟）：

```
setx RUSTUP_DIST_SERVER https://rsproxy.cn
setx RUSTUP_UPDATE_ROOT https://rsproxy.cn/rustup
```

装的时候它会提示需要 C++ 工具，输入 `1` 让它自动准备；失败就往下做 3.2 再重跑一次 `rustup-init.exe`。

**3.2 MSVC + Windows SDK**

| 下载方式 | 地址 / 命令 |
| --- | --- |
| 官方 | <https://visualstudio.microsoft.com/visual-cpp-build-tools/> |
| 命令行 | `winget install Microsoft.VisualStudio.2022.BuildTools` |

安装器里勾 **「使用 C++ 的桌面开发」**（自带 MSVC x64 与 Windows SDK），其它都不用勾。

验证：

```
rustc -V
cargo -V
rustc -vV | findstr host     # 应包含 x86_64-pc-windows-msvc
```

---

### 第 4 步：Python 3（构建时的导出回归测试要用）

只用到标准库，不需要 pip 装任何东西。

| 下载方式 | 地址 / 命令 |
| --- | --- |
| 官方 | <https://www.python.org/downloads/> |
| 国内镜像 | <https://mirrors.huaweicloud.com/python/> → 选 `3.12.x/python-3.12.x-amd64.exe` |
| 命令行 | `winget install Python.Python.3.12` |

**安装第一屏必须勾上 `Add python.exe to PATH`**，漏了后面 `npm run build` 一定断在这里。验证：

```
python --version
```

---

### 第 5 步：Inno Setup 6（打安装包）

| 下载方式 | 地址 / 命令 |
| --- | --- |
| 官方 | <https://jrsoftware.org/isdl.php> → `innosetup-6.x.exe` |
| 命令行（推荐） | `winget install JRSoftware.InnoSetup` |

默认装到 `%LOCALAPPDATA%\Programs\Inno Setup 6`，`scripts/inno.mjs` 会依次找：

```
%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe
C:\Program Files (x86)\Inno Setup 6\ISCC.exe
C:\Program Files\Inno Setup 6\ISCC.exe
```

三处都找不到就直接报错退出。装完重开终端。

> 为什么不用 Tauri 自带的 NSIS：单文件 NSIS 上限 2 GB，而内置模型 + GPU 运行时已经 3.5 GB。Inno 没这个限制，产物仍是单文件 exe。

---

### 第 6 步：WebView2 运行时（应用界面靠它）

| 下载方式 | 地址 |
| --- | --- |
| 官方（国内可直连） | <https://aka.ms/webview2> → Evergreen Bootstrapper |

Win11 和较新的 Win10 基本自带，自检里显示绿色就不用管。缺了应用会白屏。

---

### 第 7 步：克隆仓库、装依赖

```
git clone https://github.com/CYWL01/InfoCard.git
cd InfoCard
npm ci
```

> `npm ci` 严格按 `package-lock.json` 装，比 `npm install` 快也更稳。装完会自动跑 `patch-package` 打上 `patches/` 里的补丁，不要跳过。

**路径要求**：放短路径、不要空格、不要放 OneDrive / 桌面同步目录，例如 `D:\InfoCard`。中文路径也不行（Rust 编译与 Inno 都可能出问题）。

**装依赖慢或报网络错误**，换成国内源再重试：

```
npm config set registry https://registry.npmmirror.com
# 还原：npm config delete registry
```

**第一次编译 Rust 会拉 crates.io**，慢的话在 `%USERPROFILE%\.cargo\config.toml` 里写：

```toml
[source.crates-io]
replace-with = "rsproxy-sparse"

[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"
```

---

### 第 8 步：模型与推理运行时（决定 OCR 和翻译能不能用）

**仓库里不含模型与运行时二进制，只保留 `vlm\`、`textai\` 两个带 `.gitkeep` 的空目录占位**（模型与运行时合计约 3.5 GB：模型约 2.1 GB + CPU/Vulkan/CUDA 运行时约 1.4 GB，超过 GitHub 单文件 100 MB 上限）。从源码构建前请从 GitHub Release 下载 `vlm.zip` / `textai.zip`，解压后把内容放进 `src-tauri\resources\` 下对应的空目录里即可。`git clone` 出来这两个目录就在，不用自己新建；即使删空，构建脚本也会在目录缺失时自动创建，不影响无模型的编译调试。

**不影响前端编译和 `npm run tauri:dev` 开发调试**；但默认 `npm run installer` 会在打包前核对模型与运行时，缺了直接报错拦截（轻量版只核对 `vlm`，不要求 textai 模型），只有加 `--allow-missing-models` 才能跳过检查。缺模型时「截图/图片文字识别」「资料夹 → 智能整理」「编辑器翻译」这三处会提示模型不可用。要用这三项就得放齐：

```
src-tauri\resources\
├─ vlm\
│  ├─ bin\      llama.cpp b13042 Windows x64 运行时（约 1.4 GB，含 CPU / Vulkan / CUDA 后端）
│  └─ models\   Xiaomi-OCR-0.Q4_K_M.gguf        504.8 MB
│               Xiaomi-OCR-0.mmproj-bf16.gguf   197.7 MB
└─ textai\
   └─ models\   MiniCPM5-2B-Q4_K_M.gguf        1489 MB
```

**从哪来**

| 内容 | 官方 | 国内镜像 / 加速 |
| --- | --- | --- |
| vlm 模型 + 运行时（打成一个包） | Release 页：<https://github.com/CYWL01/InfoCard/releases/tag/v2.1.0> 里的 `vlm.zip` | 同一页面用下载加速前缀，例如 `https://ghfast.top/https://github.com/.../vlm.zip` |
| 智能整理 / 翻译模型 | 同一 Release 页的 `textai.zip` | 同上加速前缀 |
| llama.cpp 运行时单独取（想换新版） | <https://github.com/ggml-org/llama.cpp/releases> 选 `llama-b*-bin-win-vulkan-x64.zip` 作为基础，再合并同版本的 `llama-b*-bin-win-cuda-12.4-x64.zip`（取 `ggml-cuda.dll`）与 `cudart-llama-bin-win-cuda-12.4-x64.zip`（取三个 `cu*.dll`）；没有 NVIDIA 显卡可只放 Vulkan/CPU 版 | `https://gh-proxy.com/` + 原始链接 |

解压后要求：

- `vlm.zip` 解出来的 `vlm` 目录**整个**放进 `src-tauri\resources\`（覆盖仓库里自带的空 `vlm\`，`.gitkeep` 可以留着，不影响检查）；
- `vlm\bin` 至少要有 `llama-server.exe`、`llama-server-impl.dll`、`llama.dll`、`llama-common.dll`、`mtmd.dll`、`ggml*.dll`，整套留着最稳（懒加载多个 `ggml-cpu-*.dll`）；
- 要让 NVIDIA 显卡走 CUDA，需额外保留 `ggml-cuda.dll`、`cudart64_12.dll`、`cublas64_12.dll`、`cublasLt64_12.dll`（同版本）；AMD / Intel 显卡走 `ggml-vulkan.dll`，CPU 兜底；缺任一项会自动跳过对应后端；
- OCR 是**主权重 + 视觉投影层**两个文件一套，缺一个不可用；
- `textai` 是纯文本模型，单文件，没有投影层。

> **暂时拿不到 textai 模型也没关系**：不影响前端编译与 `npm run tauri:dev`；但完整版打包前需要补齐（轻量版 `--lite` 不要求 textai）。装好应用后在「设置 → 模型 → 下载与管理模型」里可按轻量 / 均衡 / 高质量 / 旗舰档位下载 MiniCPM5-1B、Qwen3-4B、Qwen3-8B、Qwen3-14B、Qwen3-30B-A3B（内置 MiniCPM5-2B；走 ModelScope 国内镜像或 HuggingFace，支持断点续传），下载完点「使用」即可承担翻译与智能整理。面板会按当前机器显存与内存动态评估整卡 / 混合 / 纯 CPU / 内存可能不足；旗舰模型只列出、不内置、不限制下载。HuggingFace 与 GitHub 相关功能在部分网络环境下可能需要自备代理或加速工具，界面均提供手动链接与提示。
>
> OCR 卡片提供官方项目主页（<https://github.com/xiaomi-research/Xiaomi-OCR-0>）与「检测模型更新」：通过 GitHub 提交 / Release（必要时回退 HuggingFace）对比内置基线，只提示「可能有更新」，不会自动替换主模型与 mmproj。

放好后跑一次自检确认三项变绿：

```
tools\环境自检.exe --no-pause
```

---

### 第 9 步：构建并出包

```
npm run check        # 类型检查 + 导出回归 + 单元测试（可选，但建议先跑）
npm run installer    # 构建 + Inno 打包 + 自动复制一份到桌面
```

- 首次会编译 Rust（**5～15 分钟**，满屏编译日志正常），之后增量很快；
- 产物：`dist-installer\InfoCard_2.1.0_x64_setup.exe`（约 2.6 GB，含模型与 GPU 运行时），同时复制到桌面；
- 想换输出目录：`npm run installer -- --out "D:\xxx"`；
- 只想开发调试、不打包：`npm run tauri:dev`。

**构建链会检查的东西**：打包前会核对模型权重、`llama-server.exe` 以及 Vulkan / CUDA 运行时 DLL 是否齐全，缺了**直接失败**并告诉你要放哪——这样不会产出一个「装完 OCR / 翻译用不了」的安装包（轻量版只核对 `vlm`，不要求翻译模型）。

两个产物形态：

- **完整版**（默认，`npm run installer`）：`InfoCard_2.1.0_x64_setup.exe`，约 2.6 GB（轻量版实测 1.1 GB + 不压缩的 1.49 GB 翻译模型），内置 OCR + 翻译两套模型与 CPU/Vulkan/CUDA 运行时，装完即全离线全功能。注意它**超过 GitHub Release 单文件 2 GiB 上限**，只能本地留存或另找渠道分发。
- **轻量版**（`npm run installer -- --lite`）：`InfoCard_2.1.0_x64_setup_lite.exe`，约 1.1 GB，内置 OCR 与运行时、不含 1.49 GB 翻译模型。装完截图识别直接可用；翻译 / 智能整理在「设置 → 模型 → 下载与管理模型」按档位下载（或导入本地模型），也可把 `textai.zip` 解压到安装目录。**发版到 GitHub 用这个。**

Release 页（`v2.1.0`）只放三个资产，和上面一一对应：

| 资产 | 是什么 | 使用者怎么用 |
| --- | --- | --- |
| `InfoCard_2.1.0_x64_setup_lite.exe` | 轻量版安装包（约 1.1 GB，内置 OCR） | 普通用户直接装 |
| `vlm.zip` | OCR 模型 + llama.cpp 运行时（约 1.4 GB） | 从源码构建的人解压到 `src-tauri\resources\vlm\` |
| `textai.zip` | 翻译 / 智能整理模型（约 1.45 GB，不压缩） | 同上，解压到 `src-tauri\resources\textai\`；装好的轻量版也可解压到安装目录 |

完整版安装包超过 GitHub 单文件上限，不上传。

三个开关：

- `--lite`：出轻量版（如上）；
- `--allow-missing-models`：只想验证构建链路、暂时不放模型时用（打出的包没有 OCR 和翻译）；
- `--offline`：确实断网、且本机 cargo 缓存已经齐了，才加这个；默认是联网构建。

---

## 三、常用命令

```
npm ci                          # 按 lock 装依赖（首次）
npm run tauri:dev               # 开发模式，改前端热更新
npm run check                   # tsc + 导出回归 + 前端单测
npm run check:rust              # Rust 后端单测
npm run check:all               # 两者一起

npm run build                   # 只构建前端产物（含 KaTeX CSS 生成 + 导出回归）
npm run installer               # 构建 + 打包 + 复制到桌面
npm run installer -- --out "D:\xxx"
npm run installer -- --lite                   # 轻量版：不内置翻译模型（约 1.1 GB）
npm run installer -- --allow-missing-models   # 没放模型时只验证链路
npm run installer -- --offline                # 已缓存 crates、断网构建

npm run icon:gen                # 从 src/assets/brand 的 SVG 重新生成图标
tools\环境自检.exe --no-pause     # 环境体检，全绿返回 0
tools\build-env-check.bat        # 改了自检逻辑后重新编译它

git --no-pager log --oneline -5  # 看当前版本
```

---

## 四、目录结构

```
.
├─ src/                     前端（React 18 + TypeScript + Vite 6）
│  ├─ pages/                各窗口，按目录分：clipboard / stash / editor / infocard / shot / pin / settings，另有 ToastWindow
│  ├─ components/           通用组件（含 rich/ 富文本节点、annotation/ 标注）
│  ├─ lib/                  API 封装（api.ts）、导出（export/ 下 docx/xlsx/pdf…）、结构化翻译（docTranslate.ts）、OCR 富文本
│  ├─ store/                Zustand 状态（clipboard / window / theme / i18n …）
│  ├─ styles/               CSS 变量与页面样式
│  └─ assets/               字体、品牌图形（brand/*.svg 为真源）
├─ src-tauri/               后端（Rust）
│  ├─ src/                  clipboard / shot / ocr_vlm / text_ai / engine / db / search / hotkey …
│  ├─ resources/            模型与运行时（不随仓库分发，按第 8 步放入，见其 README）
│  ├─ assets/               编进 exe 的素材（当前只有内置示例壁纸 bg-default.webp）
│  ├─ capabilities/         Tauri 权限声明
│  ├─ icons/                应用图标（由 src/assets/brand 生成）
│  └─ tauri.conf.json       窗口、CSP、打包配置
├─ public/                  静态资源：壁纸（wallpaper\preset-*.jpg）、植物纹样（plants\*.svg，跟随壁纸预设）、手写公式模型（COMER）、favicon
├─ scripts/                 inno.mjs（打包）、gen-brand-icons、gen-katex-css、verify_export.py + verify-export.mjs（导出回归）、make-wizard-images.ps1（向导图）、fixtures/（回归素材）
├─ installer/               infocard.iss + wizard-*.bmp 向导图
├─ tools/                   环境自检（源码 + 单文件 exe + 编译脚本）
├─ patches/                 patch-package 补丁
├─ infocard-guide.html      给最终用户的使用说明（随安装包分发，不是开发文档）
├─ THIRD_PARTY_LICENSES.md
├─ LICENSE-MIT / LICENSE-APACHE
├─ watermark-badge/         C 标水印成品（品牌资产，随仓库分发）
├─ .design/ · .tmp-shot/ · tmp/   本地设计稿与临时工作区（已 gitignore，可自行清理）
└─ package.json
```

---

## 五、版本下限

| 组件 | 下限 | 说明 |
| --- | --- | --- |
| Windows | 10 / 11 x64 | ARM 版 Windows 编不出 x64 包 |
| Node.js | 20 | 推荐 22 LTS；18 能跑但 vite 6 已不保证 |
| Rust | 1.77 | 任意 stable 即可，目标必须是 `x86_64-pc-windows-msvc` |
| VS Build Tools | 任意 | 带 MSVC x64 + Windows SDK 就行 |
| Python | 3.8 | 只用标准库 |
| Inno Setup | 6.x | 只有打安装包需要 |
| 磁盘 | 25 GB 可用 | 自检低于 25 GB 会提示；模型约 2.2 GB + 编译产物约 15 GB + 安装包约 2.6 GB |

依赖版本由 `package-lock.json` 锁死，与本机 Node 具体版本无关，所以 `npm ci` 装出来的前端依赖永远一致。

---

## 六、打出来的安装包会做什么

1. **安装目录沿用旧版**：读注册表 `HKLM\...\Uninstall\InfoCard` 的 `InstallLocation` 原样装回去（一般 `C:\InfoCard`），全新机器落在系统盘根目录 `InfoCard`，不进 `Program Files`。
2. **卸载彻底清理、不留残留**：卸载时一并删除程序目录、`data\` 本地数据（剪贴板历史、资料夹、卡片、设置、日志、WebView 缓存）、自定义数据目录、开机自启注册表项，以及旧版本遗留在 AppData / LocalAppData 的目录。
3. **清理旧版残留**：旧 NSIS 的 `uninstall.exe`、旧说明书、已下线的 `ocr\` 目录。
4. **说明书随包安装**，开始菜单有「使用说明」入口；程序内「设置 → 关于 → 使用说明」是同一份文件。
5. 检测 WebView2，缺失时提示先装。

压缩用 `lzma2/max`，但 `.gguf` 标了 `nocompression`（压缩收益极小、耗时很长）。

安装包无代码签名，Windows 会提示「未知发布者」，杀软可能拦一下，选「仍要运行」即可。
安装器会通过 `taskkill /F /T` 强制结束正在运行的 `infocard.exe` 与 `llama-server.exe`（`CloseApplications=force`）。**覆盖安装前建议先保存正在编辑的内容**，强制结束后未保存的草稿不会保留。

---

## 七、数据放在哪 / 已知限制

数据只在这两处，不写 `%APPDATA%`，不写临时目录：

1. **程序目录下的 `data\`**（默认）：`db\infocard.db`、`index\`、`images\`（含 `images\watermarks`）、`clips\`、`editor\`、`pin\`、`stash\`、`wallpapers\`（含 `wallpapers\gallery`、索引 `gallery-index.json` 与一次性标记 `.gallery-migrated`、`.gallery-seeded`）、`brand-icons\`、`cache\`、`logs\`、`models\textai\`（模型面板下载的 GGUF，可能数 GB～十几 GB）、`settings.json`、`glossary.txt`、`local\InfoCardWebView`（WebView2 profile）。另外 `tauri.conf.json` 的 `assetProtocol.scope` 仍放行 `$APPDATA/com.infocard.desktop/**` 与 `$APPCACHE/**`，只为读取与清理早期版本残留，运行时不会写入这些位置。
2. 设置里指定的自定义绝对路径，记录在 `data\custom-root.txt`，重启生效。正式版重启后只会尝试把安装目录旧 `data\` 里的 `db`（复制）、`images`（复制）、`clips` 与 `editor`（移动）迁移到新目录；`settings.json`、`glossary.txt`、`stash\` 附件、`models\textai\`、壁纸与水印资源等**不会自动迁移**，需要时请手动复制。切换前建议先备份旧目录。

数据根里自带两份程序生成的说明（`说明.txt`、`说明.html`，同一份清单渲染两种格式，只读）：逐个列出 `db\`、`index\`、`images\`、`local\` 等每个子目录是什么、能不能删。每次启动按当前版本重写（内容没变就跳过），手改会被覆盖。应用内「设置 → 关于 → 数据目录」可直接在资源管理器打开该目录。

- 仅支持 Windows，未对 4K 以上分辨率做专项验证。
- 长截图依赖滚动内容的重叠特征，动画/全屏视频场景可能拼接失败。
- `Win+V` 会接管系统剪贴板面板，不习惯可在设置里关掉。
- 剪贴板历史默认全部保留、不自动清理，长期使用数据库会变大；备份是**明文 JSON**，里面可能有密码，别放公共网盘。
- 界面只有中文（`src/store/i18n.ts` 是单语中文词典，仅个别数据保留 `nameEn` 之类的英文字段，没有切换入口）。
- 翻译与智能整理默认使用 MiniCPM5-2B（完整版随包内置，轻量版可在线下载或导入本地 GGUF），可在「设置 → 模型 → 下载与管理模型」下载 MiniCPM5-1B / Qwen3-4B / Qwen3-8B / Qwen3-14B / Qwen3-30B-A3B 或导入本地 GGUF 替换；模型质量、速度与硬件要求随模型不同，整体属于「本地机翻」水平，正式文本请人工复核。

---

## 八、常见问题

**`npm` / `node` 不是内部或外部命令** → 没装 Node 或装完没重开终端。

**`cargo` / `rustc` 找不到** → Rust 没装好，或装完没重开终端；重跑 `rustup-init.exe`。

**构建报错提到 `verify-export` 或 `python`** → 缺 Python 3，或安装时没勾 `Add python.exe to PATH`。

**`npm ci` 卡住 / 下载失败** → 切镜像 `npm config set registry https://registry.npmmirror.com`，或换热点。

**cargo 拉包超时** → 按第 7 步配置 rsproxy 镜像。

**打包报找不到 ISCC.exe** → 没装 Inno Setup 6，或装完没重开终端。

**打包报「模型或运行时没放齐，拒绝打包」** → 第 8 步的目录/文件名不对。注意 `vlm\models\` 必须两个 gguf 都在，`textai\models\` 里要有 `MiniCPM5-2B-Q4_K_M.gguf`，`vlm\bin\llama-server.exe` 也要在。只想先验证构建链路可加 `--allow-missing-models`。

**编译到一半磁盘满了** → `src-tauri\target` 会长到 15～20 GB，清理后重来；建议 25 GB 以上可用空间。

**应用里 OCR 卡片显示「未安装（模型文件缺失）」，或智能整理提示「智能整理模型不可用」** → 编译时没放模型，或放错层级（`resources\vlm\models\…` 而不是 `resources\vlm\vlm\models\…`）。

**按 `Win+V` 没反应** → 组合键被别的软件占用，或设置里关掉了。

---

## 九、许可证

**MIT 或 Apache-2.0 双许可**，任选其一：[LICENSE-MIT](LICENSE-MIT) · [LICENSE-APACHE](LICENSE-APACHE)，SPDX：`MIT OR Apache-2.0`。

第三方组件、字体、模型与内置图片的来源与许可见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
随包内置的模型权重（Xiaomi-OCR-0、MiniCPM5-2B）与可在线下载的模型（MiniCPM5-1B、Qwen3-4B / 8B / 14B、Qwen3-30B-A3B）均不随仓库分发，条款以上游发布页（GitHub / ModelScope / HuggingFace）为准；`vlm\bin` 运行时来自 llama.cpp（MIT）。

---

## 十、致谢

InfoCard 站在这些开源项目与模型的肩上，感谢作者与维护者：

**框架与运行时** — [Tauri](https://tauri.app)（MIT / Apache-2.0）、[Rust](https://www.rust-lang.org)、[React](https://react.dev)、[Vite](https://vite.dev)、[WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)（微软 Edge 渲染引擎）

**编辑与交互** — [TipTap](https://tiptap.dev) / ProseMirror（富文本）、[Monaco Editor](https://microsoft.github.io/monaco-editor/)（代码卡片）、[KaTeX](https://katex.org)、[MathLive](https://mathlive.io)、[MathJax](https://www.mathjax.org)、[mathml2omml](https://www.npmjs.com/package/mathml2omml)（Word 公式 OMML）、[Phosphor Icons](https://phosphoricons.com)、[Framer Motion](https://motion.dev)、[Zustand](https://zustand.docs.pmnd.rs)、[react-image-crop](https://github.com/DominicTobias/react-image-crop)、[react-virtual](https://tanstack.com/virtual)

**手写公式** — [ink-on](https://github.com/kimseungdae/ink-on) 与 CoMER 识别模型（Apache-2.0）、[ONNX Runtime Web](https://onnxruntime.ai)

**导出** — [docx](https://github.com/dolanmiu/docx)、[ExcelJS](https://github.com/exceljs/exceljs)、[jsPDF](https://github.com/parallax/jsPDF)、[html-to-image](https://github.com/bubkoo/html-to-image)

**后端与系统** — [SQLite](https://sqlite.org) / [rusqlite](https://github.com/rusqlite/rusqlite)、[Tantivy](https://github.com/quickwit-oss/tantivy)（全文检索）与中文分词 [cang-jie](https://github.com/fulhfn/cang-jie)、[jieba-rs](https://github.com/messense/jieba-rs)、[xcap](https://github.com/nashaofu/xcap)（屏幕捕获）、[image-rs](https://github.com/image-rs/image)、[Inno Setup](https://jrsoftware.org/isinfo.php)（安装包）

**模型与推理运行时** — [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT，含 CPU / Vulkan / CUDA 后端）与随其分发的 NVIDIA CUDA Runtime（遵循 NVIDIA CUDA Toolkit EULA）；OCR 模型 [Xiaomi-OCR-0](https://github.com/xiaomi-research/Xiaomi-OCR-0)（小米）；翻译 / 智能整理模型 [MiniCPM](https://github.com/OpenBMB/MiniCPM)（面壁智能 OpenBMB）；可在模型面板下载的 Qwen3 系列（通义千问）

**字体（SIL OFL 1.1）** — [Inter](https://github.com/rsms/inter) 与 [Noto Sans SC](https://github.com/notofonts/noto-cjk)（界面正文）、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) 与 [Sarasa Gothic / 更纱黑体](https://github.com/be5invis/Sarasa-Gothic)（代码与等宽场景）

各组件的版本、许可原文与具体用途见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)；字体许可全文在 `src/assets/fonts/licenses/`。

**开发与协作工具** — 本项目在编码、调试与文档整理过程中借助了以下 AI 工具（不属于运行时依赖，产生的代码与文档均经人工复核）：

- [OpenCode](https://opencode.ai) — Anomaly 出品的开源编码 agent（MIT，仓库 `anomalyco/opencode`，原 `sst/opencode`）
- [DeepSeek Harness](https://www.deepseek.com/harness/) — DeepSeek 开源的 agent harness（MIT，仓库 `deepseek-ai/deepseek-harness`，命令别名 `dsh`）
- [WorkBuddy](https://workbuddy.tencent.com) — 腾讯出品的 AI 办公工作台
- 豆包（工作模式）— 字节跳动的 AI 助手
