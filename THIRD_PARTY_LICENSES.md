# 第三方许可声明 · Third-Party Licenses

本文件记录 InfoCard 使用的第三方组件、字体、模型与图像资产及其许可信息。

## 0. 剪贴板 Card 编辑/预览组件

| 组件 | 当前依赖 | 许可 | 用途 |
| --- | --- | --- | --- |
| Monaco Editor | `monaco-editor` | MIT | 代码 Card 编辑内核 |
| TipTap | `@tiptap/react`、`@tiptap/starter-kit` 及所用扩展 | MIT | 非代码、非图片 Card 富文本编辑 |
| KaTeX | `katex` | MIT | 公式预览与 HTML/Markdown 导出渲染 |
| MathJax | 已内置：`public/mathjax/tex-mml-chtml.js`（3.2.2 的 es5 单文件，不再依赖 npm 包），由 `index.html` 静态引入挂到 `window.MathJax`；许可原文 `public/mathjax/LICENSE-MathJax.txt` | Apache-2.0 | LaTeX → MathML（DOCX 公式转换链路的前半段） |
| mathml2omml | `mathml2omml@0.5.0` | **LGPL-3.0-or-later** | MathML → Word 可编辑公式 OMML 生成（未修改源码，保留许可声明） |
| MathLive | `mathlive` | MIT | 所见即所得公式编辑（含内置字体） |
| ink-on | `ink-on` | Apache-2.0 | 手写公式识别（浏览器端）；本地补丁见 `patches/ink-on+0.1.0.patch`：将 ONNX Runtime 线程数固定为 1 以适配无 crossOriginIsolated 的 WebView2 |
| ONNX Runtime Web | `onnxruntime-web@1.31.1`（已在 `package.json` 显式声明；此前仅由 `ink-on` 的 peer 依赖传递带入，`src/pages/shot/HandwriteMath.tsx` 直接 import） | MIT | 手写识别模型推理（WASM 内核本地打包） |
| CoMER 手写模型 | `encoder_int8.onnx` / `decoder_int8.onnx` / `vocab.json`（ink-on v0.1.0 release） | Apache-2.0 | 手写公式识别模型（int8 量化，本地打包，来源于 https://github.com/kimseungdae/ink-on/releases ） |
| 原生图片预览 | 浏览器 DOM / Canvas，无新增预览依赖 | — | 图片 Card 缩放、适应窗口、实际尺寸与旋转 |

上述许可均允许免费商业使用。第三方许可原文随各 npm 包位于 `node_modules/<package>/LICENSE`，
打包/再分发时应通过依赖清单一并保留上游版权与许可声明。除 ink-on 的单线程适配补丁
（`patches/ink-on+0.1.0.patch`，Apache-2.0 允许修改）外，应用未修改其他组件的源代码。
补丁由 `postinstall`（patch-package）在依赖安装后自动应用。

4 款字体均以 **SIL Open Font License 1.1（OFL-1.1）** 分发，允许免费用于商业项目，
允许嵌入、修改与随软件再分发。完整许可原文保存在 `src/assets/fonts/licenses/`，
运行时字体文件全部本地打包（`src/assets/fonts/`），不依赖网络字体服务。

---

## 1. 字体清单（界面 2 款 + 等宽 2 款）

