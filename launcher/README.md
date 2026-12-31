# FiLauncher

Windows 单实例、系统托盘、Tauri 2 / 系统 WebView2 / React / TypeScript / Tailwind 4 / Base UI 的项目启动工具。GUI 与本机 HTTP 是同一套能力的两个入口。它不是聊天 Agent 或 A2A 客户端，不依赖外部调度器；工作副本池引擎随安装包内置。

## 首版能力

- 工程列表：每个工程一行，按“工程 / 状态 / 打开 / 操作”四个区对齐，行高随内容；窗口不足 1480px 时每行折成两层，不足 900px 时单列。关键词匹配分支、显示名、路径及标签，精简/全量筛选，置顶。
- 在列表行内原地编辑显示名、标签及应用按钮；池的真实分支和路径只读。
- 完整设置页：工程池来源、本地工程、应用启动命令 / 工作目录 / 占用观测配置（`track`、`trackMode`、`trackWindow`、`trackExcludeArgs`）/ 控制台窗口、显式工具运行时、主题和托盘行为。首版入口路径手动填写，不含文件选择和设置页试启动按钮。
- 自主准备、核验、手动更新、生成工程、泛用启动、任务日志与取消、明确收工释放。
- 手动更新：就绪卡片上的“更新”从 SVN 更新这个分支（池引擎 `refresh --branch`），受保护、有租约或忙碌的槽位跳过并说明原因；核验结果带回落后版本数。
- 工程池维护：内置每日维护，补齐 `projects` 常驻分支并更新空闲主副本，设置页可改时间或手动执行。
- 默认不带任何工程池：没有登记池就没有卡片，也不做任何池操作。池在设置页“工程池”中登记。
- 池化卡跟随池定义：`pool.toml` 的 `projects` 列出的分支自动建卡，移出清单、池被移除或池根变更就自动删除；有活跃任务的卡等任务结束后再移除。`pool.toml` 暂时不可读时保留卡片并提示，不误删。池化工程不能手动添加或删除，设置里只登记池。
- 槽位对用户不可见：分支没挂槽时卡片显示“未挂槽”，打开应用、打开目录或执行工具时由 Launcher 自动向池分配槽位；也可以“提前挂槽”。
- 本地工程：用户自己管理的常驻 SVN 工作副本（如 `D:/workspace/Demo_Trunk1`），从首页“添加本地工程”或设置 → 本地工程登记，按目录识别，可改名、改类型、移除（只删卡片，不动目录）。类型留空时自动识别目录类型。Launcher 只负责打开、生成和执行工具：不挂槽、不更新、不收工，不需要 Node 和池引擎；分支只是核验时用 `svn info` 读出来显示。工程池的定义目录（含 `work/<入口名>` 入口）和槽位存储目录不能登记为本地工程；目录读不到时只在卡片上提示，不自动删除。
- 旧版的“手动”卡（池里不在 `projects` 中的临时分支）已取消：升级后按池化卡处理，分支在 `projects` 里就保留，否则同步时移除。
- 路径统一规范化：`\` 转 `/`、合并重复分隔符（保留 UNC 前导 `//`）、去掉末尾分隔符（保留 `X:/` 与 `/`）、盘符大写；卡片身份与池根去重按规范化后的小写比较，同一目录不同写法不会产生重复卡。
- 首页通用分组：可勾选工程池、类型、来源（池化 / 本地）、分支、项目集任意组合，本地工程按工程池分组时归入“本地工程”。一个工程可属于多个项目集，按项目集分组时会同时出现在各分组中，未归档的工程归入“未归档”。组合键始终按“工程池 → 类型 → 来源 → 分支 → 项目集”的固定顺序拼接，与勾选顺序无关；选择保存在本机 `localStorage` 的 `filauncher.groupBy`。
- 首页筛选：全部 / 精简 / 全量之外，登记了项目集后多出一个项目集下拉，可只看某个集合的工程；搜索也匹配 SVN 路径与项目集名称。
- 首页排序：可按名称、分支、状态、工程池、最近操作排序并切换方向；名称与分支按数字自然排序（S2 在 S10 前），置顶工程始终在最前，按最近操作排序时没有操作记录的工程总在最后。选择保存在本机 `localStorage` 的 `filauncher.sort`。分组时，分组之间的先后同样跟随当前排序：按各组最先工程在排序结果中的位次排列，因此切换排序字段或方向会一并改变分组顺序，不再固定按分组名称的中文顺序；组内工程顺序也仍跟随排序。
- 窗口关闭隐藏到托盘，托盘点击恢复；重复启动转交现有实例。退出不关闭 IDE，也不收工，再次启动后重新观测占用；正在执行时拒绝退出。
- 快速启动：全局快捷键（默认 `Alt+Shift+Space`，设置里可改或关闭）弹出小输入框，输入分支和应用的片段回车打开，详见下文“快速启动”。
- 实时占用观测与自动收工：按工具配置声明式识别当前打开工程的 GUI 应用，点击启动另有 60 秒启动保护窗，桌面手动打开的应用也会自动亮灯并保护槽位，空闲超过宽限期（默认 30 分钟，可在设置中修改）自动放弃占用，详见下文。
- 通过 Relkit 自动更新：CI 发布的 Windows 安装版启用完整自动更新；通过 `scripts/install-flavor.mjs` 部署的本地安装版同样接入 Relkit 更新（可自选 `dev`/`stable` 渠道并手动升级），详见下文“自动更新与发布”。

## 0.1.1 生成反馈修复

生成任务失败后，列表行持续显示最近操作的失败原因和任务详情入口，自动核验成功不会覆盖失败。点击“生成工程”进入有焦点管理的明确确认弹窗；缺少工作副本池入口等必要设置时，说明“生成尚未开始”并提供跳转到工具运行时设置的按钮，不会静默提交。

检测到搬迁后的旧 CMake 缓存，打开解决方案或生成工程时由流程内部使用 `cmake --preset windows_visual_studio --fresh` 重建配置缓存，不删除源码或整个构建目录，也不再提示或阻断打开。也支持显式 CLI 参数 `--fresh`。生成退出成功后仍核验解决方案，核验不通过不报告可用。

## 开发与构建

显式依赖：Windows、WebView2 Evergreen、Node 22.12+、Rust 工具链及 VS C++ 构建工具。工具执行另外需要 Python 3.11+、Node 20+、SVN 命令行 1.9+（工作副本池引擎随安装包内置）；生成/编译另需 CMake 3.24+ 和项目工具链，环境体检另需 Git 2.30+。

在本目录运行：

```powershell
npm ci
npm --prefix ../pool-engine ci
npm run desktop:dev
npm run desktop:build
```

构建产物位于 `src-tauri/target/release/bundle/nsis/`。安装包按当前用户安装，携带工具源码和工作副本池引擎，不从池槽位运行。缺失的运行依赖由 Launcher 检查和安装，见下节。

本机并排部署（正式档 / 开发档）使用：

