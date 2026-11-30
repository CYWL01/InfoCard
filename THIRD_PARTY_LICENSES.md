# 第三方许可声明 · Third-Party Licenses

本文件记录 InfoCard 使用的第三方组件、字体、模型与图像资产及其许可信息。

## 0. 剪贴板 Card 编辑/预览组件

| 组件 | 当前依赖 | 许可 | 用途 |
| --- | --- | --- | --- |
| Monaco Editor | `monaco-editor` / `@monaco-editor/react` | MIT | 代码 Card 编辑内核 |
| TipTap | `@tiptap/react`、`@tiptap/starter-kit` 及所用扩展 | MIT | 非代码、非图片 Card 富文本编辑 |
| KaTeX | `katex` | MIT | 公式预览与 HTML/Markdown 导出渲染 |
| MathJax | `mathjax` | Apache-2.0 | DOCX 公式 MathML→OMML 转换 |
| mathml2omml | `mathml2omml` | MIT | Word 可编辑公式 OMML 生成 |
| MathLive | `mathlive` | MIT | 所见即所得公式编辑（含内置字体） |
| ink-on | `ink-on` | Apache-2.0 | 手写公式识别（浏览器端）；本地补丁见 `patches/ink-on+0.1.0.patch`：将 ONNX Runtime 线程数固定为 1 以适配无 crossOriginIsolated 的 WebView2 |
| ONNX Runtime Web | `onnxruntime-web` | MIT | 手写识别模型推理（WASM 内核本地打包） |
| CoMER 手写模型 | `encoder_int8.onnx` / `decoder_int8.onnx` / `vocab.json`（ink-on v0.1.0 release） | Apache-2.0 | 手写公式识别模型（int8 量化，本地打包，来源于 https://github.com/kimseungdae/ink-on/releases ） |
| 原生图片预览 | 浏览器 DOM / Canvas，无新增预览依赖 | — | 图片 Card 缩放、适应窗口、实际尺寸与旋转 |

上述许可均允许免费商业使用。第三方许可原文随各 npm 包位于 `node_modules/<package>/LICENSE`，
打包/再分发时应通过依赖清单一并保留上游版权与许可声明。除 ink-on 的单线程适配补丁
（`patches/ink-on+0.1.0.patch`，Apache-2.0 允许修改）外，应用未修改其他组件的源代码。
补丁由 `postinstall`（patch-package）在依赖安装后自动应用。

2 款字体均以 **SIL Open Font License 1.1（OFL-1.1）** 分发，允许免费用于商业项目，
允许嵌入、修改与随软件再分发。完整许可原文保存在 `src/assets/fonts/licenses/`，
运行时字体文件全部本地打包（`src/assets/fonts/`），不依赖网络字体服务。

---

## 1. 字体清单（仅保留两款）

| 字体 | 项目内文件（`src/assets/fonts/`） | 字重 | 体积（字节） | 上游 / 下载来源 | 许可原文 |
| --- | --- | --- | --- | --- | --- |
| JetBrains Mono（拉丁字母、数字） | `JetBrainsMono-Regular.woff2`<br>`JetBrainsMono-SemiBold.woff2` | 400 / 600 | 21,168<br>21,860 | `@fontsource/jetbrains-mono@5.3.0`（npm，latin 子集）<br>上游：https://github.com/JetBrains/JetBrainsMono | `licenses/OFL-JetBrainsMono.txt` |
| Sarasa Mono SC（更纱黑体 SC 等距版，中文/标点） | `ICSarasaMono-Regular.woff2`<br>`ICSarasaMono-SemiBold.woff2` | 400 / 600 | 1,537,064<br>1,561,056 | `@fontpkg/sarasa-mono-sc@0.36.0`（npm，经腾讯云 npm 镜像获取）<br>上游：https://github.com/be5invis/Sarasa-Gothic | `licenses/OFL-SarasaGothic.txt` |

字体总体积约 **3.05 MB**（3,098,120 字节 + JetBrains 43,028 字节 = 3,141,148 字节），构建后由 Vite 作为静态资源随应用打包。

**版本变更（2026-11-26 第三轮）**：中文字体由 LXGW WenKai（霞鹜文楷 400）整体替换为 Sarasa 系列。
第三次调整（同日）：由比例版 Sarasa Gothic SC 改为**等距版 Sarasa Mono SC**——中文与拉丁/数字的半角宽度按 1:2
对齐，表格数值、字段值、代码区不再出现列宽抖动。本项目已不再 import `LXGWWenKai-Regular.woff2`
与 `ICSarasaGothic-*.woff2`，这两个文件不会进入构建产物（许可文本作为历史记录保留）。
此前的 Inter / Noto Sans SC / Noto Serif SC 亦已移除。

## 2. 下载与加工方式

