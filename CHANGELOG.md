# FiLauncher Changelog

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