```powershell
node scripts/install-flavor.mjs stable   # 可选：--no-relaunch / --background / --launch-only
node scripts/install-flavor.mjs dev
```

脚本会停止目标目录旧进程、打 NSIS 安装包静默覆盖安装，并默认通过桌面 Explorer COM（`IShellWindows`）脱离调用方进程树重新拉起新版并验收 `/api/health`，避免终端或 Agent 命令退出时新进程被连带回收。

### 运行依赖

启动时、保存设置后和每次执行工具前自动检查。查找顺序为设置中指定的路径、内置安装、系统 PATH，每个候选都实际运行一次来判断版本。缺失时任务在启动 Python 和建立工程保护之前停止。

首页提示和“设置 → 工具运行时”提供一键安装（仅 Windows x64）：Python、Node、SVN、CMake、Git 按 `src-tauri/deps.json` 固定的版本从官方公网地址下载（python.org、nodejs.org、visualsvn.com、cmake.org、GitHub 上的 git-for-windows 发布页），不经内网镜像；校验大小和 SHA-256、试运行通过后才启用。安装到 `%LOCALAPPDATA%\FiLauncher\deps`，不需要管理员权限，不修改系统 PATH，只对 Launcher 启动的工具生效。下载需要用户点击，不会在任务执行中自动开始；安装期间不能退出或更新 Launcher。

内置 Python 不含第三方包，工程脚本需要额外包时请在设置中指定已准备好的 Python。工作副本池引擎随安装包内置（`toolset-runtime/pool-engine`，源码与构建见仓根 README），不单独下载；设置里的池入口留空即使用内置版本。池的检出、备份与原地保留配置统一写在 `pool.toml`，读取池状态只用 `status --brief`。Visual Studio 等项目工具链不在内置安装范围内。

“工具运行时”里四项 runtime 路径（Python、Node、FiLauncher 目录、池入口）在保存与显示时统一去掉 Windows verbatim 前缀（`\\?\D:\…` 存成 `D:\…`，`\\?\UNC\server\…` 存成 `\\server\…`），旧设置文件在启动时会被就地改写；工作副本池缺失或过旧时，提示里直接写明影响哪些操作以及怎么补。

HTTP 接口：`GET /api/deps`、`POST /api/deps/check`、`POST /api/deps/install`、`POST /api/deps/{id}/install`、`POST /api/deps/{id}/cancel`。

开发模式复用上层 FiLauncher 源码；安装版默认使用安装资源目录里的 `toolset-runtime`。需要虚拟环境时，在工具源码根显式运行 `python scripts/prepare-python.py`，再在设置中选择 `.venv/Scripts/python.exe`。安装版工具资源也携带该准备脚本。首次安装无需立即接真实池，可以先配置和检查界面。

前端独立 `npm run dev` 仅显示标注为示例的视觉预览，不调用本机服务、不启动应用；不是实际业务运行模式。

## 自动更新与发布

更新由 Relkit 引擎 `relkit-updater.exe` 执行，宿主按 `src-tauri/proto/updater/v2/updater.proto` 的 ProtoJSON 行协议驱动，不链接 SDK。产品 id 为 `filauncher`，服务器为 `https://publish.firoyang.com`（只读数据面 `https://update.firoyang.com`），声明与 CI 凭据清单见仓根 `relkit.project.json` 与 `relkit.custody.json`。

启动 60 秒后首次检查，之后每 4 小时检查一次。在“设置 → 软件更新”或托盘也可以手动检查。查到新版后自动下载，空闲时自动安装并重启，无需确认。Launcher 观测到应用仍在使用工程（或存在活跃的受保护/启动保护占用）时，自动安装会等待；也可在设置中点击“立即安装并重启”，只重启 Launcher，不关闭已打开的工程应用，也不释放工程保护。两种方式都必须等工具任务（包括工程池维护）和依赖安装结束，且安装交接期间不接收新任务。如果上次更新回滚或需要处理，请手动检查再试。通过 `scripts/install-flavor.mjs` 部署的本地安装版会嵌入 Relkit bootstrap 与 `relkit-updater.exe`（`releaseCode=0`），支持在设置页自由选择 `dev`/`stable` 渠道并手动检查、下载和安装更新（默认不在后台自动覆盖）；未注入 bootstrap 的裸 `cargo build` / `npm run desktop:build` 产物则停用更新。

发布流程：通过 GitHub Actions [`.github/workflows/release.yml`](../.github/workflows/release.yml) 发布，`releaseCode` 由 Relkit 服务器统一分配（ADR 0025）。修改仓根 `VERSION.json`（纯 `x.y.z`）并运行 `node scripts/version.mjs sync` 同步派生清单、更新 `CHANGELOG.md`（需有 `## <x.y.z>` 段落）后，推送 `v<x.y.z>` 标签发 `stable`（同步附带 GitHub Release 安装包），或手动触发 `workflow_dispatch` 发 `dev`。构建阶段由 `scripts/stage-relkit.mjs` 拉取验签引擎并执行 `proto` 逐字节漂移门禁。

引擎升级 protocol 时刷新 proto：取得新引擎后运行 `relkit-updater proto > launcher/src-tauri/proto/updater/v2/updater.proto`，CI 的 proto 门禁会逐字节比对。

## 工具只实现一次

- `fitoolset/launcher.py` 提供工程布局校验、通用程序启动、特殊入口检查及池调用。
- 并发只由两条规则约束：任务就是一棵进程树，任务终止（取消/超时/重启）必须终止整棵树；互斥只看工具声明的 `mutex` 标签，同标签且同资源键不并行，其余放行。运行时的兼容与破坏交给 SVN/Unity 自己判断。
- 池保护 `hold` 带属主 `pid`（`--owner-pid`），引擎 `gc`/`reconcile` 用 `pidAlive` 清掉死属主的保护；`unhold` 只是快路径。不再有按工作副本路径的 OS 文件锁（`workspace_lock.py` 已删除）。
- `open-program` 是可信本机 CLI 的泛用原语，不承担池生命周期；池工程使用 Launcher 的 `open` 能力或显式保护。
- `launcher-action` 是 Launcher 调用 Python 的结构化入口；定时任务由通用定时执行器（`scheduler.rs` + `schedule-run`）按编排的工具序列与参数调起，聚合步骤中各工具声明的 `mutex`，走同一条进程归属与互斥链路。

## 应用启动命令

每个应用配置一整行启动命令和工作目录。命令按空白拆词，双引号成组，引号里连写两个双引号表示一个字面双引号，反斜杠不转义，`C:\Apps\x.exe` 可以直接写。先拆词再替换变量，变量值始终留在原来那个词里，带空格、`&` 也不会被重新拆开，不用另加引号。可用变量：`{projectRoot}`、`{physicalPath}`、`{branch}`、`{python}`、`{node}`、`{toolsetRoot}`。

第一个词是入口，绝对路径、相对工作目录的路径或 PATH 里的命令都可以，按类型分派：

