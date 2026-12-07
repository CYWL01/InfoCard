# vlm —— 整页/表格识别（视觉大模型 + 推理运行时）

这个文件夹里是 InfoCard 的**高质量识别组件**，约 808 MB，分两部分：一个是干活的程序，一个是模型权重。
没有它，应用照常能开，只是「高质量识别 / 表格转 Markdown」会提示「OCR 模型组件未安装」。

## 放到哪里

| 你的情况 | 目标位置 |
| --- | --- |
| 自己从源码构建 | 项目里的 `src-tauri\resources\vlm\`（整个文件夹替换） |
| 用安装包装好的 | `C:\InfoCard\vlm\`（整个文件夹替换） |

结构必须是这样：

```
vlm\
├─ bin\
│  ├─ llama-server.exe
│  ├─ llama-server-impl.dll
│  ├─ llama-common.dll
│  ├─ llama.dll
│  ├─ mtmd.dll
│  ├─ ggml.dll
│  ├─ ggml-base.dll
│  ├─ ggml-vulkan.dll        （显卡加速，有独显时自动走；删了就只剩 CPU）
│  ├─ ggml-cpu-*.dll      （按 CPU 型号的一批，可保留全套）
│  ├─ libomp.dll
│  └─ LICENSE-LLVM-OpenMP
└─ models\
   ├─ Xiaomi-OCR-0.Q4_K_M.gguf       504.8 MB  主模型
   └─ Xiaomi-OCR-0.mmproj-bf16.gguf  197.7 MB  视觉投影层
```

## 两部分分别是什么

- **`bin\`**：llama.cpp 的 Windows x64 运行时。它本身不含智能，只是"引擎"，负责把模型跑起来，
  在本地 `127.0.0.1:18765` 起一个服务，应用通过它做识别。**完全离线，不联网。**
- **`models\`**：真正的模型权重。主模型负责"读懂"图片内容，mmproj 负责把图像转成模型能理解的向量，
  两个必须成对存在、版本匹配。

## 怎么升级 / 替换

**1. 只换模型（最常见）**

同样是同名覆盖：新的主模型改名为 `Xiaomi-OCR-0.Q4_K_M.gguf`，视觉层改名为 `Xiaomi-OCR-0.mmproj-bf16.gguf`，
覆盖后重启应用即可。

如果新模型来自不同的模型家族（不是 Xiaomi-OCR-0），注意三点：

- 提示词和输出格式可能不同，识别结果的排版未必还能保持；
- `mmproj` 必须和主模型是同一套的，不能混搭；
- 不想改名也能用：在「设置 → 模型 → OCR 模型」里直接选主模型 + mmproj 两个文件（成对选择，缺一个不给确认），也可以点「恢复内置」随时退回 `models\` 里这两个文件。

**2. 换推理运行时（升级 llama.cpp）**

把整个 `bin\` 文件夹替换成新版本编译好的 Windows x64 包即可，但必须保证 `llama-server.exe`
和它依赖的 DLL 是**同一版本**的整套——只换 exe 不换 dll 通常会启动失败。

**gguf 格式和 llama.cpp 版本是配套的**：如果新模型用了更新的 gguf 特性，老版本 `llama-server`
可能直接报加载失败，这时要一起升级 `bin\`。

**3. 精简体积**

`bin\` 里有一批 `llama-*` 命令行工具（`llama-cli.exe`、`llama-bench.exe`、`llama-quantize.exe`、
`llama-connect.exe` 等 26 个），应用只用 `llama-server`，这些可以删掉，能省约 16 MB。但 `llama-server.exe`
及其依赖的 `*-impl.dll`、`llama-common.dll`、`llama.dll`、`mtmd.dll`、`ggml*.dll`（**含 `ggml-vulkan.dll`**）、
`libomp.dll` 不能删。

## 升级后怎么确认成功

1. 重启应用，做一次整页识别。第一次会加载模型，大约等 2 秒，之后复用同一个进程，很快。
2. 识别结果应该是保留排版（标题、列表、表格）的 Markdown。
3. 失败时看应用数据目录里的日志，会有 `[vlm]` 开头的行，常见原因：
   - 文件没放对层级 → 提示「OCR 模型组件未安装」
   - `bin` 和模型版本不匹配 → 启动后立即退出
   - 端口 18765 被别的程序占用 → 起不来

## 注意

- 文件名不能改，程序硬编码查找 `models\Xiaomi-OCR-0.Q4_K_M.gguf`。
- 建议内存 16 GB 以上；模型加载后常驻内存，识别时 CPU 占用会明显上升，属正常。
- 不要同时手动再跑一个 `llama-server`，端口会冲突。
- 这个模型未随源码仓库分发，升级/分发前请自行确认其许可条款。
- 只想省体积、不需要高质量识别时，整个 `vlm` 文件夹都可以不放，应用其余功能不受影响；
  但 `npm run installer` 打包前会核对模型与 `llama-server.exe`，缺了直接失败
  （确实要出无模型包，加 `--allow-missing-models`）。
