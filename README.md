# InfoCard：复制过的一切，都值得被留住

**Windows 上的剪贴板管理器 + 截图标注 + 贴图 + 企业信息卡片，一个窗口全搞定。**

按 `Win+V` 弹剪贴板历史，`Win+W` 打开资料夹，`Alt+Q` 截图标注，`Alt+W` / `Alt+E` 开信息卡片（窄版 / 宽版），`Ctrl+O` 收起或放回全部贴图；另有 `Alt+1`～`Alt+0` 十个键位可直接粘贴历史第 1–10 条（默认关闭，可在设置里开）。
剪贴板条目可以**置顶**（只改排序，永远排在最前）和**收藏**（只做标记、不参与排序），两者互不影响、可同时加在同一条上；筛选栏各有一颗图标，同一时间只开一个。
默认本地离线运行、不上传数据；仅在主动检查更新（含 OCR 卡片的「检测模型更新」）或下载模型时联网访问 GitHub / ModelScope / HuggingFace。

![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue) ![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-lightgrey) ![Tauri](https://img.shields.io/badge/Tauri-2.x-24C8D8)

> A local-first clipboard manager with screenshot annotation, image pinning and
> business-info card editing for Windows. Built with Tauri 2 + Rust + React 18.

**这份 README 只讲一件事：一台干净的 Windows 电脑，怎么把它编译成安装包。**
功能怎么用不在这里——装好之后从开始菜单「使用说明」或软件内「设置 → 关于 → 使用说明」看 `infocard-guide.html`。

| 章节 | 讲什么 | 什么时候看 |
| --- | --- | --- |
| [一、流程总览](#一先看这里整个流程长什么样) | 一张图看懂全部 9 步 | 先看这个 |
| [二、从零开始](#二从零开始一步不漏) | 每一步的下载地址、验证命令、镜像 | 照着做 |
| [三、常用命令](#三常用命令) | 开发、检查、打包的全部脚本 | 日常查 |
| [四、目录结构](#四目录结构) | 仓库里每个目录是干什么的 | 找文件 |
| [五、版本下限](#五版本下限) | 各组件最低版本、磁盘要求 | 排障 |
| [六、安装包行为](#六打出来的安装包会做什么) | 装到哪、卸载删什么 | 发版前 |
| [七、数据与限制](#七数据放在哪--已知限制) | 数据在哪、哪些功能有边界 | 用户提问时 |
| [八、常见问题](#八常见问题) | 报错 → 原因 → 处理 | 卡住时 |
| [九、许可证](#九许可证) · [十、致谢](#十致谢) | 授权与依赖清单 | 分发前 |

---

## 一、先看这里：整个流程长什么样

```
干净电脑
  ↓ 0.   tools\环境自检.exe            缺什么补什么，全绿再往下（每次改动机器后都可重跑）
  ↓ 1-6. Git / Node.js 20+ / Rust + MSVC / Python 3 / Inno Setup 6 / WebView2
  ↓ 7.   git clone → npm ci
  ↓ 8.   模型与 llama.cpp 运行时放进 src-tauri\resources\   （约 3.5 GB，来源见第 8 步）
  ↓ 9.   npm run installer -- --lite    → 轻量版（发 GitHub 用这个）
         npm run installer             → 完整版（多了 1.49 GB 翻译模型，不能传 Release）
         npm run installer -- --minimal → 极简版（仅本体 + 说明，不含任何模型与运行时）
```

产物固定落在 `dist-installer\`，同时复制一份到桌面：

| 产物 | 含什么 | 体积 | 用途 |
| --- | --- | --- | --- |
| `InfoCard_2.2.0_x64_setup_lite.exe` | 软件本体 + OCR 模型 + 推理运行时 | 约 1.1 GB | 发 GitHub Release，普通用户装 |
| `InfoCard_2.2.0_x64_setup.exe` | 上一行全部 + 翻译 / 智能整理模型 | 约 2.6 GB | 本地留存或另找渠道分发 |
| `InfoCard_2.2.0_x64_setup_minimal.exe` | 仅软件本体 + 使用说明（不含 OCR / 翻译模型与推理运行时） | 约 30～50 MB（实测为准） | 已有模型的机器覆盖更新 / 极简安装；也发 GitHub Release |

全程约 40～90 分钟，绝大部分时间在下载和首次编译（Rust 首编 5～15 分钟）。

> 只支持 **Windows 10 / 11 x64**。ARM 版 Windows、macOS、Linux 都编不出来。

**关于下载速度**：每一步都给了「官方地址 + 国内镜像/加速」两条路，任选一条，效果完全一样。国内网络建议直接用镜像。

---

## 二、从零开始，一步不漏

### 第 0 步：先体检，别自己猜

仓库里的 `tools\环境自检.exe` 是单文件程序（约 385 KB，静态链接，不依赖 .NET / VC++ 运行库），双击就开跑，逐项检查：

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

**仓库里不含模型与运行时二进制**，只保留 `vlm\`、`textai\` 两个带 `.gitkeep` 的空目录占位（模型与运行时合计约 3.5 GB：模型约 2.1 GB + CPU/Vulkan/CUDA 运行时约 1.4 GB，超过 GitHub 单文件 100 MB 上限）。`git clone` 出来这两个目录就在，不用自己新建；即使删空，构建脚本也会在目录缺失时自动创建。

这一节分三件事：**放成什么样** → **从哪来** → **放好后怎么验**。

#### 8.1 放成什么样

```
src-tauri\resources\
├─ vlm\
│  ├─ bin\      llama.cpp b13042 Windows x64 运行时（约 1.4 GB，含 CPU / Vulkan / CUDA 后端）
│  └─ models\   Xiaomi-OCR-0.Q4_K_M.gguf        504.8 MB
│               Xiaomi-OCR-0.mmproj-bf16.gguf   197.7 MB
└─ textai\
   └─ models\   MiniCPM5-2B-Q4_K_M.gguf         1489 MB
```

解压后要满足：

- `vlm.zip` 解出来的 `vlm` 目录**整个**放进 `src-tauri\resources\`（覆盖仓库里自带的空 `vlm\`，`.gitkeep` 可以留着，不影响检查）；
- `vlm\bin` 至少要有 `llama-server.exe`、`llama-server-impl.dll`、`llama.dll`、`llama-common.dll`、`mtmd.dll`、`ggml*.dll`，整套留着最稳（懒加载多个 `ggml-cpu-*.dll`）；
- 要让 NVIDIA 显卡走 CUDA，需额外保留 `ggml-cuda.dll`、`cudart64_12.dll`、`cublas64_12.dll`、`cublasLt64_12.dll`（同版本）；AMD / Intel 显卡走 `ggml-vulkan.dll`，CPU 兜底；缺任一项会自动跳过对应后端；
- OCR 是**主权重 + 视觉投影层**两个文件一套，缺一个不可用；
- `textai` 是纯文本模型，单文件，没有投影层。

#### 8.2 从哪来

| 内容 | 官方 | 国内镜像 / 加速 |
| --- | --- | --- |
| vlm 模型 + 运行时（打成一个包） | Release 页 <https://github.com/CYWL01/InfoCard/releases/tag/v2.2.0> 的 `vlm.zip` | 同一页面加下载加速前缀，例如 `https://ghfast.top/https://github.com/.../vlm.zip` |
| 翻译 / 智能整理模型 | 同一 Release 页的 `textai.zip` | 同上加速前缀 |
| llama.cpp 运行时单独取（想换新版） | <https://github.com/ggml-org/llama.cpp/releases> 选 `llama-b*-bin-win-vulkan-x64.zip` 作为基础，再合并同版本的 `llama-b*-bin-win-cuda-12.4-x64.zip`（取 `ggml-cuda.dll`）与 `cudart-llama-bin-win-cuda-12.4-x64.zip`（取三个 `cu*.dll`）；没有 NVIDIA 显卡可只放 Vulkan/CPU 版 | `https://gh-proxy.com/` + 原始链接 |

#### 8.3 放好后怎么验

```bash
tools\环境自检.exe --no-pause   # 三项（vlm 模型 / 运行时 / textai 模型）应变绿，退出码 0
```

#### 8.4 安装版 / 极简版怎么补模型（不进源码目录）

上面 8.1 的 `src-tauri\resources\` 是**源码构建时的打包来源**；装好的应用只从**安装目录**找模型（默认 `C:\InfoCard`）：

```
C:\InfoCard\
├─ infocard.exe
├─ vlm\bin\        llama-server.exe 与 CPU / Vulkan / CUDA 运行库
├─ vlm\models\     Xiaomi-OCR-0.Q4_K_M.gguf + Xiaomi-OCR-0.mmproj-bf16.gguf
└─ textai\models\  MiniCPM5-2B-Q4_K_M.gguf
```

- **注意 zip 包内部层级**：`vlm.zip` 的根是 `bin/`、`models/`，`textai.zip` 的根是 `models/`，均**没有** `vlm\` / `textai\` 这一层。手动补模型时要先建好目标文件夹再解压：
  - 把 `vlm.zip` 解压到 `C:\InfoCard\vlm\`（最终得到 `vlm\bin\llama-server.exe`、`vlm\models\*.gguf`）；
  - 把 `textai.zip` 解压到 `C:\InfoCard\textai\`（最终得到 `textai\models\MiniCPM5-2B-Q4_K_M.gguf`）。
  - 直接解压到 `C:\InfoCard\` 根下会变成 `C:\InfoCard\bin`、`C:\InfoCard\models`，应用找不到。
- `vlm.zip` 必须放：它同时提供 OCR 模型和 `llama-server` 运行时，翻译 / 智能整理也共用 `vlm\bin` 运行时；只放 `textai.zip` 翻译仍然不可用。
- 放好后重启应用，在「设置 → 模型」应看到 OCR「已就位 · 未加载」、文本模型「已就位 · 未加载」，首次使用自动加载。
- 更省事的办法：**在「设置 → 模型 → 下载与管理模型」里直接下载**（见 8.5）；极简版下载「默认版 OCR 包」会自动解压到安装目录 `vlm\`，不需要手动解压。
- 覆盖安装轻量版 / 完整版也会保留原有 `vlm\`、`textai\`、`data\`（安装器不会删除它们）；卸载则会按既有策略彻底清理。

#### 8.5 模型中心下载源、社区新版 OCR 的优劣与版本责任

**下载源（官方 + 国内高速镜像，界面可切换）**

| 下载项 | 官方源 | 国内高速镜像 / 加速源 |
| --- | --- | --- |
| OCR 默认包 `vlm.zip`（含运行时，约 1.47 GB） | GitHub Release `v2.2.0/vlm.zip` | `ghfast.top`、`gh-proxy.com`、`ghproxy.net` 前缀加速（同一份官方资产） |
| 默认文本 MiniCPM5-2B（约 1.49 GB） | 魔搭 ModelScope `OpenBMB/MiniCPM5-2B-GGUF`；HuggingFace 官方 | `hf-mirror.com` 同路径 |
| 其他文本档位（MiniCPM5-1B、Qwen3-4B/8B/14B/30B-A3B） | 魔搭 ModelScope；HuggingFace 官方 | `hf-mirror.com` 同路径 |
| 社区新版 OCR 权重（约 754 MB，不含运行时） | HuggingFace `prithivMLmods/Xiaomi-OCR-0-GGUF` | `hf-mirror.com` 同路径 |

所有自动下载都会校验文件大小；`vlm.zip` 与社区新版其中两个 GGUF 还会校验 SHA-256，校验失败即拒绝落位并提示换源。下载失败可换源重试，断点续传的 `.part` 按来源隔离。

**社区新版 OCR 与内置默认版的区别 / 优劣**

- 内置默认版：`vlm.zip` 里的 `Xiaomi-OCR-0.Q4_K_M.gguf`（529,297,664 字节）+ `mmproj-bf16`，固定哈希、随应用验证过，**一键补齐模型与运行时**；量化配方较旧、没有 MTP 层。
- 社区新版：`prithivMLmods/Xiaomi-OCR-0-GGUF` 在 2026-12-16 重新上传的 `Q4_K_M`（547,314,592 字节）+ `mmproj-bf16`（与内置文件 SHA-256 相同）；新版转换器（合并张量、含 MTP 层）、量化配方较新；**仅权重，需要已有 `vlm\bin` 运行时**；本版固定到 revision `56526c91071fc46988e9083bd6aa4c673e5b473d`，国内可用 hf-mirror 下载。
- 实测（本应用同款 `llama-server`、CUDA、官方 4 张样图、`max_tokens 1024`）：**速度基本持平**（生成都约 175 tok/s）；**识别质量互有胜负**——receipt、qianziwen 输出完全一致；dense-equations 新版略贴近参考排版；handwrite-formula 内置版更接近参考答案（新版把多处 `ρ` 识成 `p`/`P`）。MTP 层当前应用未启用，没有看到加速。
- 结论：默认保持内置版；社区新版只作为**可选**（已有运行时的机器尝鲜 / 对比），不满意可一键「恢复内置」。下载到 `data\models\ocr-community\`，不覆盖 `vlm\models\` 里的默认权重。

**版本不同 / 版本不对时的责任**

- 社区新版与内置默认版**不是同一份模型文件（版本不同）**；应用在模型中心明确标注，默认始终是内置版。
- 社区源**锁定本次验证的 revision 与 SHA-256**；如果上游改动、镜像缓存异常导致大小/哈希不符，判为「版本不对」，**拒绝启用**并提示换源 / 恢复内置，不会静默覆盖默认模型。
- **后续上游再更新、或未来运行时 / 接口变化导致不兼容，由后续版本负责适配与更新**（重新验证、更新固定 revision 与哈希、更新优劣说明）；本版只对本次锁定的社区版本负责，不自动跟随上游 `main`。

**不影响前端编译和 `npm run tauri:dev` 开发调试**；但默认 `npm run installer` 会在打包前核对模型与运行时，缺了直接报错拦截（轻量版只核对 `vlm`，不要求 textai 模型），只有加 `--allow-missing-models` 才能跳过检查。缺模型时「截图/图片文字识别」「资料夹 → 智能整理」「编辑器翻译」这三处会提示模型不可用。

**暂时拿不到 textai 模型也没关系**：不影响前端编译与 `npm run tauri:dev`，但完整版打包前需要补齐（`--lite` 不要求 textai）。装好应用后可在「设置 → 模型 → 下载与管理模型」按轻量 / 均衡 / 高质量 / 旗舰档位下载 MiniCPM5-1B、Qwen3-4B、Qwen3-8B、Qwen3-14B、Qwen3-30B-A3B（内置 MiniCPM5-2B；走 ModelScope 国内镜像或 HuggingFace，支持断点续传），下载完点「使用」即可承担翻译与智能整理。面板会按当前机器显存与内存动态评估整卡 / 混合 / 纯 CPU / 内存可能不足；旗舰模型只列出、不内置、不限制下载。HuggingFace 与 GitHub 相关功能在部分网络环境下可能需要自备代理或加速工具，界面均提供手动链接与提示。

**OCR 模型的更新**：OCR 卡片提供官方项目主页（<https://github.com/xiaomi-research/Xiaomi-OCR-0>）与「检测模型更新」——通过 GitHub 提交 / Release（必要时回退 HuggingFace）对比内置基线，只提示「可能有更新」，不会自动替换主模型与 mmproj。

---

### 第 9 步：构建并出包

```
npm run check        # 类型检查 + 导出回归 + 说明书同步校验 + 单元测试（可选，但建议先跑）
npm run installer    # 构建 + Inno 打包 + 自动复制一份到桌面
```

- 首次会编译 Rust（**5～15 分钟**，满屏编译日志正常），之后增量很快；
- 产物：`dist-installer\InfoCard_2.2.0_x64_setup.exe`（约 2.6 GB，含模型与 GPU 运行时），同时复制到桌面；
- 想换输出目录：`npm run installer -- --out "D:\xxx"`；
- 只想开发调试、不打包：`npm run tauri:dev`。

**构建链会检查的东西**：打包前会核对模型权重、`llama-server.exe` 以及 Vulkan / CUDA 运行时 DLL 是否齐全，缺了**直接失败**并告诉你要放哪——这样不会产出一个「装完 OCR / 翻译用不了」的安装包（轻量版只核对 `vlm`，不要求翻译模型；极简版不核对也不打包任何模型/运行时）。

三个产物形态：

| 形态 | 命令 | 产物 | 含什么 |
| --- | --- | --- | --- |
| 完整版（默认） | `npm run installer` | `InfoCard_2.2.0_x64_setup.exe`（约 2.6 GB） | 本体 + OCR + 翻译两套模型 + CPU/Vulkan/CUDA 运行时，装完即全离线全功能 |
| 轻量版 | `npm run installer -- --lite` | `InfoCard_2.2.0_x64_setup_lite.exe`（约 1.1 GB） | 本体 + OCR + 运行时，不含 1.49 GB 翻译模型 |
| **极简版** | `npm run installer -- --minimal` | `InfoCard_2.2.0_x64_setup_minimal.exe`（约 30～50 MB，实测为准） | **仅本体 + 使用说明**；不含 `vlm\`（OCR 模型与运行时）和 `textai\`（翻译模型）；即使 `resources\` 里有模型也不打进包 |

- 完整版**超过 GitHub Release 单文件 2 GiB 上限**，只能本地留存或另找渠道分发。
- 轻量版装完截图识别直接可用；翻译 / 智能整理在「设置 → 模型 → 下载与管理模型」按档位下载（或导入本地模型），也可把 `textai.zip` 解压到安装目录。**发版到 GitHub 用这个。**
- 极简版装完只有本体；OCR 在「设置 → 模型 → 下载与管理模型 → OCR 模型」下载「默认版（含运行时）」（或安装轻量版/完整版）；翻译 / 智能整理在模型中心下载默认 2B 或其他档位。**极简版也发 GitHub Release**（体积只有几十 MB，适合已有模型的机器覆盖更新 / 只更新本体）。

Release 页（`v2.2.0`）放四个资产，与上表一一对应：

| 资产 | 是什么 | 体积 | 使用者怎么用 |
| --- | --- | --- | --- |
| `InfoCard_2.2.0_x64_setup_lite.exe` | 轻量版安装包（内置 OCR） | 约 1.1 GB | 普通用户直接装 |
| `InfoCard_2.2.0_x64_setup_minimal.exe` | 极简版安装包（仅本体 + 使用说明） | 约 30～50 MB | 已有 `vlm\` / `textai\` 的机器覆盖更新，或只想换本体 |
| `vlm.zip` | OCR 模型 + llama.cpp 运行时 | 约 1.4 GB | 从源码构建的人解压到 `src-tauri\resources\vlm\`；极简版 / 安装版用户解压到安装目录形成 `<安装目录>\vlm\`（或直接在模型中心下载默认 OCR 包） |
| `textai.zip` | 翻译 / 智能整理模型（不压缩） | 约 1.45 GB | 同上，解压到 `src-tauri\resources\textai\`；安装版也可解压到 `<安装目录>\textai\`，或在模型中心直接下载默认 2B / 其他档位 |

完整版安装包超过 GitHub 单文件上限，不上传。

四个开关：

- `--lite`：出轻量版（如上）；
- `--minimal`：出极简版（仅本体 + 使用说明，不含任何模型与运行时；与 `--lite` 互斥；无需再叠加 `--allow-missing-models`，日志会明确跳过模型核对；即使 `src-tauri\resources\` 里模型齐全也不会打进包）；
- `--allow-missing-models`：只想验证构建链路、暂时不放模型时用（打出的包没有 OCR 和翻译）；
- `--offline`：确实断网、且本机 cargo 缓存已经齐了，才加这个；默认是联网构建。

---

## 三、常用命令

```bash
npm ci                          # 按 lock 装依赖（首次）
npm run tauri:dev               # 开发模式，改前端热更新
npm run check                   # tsc + 导出回归 + 说明书同步校验 + 前端单测（vitest，59 个用例）
npm run check:rust              # Rust 后端单测
npm run check:all               # 两者一起
npm run test:unit               # 只跑前端单测
npm run verify:export           # 只跑导出回归（Python 标准库）

npm run guide:pull              # 从官网仓库生成 infocard-guide.html（说明书唯一来源）
npm run guide:check             # 只校验说明书是否与官网版一致

npm run build                   # 只构建前端产物（含 KaTeX CSS 生成 + 导出回归）
npm run installer               # 构建 + 打包 + 复制到桌面
npm run installer -- --out "D:\xxx"
npm run installer -- --lite                   # 轻量版：不内置翻译模型（约 1.1 GB）
npm run installer -- --minimal                # 极简版：仅本体 + 使用说明，不含任何模型与运行时
npm run installer -- --allow-missing-models   # 没放模型时只验证链路
npm run installer -- --offline                # 已缓存 crates、断网构建

npm run dev                     # 只起 Vite 开发服务器（浏览器里看前端，无 Tauri 能力）
npm run preview                 # 预览 npm run build 的产物

npm run icon:gen                # 从 src/assets/brand 的 SVG 重新生成图标
tools\环境自检.exe --no-pause     # 环境体检，全绿返回 0
tools\build-env-check.bat        # 改了自检逻辑后重新编译它

git --no-pager log --oneline -5  # 看当前版本
```

---

## 四、目录结构

下面是**主要目录与关键文件**（节选，不是全量清单）：

```
.
├─ src/                     前端（React 18 + TypeScript + Vite 6）
│  ├─ pages/                各窗口，按目录分：clipboard / stash / editor / infocard / shot / pin / settings / mathkbd（公式键盘），另有 ToastWindow
│  ├─ components/           通用组件（含 rich/ 富文本节点、annotation/ 标注）
│  ├─ lib/                  API 封装（api.ts）、导出（export/ 下 docx/xlsx/pdf…）、结构化翻译（docTranslate.ts）、OCR 富文本
│  ├─ store/                Zustand 状态（clipboard / window / theme / i18n …）
│  ├─ styles/               CSS 变量与页面样式
│  └─ assets/               字体、品牌图形（brand/*.svg 为真源）
├─ src-tauri/               后端（Rust）
│  ├─ src/                  clipboard / shot / ocr_vlm / text_ai / engine / db / search / hotkey / data_readme …
│  ├─ resources/            模型与运行时（不随仓库分发，按第 8 步放入，见其 README.md）
│  ├─ assets/               编进 exe 的素材（当前只有内置示例壁纸 bg-default.webp）
│  ├─ capabilities/         Tauri 权限声明
│  ├─ icons/                应用图标（由 src/assets/brand 生成）
│  └─ tauri.conf.json       窗口、CSP、打包配置
├─ public/                  静态资源：手写公式模型（models\comer 下的 ONNX）、MathJax 单文件（mathjax\，内置不进打包图）、
│                           favicon（内置预设壁纸与植物纹样已下线；背景只剩实色与用户导入图片，示例图编在 exe 里）
├─ scripts/                 inno.mjs（打包）、guide.mjs（说明书同步）、gen-brand-icons、gen-katex-css、verify_export.py + verify-export.mjs（导出回归）、make-wizard-images.ps1（向导图）、fixtures/（回归素材）
├─ installer/               infocard.iss + wizard-*.bmp 向导图 + guide-assets/（说明书自带的字体与图标）
├─ tools/                   环境自检（源码 + 单文件 exe + 编译脚本）
├─ patches/                 patch-package 补丁
├─ index.html               前端入口（Vite 根页面，同步加载 public\mathjax）
├─ vite.config.ts           前端构建配置（静态复制 vscode 语言模型 / onnxruntime wasm / mathlive 字体）
├─ vitest.config.ts · tsconfig.json
├─ infocard-guide.html      给最终用户的使用说明（随安装包分发，不是开发文档）
├─ 品牌标识设计规范-v2.html  品牌标识定稿规范（Logo / 图标 / 水印的设计参照，纯静态预览页，不参与构建与打包）
├─ THIRD_PARTY_LICENSES.md  第三方组件、字体、模型许可
├─ LICENSE-MIT / LICENSE-APACHE
├─ watermark-badge/         C 标水印成品（品牌资产，随仓库分发）
├─ .design/ · .tmp-shot/ · tmp/   本地设计稿与临时工作区（已 gitignore，可自行清理）
├─ dist/                    前端构建产物（已 gitignore，由 npm run build 生成）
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
| 磁盘 | 25 GB 可用 | 自检低于 25 GB 会提示；模型与运行时约 3.5 GB + 编译产物约 15 GB + 安装包约 2.6 GB |

依赖版本由 `package-lock.json` 锁死，与本机 Node 具体版本无关，所以 `npm ci` 装出来的前端依赖永远一致。
Node 下限同时写在 `package.json` 的 `engines` 里（`npm` 会在不满足时告警），Rust 下限写在 `src-tauri/Cargo.toml` 的 `rust-version` 里；版本号本身只有 `package.json` 一个源头，安装包文件名与 `iss` 的 `AppVer` 都由 `scripts/inno.mjs` 注入。

---

## 六、打出来的安装包会做什么

1. **安装目录沿用旧版**：读注册表 `HKLM\...\Uninstall\InfoCard` 的 `InstallLocation` 原样装回去（一般 `C:\InfoCard`），全新机器落在系统盘根目录 `InfoCard`，不进 `Program Files`。
2. **卸载彻底清理、不留残留**：卸载时一并删除程序目录、`data\` 本地数据（剪贴板历史、资料夹、卡片、设置、日志、WebView 缓存）、自定义数据目录、开机自启注册表项，以及旧版本遗留在 AppData / LocalAppData 的目录。
3. **清理旧版残留**：旧 NSIS 的 `uninstall.exe`、旧说明书、已下线的 `ocr\` 目录。
4. **说明书随包安装**，开始菜单有「使用说明」入口；程序内「设置 → 关于 → 使用说明」是同一份文件。说明书依赖的字体（`assets\fonts\*.woff2`）与图标（`icon-infocard.svg`、`favicon.ico`）也一并装到程序目录，离线打开不丢样式。
   - 正文**唯一来源是官网仓库**的 `infocard-guide.html`：只改官网那份，然后在项目里 `npm run guide:pull` 生成。脚本自动加两处随包补丁——把指向 `infocard.html` / `index.html` 的站内链接收回到 `#top`，并补回「打开即定位快捷键」脚本；`npm run check` 里带 `guide:check`，两边漂移会直接报错。
5. 检测 WebView2，缺失时提示先装。
6. **三种形态**：完整版 / 轻量版按上表带入对应模型；极简版只装 `infocard.exe` 与使用说明，装完弹窗提示怎么补 OCR / 翻译模型。覆盖安装不会删除已有的 `vlm\`、`textai\`、`data\`（所以极简版覆盖到已有模型的机器上可直接复用）；卸载仍按第 2 条彻底清理，包括 `vlm\`、`textai\`（即使模型是后来手动放入的）。

压缩用 `lzma2/max`，但 `.gguf` 标了 `nocompression`（压缩收益极小、耗时很长）。

安装包无代码签名，Windows 会提示「未知发布者」，杀软可能拦一下，选「仍要运行」即可。
安装器会通过 `taskkill /F /T` 强制结束正在运行的 `infocard.exe` 与 `llama-server.exe`（`CloseApplications=force`）。**覆盖安装前建议先保存正在编辑的内容**，强制结束后未保存的草稿不会保留。

---

## 七、数据放在哪 / 已知限制

数据只在这两处，不写 `%APPDATA%`，不写临时目录：

1. **程序目录下的 `data\`**（默认）：`db\infocard.db`、`index\`、`images\`（含 `images\watermarks`）、`clips\`、`editor\`、`pin\`、`stash\`、`wallpapers\`（含 `wallpapers\gallery`、索引 `gallery-index.json` 与一次性标记 `.gallery-migrated`、`.gallery-seeded`）、`brand-icons\`、`cache\`、`logs\`、`models\textai\`（模型面板下载的 GGUF，可能数 GB～十几 GB）、`settings.json`、`glossary.txt`、`custom-root.txt`（自定义数据目录指针，只有改过目录才有）、迁移标记 `.migrated`、`local\InfoCardWebView`（WebView2 profile）。另外 `tauri.conf.json` 的 `assetProtocol.scope` 仍放行 `$APPDATA/com.infocard.desktop/**` 与 `$APPCACHE/**`，只为读取与清理早期版本残留，运行时不会写入这些位置。
2. 设置里指定的自定义绝对路径，记录在 `data\custom-root.txt`，重启生效。正式版重启后只会尝试把安装目录旧 `data\` 里的 `db`（复制）、`images`（复制）、`clips` 与 `editor`（移动）迁移到新目录；`settings.json`、`glossary.txt`、`stash\` 附件、`models\textai\`、壁纸与水印资源等**不会自动迁移**，需要时请手动复制。切换前建议先备份旧目录。

数据根里自带两份程序生成的说明（`说明.txt`、`说明.html`，同一份清单渲染两种格式，只读）：逐个列出 `db\`、`index\`、`images\`、`local\` 等每个子目录是什么、能不能删。每次启动按当前版本重写（内容没变就跳过），手改会被覆盖。应用内「设置 → 关于 → 打开数据目录」可直接在资源管理器打开该目录，「数据目录说明」按钮则直接打开其中那份 `说明.html`（缺失时退回 `说明.txt`）。

- 仅支持 Windows，未对 4K 以上分辨率做专项验证。
- 长截图依赖滚动内容的重叠特征，动画/全屏视频场景可能拼接失败。
- `Win+V` 会接管系统剪贴板面板，不习惯可在设置里关掉。
- 剪贴板历史默认全部保留、不自动清理，长期使用数据库会变大；备份是**明文 JSON**，里面可能有密码，别放公共网盘。
- 界面只有中文（`src/store/i18n.ts` 是单语中文词典，仅个别数据保留 `nameEn` 之类的英文字段，没有切换入口）。
- 翻译与智能整理默认使用 MiniCPM5-2B（完整版随包内置；轻量版 / 极简版可在「设置 → 模型 → 下载与管理模型」下载默认 2B，也可在线下载 MiniCPM5-1B / Qwen3-4B / Qwen3-8B / Qwen3-14B / Qwen3-30B-A3B 或导入本地 GGUF 替换）；模型质量、速度与硬件要求随模型不同，整体属于「本地机翻」水平，正式文本请人工复核。
- OCR 默认使用 Xiaomi-OCR-0：轻量版 / 完整版内置；极简版在模型中心下载「默认版（含运行时）」即可补齐。模型中心另提供可选的社区新版 OCR 权重（仅权重，需已有运行时；与内置默认不是同一份文件，实测速度基本持平、质量互有胜负，详见第 8.5 节）；不满意可随时「恢复内置」。

---

## 八、常见问题

每条按「现象 → 原因 → 处理」写。

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `npm` / `node` 不是内部或外部命令 | 没装 Node，或装完没重开终端 | 按第 2 步装好，关掉所有终端再开新的 |
| `cargo` / `rustc` 找不到 | Rust 没装好，或装完没重开终端 | 重跑 `rustup-init.exe`，再开新终端 |
| 构建报错提到 `verify-export` 或 `python` | 缺 Python 3，或没勾 PATH | 按第 4 步重装并勾 `Add python.exe to PATH` |
| `npm ci` 卡住 / 下载失败 | npm 官方源在国内慢 | `npm config set registry https://registry.npmmirror.com`，或换热点 |
| cargo 拉包超时 | crates.io 直连慢 | 按第 7 步配 rsproxy 镜像 |
| 打包报找不到 `ISCC.exe` | 没装 Inno Setup 6，或没重开终端 | 按第 5 步装，重开终端 |
| 打包报「模型或运行时没放齐，拒绝打包」 | 第 8 步的目录或文件名不对 | `vlm\models\` 两个 gguf 都要在，`textai\models\` 要有 `MiniCPM5-2B-Q4_K_M.gguf`，`vlm\bin\llama-server.exe` 也要在；只想验链路加 `--allow-missing-models`，或出仅本体的极简版 `--minimal` |
| 极简版装完 OCR / 翻译提示模型缺失 | 极简版本来就不含任何模型与运行时 | 打开「设置 → 模型 → 下载与管理模型」：OCR 下「默认版（含运行时）」，翻译下默认 2B 或其他档位；已有运行时再考虑社区新版 OCR 权重 |
| 手动解压 `vlm.zip` / `textai.zip` 后模型仍不生效 | 解压层级不对（zip 根是 `bin/`、`models/`，没有 `vlm\` / `textai\` 层） | 解压到 `<安装目录>\vlm\` 与 `<安装目录>\textai\`，确认最终路径是 `vlm\bin\llama-server.exe`、`textai\models\MiniCPM5-2B-Q4_K_M.gguf`，然后重启 |
| `--minimal` 与 `--lite` 同时传报错 | 两者互斥 | 极简版已不含任何模型，不要再与 `--lite` 同时使用 |
| 编译到一半磁盘满了 | `src-tauri\target` 会长到 15～20 GB | 清掉重来，留 25 GB 以上 |
| OCR 卡片显示「未安装（模型文件缺失）」/ 智能整理提示模型不可用 | 编译时没放模型，或层级放错 | 目录应是 `resources\vlm\models\…`，不是 `resources\vlm\vlm\models\…` |
| 按 `Win+V` 没反应 | 组合键被别的软件占用，或设置里关掉了 | 到「设置 → 快捷键」检查开关与键位 |
| 打包成功但 `dist` 里缺 `mathjax/` 或 `ort-wasm/` | 前端依赖没装全（`npm ci` 未完成） | 重跑 `npm ci` 再 `npm run build`；`mathjax` 已内置在 `public/`，`ort-wasm` 来自 `onnxruntime-web` |

---

## 九、许可证

**MIT 或 Apache-2.0 双许可**，任选其一：[LICENSE-MIT](LICENSE-MIT) · [LICENSE-APACHE](LICENSE-APACHE)，SPDX：`MIT OR Apache-2.0`。

第三方组件、字体、模型与内置图片的来源与许可见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
随包内置的模型权重（Xiaomi-OCR-0、MiniCPM5-2B）与可在线下载的模型（MiniCPM5-1B、Qwen3-4B / 8B / 14B、Qwen3-30B-A3B）均不随仓库分发，条款以上游发布页（GitHub / ModelScope / HuggingFace）为准；`vlm\bin` 运行时来自 llama.cpp（MIT）。
仓库里唯一内置的第三方运行时代码是 MathJax 3.2.2 的 es5 单文件（Apache-2.0），放在 `public/mathjax/`，许可原文同目录保留；它不参与打包图，只是随 `public/` 原样拷进 `dist/mathjax/`。

---

## 十、致谢

InfoCard 站在这些开源项目与模型的肩上，感谢作者与维护者：

**框架与运行时** — [Tauri](https://tauri.app)（MIT / Apache-2.0）、[Rust](https://www.rust-lang.org)、[React](https://react.dev)、[Vite](https://vite.dev)、[WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)（微软 Edge 渲染引擎）

**编辑与交互** — [TipTap](https://tiptap.dev) / ProseMirror（富文本）、[Monaco Editor](https://microsoft.github.io/monaco-editor/)（代码卡片）、[@vscode/vscode-languagedetection](https://github.com/microsoft/vscode-languagedetection)（代码卡片语言识别）、[KaTeX](https://katex.org)、[MathLive](https://mathlive.io)、[MathJax](https://www.mathjax.org)（3.2.2 单文件已内置在 `public/mathjax/`）、[mathml2omml](https://www.npmjs.com/package/mathml2omml)（Word 公式 OMML）、[Phosphor Icons](https://phosphoricons.com)、[Framer Motion](https://motion.dev)、[Zustand](https://zustand.docs.pmnd.rs)、[react-image-crop](https://github.com/DominicTobias/react-image-crop)、[react-virtual](https://tanstack.com/virtual)

**手写公式** — [ink-on](https://github.com/kimseungdae/ink-on) 与 CoMER 识别模型（Apache-2.0）、[ONNX Runtime Web](https://onnxruntime.ai)、[TensorFlow.js](https://www.tensorflow.org/js)（CoMER 的 JS 推理链路）

**导出** — [docx](https://github.com/dolanmiu/docx)、[@micromatrix.org/docx-math-converter](https://www.npmjs.com/package/@micromatrix.org/docx-math-converter)（Word 公式兜底转换）、[ExcelJS](https://github.com/exceljs/exceljs)、[jsPDF](https://github.com/parallax/jsPDF)、[html-to-image](https://github.com/bubkoo/html-to-image)

**构建与素材工具** — [opentype.js](https://opentype.js.org)（字体轮廓 → 矢量）、[sharp](https://sharp.pixelplumbing.com)（图标与图片生成）、[patch-package](https://github.com/ds300/patch-package)、[Vitest](https://vitest.dev)

**后端与系统** — [SQLite](https://sqlite.org) / [rusqlite](https://github.com/rusqlite/rusqlite)、[Tantivy](https://github.com/quickwit-oss/tantivy)（全文检索）与中文分词 [cang-jie](https://github.com/fulhfn/cang-jie)、[jieba-rs](https://github.com/messense/jieba-rs)、[xcap](https://github.com/nashaofu/xcap)（屏幕捕获）、[image-rs](https://github.com/image-rs/image)、[Inno Setup](https://jrsoftware.org/isinfo.php)（安装包）

**模型与推理运行时** — [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT，含 CPU / Vulkan / CUDA 后端）与随其分发的 NVIDIA CUDA Runtime（遵循 NVIDIA CUDA Toolkit EULA）；OCR 模型 [Xiaomi-OCR-0](https://github.com/xiaomi-research/Xiaomi-OCR-0)（小米）；翻译 / 智能整理模型 [MiniCPM](https://github.com/OpenBMB/MiniCPM)（面壁智能 OpenBMB）；可在模型面板下载的 Qwen3 系列（通义千问）

**字体（SIL OFL 1.1）** — [Inter](https://github.com/rsms/inter) 与 [Noto Sans SC](https://github.com/notofonts/noto-cjk)（界面正文）、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) 与 [Sarasa Gothic / 更纱黑体](https://github.com/be5invis/Sarasa-Gothic)（代码与等宽场景）

各组件的版本、许可原文与具体用途见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)；字体许可全文在 `src/assets/fonts/licenses/`。

**开发与协作工具** — 本项目在编码、调试与文档整理过程中借助了以下 AI 工具（不属于运行时依赖，产生的代码与文档均经人工复核）：

- [OpenCode](https://opencode.ai) — Anomaly 出品的开源编码 agent（MIT，仓库 `anomalyco/opencode`，原 `sst/opencode`）
- [DeepSeek Harness](https://www.deepseek.com/harness/) — DeepSeek 开源的 agent harness（MIT，仓库 `deepseek-ai/deepseek-harness`，命令别名 `dsh`）
- [WorkBuddy](https://workbuddy.tencent.com) — 腾讯出品的 AI 办公工作台
- 豆包（工作模式）— 字节跳动的 AI 助手