- EXE / COM：直接启动，参数按 Windows 规则传入。
- BAT / CMD：经 `cmd.exe /d /v:off /s /c` 启动，参数含空格或 cmd 元字符时由 Launcher 加引号。cmd 在引号里仍会展开 `%`，双引号也无法转义，所以变量值含 `%` 或 `"` 时拒绝启动，改用 EXE、PS1 或 PY 入口可以原样传递。
- PS1：经 Windows PowerShell `-NoProfile -ExecutionPolicy Bypass -File` 启动。
- PY / PYW：用工具运行时的 Python 启动。
- 入口是 `cmd.exe` 本身（例如 `cmd /c a.bat && b.bat`）：其余部分按 cmd 语法原样交给它，只把变量换成值；变量在用户写的引号外时自动加引号，在引号里时原样放入，值含 `%`、`!` 或 `"` 时拒绝。
- 其他扩展名拒绝，请在命令开头写明解释器。

变量写进 `powershell -Command`、`python -c` 这类代码串时只作为文本替换，引号需要自己处理。

占用观测配置（`track` / `trackMode` / `trackExcludeArgs` / `trackWindow`）用于实时判断工具此刻是否还打开着这个工程。`trackMode` 默认 `auto`：命令行托管工具（`captured`）、`chain` 与 `provider` 不参与观测；GUI 工具若 `track` 命中 JetBrains 产品前缀则按 IDE 规则观测（优先匹配可见主窗口标题里的工程路径，再用 IDE 最近打开方案列表兜底），配置了非空 `trackWindow` 模板则按窗口标题模板匹配，否则按可执行名与进程路径匹配。`track` 可填多个可执行名或完整路径（逗号、分号或换行分隔）；`trackExcludeArgs` 命中命令行参数时排除该进程（例如 Unity 预热的 `-batchmode`，`Unity Hub.exe` 也始终排除）。`none` 表示完全不观测。

工具支持三种运行模式（`runMode`）：

- **托管并捕获日志（`captured`，命令行工具默认）**：无黑窗托管运行，子进程标准输出/标准错误直接继承管道直连 Rust 日志引擎（零拷贝直连，跳过 Python 逐行中转），经有界队列 + 256 KB 批量缓冲异步落盘到 `%LOCALAPPDATA%\FiLauncher\logs\YYYY-MM-DD\HHMMSS_<toolId>_<target>_<shortId>.log`，同时以 100 ms 批量节流推送至主界面「工具日志」选项卡；高吞吐（如百万行 SVN 更新）触发单文件上限（默认 50 MB）后自动停止落盘并按 1/64 抽样界面显示、极速排空管道，绝不反压拖慢工具。同工程上无相同 `mutex` 冲突的 `captured` 工具允许并行执行，停止时经 Windows Job Object 终止整棵进程树。
- **独立运行（`detach`，GUI 界面程序）**：隐藏控制台启动并立即放手，随后由实时占用观测按工具配置识别其打开状态，不依赖启动链路。
- **独立终端窗口（`terminal`，逃生口）**：新开可见控制台窗口，不重定向标准流，供强交互 TUI 工具应急使用。

旧配置里的 `console: true` / `false` 加载时自动迁移为 `captured` / `detach`。

### 工具日志与自动清理

主界面顶部新增「工具日志」选项卡，可按关键词、工具、状态、标星筛选历史与运行中记录，实时流式查看或分页加载长日志（4000 行前端滑窗），支持仅看错误、日志内搜索、一键停止、原参数重跑、标星保护、打开原文件/所在目录与关联外部日志。触发工具后停留在当前页，并在底部弹出带「查看日志」直达入口的提示。

在「设置 → 工具日志」可自定义日志目录（默认 `%LOCALAPPDATA%\FiLauncher\logs`）、保留天数（默认 14 天）、总容量上限（默认 500 MB，超限时按最旧未标星记录回落至 80% 水位）与单文件上限（默认 50 MB），支持查看实时存储统计与一键立即清理；后台清理器会在启动 10 秒后、每 6 小时以及单文件超过 10 MB 结束时自动运行，运行中与标星日志豁免清理。

旧版设置里的 EXE 加参数数组在加载或保存时自动拼成启动命令，入口为空的旧配置留空待填。旧设置里的「打开目标」（`target`）与 `{target}` 占位符在加载时会自动展开为具体路径占位符并清理旧字段。

### 工具交互参数与辅助工具

在「设置 → 工具」中可为任意工具配置 `paramDefs`（交互参数），在启动命令或参数里以 `{参数名}` 引用，非必填留空时自动连同前导 `--flag` 一起剔除：

- 只要工具配置了 `paramDefs`，从工程卡片点击或从快速启动选中执行时都会进入参数确认（自动预填上次运行值或默认值，不静默跳过）；定时任务编排的步骤参数绑定也会复用同一套静态/动态候选与历史值。
- 候选来源支持三种方式自由组合：写死的静态预设列表、由**辅助工具**（勾选「设为辅助工具」即 `helper: true`）实时获取的动态候选、以及允许手动输入。辅助工具不显示在卡片按钮、项目集挂接和快速启动候选里，向 `stdout` 输出 JSON 数组（`["a","b"]`、`[{"value","label?","desc?"}]` 或 `{"options":[...]}`）即自动归一化为统一候选数据结构；Rust 后端提供 30 秒内存 TTL 缓存与超时保护，动态拉取失败时界面自动降级为历史/手动输入。
- 每次提交的参数值按工具与参数名持久化在 `%LOCALAPPDATA%\FiLauncher\param-history.json`，按最后使用时间倒序（MRU）排在候选列表最前（每个参数保留最近 20 条）。

### 变量含义与速查

| 变量 | 含义 |
| --- | --- |
| `{projectRoot}` | 工程根目录：池化工程默认取物理槽位路径，勾选「允许使用链接入口打开工程」后取稳定分支入口；本地/Git 工程取登记目录 |
| `{physicalPath}` | 工程物理真实路径：始终是槽位物理路径（或本地/Git 目录），不受链接开关影响，用于需要与引擎物理路径逐字比对、绕开 junction 别名的场景 |
| `{branch}` | 分支名：池化工程取自 pool.toml，本地工程由 `svn info`、Git 工程由 `git` 读出 |
| `{python}` `{node}` | 工具运行时实际使用的可执行文件，设置留空时取自动检测或内置安装的版本；不可用时该变量报错 |
| `{toolsetRoot}` | FiLauncher 工具目录 |

设置 → 变量速查 列出全部变量，可按当前工程查看每个变量此刻的实际值，输入任意含变量的文本实时预览替换结果；点变量名可插入到输入框。未核验或未挂槽的工程物理路径可能暂时没有值。

## 工程路径与链接入口

