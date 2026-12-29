# 工程池规格 v2（0.2.0）

本文是工程池的唯一规格。实现、接口、测试基线都以本文为准；不设运行期兼容分支，不提供迁移脚本。旧规格 `pool-resident-and-borrow-design.md` 已归档删除。

## 三条原则

1. **配置即事实**：`<池根>/pool.toml` 是池的唯一配置源。`projects`、`tags`、`[storage]`、`[variables]`、可选 `maxSlots`、`svnRoot`、`branches`/`aliases`、`defaultTtl`、`patchRetentionDays` 全部在其中。改配置后首次收敛只由新配置决定；旧格式文件被拒绝，而不是兼容。池不再描述工作副本内部结构：`[sparse]`/`[backup]` 已断代，结构由工作副本准备工具（`prepareTool`）决定（含可选外部子仓库的 git 对齐）；顶层 `tags` 是自定义标签，仅作池的设计区分，引擎不作任何决策。`[variables]` 与槽位 `variables` 是池级/槽级自定义变量，供维护工具的命令与参数以 `{pool.xxx}` / `{slot.xxx}` 引用（分支不再特化绑定，`slot.bind_svn_branch` 即预设 SVN 分支）；变量不参与池引擎收敛决策。
2. **目标分支唯一权威**：工作副本是槽位管理的产物。切换时本地改动一律以切换目标为准收敛，冲突不以保留现场为理由；具体结构由工程准备工具决定。URL 与登记不符、SVN 冲突、未声明独立仓库、`incomplete` 节点都不构成保留现场的理由。
3. **槽位不够明确失败**：放置只按「空闲槽 → 落点准入」排序，不切走常驻分支、不弹确认、不静默改选其他槽。槽位不够时直接报告。

## 五类失败

只允许这五类明确失败，各有确定文案：槽位不够、被占用、目标不存在或仓库不可达、检出失败、备份失败。失败只写报告，不写阻塞态、不标 `blockedReason`。原地保留目录撞名与落点空间不足也按明确失败处理。

## 状态

`state.json` 只记录当前事实与进行中操作：`id`、`path`、`branch`、`url`、`revision`、`phase`、`op`、`copy`、`holds`、`lease`、`lastUsed`，以及可选的槽级 `variables`（字符串键值）。不记录推测性字段。槽级变量经 `status --brief` 的 `slots[].variables` 透出，池级变量经 `pool.variables` 透出。`holds` 的每项带属主 `pid`（`hold --owner-pid`）：`reconcile`/`gc` 用 `pidAlive` 清掉属主已死或无 pid 的旧保护；`unhold` 只是快路径，不再是正确性依赖。任务副本保护（`filauncher-task:` 前缀）由 finish/unhold 显式解除，不按进程存活判定。

## 并发与进程归属

并发只由两条规则约束：任务就是一棵进程树，任务终止（取消/超时/Launcher 重启）必须终止整棵树；互斥只看工具声明的 `mutex` 标签，同标签且同资源键不并行，其余放行。运行时的兼容与破坏交给 SVN/Unity 自己判断，池引擎不做预测。池 `hold` 的属主是 Launcher 托管的工具进程，`SlotOp` 亦带 `pid`，二者按同一 `pidAlive` 口径回收；不再有按工作副本路径的 OS 文件锁。定时任务由独立的通用定时执行器（`scheduler.rs` + `schedule-run`）驱动，按用户编排的工具序列与参数顺序执行，聚合所选工具的 `mutex` 标签，走同一条进程归属与互斥路径，不设内建维护动作。

## 占槽登记流程

读 `pool.toml` → 按空闲槽与落点准入选槽 → `claim` 登记（写 `state.json` 的 op/branch/url/lease，op 属主为编排进程 pid）→ Launcher 编排调工作副本准备工具（`prepareTool`，未配置时回退内置通用 `svn-workcopy.mjs`）跑 svn（首次 checkout / 收敛本地改动 / switch 或 update 到目标分支或可选 `revision` / 应用 sparse）并按需对齐外部子仓库 → `complete` 收养（清 op、就绪、回填 revision、建分支入口）→ `check_slot` 校验后打开。工具失败调 `abandon` 回滚登记。池引擎全程不跑 svn、不据配置备份/还原/稀疏检出：只做槽位管理。

## 配置格式

