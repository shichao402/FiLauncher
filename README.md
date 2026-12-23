# FiLauncher

通用工程工作台、工作副本池引擎与声明式工具编排平台。仓库包含三部分：Python 工具运行时与 CLI（`toolset.py`、`fitoolset/`、`builtin-tools/`）、工作副本池引擎（`pool-engine/`），以及跨平台桌面/无头服务应用（`launcher/`）。

业务专属工具（例如具体项目的构建脚本、工作副本准备规则与工具链）通过「工具源 Git（`toolSource`）」按需接入，FiLauncher 本体保持零业务硬编码。

## 核心能力

- **工作副本池引擎（`pool-engine/`）**：管理槽位登记（`claim`/`complete`/`abandon`）、租约与保护（`hold`/`unhold`）、空闲回收（`gc`），以及零业务假设的通用 `svn-workcopy.mjs`（支持通过 `--sparse-file`、`--preserve`、`--backup-policy-file` 参数化）。
- **池钩子（`prepareTool` / `postMountTools`）**：池占槽时若配置了 `prepareTool` 则调用对应工具准备目录，否则回退内置通用 `svn-workcopy.mjs`；挂载、更新或切分支完成后按顺序执行 `postMountTools`。
- **内置通用工具（`builtin-tools/`）**：随安装包内置，与远端工具源自动合并（同名以远端工具源覆盖）：
  - `svn-tool`：通用 SVN 工具（`cleanup`/`update`/`switch`/`checkout`/`status`/`revert`）
  - `git-tool`：通用 Git 工具（`sync`/`pull`/`fetch`/`checkout`/`status`/`clean`）
  - `cmake-build`：通用 CMake 构建工具
  - `rider`：Rider 启动工具
  - `provider-svn-branches` / `provider-git-branches` / `provider-cmake-presets`：通用参数提供器
  - `card-update` / `card-switch-branch`：卡片通用更新与切分支链
- **实时占用观测与自动收工**：按工具配置声明式识别打开工程的 GUI 进程与窗口（支持 JetBrains IDE 主窗口标题 + 最近工程列表兜底、进程路径边界匹配与排除参数、窗口标题模板），连续空闲超过宽限期（默认 30 分钟）后自动解除自身保护与租约。
- **Linux 无头服务（`filauncherd`）**：支持 Tier 1 零守护进程池 CLI、Tier 2 `systemd` + `launcher-ctl` 远程控制、Tier 3 托管 Web 控制台与桌面端多节点切换，详见 [docs/linux-headless-service.md](docs/linux-headless-service.md)。

## 池引擎开发

```powershell
npm --prefix pool-engine ci
npm --prefix pool-engine run check
```

`check` 会执行类型检查、单元测试，并构建 `pool-engine/dist/pack.mjs`、`pool-engine/dist/svn-workcopy.mjs` 及工具清单。

池的唯一事实源是池根 `pool.toml`（规格见 [docs/pool-v2.md](docs/pool-v2.md)）。查看状态使用 `status --brief`；手动调用示例：

```text
node pool-engine/dist/pack.mjs gc --project-root D:/workspace/MyPool
```

## 运行环境

Python 需 3.11 或以上（标准库 `tomllib`）。需要第三方包时运行 `python scripts/prepare-python.py` 创建 `.venv` 并记录依赖哈希；运行时只校验 `.venv/.deps-ok`，不安装依赖。

## 命令行示例

```text
python toolset.py svn-tool --project-root D:/workspace/MyRepo --action cleanup
python toolset.py git-tool --project-root D:/workspace/MyRepo --action pull --rebase
python toolset.py cmake-build --project-root D:/workspace/MyRepo --build-dir build --config Debug --target MyApp
python toolset.py launcher-ctl health
```

参数说明见 `python toolset.py --help`。

## 接入业务工具源

在设置 → 工具 → 工具源中配置业务工具 Git 仓库地址（仓库根目录放置 `<tool-id>/tool.json`），FiLauncher 会自动扫描并与 `builtin-tools/` 合并展示，支持一键导入、级联依赖导入及覆盖更新。

池化业务项目如需自定义稀疏检出或挂载后配置同步，在工程池设置中指定：

- `prepareTool`：例如业务工具源中的 `my-workcopy-prepare`
- `postMountTools`：例如 `["my-rider-config"]`

## 开发与测试

```text
python -m unittest discover -s tests -v
npm --prefix pool-engine run check
npm --prefix launcher test && npm --prefix launcher run build
cargo test --manifest-path launcher/src-tauri/Cargo.toml
cargo check --manifest-path launcher/src-tauri/Cargo.toml --no-default-features --features headless --bin filauncherd
node --test scripts/relkit_producer.test.mjs
```

Launcher 的使用说明见 [launcher/README.md](launcher/README.md)。