池化工程的稳定分支入口 `<poolRoot>/work/<入口名>` 是目录链接（junction）。部分原生引擎/构建工具会用 `GetFinalPathNameByHandleW` 校验资源物理路径与传入路径是否一致；经链接入口打开时两者前缀不同，可能导致路径比对失败或资源加载异常。设置 → 工程路径 默认关闭链接：Launcher 打开应用、打开目录时把 `{projectRoot}`、工作目录都换成当前槽位的物理路径（从池状态实时取得，不写死槽位）；勾选「允许使用链接入口打开工程」后恢复用稳定分支入口。实时占用观测仍同时核对入口与物理路径，收工和 cmake 生成本就走物理路径，不受影响。本地/Git 工程是普通目录、不经过池、不存在链接，行为不变。该开关随完整 `settings` 一并传入 Python 工具（`launch.allowLinks`），旧设置缺字段时默认关闭。主界面池化工程的路径行同时显示并支持分别复制「稳定入口（链接）」与「物理槽位」两种路径；未挂槽时还没有物理槽位，只显示入口路径。

## 项目集

项目集（设置 → 项目集）把工程和工程池组织成集合，统一挂接可用工具，避免给每个工程逐个配按钮。每个项目集包含名称、挂接的工具、以及两处成员来源：

- 勾选的整个工程池，池内登记的分支自动成为成员。
- 文本匹配规则。字段可选 SVN 路径、分支、名称、标签、工作目录、本地目录、池根、来源以及 Git 平台/作者/仓库/Remote；匹配方式包含、等于（精确匹配）、开头是、结尾是、不包含，不区分大小写（路径字段自动统一正反斜杠）。同一集合内多条规则须全部命中；需要单独命中某个具体工程时，添加一条「等于（精确匹配）」规则即可。SVN 路径在工程核验后写入，未核验的工程不会按它命中。

两处成员取并集并去重。工具挂接是完整重设：配置界面勾选的就是最终按钮，所见即所得。一个工程可属于多个项目集，最终按钮取各集合的并集；不属于任何项目集的工程使用卡片上默认显示的按钮（默认取全部已配置工具，不再按精简/全量区分）。

首页登记项目集后多出一个项目集筛选下拉，分组方式也增加“项目集”维度，同一个工程会出现在它所属的每个项目集分组里。保存旧设置时，工具上原来的“我已验证此配置可用”字段（`validated`）会被清理：工具能否打开某个工程现在由项目集挂接决定，不再需要逐应用勾选验证。

## 快速启动

一个特化的启动器：只做“分支 + 应用 → 打开”。按呼出快捷键弹出小窗口（鼠标所在屏幕水平居中、离顶部约五分之一），输入分支和应用的片段，回车打开；面板失去焦点或按 Esc 就收起，每次呼出清空输入并重新读取工程状态。快捷键在 Launcher 运行期间有效，关窗口留在托盘也有效。

- 输入：空格分词，顺序无关，每个词要么匹配分支、要么匹配应用。分支按 `_` 等分隔符切段，段完全相同或段前缀命中；两个字符以上的词也匹配段内文字（`qa` 命中 RelQA，`1106` 命中日期段），单个字符只做前缀；`full`、`lite`、`local` 可区分两个池里的同名分支。应用按名称开头匹配（r Rider、u Unity、c Cursor 等），`d` 是打开目录。某个词点名了应用时只留点到应用的组合。
- 候选：只组合卡片按钮里已配置的应用。不能用的照样列出，写明原因（如未填启动命令、Rider 解决方案未生成，与卡片按钮同一套 `appIssue` 判断）；工程有任务在执行时也置灰。
- 排序：匹配程度 → 可用的在前 → 这一组合上次使用时间 → 工程上次使用时间 → 置顶 → 名称 → 按钮顺序。只输入分支时列出它能打开的应用，上次用的排第一；输入为空时显示最近用过的组合，直接回车就是重复上一次。使用记录存在本机 `localStorage` 的 `filauncher.palette.history`，主窗口打开应用或目录也会记一笔。
- 执行：调用与卡片按钮相同的 `open` / `directory`，提交成功就收起，结果走任务结束的系统通知；当场被拒绝（例如工程有写操作在跑）时留在面板上显示原因。若所选工具配置了 `paramDefs`，按 `Enter` 后进入 Step 2 纯键盘参数确认流：预填上次使用值与 MRU 候选列表，`↑`/`↓` 选候选或直接打字过滤/手填，`Enter` 确认当前参数并直接跳到下一个字段（最后一个字段确认后直接提交执行），`Tab`/`Shift+Tab` 自由切字段，`Ctrl+R` 刷新动态候选，`Ctrl+Enter` 随时提交，`Esc` 退回 Step 1 并保留原搜索词。
- 输入区不是可编辑元素，浏览器不会给它启用输入法，中文输入法处在中文模式时敲 `s2` 也不会进拼音候选；只接收字母、数字、空格和 `_-.`。↑↓ / Tab 选择，Backspace 删字，Ctrl+Backspace 删词。

快捷键设置在“设置 → 快速启动”：点一下再按组合键，必须带 Ctrl、Alt 或 Win，保存为 `Ctrl+Alt+Shift+Win+键` 的规范写法（键名同浏览器 `KeyboardEvent.code`，如 `Space`、`K`、`F12`、`Backquote`）。保存时先注册新键、成功后才注销旧键；新键被占用就拒绝保存并保留旧键。快捷键没改时保存不会因为它失败。启动时注册失败不影响启动，原因可在设置页和 `GET /api/palette` 看到。默认的 `Alt+Shift+Space` 在开发机实测没有其他程序注册，Rider 默认键位和 VS Code 键位也没用它；`Ctrl+Space`、`Ctrl+Shift+Space`、`Ctrl+Alt+Space` 是 Rider 的补全（前者也是输入法切换），`Alt+Space` 是窗口系统菜单，PowerToys Run 和 Flow Launcher 默认也用它。

面板窗口 `palette` 在启动时创建并隐藏，加载独立页面 `palette.html`（单独打包，不带主界面代码）；快捷键只在原生侧注册（`tauri-plugin-global-shortcut`），注册与注销都回到主线程执行，调用方不持有工程状态锁。

## 工程保护

池引擎必须提供 `hold` / `unhold`。Launcher 校验入口旁的工具 manifest；设置里手填了不支持的入口时，在 acquire、打开或工具修改前拒绝操作。

同一个池只应由 Launcher 操作。需要手动调用引擎（例如回收 `gc`）时，使用安装目录里同一份 `pool-engine/dist/pack.mjs`；svn 工作副本准备是独立入口 `pool-engine/dist/svn-workcopy.mjs`（不属于池 manifest）。

槽位以工程池状态为准。所有工程池卡片统一为 `origin: "pool"`，共享主副本按池根 + 分支识别，稳定入口 `<poolRoot>/work/<linkName 或 branch>` 在挂槽时建好；同分支多开或固定独占卡由独立 `copyId` 与可选 `linkName` 识别，使用各自的物理槽路径与独立入口。操作前核对槽位就绪、无进行中的池内操作、实际 SVN URL 一致，以及对应的入口/持久保护有效。

`hold` 在池状态锁内原子核对物理路径并记录显式持有者。保护不依赖 TTL、窗口或 Launcher 进程寿命。切换、缩容、工程更新、vacuum 及普通 release 都遵守保护。多个持有者互不清除。

