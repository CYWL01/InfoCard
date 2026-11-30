# tools —— 环境自检

一个 376 KB 的单文件 exe，双击就知道这台电脑能不能构建、运行 InfoCard。
不需要装任何运行库，拷走就能用。

## 怎么用

1. 把 `环境自检.exe` 拷到目标电脑，双击。
2. 关掉窗口前先看一下最后一行「结论」：绿色就是齐了，红色会写还差几项。
3. 想放脚本里跑（不进交互）时加参数：`环境自检.exe --no-pause`，
   全部必需项通过退出码为 `0`，否则为 `1`。

建议把这个 exe 放在项目根目录（和 `package.json` 同级）再运行，这样第 4 节会顺带检查
模型目录和 `node_modules` 是否已就位。放在别处也能用，只是会提示"没找到项目目录"。

## 检查了什么

| 分类 | 项目 | 判定 |
| --- | --- | --- |
| 系统 | x64 架构 | 非 x64 直接判失败 |
| 必需 | Node.js ≥ 18 | 低于 18 失败，18.x 提示升级 |
| 必需 | npm | 缺失失败 |
| 必需 | rustc / cargo | 缺失失败 |
| 提示 | Rust 目标是否为 msvc | 非 msvc 给切换命令 |
| 必需 | MSVC（link.exe） | 缺失失败，会给出 Build Tools 下载地址 |
| 提示 | Windows SDK | 缺失只警告（链接阶段可能失败） |
| 必需 | Python 3 | 缺失失败（`npm run build` 里的导出回归测试要用） |
| 必需 | WebView2 运行时 | 缺失失败（应用会白屏） |
| 提示 | 内存 / 磁盘 | 8 GB / 20 GB 以下给建议 |
| 提示 | npm 镜像、crates.io、GitHub 连通性 | 只警告 |
| 提示 | OCR / VLM 模型、node_modules | 只提示，不影响构建 |

只有标"必需"的项会拉红结论；模型和网络问题都不会拦住你打安装包。

## 改阈值 / 改文案

判定逻辑全在 `env-check\src\main.rs`，一搜就知道：

- Node 版本要求：搜 `major >= 20` / `major >= 18`
- 磁盘要求：搜 `let need = 20;`
- 内存要求：搜 `round < 16`
- 各条修复建议：每条 `.hint("...")` 里的文字

改完重新编译：

```
tools\build-env-check.bat
```

脚本会 `cargo build --release`，然后把新产物覆盖到 `tools\环境自检.exe`。
需要本机已装 Rust（项目本身就要装，正常都有）。

## 为什么是这样一个 exe

- 只有 `std` + 两个 Win32 API（读磁盘空间、开控制台颜色），零第三方依赖，不需要联网编译。
- 静态链接 C 运行库（见 `env-check\.cargo\config.toml`），不依赖 VC++ 运行库、不依赖 .NET。
- 发布版开了 `opt-level=z` + LTO + strip，所以只有 376 KB。
