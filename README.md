# InfoCard:复制过的一切，都值得被留住！

**Windows 上的剪贴板管理器 + 截图标注 + 贴图 + 企业信息卡片，一个窗口全搞定。**

按 `Win+V` 弹出剪贴板历史，按 `Alt+Q` 截图并标注，截图还能直接贴到桌面当参照，

企业工商信息可以整理成结构化卡片。所有数据只存在你自己的电脑上，不联网、不上传。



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

* `Alt+Q`：截图

* 窗口上的按钮：贴图、信息卡片、设置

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

按压缩算法选一条命令：

| 命令 | 压缩算法 | 打包速度 | 安装包体积 | 什么时候用 |
| --- | --- | --- | --- | --- |
| `npm run tauri:build` | lzma（默认） | 慢（10～20 分钟） | 最小 | 原来的默认命令，正式发布用 |
| `npm run tauri:build:fast` | zlib | 快（1～3 分钟） | 中等 | 日常打包，推荐 |
| `npm run tauri:build:small` | lzma | 慢（10～20 分钟） | 最小 | 明确要用 lzma 时，效果与默认相同 |
| `npm run tauri:build:none` | none（不压缩） | 极快（几十秒） | 很大（100 MB+） | 临时测试，不在意体积 |

四条命令打出来的软件功能完全一样，区别只在打包耗时和安装包体积。
默认命令用的是 lzma，压缩率最高但最慢；赶时间就用 `:fast`。

* 第一次会额外下载打包工具（NSIS），需要联网，可能要十几分钟。

* 成功后会打印 `Finished 1 bundle at:` 之类的信息。

* 安装程序在这里：



```
D:\InfoCard\src-tauri\target\release\bundle\nsis\InfoCard_2.0.0_x64-setup.exe
```

双击它安装：会装到 `C:\InfoCard`，**需要管理员权限**（会弹 UAC 确认）。

装完桌面和开始菜单会有 InfoCard 图标，双击就能用，之后不再需要命令行。

> 这个 exe 没有做代码签名，Windows 可能提示 "未知发布者"，杀毒软件也可能拦一下，选 "仍要运行 / 允许" 即可。
> 卸载时程序会问你要不要一并删除剪贴板历史数据，默认保留。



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



* 自动记录复制的文本、图片、文件、链接、代码等 8 类内容

* `Win+V` 全局唤起，光标附近弹出，自动避开任务栏

* 中文全文搜索、按类型筛选、置顶、按日期筛选

* 单击直接粘贴回原窗口，双击打开编辑器改内容

* 拖拽条目到桌面或文件夹即可导出

* 手机号、身份证、银行卡、密钥默认打码，点眼睛可临时查看

* 代码条目自动识别是什么语言

### 截图・标注・贴图



* `Alt+Q` 截图，可选区域 / 全屏 / 当前窗口

* 矩形、椭圆、直线、箭头、铅笔、荧光笔、马赛克、聚光灯、序号、文字、橡皮擦等标注

* 撤销重做、调色、调透明度和粗细、选中标注后再修改

* 滚动长截图（自动拼接，不需要额外工具）

* 截图可贴到桌面当参照，支持缩放、旋转、翻转、灰度、反色、鼠标穿透

* 离线 OCR（14 种语言）、二维码识别、可选水印、导出 PNG / JPG / PDF

### 信息卡片



* 工商信息、法人、股东、财务、变更记录五段表单

* 统一社会信用代码、身份证、电话自动校验和补位

* 卡片搜索、查看、整存

### 编辑器与导出



* 富文本、代码、数学公式三种编辑模式

* 导出 Word（公式可继续编辑）、Excel、PDF、HTML

### 界面



* 明暗双主题（宣纸 / 玄墨）、中英双语

* 4 张内置壁纸，也可以换成自己的图片

* 所有快捷键都能在设置里改

> 仓库根目录的 
>
> `InfoCard官网.html`
>
>  双击可以在浏览器里看功能总览页。



***

## 四、给进阶使用者

### 常用命令



```
npm run tauri:dev          # 开发模式运行（改代码自动热更新）
npm run tauri:build        # 打安装包（默认 lzma：包最小、最慢）
npm run tauri:build:fast   # 打安装包（zlib：快，推荐日常用）
npm run tauri:build:small  # 打安装包（lzma，与默认相同）
npm run tauri:build:none   # 打安装包（不压缩：最快、包最大）
npm run check              # 类型检查 + 导出校验 + 单元测试
npm run check:rust         # Rust 后端测试
npm run check:all          # 两者一起

tools\环境自检.exe --no-pause    # 环境体检，全通过返回 0，可用于 CI 前置判断
tools\build-env-check.bat        # 改了自检逻辑后重新编译它
```

### 技术栈



| 层    | 选型                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------ |
| 桌面框架 | Tauri 2（多窗口、全局热键、托盘、无边框自绘）                                                                                         |
| 后端   | Rust：`rusqlite`（SQLite）、`tantivy` + 中文分词（全文检索）、Win32 API（剪贴板 / 窗口 / 键鼠模拟）、`xcap`（屏幕捕获）、`imageproc`（水印）、`rqrr`（二维码） |
| OCR  | `paddle-ocr-rs`（PP-OCRv5，静态链接 ONNX Runtime）；VLM 走 llama.cpp sidecar                                                |
| 前端   | React 18 + TypeScript + Vite 6、Zustand、TipTap 3、Monaco、KaTeX / MathLive、Tailwind                                   |
| 导出   | `docx`、`exceljs`、`jspdf`、`html-to-image`                                                                           |
| 打包   | NSIS 安装包（`src-tauri/nsis/installer.nsi` 自定义模板）                                                                     |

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
│  ├─ icons/ brand-icons/   应用图标
│  ├─ nsis/                 NSIS 安装模板
│  └─ tauri.conf.json       窗口、CSP、打包配置
├─ public/                  静态资源（手写模型、壁纸）
├─ scripts/                 图标生成、KaTeX CSS、导出校验、测试数据
├─ tools/                   环境自检工具（exe + 源码 + 重新编译脚本）
├─ patches/                 patch-package 补丁
├─ InfoCard官网.html         产品介绍页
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



1. **安装根目录（exe 同级）的&#x20;**`data\` —— 默认位置，含 `db\infocard.db`、`index\`、`images\`、`clips\`、`editor\`、`wallpapers\`、`cache\`、`local\`（WebView2 profile）。

2. **设置里指定的自定义绝对路径** —— 记录在 `data\custom-root.txt`，重启后生效。

从旧版本升级会一次性迁移 `%LOCALAPPDATA%\com.infocard.desktop\data` 的内容，旧目录保留作回滚备份。卸载安装包不会删 `data\`，需要彻底清理请手动删除。

### 已知限制



* 仅支持 Windows，未在 4K 以上分辨率做专项验证。

* 长截图依赖滚动内容的重叠特征，动画或全屏视频场景可能拼接失败。

* Win+V 会接管系统剪贴板面板，不习惯可在设置里关闭。

* 剪贴板历史默认全部保留，长期使用数据库会增长，可在设置里调整保留天数或清空。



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