“提前挂槽”（`prepare`）只按池默认时长取得 tag 为 `FiLauncher` 的租约，不加保护。打开应用时加会话保护 `filauncher:<卡片>`，未挂槽就先在同一任务里分配。生成失败、启动结果不明、任务取消均保留已经建立的开工保护，交给占用跟踪处理。手动收工需要先关闭工程应用并明确确认，只解除 Launcher 自己的保护和 `FiLauncher` 租约；跟踪的会话进程仍在时拒绝释放。没查到 PID 不是关闭证明，因为 IDE 可能复用既有进程。

## 实时占用观测与自动收工

Launcher 按工具配置实时观测当前打开工程的应用，不再依赖固定的启动链路：点击启动只登记 60 秒启动保护窗，观测命中后立即消费清除，之后关闭应用或关掉窗口就灭灯；桌面手动打开的应用也会被观测到并自动亮灯、保护槽位，关闭后自动灭灯。

观测规则：Rider 等 JetBrains IDE 优先匹配可见主窗口标题中的工程路径（关掉工程只剩 Welcome 窗口不算），匹配不到时用 `%APPDATA%\JetBrains\<产品前缀>*\options` 下最近打开的方案/工程记录里 `opened="true"` 的条目按激活时间兜底；Unity 等 GUI 工具按可执行名和命令行里的工程路径边界匹配，预热 `-batchmode` 进程与 `Unity Hub.exe` 始终排除；配置了 `trackWindow` 窗口标题模板的工具按模板匹配。应用设置里的「占用与观测」(track / trackMode / trackExcludeArgs) 控制参与观测的程序与排除参数，`none` 表示不观测。手动结束进程后立即重新观测。

Launcher 自己建立保护的工程在既无任务也无观测占用时开始累计空闲；连续空闲超过宽限期（“设置 → 占用与收工”，默认 30 分钟，范围 1–1440）自动收工：只解除 Launcher 自己的保护和 `FiLauncher` 租约，外部租约与其他持有者的保护不动。收工前 Python 端会再核一次占用，发现仍在就放弃本轮，宽限期后重试。定时自动派发也会跳过当前被观测为活跃占用的工程，手动触发不受此限制。

占用记录保存在数据目录的 `sessions.json`。Launcher 没运行时不收工；再次启动后先重新观测进程与窗口，之前已空闲超过宽限期的随即收工。池里遗留、没有记录的 `filauncher:` 保护（崩溃、旧版本、超时被杀的工具留下的）会被接管并从头计时，之后按同样规则收工。卡片上的「关联进程」可单独查看并结束占用目标工程的外部进程。

## 工程池维护

“设置 → 工程池维护”默认开启，每天按本机时间 `03:00` 依次维护各池。Launcher 在托盘时照常运行；关闭或睡眠期间错过的计划，启动或唤醒后只补跑最近一次。也可以在此手动维护单个池并查看上次结果。未成功的分支可以手动重试，调度不会在同一次计划中反复重试。

维护补齐 `projects` 中缺失的分支，更新空闲主副本，且仅回收超出 `maxSlots` 的空余槽；未配置白名单时，不自动回收有未纳管文件（包括 SVN 忽略项）、新增文件或外部工作副本的槽。没有可用的空余槽时报告未补齐，不切走其他常驻分支。维护跳过有保护、租约、在用进程或无法确认占用的槽，不主动关闭应用。维护和同池的 Launcher 操作互斥，不同池的普通工程操作不受影响。

常驻主副本作为干净基线。未配置白名单清理时，可处理的版本化本地改动先存档到 `patches/` 再还原，未纳管文件保留。独立的整池命令为 `maintain`。配置自定义旧池引擎入口时，须更新自定义入口或换回内置引擎，才能使用新版清理配置和修复流程。

维护并进「设置 → 工程池」：维护计划（启用与时间）在分区顶部，每个池卡片里配自己的维护步骤序列表，可上下移动、增删。某步失败会继续跑后续步骤，最后汇总失败。新增工程池默认没有步骤。

「应用启动」分区已改名「工具」，工具提供的是通用能力：配置启动命令、参数（都支持变量），处理目标始终落到单个工程/槽位工作副本，不再区分整池或按槽 `scope`。定时任务步骤序列表元素为工具 ID 或 `{id, params}`，每步可单独写参数；选项随已配置工具自动生成，脚本由项目提供，工具 ID 未配置时保存设置会被拒绝。池根、池 ID、预设分支（`pool.toml` 的 `projects`，空格分隔）、槽位 ID、分支、版本号、Node 路径与池引擎入口，以及池级 `{pool.xxx}` / 槽级 `{slot.xxx}`（含 `{slot.bind_svn_branch}`）变量，都以变量传入，工具命令与参数共用同一套解析与替换；不再有池类型与「适用工程」勾选。

定时任务绑定项目集时，所有步骤均对项目集命中的每个就绪工程逐一执行（池化工程加槽位保护并注入池/槽变量，本地/Git 工程直接在目录执行）；不绑定项目集时直接独立执行一次。两者都复用工具的 `launch_plan`（命令解析、变量替换、入口判定）但同步等待进程退出，确认稳定结束。工具目录变量 `{toolDir}` 由任务启动时扫描工具源缓存后按当前工具 id 注入（清单随 `settings.toolSourceTools` 下发），每个工具各自拿到自己的目录，不读全局 `settings.toolDir`。

## 池配置

池的唯一事实源是池根 `pool.toml`；规格见 [docs/pool-v2.md](../docs/pool-v2.md)。设置页不再编辑「检出/备份/原地保留参数」：池 `pool.toml` 的 `[sparse]`/`[backup]` 段已断代，新增顶层 `tags` 数组对池做设计区分（引擎不作决策）；具体工作副本结构由工作副本准备工具（`prepareTool`）决定。相邻的「存储目录与槽位」列出 `[storage].roots` 每个目录的剩余空间与下限，并可增删空槽、编辑槽级变量（如 `bind_svn_branch`），真源是 `state.json` 与 `pool.toml`。

工作副本准备工具从工作副本自身 `svn info` 反推 SVN 根，按项目约定拼目标分支 URL，切换时收敛本地改动、冲突以切换目标为准，再应用精简或完整 sparse 规格；池引擎不再据 `pool.toml` 做这些结构决策。

`pool.toml` 的 `[variables]` 段是池级自定义变量（键 `[a-z][a-z0-9_]*`、单行字符串值），`state.json` 每个槽也有 `variables`。维护步骤序列元素为工具 ID 或 `{id, params}`，每步参数合并到工具参数后统一渲染，命令与参数都能引用 `{pool.xxx}` / `{slot.xxx}`（分支对齐用 `{slot.bind_svn_branch}`，无该变量时取当前挂的分支）。精简/全量等差异由池级变量与工具参数表达，不再绑定池类型；上一轮的「槽位维护目标」设置、`converge-slots` 内建步骤与卡片增量辅助同步已删除，卡片可任意手建。