| 字体 | 原始文件 / 获取方式 | 加工方式 |
| --- | --- | --- |
| JetBrains Mono | `https://registry.npmmirror.com/@fontsource/jetbrains-mono/-/jetbrains-mono-5.3.0.tgz` 中的 `jetbrains-mono-latin-400-normal.woff2` / `-600-normal.woff2` | 直接使用（fontsource 构建的 latin 子集） |
| Sarasa Mono SC | `https://mirrors.cloud.tencent.com/npm/@fontpkg/sarasa-mono-sc/-/sarasa-mono-sc-0.36.0.tgz` 中的 `SarasaMonoSC-Regular.ttf` / `SarasaMonoSC-SemiBold.ttf` | 用 fontTools 4.69 子集化：保留 GB2312 全集 + ASCII + CJK 标点 + 全角 + 通用标点 + 常用符号，共 **7,287 个字符**；`--flavor=woff2 --layout-features=* --name-IDs=*`，**未修改字形、未改 hinting** |

上游字体许可查询：
- SIL OFL 1.1 官网：https://openfontlicense.org
- JetBrains Mono：https://github.com/JetBrains/JetBrainsMono/blob/master/OFL.txt
- Sarasa Mono SC：https://github.com/be5invis/Sarasa-Gothic/blob/master/LICENSE

## 3. 字符覆盖 / 默认映射

- **JetBrains Mono：latin 子集**（ASCII + Latin-1 + 常用西文标点，约 230 个码位），承担所有英文字母与数字。
- **Sarasa Mono SC：7,287 个字符**（GB2312 全部 6,763 汉字 + 常用标点与符号），
  覆盖日常中文与合同/工商信息类文本；生僻字按 font-family 栈回退到系统字体（源黑 / 微软雅黑）。
- 截图标注默认混合字族 `ICTextMixed`：英文 `jetbrains`、数字 `jetbrains`、中文 `wenkai`（内部 id，现指更纱黑体等距版）、其它字符 `wenkai`。
- 应用界面字体栈：`ICJetBrainsMono` → `ICSarasaMono` → 系统无衬线（仅缺字时兜底，不打包、不涉及再分发）。
  拉丁字形始终由 JetBrains Mono 先命中，中文由更纱黑体接续，二者字形高度与基线已对齐。
- 内部 CSS family 名统一加 `IC` 前缀（`ICJetBrainsMono` / `ICSarasaMono`），避免与用户系统已安装的同名字体冲突。
- 截图标注的字体 id 仍沿用历史键名 `wenkai`（用于兼容已保存的设置），其实际指向已改为更纱黑体。

## 4. 许可合规要点

- 均保留原始版权声明与 OFL 全文；未修改字形，仅做字符子集化（OFL 允许的子集化不构成衍生字体）。
- 字体随 InfoCard 一起分发，许可文本位于 `src/assets/fonts/licenses/`，本文件位于项目根目录。
- 不对字体本身单独售卖；如需二次分发字体文件，请保留对应 OFL 文本与版权声明。
- OFL 保留名称限制：制作衍生字体时不得使用保留名称（Sarasa 上游保留名：Sarasa / 更纱）。

## 5. 模型与推理运行时

仓库内只保留 `public/models/comer/`（手写公式识别，随前端构建打包），其余模型需自行下载，
详见 `src-tauri/resources/README.md`。

| 资产 | 位置 | 许可 | 说明 |
| --- | --- | --- | --- |
| CoMER 手写公式模型 | `public/models/comer/{encoder,decoder}_int8.onnx`、`vocab.json` | Apache-2.0 | 取自 ink-on v0.1.0 release：https://github.com/kimseungdae/ink-on/releases |
| PP-OCRv5 识别/检测模型 | `src-tauri/resources/ocr/*.onnx`（**未入库**） | Apache-2.0 | PaddleOCR 官方模型，随安装包分发时请保留来源声明 |
| llama.cpp 运行时 | `src-tauri/resources/vlm/bin/`（**未入库**） | MIT | https://github.com/ggml-org/llama.cpp ，同时需保留其中的 `LICENSE-LLVM-OpenMP` |
| Xiaomi-OCR-0 Q4_K_M / mmproj | `src-tauri/resources/vlm/models/`（**未入库**） | 使用前请自行确认 | 本项目只按其文件名约定调用，未随仓库分发 |

## 6. 图像资产

| 资产 | 位置 | 来源 |
| --- | --- | --- |
| 内置壁纸 4 张 | `public/wallpaper/preset-1~4.jpg` | 本项目自制（抽象纹理），授权同本仓库，可自由再分发 |
| 应用图标、品牌图形 | `app-icon.png`、`src-tauri/icons/`、`src-tauri/brand-icons/`、`src/assets/brand/` | 本项目自制 |