| 字体 | 用途 | 项目内文件（`src/assets/fonts/`） | 字重 | 体积（字节） | 上游 / 下载来源 | 许可原文 |
| --- | --- | --- | --- | --- | --- | --- |
| Inter（西文 / 数字） | **界面正文** | `ICInter-Variable.woff2` | 100–900 可变 | 48,256 | Google Fonts `latin` 子集（fonts.googleapis.com）<br>上游：https://github.com/rsms/inter | `licenses/OFL-Inter.txt` |
| Noto Sans SC（中文） | **界面正文** | `ICNotoSansSC-VF.woff2` | 100–900 可变 | 5,361,932 | google/fonts `ofl/notosanssc/NotoSansSC[wght].ttf`（经 jsDelivr CDN）<br>上游：https://github.com/notofonts/noto-cjk | `licenses/OFL-NotoSansSC.txt` |
| JetBrains Mono（拉丁字母、数字） | 代码 / 行号等等宽场景 | `JetBrainsMono-Regular.woff2`<br>`JetBrainsMono-SemiBold.woff2` | 400 / 600 | 21,168<br>21,860 | `@fontsource/jetbrains-mono@5.3.0`（npm，latin 子集）<br>上游：https://github.com/JetBrains/JetBrainsMono | `licenses/OFL-JetBrainsMono.txt` |
| Sarasa Mono SC（更纱黑体 SC 等距版，中文/标点） | 代码 / 行号等等宽场景 | `ICSarasaMono-Regular.woff2`<br>`ICSarasaMono-SemiBold.woff2` | 400 / 600 | 1,537,064<br>1,561,056 | `@fontpkg/sarasa-mono-sc@0.36.0`（npm，经腾讯云 npm 镜像获取）<br>上游：https://github.com/be5invis/Sarasa-Gothic | `licenses/OFL-SarasaGothic.txt` |

构建后全部由 Vite 作为静态资源随应用打包，总体积约 **8.2 MB**（其中 Noto Sans SC 中文字集约 5.1 MB）。

**版本变更（2026-12-03 第四轮）**：界面正文字体由等宽栈（JetBrains Mono + Sarasa Mono SC）改为
**Inter + Noto Sans SC 的比例字宽栈**——等宽中文在 11–13px 下字形方正、字重少，静态实色皮肤上显得
廉价僵硬；换比例字宽后界面获得正常的字重阶梯与字距节奏。等宽两款**保留但只用于代码 / 行号 /
`kbd` 等等宽语义场景**（`--font-mono`）。

**历史**：2026-11-26 第三轮曾把中文由 LXGW WenKai 换成 Sarasa 等距版，并移除当时的 Inter / Noto
Sans SC；本轮按上述口径重新引入 Inter / Noto Sans SC 作为界面字体，Sarasa 降级为代码字体。

## 2. 下载与加工方式

| 字体 | 原始文件 / 获取方式 | 加工方式 |
| --- | --- | --- |
| Inter | Google Fonts CSS 中 `unicode-range` 含 `U+0000-00FF` 的 latin 块（UA 传 Chrome，取 400/500/600 三个 weight，三者哈希一致即同一可变字体） | 直接使用该可变字体（`fvar` 轴：`wght`），未改字形 |
| Noto Sans SC | `https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf`（17,772,300 字节） | 用 fontTools 4.69 子集化：ASCII + Latin-1 + 通用标点 + 货币 + 字母式符号 + 箭头 + 数学 + 制表 + 几何 + CJK 标点 + 全角 + **全 GBK 汉字**，共 **21,066 个字符 / 20,907 个字形**；`--layout-features=* --flavor=woff2 --no-hinting --desubroutinize`，保留 `wght` 轴，**未修改字形** |
| JetBrains Mono | `https://registry.npmmirror.com/@fontsource/jetbrains-mono/-/jetbrains-mono-5.3.0.tgz` 中的 `jetbrains-mono-latin-400-normal.woff2` / `-600-normal.woff2` | 直接使用（fontsource 构建的 latin 子集） |
| Sarasa Mono SC | `https://mirrors.cloud.tencent.com/npm/@fontpkg/sarasa-mono-sc/-/sarasa-mono-sc-0.36.0.tgz` 中的 `SarasaMonoSC-Regular.ttf` / `SarasaMonoSC-SemiBold.ttf` | 用 fontTools 4.69 子集化：保留 GB2312 全集 + ASCII + CJK 标点 + 全角 + 通用标点 + 常用符号，共 **7,287 个字符**；`--flavor=woff2 --layout-features=* --name-IDs=*`，**未修改字形、未改 hinting** |

上游字体许可查询：
- SIL OFL 1.1 官网：https://openfontlicense.org
- Inter：https://github.com/rsms/inter/blob/master/LICENSE.txt
- Noto Sans SC：https://github.com/notofonts/noto-cjk/blob/main/Sans/OFL.txt
- JetBrains Mono：https://github.com/JetBrains/JetBrainsMono/blob/master/OFL.txt
- Sarasa Mono SC：https://github.com/be5invis/Sarasa-Gothic/blob/master/LICENSE

