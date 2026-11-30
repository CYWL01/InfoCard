# InfoCard

**Windows 上的剪贴板管理器 + 截图标注 + 贴图 + 企业信息卡片，一个窗口全搞定。**

基于 Tauri 2 的纯本地桌面工具：Win+V 唤起剪贴板历史，Alt+Q 随手截图标注，
截图可以直接贴到桌面当参照，企业工商信息整理成结构化卡片。所有数据只存在你自己的电脑上。

[![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue)](#许可证)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-lightgrey)](#环境要求)
[![Tauri](https://img.shields.io/badge/Tauri-2.x-24C8D8)](https://tauri.app)

> A local-first clipboard manager with screenshot annotation, image pinning and
> business-info card editing for Windows. Built with Tauri 2 + Rust + React 18.
> No network access, no cloud sync — your clipboard never leaves your machine.

---

## 功能

### 剪贴板管理
- 200ms 轮询 `GetClipboardSequenceNumber`，自动捕获文本 / 富文本 / RTF / 图片 / 文件 / 链接 / 网盘链接 / 代码 8 类内容
- Win+V 全局唤起（接管系统快捷键），光标附近弹出，自动避开任务栏
- tantivy + 中文分词全文检索，关键词高亮，220ms 防抖
- 类型筛选（带数量徽章）、置顶、日期筛选、无限滚动虚拟列表
- 单击 → 直接粘贴到原窗口（文件走 `CF_HDROP`，文本走 `WM_PASTE`，失败回退 `SendInput`）；双击 → 打开编辑器
- 拖拽导出到桌面或任意文件夹
- 手机号 / 身份证 / 银行卡 / Token 默认打码，点眼睛可临时查看
- 代码条目自动识别语言（规则打分 + VS Code 同款 tfjs 模型精识别）
- 失焦自动收纳、开机自启、托盘常驻

### 截图 · 标注 · 贴图
- Alt+Q 或应用内按钮触发，支持区域 / 全屏 / 活动窗口，实时透明覆盖层（不冻结画面）
- 十余种标注工具：矩形、椭圆、直线、折线、箭头、铅笔、荧光笔、马赛克、聚光灯、序号、文字、橡皮擦
- 撤销重做、调色板取色、`Ctrl+滚轮` 调透明度、滚轮调粗细、选中标注二次编辑
- 自研滚动长截图拼接（SAD 行/列匹配），不需要 ShareX 侧车
- 截图可直接贴到桌面（Pin），支持缩放、旋转、翻转、灰度、反色、亮度、鼠标穿透、置顶
- 离线 OCR（14 种语言）、二维码识别、可选水印、导出 PNG / JPG / PDF

### 信息卡片
- 工商信息、法人、股东、财务、变更记录五段结构化表单
- 18 位统一社会信用代码 / 身份证 / 电话校验与自动补位
- 卡片列表搜索、详情查看、JSON 整存

### 编辑器与导出
- 富文本（TipTap）、代码（Monaco）、公式（KaTeX + MathLive 所见即所得）
- 导出 DOCX（含可编辑 OMML 公式）、XLSX、PDF、HTML

### 界面
- 无边框自绘窗口，明暗双主题（宣纸 / 玄墨），中英双语
- 4 张内置壁纸 + 用户自定义背景（模糊、蒙版浓度可调）
- 完整键盘快捷键，全部可在设置里改

> 产品介绍页 `InfoCard官网.html` 在仓库根目录，双击即可在浏览器里查看功能总览（安装包里也带一份）。

---

## 技术栈

| 层 | 选型 |
| --- | --- |
| 桌面框架 | Tauri 2（自绘窗口、多窗口、全局热键、托盘） |
| 后端 | Rust：`rusqlite`（SQLite）、`tantivy` + `jieba/tantivy-jieba`（全文检索）、Win32 API（剪贴板 / 窗口 / 键鼠模拟）、`xcap`（屏幕捕获）、`imageproc` + `ab_glyph`（水印）、`rqrr`（二维码） |
| OCR | `paddle-ocr-rs`（PP-OCRv5，静态链接 ONNX Runtime）；VLM 走 llama.cpp sidecar |
| 前端 | React 18 + TypeScript + Vite 6、Zustand、TipTap 3、Monaco、KaTeX / MathLive、Tailwind |
| 导出 | `docx`、`exceljs`、`jspdf`、`html-to-image` |
| 打包 | NSIS 安装包（`src-tauri/nsis/installer.nsi` 自定义模板） |

---

## 目录结构

```
.
├─ src/                     前端（React + TS）
│  ├─ pages/                各窗口页面：clipboard / infocard / shot / pin / settings
│  ├─ components/           通用组件
│  ├─ lib/                  API 封装、导出、格式化、对比度守卫
│  ├─ store/                Zustand 状态（主题、语言、背景、剪贴板…）
│  ├─ styles/               CSS 变量与页面样式
│  └─ assets/               字体、品牌图形
├─ src-tauri/               后端（Rust）
│  ├─ src/                  clipboard / shot / ocr / ocr_vlm / db / search / hotkey …
│  ├─ resources/            模型与运行时（**不随仓库分发**，见其 README）
│  ├─ capabilities/         Tauri 权限声明
│  ├─ icons/ brand-icons/   应用图标
│  ├─ nsis/                 NSIS 安装包模板
│  └─ tauri.conf.json       窗口、CSP、打包配置
├─ public/                  静态资源（手写模型、壁纸）
├─ scripts/                 图标生成、KaTeX CSS、导出校验、测试数据
├─ patches/                 patch-package 补丁（ink-on 单线程适配）
├─ InfoCard官网.html         产品介绍页
├─ THIRD_PARTY_LICENSES.md  第三方组件 / 字体 / 模型 / 图像许可
├─ LICENSE-MIT / LICENSE-APACHE
└─ package.json
```

---

## 环境要求

- **Windows 10 / 11 x64**（依赖 Win32 剪贴板、窗口、`WDA_EXCLUDEFROMCAPTURE` 等接口，目前不支持 macOS / Linux）
- **Node.js** ≥ 18（推荐 20 LTS）
- **Rust** stable 工具链 + **MSVC Build Tools 与 Windows SDK**（`rustup default stable-x86_64-pc-windows-msvc`）
- **WebView2 Runtime**（Win11 自带；Win10 一般已随 Edge 安装）
- 打包还需 **NSIS**（Tauri 首次构建会自动下载）

---

## 快速开始

```powershell
# 1. 安装依赖（postinstall 会自动应用 patches/ 下的补丁）
npm install

# 2. 开发调试（前端热更新 + Rust 后端）
npm run tauri:dev

# 3. 打安装包 → src-tauri/target/release/bundle/nsis/*.exe
npm run tauri:build
```

常用校验命令：

```powershell
npm run check        # tsc --noEmit + 导出结构校验 + vitest
npm run check:rust   # cargo test
npm run check:all    # 两者一起
```

### 模型文件

为了让仓库保持轻量，**OCR 与 VLM 模型都没有提交到 Git**（单个 GGUF 约 500 MB，超过 GitHub 100 MB 单文件限制）。
不放入模型时应用仍可正常运行，只是对应识别功能不可用。

请按 [`src-tauri/resources/README.md`](src-tauri/resources/README.md) 的文件名清单，把权重放到：

- `src-tauri/resources/ocr/` — PaddleOCR 的 16 个 `.onnx`（约 130 MB）
- `src-tauri/resources/vlm/bin/` — llama.cpp 的 `llama-server.exe` 及 DLL
- `src-tauri/resources/vlm/models/` — `Xiaomi-OCR-0.Q4_K_M.gguf`（504.8 MB）+ `Xiaomi-OCR-0.mmproj-bf16.gguf`（197.7 MB）

`tauri build` 会把这两个目录整体打进安装包，只想要基础 OCR 时留空 `vlm/` 即可。

### 运行数据位置

数据只落在两个地方，不会写 `%APPDATA%`、`%LOCALAPPDATA%` 或系统临时目录：

1. **安装根目录（exe 同级）的 `data\`** —— 默认位置，内含 `db\infocard.db`、`index\`（全文索引）、
   `images\`、`clips\`、`editor\`、`wallpapers\`、`brand-icons\`、`cache\`、`local\`（WebView2 profile）。
2. **你在设置里指定的自定义绝对路径** —— 记录在 `data\custom-root.txt`，重启后生效。

从旧版本升级时，会一次性把 `%LOCALAPPDATA%\com.infocard.desktop\data` 的内容迁移到当前数据根，
旧目录保留作回滚备份、不会自动删除。卸载安装包不会删除 `data\`，需要彻底清理时请手动删除。

---

## 已知限制

- 仅支持 Windows；界面按 100%~200% DPI 自适应，超宽屏与多显示器已适配，但未做 4K 以上专项验证。
- 长截图依赖滚动内容的重叠特征，动画、渐变背景或全屏视频场景可能拼接失败。
- 全局热键 Win+V 会接管系统剪贴板面板，若不适应可在设置里关闭。
- 剪贴板历史默认保留全部条目，长期使用数据库会增长，可在设置里调整保留天数或清空。

---

## 许可证

本项目采用 **MIT 或 Apache-2.0 双许可**，你可以任选其一：

- [LICENSE-MIT](LICENSE-MIT)
- [LICENSE-APACHE](LICENSE-APACHE)

SPDX 标识：`MIT OR Apache-2.0`

第三方组件、字体、模型与内置图片的许可与来源见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
字体为 SIL OFL-1.1（可随软件再分发），内置壁纸为本项目自制，OCR 模型为 Apache-2.0，
VLM 模型未随仓库分发、使用前请自行确认其许可条款。

---

## 致谢

Tauri、React、TipTap、Monaco、KaTeX / MathLive、PaddleOCR、llama.cpp、ink-on，
以及 JetBrains Mono 与 Sarasa Gothic 的字体作者。
