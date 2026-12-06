# InfoCard:复制过的一切，都值得被留住！

**Windows 上的剪贴板管理器 + 截图标注 + 贴图 + 企业信息卡片，一个窗口全搞定。**

按 `Win+V` 弹出剪贴板历史，按 `Win+W` 打开资料夹，按 `Alt+Q` 截图并标注，

`Alt+W` / `Alt+E` 直接开信息卡片（窄版 / 宽版）。所有数据只存在你自己的电脑上，不联网、不上传。



![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue)    ![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-lightgrey)    ![Tauri](https://img.shields.io/badge/Tauri-2.x-24C8D8)

> A local-first clipboard manager with screenshot annotation, image pinning and
> business-info card editing for Windows. Built with Tauri 2 + Rust + React 18.
> No network access, no cloud sync — your clipboard never leaves your machine.



***

## 一、完全新手：从一台空电脑到能打开应用

下面按顺序做，每一步都给了 "怎么确认成功"。**全程大约 30～60 分钟**，其中大半时间在下载和编译。

> 只支持 Windows 10 / 11（64 位）。macOS 和 Linux 跑不起来。

### 第 0 步：先做一次环境体检（可选，但强烈建议）

不用自己猜缺什么。仓库里有个 `tools\环境自检.exe`，双击它，会把 Node、Rust、MSVC、Python、WebView2、磁盘空间、网络连通性、模型文件逐项检查一遍，每条没通过的直接写明"去哪里装、装完怎么验证"。

- 底部绿字「环境齐了」→ **第 1～3 步全部可以跳过，直接从第 4 步「把代码下载到本地」开始**
- 底部红字「还差 N 项」→ 照着提示装第 1～3 步里对应的东西，装完再双击一次，直到变绿

它是个 376 KB 的单文件，不依赖 .NET 或 VC++ 运行库。不进交互的话可以跑 `环境自检.exe --no-pause`，全通过返回 0。

> 还没下载仓库也能先体检：在 GitHub 页面点开 `tools/环境自检.exe`，右上角 **Download raw file** 单独下载这一个文件即可。

### 第 1 步：装 Node.js（前端工具链）

> 第 1～3 步装的软件**不用和作者版本完全一致**，装当前稳定版就行，只要不低于最低版本（Node ≥ 18、Rust ≥ 1.77、Python 3）。具体下限见文末「环境版本要求」。

> 第 0 步自检已经全绿的话，第 1～3 步整段跳过，直接去第 4 步。



1. 打开 [https://nodejs.org/](https://nodejs.org/) ，点绿色的 **LTS** 版本下载。

2. 双击安装，一路点 "下一步"，**不要改任何勾选项**。

3. 装完后**关掉所有命令行窗口**（重要，否则新装的命令认不出来），重新打开一个 PowerShell。

4. 输入下面两行，都能看到版本号就说明成功：



```
node -v
npm -v
```

### 第 2 步：装 Rust（后端语言）



1. 打开 [https://www.rust-lang.org/tools/install](https://www.rust-lang.org/tools/install) ，下载 **rustup-init.exe** 并双击。

2. 它可能会先弹一个提示，说需要 Visual Studio 的 C++ 工具，**直接按&#x20;**`1`**&#x20;回车**让它自动装（这一步会下载几个 GB，慢但只需一次）。

3. 装完后可能提示 "是否重启"，重启电脑最省事。

4. 重新打开 PowerShell，输入：



```
rustc -V
```

能看到类似 `rustc 1.xx.x` 就成功。

> 如果按 1 之后它报错，就手动装一次 Visual Studio Build Tools（
>
> [https://visualstudio.microsoft.com/downloads/](https://visualstudio.microsoft.com/downloads/)
>
>  ，选 "Build Tools"，安装时勾上 "使用 C++ 的桌面开发"），装完再运行一次 rustup-init.exe。

### 第 3 步：装 Python 3



1. 打开 [https://www.python.org/downloads/](https://www.python.org/downloads/) ，点黄色的 **Download Python 3.x** 。

2. 双击安装，**第一屏一定要勾上 "Add python.exe to PATH"**（这一步漏了后面必失败），然后点 Install Now。

3. 重新打开 PowerShell，输入：



```
python --version
```

能看到 `Python 3.x.x` 就成功。如果提示 "不是内部或外部命令"，就是刚才没勾 PATH，重装一次即可。

### 第 4 步：把代码下载到本地

> 第 0 步自检全绿的，从这里开始就是你的第一步。

任选一种：



* **会用 git**：`git clone 仓库地址`（比如 `git clone https://github.com/CYWL01/InfoCard.git`）

* **不会用 git**：在 GitHub 页面点绿色 **Code → Download ZIP**，解压。

解压 / 克隆后，建议把文件夹放在一个**路径短、没有空格**的地方，比如 `D:\InfoCard`。

放在桌面、OneDrive 里有时会因为同步或权限出怪问题。

### 第 5 步：装项目依赖（约 600 MB，第一次要几分钟）



```
cd D:\InfoCard
npm install
```

看到一堆 `added xxx packages` 之类的输出，最后回到能输入命令的状态，就是成功。

如果中途报红色错误，见文末 "常见问题"。

### 第 6 步：先跑起来看看（不需要打包）



```
npm run tauri:dev
```

这一步会编译 Rust 后端（**第一次要 5～15 分钟**，屏幕上一堆编译日志是正常的）。

编译完成后会自己弹出一个窗口，那就是应用。可以先用起来：



* `Win+V`：剪贴板历史

* `Win+W`：资料夹

* `Alt+W`：信息卡片（窄版）

* `Alt+E`：信息卡片（宽版）

* `Alt+Q`：截图

* 每个键后面都有独立开关，关掉就不再拦截该组合；`Win+V` 关掉后系统自带面板恢复，重新打开才重新接管

* 窗口上的按钮：贴图、信息卡片、设置

* 托盘右键菜单：打开剪贴板 / 截图 / 信息卡片 / 资料夹 / 设置 / 退出（截图热键关掉后走这里）

五个全局热键都在「设置 → 快捷键」里，可改键、可单独开关，且不允许重复。

这个窗口关掉后，在 PowerShell 里按 `Ctrl+C` 就结束运行。

### 第 7 步：模型文件（决定文字识别能不能用）

仓库里**没有**放 OCR 模型（约 830 MB，太大），不放也能正常用，只是**截图里的文字识别、图片转文字这两项会提示 "OCR 模型未安装"**。

想用识别功能，二选一：

**做法 A（推荐，最简单）**：到本仓库的 **Releases** 页面下载模型包，解压后把 `ocr` 和 `vlm` 两个文件夹整个放到：



```
D:\InfoCard\src-tauri\resources\
```

放好后的结构应该是这样（名字必须完全一致）：



```
src-tauri\resources\
├─ ocr\
│  ├─ det.onnx
│  ├─ cls.onnx
│  ├─ rec_ch.onnx
│  └─ rec_*.onnx   （一共 16 个）
└─ vlm\
   ├─ bin\        llama-server.exe 等运行时文件
   └─ models\     Xiaomi-OCR-0.Q4_K_M.gguf
                  Xiaomi-OCR-0.mmproj-bf16.gguf
```

**做法 B**：自己按 [src-tauri/resources/README.md](src-tauri/resources/README.md) 的清单准备文件。里面写了每个文件名和大小，照着对齐即可。

放好后再执行一次 `npm run tauri:dev`，识别功能就能用了。

### 第 8 步：打成安装包（想装到桌面自己日常用，或发给别人）

只有**一套**安装包，就是 Tauri 自带的 NSIS 向导页：选择安装位置 → 安装 → 完成。没有皮肤，没有自绘窗口。

```bash
npm run release            # tauri build（lzma，包最小）+ 自动复制到桌面
npm run release:fast       # 同上，压缩换成 zlib，快很多、包略大
npm run release -- --out "D:\xxx"   # 指定产物目录，默认桌面
```

**产物：桌面 `InfoCard_2.0.0_x64_setup.exe`**（单文件，约 730 MB，含 OCR/VLM 模型）。
不想要桌面副本，直接用底层命令，产物落在 `src-tauri/target/release/bundle/nsis/`：

| 命令 | 压缩算法 | 速度 | 产物 |
| --- | --- | --- | --- |
| `npm run tauri:build` | lzma（默认） | 慢 | `src-tauri/target/release/bundle/nsis/InfoCard_2.0.0_x64-setup.exe` |
| `npm run tauri:build:fast` | zlib | 快 | 同上 |
| `npm run tauri:build:small` | lzma | 慢 | 同上 |
| `npm run tauri:build:none` | 不压缩 | 极快，包最大 | 同上 |

> `npm run release` 就是在 `tauri build` 外面套了一层"构建完复制到桌面并改名"，没有别的花样。

**界面定制**只有三处，都在 `src-tauri/tauri.conf.json` 的 `bundle.windows.nsis` 里：

| 配置 | 值 | 作用 |
| --- | --- | --- |
| `sidebarImage` | `nsis/sidebar.bmp` | 左侧那列侧边图，浅色底 + InfoCard logo（164×314，24 位 BMP） |
| `installerIcon` | `icons/icon.ico` | 安装包 exe 本身的图标 |
| `installerHooks` | `nsis/hooks.nsh` | 安装/卸载前的钩子，见下 |

`nsis/hooks.nsh` 干四件事：

1. 安装或卸载前静默结束 `infocard.exe` / `llama-server.exe`，否则覆盖安装会报"无法打开要写入的文件 ... ggml-base.dll"。
2. **装完只留一个快捷方式**。perMachine 安装时 Tauri 写快捷方式到公共位置（公共桌面、`ProgramData` 开始菜单），而早前自绘版写在当前用户位置，两份指向同一个 exe，桌面上就会多出一个图标。钩子在安装收尾检查公共位置是否已有，有就删掉当前用户位置那两份。
3. **装完自动打开使用说明书**：`POSTINSTALL` 只打标记，真正打开放在 `.onGUIEnd`，也就是用户点完「完成」、安装向导关闭的那一刻，浏览器才起来，不会被压在安装窗口后面。静默安装（`/S`）跳过。
4. **卸载前弹一个原生询问框**：是否同时删除剪贴板历史、信息卡片、资料夹。默认按钮是「是」（回车即清数据），选「否」只卸载程序、数据原样保留。删除前会读 `data\custom-root.txt`，你在设置里把数据挪到 D 盘时删的是那个真实目录，不是只删 `C:\InfoCard\data`。卸载时两处快捷方式一起清。

**说明书**：项目根目录的 `InfoCard-使用说明书.html` 会作为 bundle 资源随包装进安装目录，安装完自动用默认浏览器打开；程序里「设置 → 关于 → 打开使用说明」走的也是同一份文件（`commands::open_manual`）。改完说明书要重新打包才会更新到安装包。

想换侧边图：设计稿在 `.preview\sidebar-mock.html`（浏览器打开就能看，改完截图导出为 164×314、24 位 BMP），覆盖 `src-tauri\nsis\sidebar.bmp` 后重新打包。
注意侧边图别用纯蓝底配蓝 logo，会糊成一片——现在这版是浅色底，logo 的蓝色才跳得出来。

> 安装包没有代码签名，Windows 会提示"未知发布者"，杀毒软件也可能拦一下，选"仍要运行 / 允许"即可。
> 首次打包会用到 NSIS（`%LOCALAPPDATA%\tauri\NSIS`），已装过就能离线打包。



***

## 二、常见问题

**不知道到底缺了哪一项？**

双击 `tools\环境自检.exe`，它会把所有前置条件列出来并标出缺的，比自己一条条试快得多。

`npm`**&#x20;或&#x20;**`node`**&#x20;不是内部或外部命令**

没装 Node.js，或者装完没重开命令行。重开一次 PowerShell，还不行就重装 Node.js。

`cargo`**&#x20;/&#x20;**`rustc`**&#x20;不是内部或外部命令**

Rust 没装好，或者装完没重启终端 / 电脑。重开终端；仍不行就重新运行 rustup-init.exe。

**构建报错里出现&#x20;**`verify-export`**&#x20;或&#x20;**`python`

缺 Python 3，或者装的时候没勾 "Add python.exe to PATH"。重装 Python 时勾上，再重开终端。

`npm install`**&#x20;卡住不动 / 下载失败**

网络问题。多等一会儿，或换成手机热点重试；也可以设置国内镜像：

`npm config set registry https://registry.npmmirror.com`

**编译很久 / 磁盘不够**

Rust 首次编译要 5～15 分钟，属正常；但编译产物 `src-tauri\target` 会涨到 15～20 GB，
所以请至少留 20 GB 空闲空间，中途写满会直接构建失败。

**打包时报 NSIS 下载失败**

打包工具要联网下载，网络不通就会失败。挂代理或换网络后重试。

**应用里提示 "OCR 模型未安装"**

第 7 步的模型没放，或文件夹名 / 文件名不对。对照上面的目录结构检查。

**按 Win+V 没反应**

被别的软件占用了这个组合键，或者设置里关掉了。打开 InfoCard 设置页检查快捷键。

**调用粘贴时没粘到目标窗口**

先点一下要粘贴的地方（让那个窗口在最前面），再按 Win+V 选条目。



***

## 三、它有哪些功能

### 剪贴板

* 自动记录并分类：文本、富文本 / RTF、图片、文件、链接、网盘分享链接、邮箱、电话、代码、Token，密码类自动归到「敏感信息」

* `Win+V` 全局唤起，光标附近弹出，自动避开任务栏

* 中文全文搜索（分词，即输即搜）、按类型筛选、按日期范围筛选、只看收藏

* 单击直接粘贴回原窗口，双击打开编辑器，`Ctrl`+左键 打开条目里的链接

* 把文件从资源管理器拖进窗口即可导入

* 手机号、身份证、银行卡、密码 / Token 默认打码，点眼睛临时查看（只打码显示层，库里是原文）

* 代码条目自动识别是什么语言

### 资料夹

* `Win+W` 直接切到资料夹，和剪贴板共用同一个窗口的另一个源

* 新建：手写，或一次粘多条自动拆成多条

* 导入：批量选图片或文件，也支持直接拖进来

* 分组标签：一次可建多个，把卡片拖到标签上归类

* 批量管理：多选后统一移动或删除，支持全选

* 按图片类型打码（证件照 / 身份证 / 银行卡 / 驾照），默认打码可在设置里关

### 截图・标注・贴图

* `Alt+Q` 全屏取景、拖框选区，可拖动边缘微调

* 标注工具：选择、画笔、矩形、椭圆、箭头、文字、马赛克（可切模糊）、水印

* 撤销重做（`Ctrl+Z` / `Ctrl+Y`）、调颜色和粗细、选中已有标注后再改

* 长截图：内容超过一屏时滚动自动拼接

* 离线 OCR（14 种语言，可自动判语种），识别结果直接进剪贴板；模型随安装包提供

* 贴图：截图钉在屏幕上置顶显示、不进任务栏，可拖动、滚轮或拖边缩放、调透明度、二次标注，右键可保存为 PNG

### 信息卡片

* `Alt+W` 直接开窄版、`Alt+E` 直接开宽版，两个热键各自独立可改、可关

* 工商信息、法人、股东、财务、变更记录五段表单，股东与变更记录可加多行

* 统一社会信用代码、身份证、电话、持股比例自动校验

* 点任意字段即粘贴；宽窄版随时切换

### 编辑器与导出

* 富文本（所见即所得）与代码（Monaco，按语言高亮）双视图；公式用 KaTeX / MathLive 可视化插入

* 导出 docx（公式是可继续编辑的 OMML）、xlsx、csv、html、md、txt、png、pdf

* 查找替换（正则 / 整词 / 区分大小写）、`Ctrl`+滚轮 缩放、意外关闭后再打开可恢复草稿

### 设置里能调的

* 外观：明亮 / 暗色、玻璃或实色材质、7 套内置主题色 + 自定义、三组窗口尺寸——第一组「剪贴板 / 资料夹」共用同一窗口尺寸，信息卡片分窄列、宽版两组（首次安装即为默认值 400×808 / 400×808 / 1180×800；手动拖动窗口会实时把当前尺寸写回配置并记为已保存，设置页数字随之更新；点「恢复默认」只重置所在那一行）

* 背景：4 张内置壁纸或自己的图，可调模糊与蒙版浓度

* 剪贴板：敏感打码、失焦自动收起、`Win+V` 接管、开机自启

* 快捷键：截图 / 剪贴板 / 资料夹 / 信息卡片窄版 / 宽版共五个键，可改键、每行独立开关（关闭后不再拦截该组合），不允许重复

* 数据目录：默认 `<安装目录>\data`，可改到别的盘，重启生效

* 维护：备份导出 / 导入、重建索引、快捷方式图标修复、清空数据

* 关于：打开使用说明（随包安装的那份 HTML）、官网、作者与仓库链接

> 官网是线上页面：按钮显示 `cywl01.github.io/infocard`，实际打开 <https://cywl01.github.io/infocard.html>（带 `.html` 是文件真名，换任何静态托管都能用；GitHub Pages 另外也支持不带扩展名的 `/infocard`）。程序里「关于 → 官网」直接用默认浏览器打开它，不再随包分发本地 HTML。
>
> `InfoCard-使用说明书.html` 是面向已安装用户的操作说明，会随包装进安装目录，**点完安装向导的「完成」后用默认浏览器自动打开一次**（覆盖安装同样会弹）。



***

## 四、给进阶使用者

### 常用命令



```
npm run tauri:dev          # 开发模式运行（改代码自动热更新）
npm run release            # 打包 + 复制到桌面：InfoCard_2.0.0_x64_setup.exe（lzma）
npm run release:fast       # 同上，zlib 压缩，快很多
npm run tauri:build        # 只打包，不放桌面：bundle\nsis\InfoCard_2.0.0_x64-setup.exe
npm run tauri:build:fast   # 【底层】同上（zlib，快）
npm run tauri:build:small  # 【底层】同上（lzma）
npm run tauri:build:none   # 【底层】同上（不压缩：最快、包最大）
npm run check              # 类型检查 + 导出校验 + 单元测试
npm run check:rust         # Rust 后端测试
npm run check:all          # 两者一起

tools\环境自检.exe --no-pause    # 环境体检，全通过返回 0，可用于 CI 前置判断
tools\build-env-check.bat        # 改了自检逻辑后重新编译它
```

> 改安装包外观：换 `src-tauri\nsis\sidebar.bmp`（164×314）或 `src-tauri\icons\icon.ico`，然后 `npm run release`。
> 改安装/卸载行为：动 `src-tauri\nsis\hooks.nsh`（杀进程、卸载时问是否删数据），然后 `npm run release`。
>
> 改品牌图形：真源只有 `src/assets/brand`（`app-icon.svg`、`wordmark.svg`、`logo/*.svg`），改完跑 `npm run icon:gen` 重新生成各尺寸 PNG 和 `src-tauri/icons`，否则仓库里的 PNG 会和 SVG 对不上。

### 技术栈



| 层    | 选型                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| 桌面框架 | Tauri 2（多窗口、全局热键、托盘、无边框自绘）                                                                                         |
| 后端   | Rust：`rusqlite`（SQLite）、`tantivy` + `cang-jie` / `jieba-rs` 中文分词（全文检索）、`windows` crate（剪贴板 / 窗口 / 键鼠钩子 / Windows Graphics Capture）、`xcap`（屏幕捕获）、`image`（编解码）、`window-vibrancy`（毛玻璃） |
| OCR  | `paddle-ocr-rs`（PP-OCRv5，静态链接 ONNX Runtime）；VLM 走 llama.cpp sidecar                                                |
| 前端   | React 18 + TypeScript + Vite 6、Zustand、TipTap 3、Monaco、KaTeX / MathLive、Tailwind                                   |
| 导出   | `docx`、`exceljs`、`jspdf`、`html-to-image`                                                                           |
| 打包   | Tauri 自带 NSIS 向导页；侧边图与图标换成品牌素材，行为在 `src-tauri/nsis/hooks.nsh`                                                       |

### 目录结构



```
.
├─ src/                     前端（React + TS）
│  ├─ pages/                各窗口页面：clipboard / infocard / shot / pin / settings
│  ├─ components/           通用组件
│  ├─ lib/                  API 封装、导出、格式化、对比度守卫
│  ├─ store/                Zustand 状态
│  ├─ styles/               CSS 变量与页面样式
│  └─ assets/               字体、品牌图形
├─ src-tauri/               后端（Rust）
│  ├─ src/                  clipboard / shot / ocr / ocr_vlm / db / search / hotkey …
│  ├─ resources/            模型目录（**不随仓库分发**，见其 README）
│  ├─ capabilities/         Tauri 权限声明
│  ├─ icons/                应用图标（由 src/assets/brand 生成）
│  ├─ nsis/                 NSIS 侧边图 sidebar.bmp + 安装/卸载钩子 hooks.nsh
│  └─ tauri.conf.json       窗口、CSP、打包配置
├─ public/                  静态资源（手写模型、壁纸）
├─ scripts/                 图标生成、KaTeX CSS、导出校验、dist 打包脚本、测试数据
├─ tools/                   环境自检工具（exe + 源码 + 重新编译脚本）
├─ patches/                 patch-package 补丁
├─ InfoCard-使用说明书.html   面向已安装用户的操作说明（随包安装，装完点完成自动打开）
├─ THIRD_PARTY_LICENSES.md  第三方组件 / 字体 / 模型 / 图像许可
├─ LICENSE-MIT / LICENSE-APACHE
└─ package.json
```

### 环境版本要求



* Windows 10 / 11 x64

* Node.js ≥ 18（推荐 20 LTS）

* Rust stable（`stable-x86_64-pc-windows-msvc`）+ VS Build Tools（C++ 桌面开发 + Windows SDK）

* Python 3（构建时的导出校验用，只用标准库）

* WebView2 Runtime（Win11 自带）

* 首次构建需联网（crates.io + 自动下载 NSIS）

**版本不需要和作者一致**，只要不低于下面的线：

| 组件 | 下限 | 说明 |
| --- | --- | --- |
| Node.js | 18 | 20 / 22 / 24 都行，18 以下 vite 6 起不来 |
| Rust | 1.77 | 任意 stable 即可，无需固定版本；但目标必须是 msvc |
| Python | 3.8 | 只用标准库（`zipfile`、`xml.etree`），版本高低不影响结果 |
| VS Build Tools | 任意 | 带 MSVC x64 与 Windows SDK 就行 |

真正会"版本不一致就出错"的只有 npm 依赖——那个由仓库里的 `package-lock.json` 锁死，`npm install` 会自动装对应的版本，与你本机的 Node 版本无关。


### 运行数据位置

数据不会写 `%APPDATA%` 或系统临时目录，只在这两处：



1. **安装根目录（exe 同级）的** `data\` —— 默认位置，含 `db\infocard.db`、`index\`、`images\`、`clips\`、`editor\`、`stash\`、`wallpapers\`、`cache\`、`logs\`、`local\`（WebView2 profile）。

2. **设置里指定的自定义绝对路径** —— 记录在 `data\custom-root.txt`，重启后生效。

从旧版本升级会一次性迁移 `%LOCALAPPDATA%\com.infocard.desktop\data` 的内容，旧目录保留作回滚备份。

卸载时会弹原生询问框「是否同时删除本地数据」，默认「是」（回车即删）；想留数据就选「否」，程序卸载、`data\` 原样保留。如果数据挪到过别的盘，卸载会读 `custom-root.txt` 删真实目录。

### 已知限制



* 仅支持 Windows，未在 4K 以上分辨率做专项验证。

* 长截图依赖滚动内容的重叠特征，动画或全屏视频场景可能拼接失败。

* `Win+V` 会接管系统剪贴板面板，不习惯可在设置里关闭。

* 剪贴板历史默认全部保留、没有按时长自动清理，长期使用数据库会变大；定期到「设置 → 维护」做备份或清空。备份文件是**明文** JSON，里面可能有密码和证件照，别放公共网盘。

* 界面只提供中文（代码里保留了英文文案字段，但没有切换入口）。



***

## 五、许可证

**MIT 或 Apache-2.0 双许可**，任选其一：



* [LICENSE-MIT](LICENSE-MIT)

* [LICENSE-APACHE](LICENSE-APACHE)

SPDX 标识：`MIT OR Apache-2.0`

第三方组件、字体、模型与内置图片的许可与来源见 [THIRD\_PARTY\_LICENSES.md](THIRD_PARTY_LICENSES.md)。

字体为 SIL OFL-1.1，内置壁纸为本项目自制，OCR 模型为 Apache-2.0，VLM 模型未随仓库分发。



***

## 六、致谢

Tauri、React、TipTap、Monaco、KaTeX / MathLive、PaddleOCR、llama.cpp、ink-on，

以及 JetBrains Mono 与 Sarasa Gothic 的字体作者。