## 3. 字符覆盖 / 默认映射

- **Inter：latin 子集**，`unicode-range` 限 `U+0000-00FF`、`U+0100-024F`、`U+1E00-1EFF`、`U+20A0-20BF`，
  承担界面英文字母、数字与货币符号；中文标点（含引号）刻意留给 Noto，避免中式标点被拉丁字形挤窄。
- **Noto Sans SC：21,066 个字符**（全 GBK 汉字 + 标点符号），覆盖日常中文与合同/工商信息类文本；
  子集外生僻字按字体栈回退到 `Microsoft YaHei UI` / `Segoe UI`。
- 界面数字开 `font-variant-numeric: tabular-nums`（Inter 支持 `tnum`），列表时间、计数、序号上下对齐。
- 应用界面字体栈：`ICInter` → `ICNotoSansSC` → `Microsoft YaHei UI` → `Segoe UI` → 系统无衬线（仅缺字时兜底）。
- 等宽栈 `--font-mono`：`ICJetBrainsMono` → `ICSarasaMono` → `Cascadia Mono` → `Consolas`，用于代码、行号、`kbd`。
- 截图标注默认混合字族 `ICTextMixed` 不变：英文/数字 `ICJetBrainsMono`、中文 `ICSarasaMono`（标注文本仍走等宽，属独立设计）。
- 内部 CSS family 名统一加 `IC` 前缀（`ICInter` / `ICNotoSansSC` / `ICJetBrainsMono` / `ICSarasaMono`），避免与用户系统已安装的同名字体冲突。
- 截图标注的字体 id 仍沿用历史键名 `wenkai`（用于兼容已保存的设置），其实际指向仍为更纱黑体。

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
| llama.cpp 运行时（CPU + Vulkan + CUDA 构建） | `src-tauri/resources/vlm/bin/`（**未入库**） | MIT | https://github.com/ggml-org/llama.cpp b13042，同时需保留其中的 `LICENSE-LLVM-OpenMP` |
| NVIDIA CUDA Runtime（`cudart64_12.dll` / `cublas64_12.dll` / `cublasLt64_12.dll`） | `src-tauri/resources/vlm/bin/`（**未入库**） | NVIDIA CUDA Toolkit EULA（允许随应用再分发） | 取自 llama.cpp b13042 的 `cudart-llama-bin-win-cuda-12.4-x64.zip`，使 NVIDIA 显卡走 CUDA 加速；不安装则自动回退 Vulkan / CPU |
| Xiaomi-OCR-0 Q4_K_M / mmproj | `src-tauri/resources/vlm/models/`（**未入库**） | 使用前请自行确认 | 官方项目：https://github.com/xiaomi-research/Xiaomi-OCR-0 ；本项目只按其文件名约定调用，未随仓库分发 |
| MiniCPM5-2B Q4_K_M | `src-tauri/resources/textai/models/`（**未入库**） | 使用前请自行确认 | 资料夹「智能整理」与翻译使用，本项目未随仓库分发 |
| 可选下载文本模型：MiniCPM5-1B / Qwen3-4B / Qwen3-8B / Qwen3-14B / Qwen3-30B-A3B（GGUF Q4_K_M） | 用户机器数据目录 `models/textai/`（**不随包、不随仓库**） | 以各上游模型页为准（ModelScope / HuggingFace） | 仅在模型管理面板列出并按用户选择下载，不内置、不限制下载；来源与许可以上游页面为准 |

## 6. 图像资产

| 资产 | 位置 | 来源 |
| --- | --- | --- |
| 内置壁纸 12 张 | `public/wallpaper/preset-1~12.jpg` | 本项目自制（抽象纹理），授权同本仓库，可自由再分发 |
| 应用图标、品牌图形 | `src-tauri/icons/`、`src/assets/brand/`（含 `logo/` 各尺寸）、`public/favicon.png` | 本项目自制 |

