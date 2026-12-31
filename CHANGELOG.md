# FiLauncher Changelog

## 0.4.1

- 修复「设置 → 工具与命令 → 工具源与导入」列表行在 Flex 滚动容器中因 `overflow: hidden` 且未禁用收缩而被压扁、内容不可见的布局问题，并加固同类滚动列表项的防收缩样式。
- 更新渠道自由切换（`dev` / `stable`）与本地部署版本接入 Relkit 更新：`install-flavor` 嵌入 runtime bootstrap 与 `relkit-updater.exe`（`releaseCode=0`），支持手动选渠道检查、下载与安装更新且默认不在后台自动覆盖；兼容迁移历史 `local` 渠道并修复设置保存时覆盖更新渠道的问题。
- VHDX 隐藏母盘与差分派生并发加固：新增母盘目录跨进程文件锁（`_store_lock`）、同 `(poolRoot, branch)` 定时任务去重与串行维护锁（`VhdxMaintGuard`）、未引用增量层清理合并（`squash_unreferenced_daily_layers`），并将已认领席位与固定独占槽位纳入占用保护。
- `pool-engine` 子进程输出缓冲新增安全上限（`MAX_SAFE_BUFFER_CHARS`），防止超长输出触发 V8 `RangeError: Invalid string length`。

## 0.4.0

- 新增 VHDX 槽位元信息透出、`launcher-ctl vhdx`（`status` / `audit` / `reset` / `events`）全链路事件审计日志与自身锁豁免，支持 `resolve` 按需自动扩容 VHDX 子盘及 `[autoExpand]` 弹性缩容工具 `pool-shrink`。
- 新增 `resolve` 与 `launcher-ctl` 版本号（`revision`）透出、`--target-revision` 按最接近版本选槽、池槽 `unhold/reconcile` 同步刷新 SVN `revision`，以及 `launcher-ctl tool-source status/sync` 与工具源摘要自动同步（移除内置 `rider-config`）。
- 标准化 `resolve/hold` 的通用工作区生命周期自描述（`workspace.lifecycle` 与 `pool.toml [lifecycle]`），并内置托管 `filauncher` Skill 支持多 IDE 用户级目录同步与自动更新。
- 兼容本地化 SVN 修改列表头（如中文 `--- 修改列表 'ignore':`）并在 XML 脏检查（`status_dirty`）中忽略 `ignore` / `ignore-on-commit` changelist；加固 `install-flavor` 脱离进程树拉起与健康验收。

## 0.3.0

- 新增 VHDX 隐藏母盘与差分派生架构：支持多盘 `[vhdx].storeRoots`、泛化母盘编号（`bNN`）、显示名称/标签/备注元数据与 `virtdisk.dll` 重挂父盘/重命名，并新增「设置 → 工程管理 → 母盘与派生」可视化树状工作台（含分支亲缘路由实时模拟器、子盘空间审计与重置、物理槽位异步升级/转回）。
- 修复「母盘与派生」在设置轮询期间自动跳回首个启用 VHDX 池与刷新按钮闪烁的问题，并加固定时维护：`vhdx_base_maintain_begin` 仅暂退同分支干净子盘、采用两阶段检查与回滚机制、补齐跨步骤 `hold` 保护、修复 `inspection.slotId` 活跃占用识别、纳入 `svn-io` 配额并放宽超时且不再静默吞错。
- 将 `pool-engine` 的 `svn status --xml` 改为流式逐 `<entry>` 解析（`SvnStatusXmlStream`），根除超大工作副本（>512 MiB XML）触发的 `RangeError: Invalid string length`；同时修复 VHDX 挂载点 `svn revert` 与 `System Volume Information` 兼容问题，并优先新建 VHDX 子盘而非挤占空闲槽位。

## 0.2.1

- 新增「设置 → 工程管理 → 工程卡片」主从双栏工作台（替代旧版「本地工程」与首页行内编辑）：集中管理池化与直连工程卡片，支持搜索与来源/策略筛选、单卡独立保存与 `Ctrl+S`、脏草稿轮询保护、切卡未保存拦截及所属项目集直达跳转。
- 首页工程卡片点击编辑按钮直达工程卡片工作台并定位目标卡片，顶部提供「返回工程」一键回到首页并保留原搜索与筛选条件。

## 0.2.0

- 新增通用可认领席位与占位描述（`claimable` / `claim`）：支持 `POST/PATCH/DELETE /api/projects/{id}/claim` 与 `unclaim`（含防重占与 VCS 脏检查，自动忽略 SVN `ignore` / `ignore-on-commit` changelist）、`resolve` 席位筛选、`launcher-ctl seat` 子命令及卡片内联占位 UI。
- 收敛全站固定视口骨架并重构工具工作台与设置页主从双栏布局。
- 拆分 `svn-tool` 轻量解锁并重构声明式工具链嵌套流程树与编辑体验。

## 0.1.0

- 独立立项：独立发布通用工程工作台、工作副本池引擎、无头服务 `filauncherd`、多节点切换与内置通用工具。
- 新老完全隔离：独立产品标识（`com.firoyang.filauncher`）、数据目录（`FiLauncher` / `FiLauncher Dev Data`）、环境变量（`FILAUNCHER_*`）、锁前缀（`filauncher:`）。
- 彻底解耦：零业务硬编码，支持可插拔工程池生命周期钩子（`prepareTool` / `postMountTools`）、声明式 `readonly` 工具标记与内置通用工具源 `builtin-tools/`。