不再有旧式清理配置、跨度估算、`farSpan`、远切换确认、全量检出单独确认、`protectedRevision` 与按规则修复。失败集合只有五类：槽位不够、被占用、目标不存在或仓库不可达、检出失败、备份失败。

## 临时借调与固定独占多开

主界面只有一个「添加工程卡」入口。选择「工程池分支」绑定方式时，可输入或搜索池内、远端冷门分支；同池同分支多开、指定历史版本或希望独占一个槽位时，勾选「固定独占槽位（`pinnedSlot`）」：卡片自动分配独立 `copyId` 与稳定入口 `work/<linkName>`（硬限制 ASCII 字母、数字、`_`、`-`、`.`，与显示名称解耦），由池引擎持久锁 `filauncher-pin:<卡片ID>` 保护，不自动收工、不参与定时任务。创建时可选「立即分配槽位」先查看放置计划再创建，失败后卡片保留为 `copyPending`，点「重试分配」会复用原卡片补齐 `copyId` 而不是新建。

要并行排查三个 S2 问题，同时保留干净主副本时，创建三张不同显示名的固定独占卡即可。每张卡使用不同物理槽位，不共享调试改动、日志或生成产物。固定独占卡不再使用「结束任务」销毁，而是与普通卡片一样在卡片上「移除」（解除锁后工作副本原地保留），或切回「弹性共享」参与池调度。

创建/重试可填可选「SVN 版本号」：填了就按 `<分支>@<版本>` 估算切换距离，并检出/切换到该版本（池引擎 `plan`、`claim` 的 `--revision`）；留空才按 HEAD。版本号只接受正整数，版本不存在或仓库不可达时估算会明确失败。放置计划会显示目标版本，例如 `trunk@867082`。

放置计划只读回显目标、推荐槽位与全部候选槽位，并带可读推荐理由（分支系列/日期差 → 修订号距离 → 最久未用），可在候选里改选槽位后按批准槽位创建；执行时重新验证槽位可用性。新建受 `maxSlots` 与 `minFreeGiB` 限制；槽位不够时明确报告，而不是跨池借。快速启动打开未挂槽的多开卡时同样按该卡的 `copyId` 做放置计划，不会误占同分支主槽。

## 本机 HTTP

Launcher 主进程

Rust 原生侧监听 `127.0.0.1` 的动态端口，和前端预览端口不是同一个服务。当前用户数据目录 `%LOCALAPPDATA%/FiLauncher/discovery.json` 包含发现信息，目录 ACL 授权当前用户及 SYSTEM。凭据每次启动轮换，不打印、不在 UI 暴露。客户端禁用代理和重定向。

每个 HTTP 请求需要 Bearer 凭据；Host 必须匹配回环地址，不接受其他 Origin，不提供 CORS，不接受超过 1 MiB 的请求体。HTTP 与 GUI 原生命令共享 `domain::dispatch`。

| 方法 | 路径 | 功能 |
|---|---|---|
| GET | `/api/health` | 服务身份与版本 |
| POST | `/api/show` | 显示已有主窗口 |
| GET / PUT | `/api/settings` | 查询 / 保存设置；设置含 `sets` 项目集；保存后立即同步池化卡，返回 `{ok, problems}`；改了快速启动快捷键且注册失败时拒绝保存 |
| DELETE | `/api/settings/apps/{appId}` | 删除工具：同时清理设置里的应用条目、其他工具链步骤、参数历史、项目集挂接和所有工程卡片上的按钮（若正被定时任务使用则先提示更换） |
| GET | `/api/palette` | 快速启动：设置里的 `enabled`、`hotkey`，实际生效的 `active` 与注册失败原因 `error` |
| GET / POST | `/api/projects` | 列表（每张卡带 `occupancy` 占用视图、所属项目集 `setIds`、最终按钮 `effectiveButtons`，未跟踪为 null）/ 添加本地工程 `{root, kind?, name?}`，`kind` 省略时自动判断 |
| POST | `/api/projects/resolve` | 按意图（`id`、`linkName`、`branch`、`workcopyType`、`tags`、`poolId`、`name`、`origin`、`idleOnly`、`requireClean`、`mode`、`allowUnmounted`、`autoPrepare`、`hold`、`holder`、`ttl`、`ownerPid`、`label`、`all`）解析最优匹配工程，返回 `{ok, project, workspace, hold, candidates}`（`workspace.tools` 精简为 L1 摘要，附带 `activeAgentHolds` 与 `readiness`） |
| GET | `/api/projects/{id}/tools` | 查询目标工程可用的已配置工具清单（默认仅返回 `exposeToAgent: true` 的工具；传 `?all=true` 可含未开放工具） |
| GET | `/api/agent/catalog` | L1 渐进式能力目录（支持 `?projectId=&q=&kind=engine\|tool`），返回引擎原语与已开放工具的单行摘要 |
| GET | `/api/agent/describe/{id}` | L2 详细能力说明（支持 `?projectId=`），返回完整参数 Schema（`paramDefs`）、HTTP 请求体、CLI 示例与错误码 |
| POST | `/api/projects/{id}/hold` | `{holder, ttl?, mode?, ownerPid?, label?}`；为池化槽位添加 TTL 租约（默认 `30m`，范围 `1m..8h`）及可选 PID 绑定的 Agent 保护（`filauncher-agent:<holder>`）；`mode` 支持 `exclusive`（默认）或 `attach`（协作附着，不与 GUI 会话互斥） |
| POST | `/api/projects/{id}/unhold` | `{holder? \| holdId?}`；解除指定 Agent 保护（`holdId` 须以 `filauncher-agent:` 开头，与 GUI 会话锁和固定独占锁完全隔离） |
| POST | `/api/sync` | 按池定义（`pool.toml` 的 `projects`）双向同步池化卡，返回 `{ok, problems}`；`/api/import` 为兼容别名 |
| DELETE | `/api/projects/{id}` | 移除本地工程卡（不动目录）；池化卡和有活跃任务的卡拒绝 |
| PATCH | `/api/projects/{id}` | 更新 name/tags/buttons/pinned；本地工程还可改 `kind` |
| POST | `/api/projects/{id}/inspect` | 刷新工程目录、分支、VCS 地址与槽位/占用状态；未挂槽返回 `state: "unmounted"` |
| POST | `/api/projects/{id}/prepare` | 提前挂槽：按池默认时长取得 `FiLauncher` 租约，不加保护；阻塞时按已配置的清理规则修复，修复失败不续租 |
| POST | `/api/projects/{id}/open` | 启动已配置 `{appId, paramValues?}`（须挂接到该工程且非辅助工具，否则拒绝）；未挂槽时自动分配，加会话保护并登记启动保护窗，同时写入 MRU 参数历史 |
| POST | `/api/projects/{id}/preview` | 只返回已配置启动计划，`{appId, paramValues?}` 同样须挂接到该工程 |
| POST | `/api/apps/{id}/run` | 脱离工程卡片独立运行任意非辅助工具（支持 `{projectId?, projectRoot?, paramValues?}`），不受项目集挂接硬约束 |
| POST | `/api/apps/{id}/preview` | 预览独立运行的工具启动计划 |
| GET / POST | `/api/param-history` | 读取或写入工具参数 MRU 使用历史（持久化在 `param-history.json`） |
| POST | `/api/param-options` | `{providerId, projectId?, projectRoot?, providerParams?, force?}`；同步短时调用辅助工具获取动态参数候选（带 30 秒 TTL 缓存与超时保护，不进任务队列） |
| POST | `/api/projects/{id}/directory` | 打开工程目录；主副本未挂槽时自动分配，任务副本只用物理路径 |
| POST | `/api/projects/{id}/update` | 从 SVN 更新指定副本；有租约、其他保护或占用时跳过；任务更新保留其任务保护 |
| POST | `/api/projects/{id}/release` | `{confirmedClosed: true, holdIds?}`；检查占用后只解除 Launcher 自己的保护和租约 |
| POST | `/api/copies/candidates` | `{poolId}`；返回后台查询回执，结果为 `result.result.choices` |
| POST | `/api/copies/plan` | `{poolId, branch, name?, purpose?, planCopy?, revision?}`；只读回显目标与候选，`purpose: "copy"` 或带 `planCopy` 时预览独立副本实例，`purpose: "open"` 预览主副本；结果为 `result.result.placement` |
| POST | `/api/copies` | `{poolId, branch, name, revision?, approvedSlot?, approvedPath?, retryCardId?, pinnedSlot?}`；创建或复用独立副本卡片，带 `retryCardId` 时复用 `copyPending` 卡补齐 `copyId`；返回 `{projectId, taskId, state, reused?}` |
| POST | `/api/projects/{id}/finish` | `{confirmedClosed: true}`；检查占用，解除任务保护并移除卡片，不切换或删除副本 |
| GET | `/api/schedules` | 定时任务状态列表：各任务的待补跑状态、下次计划时间、进行中的任务 ID 与上次执行摘要 |
| POST | `/api/schedules/{id}/run` | 手动立即执行指定定时任务；不受自动执行开关限制 |
| GET / POST | `/api/pools/{poolId}/slots-admin` | 读取池实况/存储剩余空间，增删空槽、编辑槽级变量 |
| GET | `/api/occupancy` | 实时占用观测记录：保护 id、路径、观测到的会话、原始状态与当前视图 |
| GET | `/api/tasks` | 最近 100 个任务 |
| GET | `/api/tasks/{id}` | 快照、日志与终态结果 |
| POST | `/api/tasks/{id}/cancel` | 取消准备、创建任务副本、托管命令工具、检查或整池维护任务 |
| GET | `/api/logs` | 工具日志运行列表（支持 `toolId`/`state`/`pinned`/`q`/`limit` 筛选与存储统计） |
| GET | `/api/logs/{id}` | 查询单次运行的日志元信息与关联产物 |
| GET | `/api/logs/{id}/content` | 按字节偏移分段读取日志（支持 `tailBytes`、`offset`、`limit`） |
| POST | `/api/logs/{id}/pin` | 切换标星状态 `{pinned: boolean}`（标星日志豁免自动清理） |
| DELETE | `/api/logs/{id}` | 删除单条非运行中且未标星的日志记录与对应 `.log` 文件 |
| POST | `/api/logs/{id}/open` | 在系统默认应用或资源管理器中打开日志文件、所在目录或关联产物 |
| POST | `/api/logs/open-dir` | 在资源管理器中打开集中日志根目录 |
| POST | `/api/logs/cleanup` | 立即按配置的保留天数与总容量上限执行一次日志清理 |