```toml
# 可选：省略或设为 0 表示不限制槽位数量，仅按 [storage].roots 空间与待检出/未落盘空槽预留准入；设为 1–99 可启用软上限
# maxSlots = 6
svnRoot = "http://svn.example.com/DemoProject/Client"
defaultTtl = "1d"
projects = ["trunk", "Release_S2_20261106"]
patchRetentionDays = 30

[branches]
pattern = "branches/{name}"
listFrom = ["branches"]
recentDays = 30

[aliases]
"trunk" = "trunk"

tags = ["lite", "demo"]

[storage]
roots = [{ path = "E:/pool-slots", minFreeGiB = 150 }]
minFreeGiB = 150

[variables]
checkout_profile = "full"

[autoExpand]
maxPerBranch = 8                 # 可选：单分支硬上限（1..99），调用方 --max-branch-slots 不能突破
defaultKeep = 1                  # 可选：定时缩容默认每分支保留数量（0..99，缺省 1）
keepByBranch = { trunk = 4 }     # 可选：按分支覆写默认保留数量
minBaseFreeGiB = 100             # 可选：创建 VHDX 子盘前母盘所在盘最小剩余 GiB（0 关闭，缺省 100）
```

- `[variables]` 是池级自定义变量表：键须为 `[a-z][a-z0-9_]*`，值为单行字符串（≤512 字符），缺省为空表。与每个槽的 `variables` 一起，供维护工具命令/参数以 `{pool.xxx}` / `{slot.xxx}` 引用；分支对齐用 `{slot.bind_svn_branch}`。精简/全量等差异由变量与工具参数表达，不绑定池类型。
- `tags` 是可选的顶层字符串数组（最多 32 项、每项 ≤64 字符），经 `status` 的 `pool.tags` 透出，供 Launcher/项目集对池做设计区分；池引擎不据其做任何决策。
- `[sparse]` / `[backup]` 已断代：出现即按未知字段拒绝。工作副本内部结构（稀疏检出、备份、原地保留、冲突与忽略处理）与外部子仓库对齐由工作副本准备工具（`prepareTool`）决定，不写进 `pool.toml`。
- `pool.toml` 不接受旧 `enabled`、旧 `exclude` 写法、默认保留目录、`fullCheckoutGiB` / `reserveGiB`、`placement.farSpan`、`svnRules`、`resident`、`hooks` 及任何未知字段。

## 变量作用域分层

变量作用域是**按当前可用实体逐层叠加的可见集合**，有哪个实例就叠哪一层：L0 运行时常驻，有工程实例叠 L1、有池实例叠 L2、有槽实例叠 L3；没有那个实例自然就没有那层变量，工具引用时表里有什么用什么。动作面不为变量分层：open、维护都调同一个注入器 `launch_variables()`，各自把上下文里已有的实体传进去。`render()` 是唯一的硬边界：变量表里没有的键、无可用值或禁用字符一律报错；`bound_variables()` 的 `use`/`literal`/`ignore` 映射在注入之后叠加 `vars` 绑定。

- **L0 全局运行时**：`python`、`node`、`toolsetRoot`、`poolEntry`、`toolDir`。前四者来自 `settings.runtime` 与依赖视图；`toolDir` 由 Rust 在任务启动时扫工具源缓存（`tool-source/` 一级子目录 + `tool.json`）得到清单注入 `settings.toolSourceTools`，`launch_variables` 按本次执行的工具 id 取该工具的 `path`，保证每个工具拿到自己的配置/资源目录，而不是一个全局固定值或空串。
- **L1 工程层**：`projectRoot`、`physicalPath`、`target`、`branch`。来自工程卡、`inspection` 与 `launch.allowLinks` 开关，由调用方传入；本地/Git 工程也有工程实例。
- **L2 池层**：池实例内置属性 `pool.RootPath`、`pool.Id`、`pool.PresetBranches`、`pool.NodePath`，以及 `pool.*`（`pool.toml [variables]` 的小写自定义键）。池化工程经工程卡的池根找到池配置、由池实况 `view` 提供预设分支与自定义变量；`pool.PresetBranches` 取 `view.projects`。内置属性用大驼峰，与自定义键的小写命名规则天然区分。
- **L3 槽层**：槽实例内置属性 `slot.Id`、`slot.Revision`，以及 `slot.*`（`state.json` 槽 `variables`，含 `slot.bind_svn_branch`）。池化工程打开或定时任务逐个就绪槽执行时存在；本地/Git 场景没有槽实例，就没有这层。

