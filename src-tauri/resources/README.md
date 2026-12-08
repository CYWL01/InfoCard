# src-tauri/resources

模型权重与推理运行时**不随仓库分发**（单个 GGUF 就超过 GitHub 100 MB 单文件上限），
这里只用 `.gitkeep` 保留目录结构。从源码构建前按下面的清单自己放入文件，
不放也能编译前端和调试应用，只是「截图文字识别」「图片转文字」「资料夹 → 智能整理」
这三项会提示组件未安装，且 `npm run installer` 打包会被拦下。

总占用约 2.2 GB，分三个目录。

## `vlm/bin/` — llama.cpp 推理运行时（MIT）

OCR 与智能整理共用同一套运行时，以 `llama-server.exe` 作为独立进程（sidecar）拉起，
分别监听 18765（`src-tauri/src/ocr_vlm.rs`）与 18766（`src-tauri/src/text_ai.rs`）。

取一份 llama.cpp 的 Windows x64 发布包，整个 `bin/` 放进来即可（约 53 个文件、63 MB）。最少需要：

- `llama-server.exe`、`llama-server-impl.dll`
- `llama-common.dll`、`llama.dll`、`mtmd.dll`
- `ggml.dll`、`ggml-base.dll`、`ggml-cpu-*.dll`（按 CPU 微架构自动加载，整套留着最稳）
- `libomp.dll`、`LICENSE-LLVM-OpenMP`

其余 `llama-cli.exe`、`llama-bench.exe`、`llama-quantize.exe` 等命令行工具用不到，可以删。

## `vlm/models/` — OCR 视觉模型（Xiaomi-OCR-0）

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `Xiaomi-OCR-0.Q4_K_M.gguf` | 504.8 MB | 主权重，Q4_K_M 量化 |
| `Xiaomi-OCR-0.mmproj-bf16.gguf` | 197.7 MB | 视觉投影层，bf16 原精度 |

两个文件必须同属一套，缺一个 OCR 就不可用。投影层之所以不量化，是为了保住图像与文本的对齐精度。

## `textai/models/` — 智能整理模型（MiniCPM5-2B）

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `MiniCPM5-2B-Q4_K_M.gguf` | 1489 MB | 纯文本模型，单文件，没有投影层 |

它只负责给切分位置和类型标签，正文由前端按偏移从原文切出并校验，不落库、不缓存。

## 注意

`tauri.conf.json` 把 `resources/vlm` 映射为安装目录下的 `vlm`，`resources/textai` 映射为 `textai`。
`installer/infocard.iss` 用 `{#SrcRes}` = `..\src-tauri\resources` **直接从本目录**取 `vlm\*`、`textai\*`
打进安装包，与 `target\release` 无关；`.gguf` 单独标了 `nocompression`（压缩收益极小、耗时很长）。

目录里必须至少留一个 `.gitkeep`，否则 Inno 的 `[Files]` 找不到源目录会报错。

打包前 `scripts/inno.mjs` 会核对三个权重与 `llama-server.exe` 是否齐全，缺了直接失败并列出路径
（`--allow-missing-models` 可跳过，用于只验证构建链路）。只跑 `npm run tauri:dev` 或 `npm run build`
不受影响。

## 运行注意

- `bin/` 是 llama.cpp 的 Windows x64 运行时（sidecar），在本地 `127.0.0.1:18765`（vlm）/ `18766`（textai）起服务，完全离线、不联网；`models/` 是权重，主模型负责读图，mmproj 投影层负责把图像转成模型能理解的向量。
- 主模型文件名被程序硬编码查找，不能改名；建议内存 16 GB 以上，模型加载后常驻内存、识别时 CPU 占用明显上升属正常。
- 不要同时手动再跑一个 `llama-server`，端口会冲突；识别失败时看应用数据目录里 `[vlm]` 开头的日志。
- 两个模型权重未随源码仓库分发，升级 / 分发前请自行确认其许可条款。

## 升级 / 替换

程序**按固定文件名查找**模型，不记录版本号，升级就是同名覆盖，不需要改配置或代码。

**vlm**

- 只换模型：新的主权重与视觉层分别改名为 `Xiaomi-OCR-0.Q4_K_M.gguf` 与 `Xiaomi-OCR-0.mmproj-bf16.gguf`，两者必须同属一套。
- 换不同模型家族时注意：提示词与输出格式可能不同，识别排版未必还能保持；`mmproj` 必须和主模型是同一套，不能混搭。不想改名也可以在「设置 → 模型 → OCR 模型」里直接另选主模型 + mmproj（成对选择，缺一个不给确认），并可随时「恢复内置」退回 `models/` 里这两个文件。
- 换运行时：整个 `bin/` 替换为新版本编译好的 Windows x64 包，`llama-server.exe` 与其依赖 DLL 必须同一版本整套；只换 exe 不换 dll 通常会启动失败。
- gguf 格式与 llama.cpp 版本配套，新模型若用了更新的 gguf 特性，需要同步升级 `bin/`。
- 精简体积：`bin/` 里约 26 个 `llama-*` 命令行工具（`llama-cli.exe`、`llama-bench.exe`、`llama-quantize.exe` 等）应用用不到，可删约 16 MB；但 `llama-server.exe` 及其依赖的 `*-impl.dll`、`llama-common.dll`、`llama.dll`、`mtmd.dll`、`ggml*.dll`（含 `ggml-vulkan.dll`）、`libomp.dll` 不能删。

**textai**

- 直接同名覆盖 `MiniCPM5-2B-Q4_K_M.gguf`；
- 也可以不覆盖内置文件，在「设置 → 资料区 → 智能整理」里另选一个 gguf，配置记在 `settings.json` 的 `text_ai_model`。

替换后重启应用生效。安装版的对应目录是 `C:\InfoCard\vlm` 与 `C:\InfoCard\textai`。