操作返回 `{taskId, state: "queued"}`，需要查询终态。状态为 queued/working/succeeded/failed/canceled/interrupted。本地工程调用 prepare、update、release 直接拒绝；它的 open 不加保护，观测记录只用于显示，空闲即清除，不进入自动收工。服务重启将遗留非终态持久化为 interrupted；遗留的 Launcher 保护由实时占用观测接管，空闲超过宽限期后自动收工。仅清理不再保留的任务 UUID 请求目录，不删不属于此策略的目录。

独立副本卡片在工程列表里仍是 `origin: "pool"`，另带 `copyId`、`linkName`、`pinnedSlot`、`copyPending`、`source`、`createdAt`；历史 `origin: "copy"` 卡片启动时自动无损迁移为该形态。同池同分支同名的创建复用在途回执，已就绪时 `taskId` 为 `null`；「立即分配槽位」失败的 `copyPending` 卡可用「重试分配」（带 `retryCardId`）或 `prepare` 挂槽补齐，成功后 `copyPending` 清除。需要重试时用 `retry.route`、`retry.body`，其中已绑定原放置计划的槽位与路径；槽位不再可用时明确失败。

同工程的重复只读 inspect 复用活跃任务回执；启动、生成、更新和收工仍互斥，不自动排队写任务，写冲突立即报错。最多同时 8 个本机操作，不造全局调度器。

取消向 Python stdin 写已有 cancel 帧，12 秒宽限后只结束该工具的进程树；启动和收工不可中途取消。GUI 轮询任务和工程快照，事件不承担唯一可靠性。

## 外部调用

本机其他程序直接调用上面的 HTTP：从 `discovery.json` 读取端口和凭据，提交操作后轮询 `/api/tasks/{id}` 取终态。Launcher 没运行时不会被自动拉起。外部调用不接受任意程序或命令字符串，仅引用已配置的工程、应用 ID 与有限工具。

### 外部 Agent 接入（`launcher-ctl` CLI）

跨项目自动化 Agent 推荐通过纯标准库瘦客户端 `launcher-ctl` 访问 FiLauncher，无需硬编码槽位路径或第三方依赖（可直接用内置 Python 运行）：

- 入口：`python -m fitoolset.launcher_ctl <subcmd> ...` 或 `python toolset.py launcher-ctl <subcmd> ...`（无需 `--project-root`）。
- 服务发现：依次读取 `--data-dir`、`FILAUNCHER_DATA_DIR`、`%LOCALAPPDATA%\FiLauncher\discovery.json`（`--flavor dev` 时为 `%LOCALAPPDATA%\FiLauncher Dev Data\discovery.json`）；禁用代理与重定向，强制发送回环 `Host` 与 `Bearer` 凭据。
- 结构化输出：所有子命令均支持 `--json`，成功与错误均向 `stdout` 输出 JSON（失败格式 `{"ok": false, "error": "...", "errorCode": "..."}`）。
- **`workPath` 与 `physicalPath` 规则**：Unity、NativeCore、CMake、构建等原生进程**必须使用 `physicalPath`（即 `recommendedProcessPath`）**，规避原生引擎 `GetFinalPathNameByHandleW` 经目录链接（junction）路径比对失败导致的异常；测试报告、日志摘要等面向人类的引用可使用稳定入口 `workPath`。