L2/L3 不是工程卡的下级属性，而是执行上下文里额外拿到的池/槽实例：一张池化工程卡可能对应多个槽或未挂槽，`slot.*` 在卡片上不固定存在，硬挂到工程上是错的；但上下文里确实有池/槽实例时，注入器就叠上去，工具取值不必关心自己是 open 还是维护。已删除内建 `poolKind` 变量与池 `kind`；精简/全量由 `pool.checkout_profile` 与工具参数表达。早期扁平变量（`poolRoot`/`poolId`/`presetBranches`/`nodePath`/`slotId`/`revision`）已断代为池/槽实例内置属性，不设运行期兼容分支。变量速查页按 L0-L3 分组展示，命名空间变量标注「运行时注入」，不臆造取值。

## 接口与能力

- 槽位管理用 `GET/POST /api/pools/{id}/slots-admin`（读池实况/存储剩余空间，增删空槽、编辑槽级变量）。只服务 `[sparse]`/`[backup]` 的 `GET/PUT /api/pools/{id}/config` 与设置页面板已随两段断代删除；`pool.toml` 的其它段由手工维护。维护计划与维护步骤序列仍是应用级设置，留在 `settings.json`。
- 定时任务步骤序列元素为工具 ID 字符串或 `{id, params, use, literal, ignore}`；`params` 会合并到工具自身的 `params` 后统一渲染。工具用 `vars: ["xxx1","xxx2"]` 声明「需要的变量」列，命令/参数里以 `{xxx1}` 占位；步骤里 `use` 把变量名映射到来源变量（`slot.abc1` / `pool.abcX` / 扁平变量，可筛选下拉且允许自由输入与手填字面量）、`literal` 给手填字面量（与 `use` 二选一）、`ignore` 列出勾选忽略的变量名（全部变量都允许忽略，忽略时连前导参数开关一起不产生，工具侧不再定义必填）。命令与参数均可引用 `{pool.xxx}` / `{slot.xxx}`（含 `{slot.bind_svn_branch}`）；未绑定且未忽略的占位沿用变量表同名键，缺值由渲染器明确报错。所有工具都落到单个工程/槽位级别（已断代删除 `scope=pool`/`scope=slot`）：绑定项目集时对命中的每个就绪工程逐一执行（池化工程加槽位保护并注入池/槽变量，本地/Git 工程直接在目录执行），不绑定项目集时直接独立执行一次。不设内建的 `converge-slots` 步骤；工作副本准备由独立工具 `prepareTool`（未配置时调用内置通用 `dist/svn-workcopy.mjs prepare`）作用于当前工程根完成，支持通过 `--sparse-file`、`--preserve`、`--backup-policy-file` 参数化，不再由 `[sparse]` / `[backup]` 或设置面板决定。工作副本的清理与瘦身由内置 `svn-tool`（`toolset.py svn-tool --action cleanup`）完成：直接对当前工程根（`{projectRoot}`）执行解锁与清理。
- 引擎工具集（纯槽位管理）：`candidates`、`occupied`、`status`、`plan`、`claim`、`complete`、`abandon`、`release`、`hold`、`unhold`、`gc`、`disk-free`、`slot-add`、`slot-remove`、`slot-edit`。`claim` 选槽并登记（写 op/branch/url/lease，支持 `--owner-pid`/`--tag`/`--ttl`/`--revision`/`--approved-slot`/`--approved-path`），不跑 svn、不建目录；`complete` 按 `--slot`/可选 `--revision` 收养登记（清 op、就绪、建分支入口与目录）；`abandon` 回滚登记。已删除跑 svn 的 `acquire`/`refresh`/`maintain`/`converge` 与 `prepare-workcopy`（池工具）、`capture-sparse`。`disk-free` 只读列出 `[storage].roots` 剩余空间；`slot-add` 按落点准入新增空槽（只写 `state.json`），`slot-remove` 删除空闲空槽（受保护/有效租约/任务副本/进行中操作/已挂分支一律拒绝，物理目录交给 `gc`），`slot-edit` 设置槽级 `variables`（`--vars` JSON 对象字符串）。独立工具 `dist/svn-workcopy.mjs` 复用 `prepare.ts`/`svn.ts`/`cleanup.ts`/`sparse.ts`/`git.ts` 能力库，不属于池 manifest，`prepare` 子命令按 `--type`/`--branch`/可选 `--revision`/`--svn-root` 完成首次 checkout 或收敛/switch/update/sparse，并支持通过可选 `--proto-url`（或 `--no-proto` 跳过）按项目约定对齐子仓库；`--svn-root` 由编排层从池根 `pool.toml` 读取（首次检出必填）。
- 池不再有精简/全量 `kind`，应用不再按工程类型 `kinds` 挂接；卡片 `kind` 只作显示与项目集规则维度。工具适用性由项目集挂接与工具参数控制。
- 保留真实能力：物理路径优先打开、占用跟踪与自动收工、任务副本、借调可选版本号、dev/stable 更新、项目集、Git 工程、CI 与发布链路；原地保留目录与稀疏检出等结构能力改由工程准备工具承担。
- 重试绑定原 placement 的槽位与版本；槽位不再可用时明确失败，不重新估算、不改选槽。

