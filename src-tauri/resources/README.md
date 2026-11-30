# src-tauri/resources

模型权重与推理运行时**不随仓库分发**（单个 GGUF 就超过 GitHub 100 MB 单文件上限），
这里只用 `.gitkeep` 保留目录结构。从源码构建前请按下面的清单自己放入文件，
否则对应功能不可用（应用其余功能不受影响）。

## `ocr/` — 通用文字识别（PaddleOCR PP-OCRv5，Apache-2.0）

`paddle-ocr-rs` 静态链接 ONNX Runtime，模型由 `tauri.conf.json` 的
`resources/ocr` 映射打包到 `$RESOURCE/ocr`。需要下面 16 个文件（单位 MB）：

| 文件 | 大小 | 用途 |
| --- | --- | --- |
| `det.onnx` | 4.6 | 文本检测 |
| `cls.onnx` | 0.6 | 方向分类（v4 模型，v5 输入尺寸不兼容） |
| `rec_ch.onnx` | 15.9 | 简体中文 |
| `rec_chinese_cht.onnx` | 10.6 | 繁体中文 |
| `rec_en.onnx` | 7.5 | 英文 |
| `rec_japan.onnx` | 9.3 | 日文 |
| `rec_korean.onnx` | 12.9 | 韩文 |
| `rec_latin.onnx` | 7.5 | 拉丁语系 |
| `rec_arabic.onnx` | 7.7 | 阿拉伯文 |
| `rec_cyrillic.onnx` | 7.7 | 西里尔文 |
| `rec_devanagari.onnx` | 7.6 | 天城文 |
| `rec_el.onnx` | 7.5 | 希腊文 |
| `rec_eslav.onnx` | 7.5 | 东斯拉夫文 |
| `rec_ta.onnx` | 7.5 | 泰米尔文 |
| `rec_te.onnx` | 7.6 | 泰卢固文 |
| `rec_th.onnx` | 7.5 | 泰文 |

合计约 130 MB。设置页只加载当前选中语言的识别模型，其余文件可自行裁剪。

## `vlm/bin/` — 视觉大模型推理运行时（llama.cpp，MIT）

VLM OCR 以 `llama-server.exe` 作为 sidecar（见 `src-tauri/src/ocr_vlm.rs`），
需要 Windows x64 版 llama.cpp 发布包中的可执行文件与同名 DLL，至少包含：

- `llama-server.exe`
- `llama-server-impl.dll`、`llama-common.dll`、`llama.dll`、`mtmd.dll`、`ggml.dll`、`ggml-base.dll`
- `ggml-cpu-*.dll`（按 CPU 微架构选取，全套约 25 MB）
- `libomp.dll`、`LICENSE-LLVM-OpenMP`

## `vlm/models/` — 视觉大模型权重

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `Xiaomi-OCR-0.Q4_K_M.gguf` | 504.8 MB | 主模型，Q4_K_M 量化 |
| `Xiaomi-OCR-0.mmproj-bf16.gguf` | 197.7 MB | 视觉投影层 |

这两个文件合计约 700 MB，也是不放进 Git 仓库的主要原因。**使用前请自行确认该模型的许可条款**。

## 注意

`tauri.conf.json` 会把 `resources/ocr` 和 `resources/vlm` 整体打进安装包，
放进去的模型越多，安装包越大。只需要基础文字识别时，可以只填 `ocr/` 而留空 `vlm/`。

## 升级 / 替换模型

程序**按固定文件名查找**模型，不记录版本号，所以升级就是同名覆盖，不需要改配置或代码。

**ocr**

- 换某个语言：把新模型改名成 `rec_<语言>.onnx` 覆盖即可。
- 加新语言：放一个 `rec_<语言>.onnx` 进来，应用会自动扫描目录，新语言出现在设置页的语言列表里。
- 精简：用不到的语言可直接删掉；**`det.onnx` 与 `cls.onnx` 不能删**，缺一个则整个 OCR 不可用。
- `cls.onnx` 必须是 v4 版分类模型，v5 的输入尺寸与本项目使用的推理库不兼容。

**vlm**

- 只换模型：新的主模型/视觉层分别改名为 `Xiaomi-OCR-0.Q4_K_M.gguf` 与 `Xiaomi-OCR-0.mmproj-bf16.gguf`，两者必须同属一套。
- 换推理运行时：整个 `bin/` 替换为新版本编译好的 Windows x64 包，`llama-server.exe` 与其依赖 DLL 必须是同一版本整套。
- gguf 格式与 llama.cpp 版本配套，新模型若用了更新的 gguf 特性，需要同步升级 `bin/`。
- 应用只用 `llama-server`，`bin/` 里的 `llama-cli.exe`、`llama-bench.exe` 等命令行工具可删。

两处替换后重启应用即可生效。安装版对应目录是 `C:\InfoCard\ocr` 与 `C:\InfoCard\vlm`。