- **工具外露白名单（`exposeToAgent` / `agentDesc`）**：默认关闭；只有「设置 → 工具」勾选「允许外部 / Agent 调用」（且非 `internal`、非 `provider`）的工具才会出现在 `catalog` / `resolve.workspace.tools` / 默认 `tools` 列表中，并允许携带 `caller: "agent"` 的外部请求调用（否则返回 `TOOL_NOT_EXPOSED`）。GUI 操作不受影响。
- **渐进式发现（L1 → L2）**：先调用 `catalog` 粗略检索引擎原语与已开放工具，再对目标 ID 调用 `describe` 获取完整参数 Schema 与调用示例。
- **无状态调用与有状态工作副本**：跨轮次 Agent 的短命 shell PID 退出极快，因此 `hold` / `resolve --hold` 默认仅使用 TTL 租约（`--ttl 30m`，范围 `1m..8h`），不默认绑定 `ppid`；需要与单条子进程同生共死时使用 `exec`（自动 `hold(ownerPid+ttl)`、注入 `FI_*` 环境变量并在 `finally` 中 `unhold`）。主界面卡片会展示当前活跃的 Agent 占用并支持一键「收回」。

确定性退出码：

| 退出码 | 常量 | 对应 `errorCode` / 含义 |
|---|---|---|
| `0` | `EXIT_OK` | 成功 |
| `2` | `EXIT_INVALID_PARAMS` | `INVALID_PARAMS`（参数缺失或格式不合法） |
| `10` | `EXIT_NOT_RUNNING` | `LAUNCHER_NOT_RUNNING`（`discovery.json` 缺失/无效或服务不可达） |
| `11` | `EXIT_AUTH_FAILED` | `AUTH_FAILED`（HTTP 403，Bearer 凭据或 Host 校验失败） |
| `20` | `EXIT_NO_MATCHING` | `NO_MATCHING_WORKSPACE` / `PROJECT_NOT_FOUND` / `TOOL_NOT_FOUND` |
| `21` | `EXIT_BUSY` | `WORKSPACE_BUSY` / `INSPECTION_BUSY`（目标被占用或正在执行任务） |
| `22` | `EXIT_UNMOUNTED` | `WORKSPACE_UNMOUNTED`（未挂槽且未传 `--prepare` / `--allow-unmounted`） |
| `23` | `EXIT_DIRTY` | `WORKSPACE_DIRTY`（传了 `--require-clean` 但工作副本存在本地改动） |
| `30` | `EXIT_TOOL_FAILED` | `TOOL_FAILED`（等待的工具/核验任务失败、取消或中断） |
| `31` | `EXIT_WAIT_TIMEOUT` | `WAIT_TIMEOUT`（`--wait` / `inspect` 轮询超时） |
| `40` | `EXIT_REQUEST_REJECTED` | `TOOL_NOT_EXPOSED` / `TOOL_NOT_ALLOWED` / `HOLD_FAILED` / `REQUEST_REJECTED` 及其他 4xx/5xx |

常用示例：

```powershell
# 1. 健康检查
python toolset.py launcher-ctl health --json

# 2. L1 渐进式检索能力目录 → L2 获取参数 Schema 与示例
python toolset.py launcher-ctl catalog --link trunk-verify --q cmake --json
python toolset.py launcher-ctl describe cmake-build --link trunk-verify

# 3. 按意图解析空闲且干净的工作副本并加 TTL 保护（跨多轮调用不依赖短命 shell PID）
python toolset.py launcher-ctl resolve --branch trunk --type full --idle-only --require-clean --hold --holder agent-ci-run1 --ttl 30m --label "Agent 回归测试" --json

# 4. 协作附着模式（不阻塞人工 GUI 会话）与自身锁识别
python toolset.py launcher-ctl resolve --link trunk-verify --idle-only --mode attach --holder agent-ci-run1 --json

# 5. 作用域执行命令：自动 resolve -> hold(PID+TTL) -> 注入 FI_* 环境变量 -> finally unhold
python toolset.py launcher-ctl exec --link trunk-verify --mode attach --ttl 15m -- pytest tests/smoke.py

# 6. 仅获取物理真实路径供 Unity / NativeCore / CMake 进程使用
$phys = python -m fitoolset.launcher_ctl resolve --link trunk-verify --print-physical-path

# 7. 查询工程可用工具并执行（带参数 + 同步等待 + 返回日志尾部；--all 可含未开放工具）
python toolset.py launcher-ctl tools --link trunk-verify --json
python toolset.py launcher-ctl run --link trunk-verify --tool cmake-build --param config=Debug --param target=AppCore_Editor --wait --json

# 8. 预览启动计划（不实际执行）
python toolset.py launcher-ctl run --link trunk-verify --tool cmake-build --param config=Debug --preview --json

# 9. 验证结束后释放 Agent 保护
python toolset.py launcher-ctl unhold --link trunk-verify --holder agent-ci-run1 --json
```

## 应用验收边界

Rider 优先：通用启动打开 AppCore.slnx/sln，检查旧 CMake 源路径与生成目录中的旧绝对路径。但真实 Rider 的 junction 解析、最近项目名称和重复 .idea 身份还需受控实机验收，启动返回不代表加载完成。

各自定义工具不再有独立的“验证后启用”勾选：它们能否在某个工程上打开，由该工程所属项目集挂接的工具决定，未挂接时不出现在卡片按钮中。Cursor 可配置启动命令与目录/工作区参数，专属 workspace 文件生成后续再做。工具不再按精简/全量类型过滤，适用性由项目集挂接与工具参数控制；自动匹配编辑器版本属于后续特殊适配。

## 验证

在 FiLauncher 根执行共享测试，在 launcher 目录执行前端测试：

```powershell
$env:PYTHONUTF8='1'
$env:PYTHONIOENCODING='utf-8'
python -m unittest discover -s tests -v
npm --prefix pool-engine run check
npm --prefix launcher test
cargo test --manifest-path launcher/src-tauri/Cargo.toml --lib
python launcher/tests/smoke-native.py
```

原生 smoke 默认使用 `npm run desktop:build` 生成的 release EXE。单实例按 Tauri 应用标识隔离；正式版正在运行时，用 `--exe` 指向不同标识的测试构建，不必关闭正式版。池入口默认用本仓库内置的 `pool-engine/dist/pack.mjs`（设置留空，走 Launcher 的内置解析），可用 `--pool-entry` 指定。烟测使用临时 SVN 仓、临时池和程序替身，验证本机接口、单实例、占用与收工、槽位更新、取消与重启，以及手动整池维护的存档、还原和卡片状态。`--skip-auto-release` 可跳过约 2 分钟的自动收工检查；`--verify-schedule` 额外检查启动后依次补跑两个池、补齐缺失分支及重启不重复安排同一计划。`--verify-copies` 额外检查同分支三个物理副本、接口去重、候选与放置计划、绑定槽位重试、结束保护、清单外借调和重启恢复。测试结束后只关闭测试实例、清理临时池，不改真实工作副本。