## 可选差分 VHDX 隐藏母盘后端（`[vhdx]`）

Windows 下可在 `pool.toml` 中声明可选 `[vhdx]` 段，将只读基准母盘下沉隐藏，槽位以轻量级差分 VHDX 子盘（默认 `1 MB` 块）挂载：

```toml
[vhdx]
storeRoot = "G:\\workspace\\MyPool-VHDX"
baseBlockSizeMB = 4      # 可选，1..256 的 2 的幂，默认 4
childBlockSizeMB = 1     # 可选，1..256 的 2 的幂，默认 1
# maintRoot = "G:\\workspace\\MyPool-VHDX\\.maint"  # 可选，默认 <storeRoot>/.maint
```

- `storeRoot` 下按分支目录名放置只读母盘 Store（含 `base.vhdx` 与 `manifest.json`），不生成工程卡，不对用户开放直接打开。
- 槽位 `state.json` 可选记录 `vhdx` 元信息（`base` / `child` / `vhdxPath` / `blockSizeMB`），经 `slot-bind-vhdx` 维护，剔除/恢复时完整保留；彻底删除时直接卸载并删除 `.vhdx`（秒级回收）。
- Launcher 启动时自动调用 `vhdx-reconcile-mounts` 重挂重启后掉线的活跃子盘；定时维护自动暂退干净空闲跟随子盘并切换母盘/增量层（`adaptive` 策略），结束或失败时强制封锁 `+R` 并恢复跟随子盘。
- 槽位管理面板提供隐藏母盘只读状态、「合并增量链」、以及子盘级「重置子盘」与「空间审计」（BAT + Sector Bitmap 写放大 + 物理块目录归因）。

## 断代边界

0.2.0 起不接受任何旧格式输入。删除旧式清理配置、`Lineage`/`sharedSpan`/`farSpan`、远切换确认、`protectedRevision`、`guardFullCreate`/`fullCreate` 单独确认，以及 `runPoolRules`/`archiveChanges`/`detachLocalArtifacts` 特例分支。状态重建，槽位物理目录保留。

后续通用化重构删除 Launcher 设置层的「槽位维护目标」(`slotTargets`)、内建 `converge-slots` 维护步骤、`converge_slots.py` 与 `slotTargetSync` 卡片增量辅助同步；卡片可任意手建、`sync_projects` 只做规范化，分支对齐改由工具通过 `{slot.bind_svn_branch}` 完成。
同一轮重构删除池 `kind`、应用 `kinds` 挂接与 `buttons_for_settings` 按类型过滤、内建 `poolKind` 变量；`normalize_settings` 载入旧设置时清掉这两个字段。新增 `[variables]` 段、槽 `variables`、维护步骤 `{id, params}`、`svn-fill-update` 专有工具与 `slots-admin` 槽位管理接口，均为 0.2.0 之后的通用化能力，不设运行期兼容分支。后续把工作副本准备收敛为独立可插拔工具（`prepareTool`）：删除设置页「检出/备份/原地保留参数」面板与 `vars`/`use` 绑定，具体稀疏规则与备份策略由工具自身承担，面板编辑 `[sparse]` / `[backup]` 的链路一并移除；随后 `pool.toml` 两段彻底断代、新增顶层 `tags`，池引擎不再据其做结构决策，只保留槽位管理；随后完成编排迁移：引擎退成纯槽位管理（`claim`/`complete`/`abandon`），svn 能力库留 Node 重定位为独立工具 `dist/svn-workcopy.mjs`，Launcher 用 `mount_branch` 串起占槽→工具跑 svn→收养，删引擎 `acquire`/`refresh`/`maintain`/`converge`/`prepare-workcopy`（池工具）。
