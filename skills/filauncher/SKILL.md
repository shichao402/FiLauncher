---
name: filauncher
description: 通过 FiLauncher 本机或远端 HTTP API（launcher-ctl）管理通用可认领席位（claimable: true 的工程卡）、工程解析与租约、已配置工具调用、差分 VHDX 子盘、工程池缩容、外部工具源与远端节点。当用户要求查席位状态、认领/更新/释放席位占位、切换分支、执行 FiLauncher 工具、管理或重置 VHDX 子盘、同步工具源或查看远端节点时使用。席位占位 claim/release 必须由用户显式触发，并严格遵守「先占再干（Lock-First）、干完再放（Release-Last）」时序。
---

# FiLauncher 席位与工具调用手册

> 由 FiLauncher v{{APP_VERSION}} 内置托管，请勿手动修改此副本；升级软件或点击「更新 Skill」会整目录更新。

## 核心执行时序铁律（最高优先级）

1. **手动触发，禁止擅自自动占/放**：不要仅因用户贴了任务/需求单或会话落在某个席位目录下就自行 `claim` 或 `release`，必须等用户显式调用 `/filauncher` 或明确下达占用/释放指令后再操作。
2. **占用优先（先占再干，Lock-First）**：当用户明确要求占用，或携带任务显式调用 `/filauncher` 时，**在读外部单据、查源码、做方案思考之前，第一步立即完成「查状态 → 校验空闲且干净 → 执行 `claim` 占坑」**，防止长耗时分析期间席位被他人或其他会话抢占。
   - 若用户仅裸输 `/filauncher` 未指定占用/释放/任务动作，则只查 `seat list` 汇报并询问，不擅自占坑。
   - 若校验遇到 `21`（`SEAT_OCCUPIED` / `WORKSPACE_BUSY`）、`23`（`WORKSPACE_DIRTY`）或独占席位缺少 `hasPinLock` 持久锁，立即停下汇报并等待确认，严禁自行加 `--force`。
3. **释放滞后（干完再放，Release-Last）**：必须等全部任务与收尾动作彻底完成（代码/构建/验收/提交或还原）、确认工作副本干净、且用户明确确认不用之后，才在**最后一步**执行 `release`，严禁中途提前释放。

## 固定入口路径

- **官方瘦客户端 `launcher-ctl`（首选入口）**：
  ```text
  python "{{TOOLSET_PY}}" launcher-ctl <subcmd> ...
  ```
- **兼容脚本 `story_seat.py`（已转发至 FiLauncher 通用 seat/claim API）**：
  ```text
  python "{{STORY_SEAT_PY}}" <status|claim|update|release> ...
  ```

## 双路径硬规则（`workPath` junction vs `physicalPath`）

- **读写/搜索代码**：使用稳定入口路径 `workPath`（`<poolRoot>/work/<linkName>`）。
- **编译 / 原生构建 / 引擎 / VCS 原生进程**：**必须使用 `physicalPath`**（`<poolRoot>/slots/<slotId>`），避免部分工具经 junction 路径解析比对失败。
  - 优先走 `launcher-ctl run`（FiLauncher 自动展开为 `physicalPath`）或 `launcher-ctl exec`（注入 `FI_PHYSICAL_PATH`）。

## 通用可认领席位 SOP

FiLauncher 的席位由卡片属性 `claimable: true` 定义（任意池化卡或直连卡均可在界面编辑或 CLI 中开关），当前占位描述保存在卡片 `claim` 对象（`summary` / `detail` / `ref` / `owner` / `tone`），独立于永久备注 `note`、工具状态 `meta` 与短时 Agent TTL 锁。

### 1. 开场先查席位状态（必做，防撞车）

```powershell
# 查全部可认领/已占位席位（带 VCS 实时脏检查，SVN 自动忽略 ignore / ignore-on-commit changelist）
python "{{TOOLSET_PY}}" launcher-ctl seat list --check-dirty --json

# 只看空闲席位，或按标签/池/分支筛选
python "{{TOOLSET_PY}}" launcher-ctl seat list --idle-only --pool <poolId> --branch <branch> --json

# 查单个席位并核对 VCS 改动
python "{{TOOLSET_PY}}" launcher-ctl seat list --link <linkName> --check-dirty --json
```

需要同时看 `subRepos`、可用工具或加 Agent 保护锁时用：

```powershell
python "{{TOOLSET_PY}}" launcher-ctl resolve --link <linkName> --json
```

### 2. 防误切与防误占硬规矩

- **准备开始新任务**或**准备切分支**前，若发现以下任一情况，**必须立即停下并告知用户，绝不擅自切分支或覆盖**：
  1. `claimed == true` / `isIdle == false`（说明该席位仍挂着其他占位描述）；
  2. `dirty == true`（VCS 工作副本有未提交改动；SVN 自动忽略 `ignore` / `ignore-on-commit` changelist）；
  3. 池化独占席位（`pinnedSlot == true`）缺少 `hasPinLock == true`（提示用户固定独占锁缺失）。
- 只有确认席位空闲且干净（或用户明确指令接管/丢弃）时，才继续认领或切分支。

### 3. 认领 / 更新 / 释放 / 配置席位

```powershell
# 指定席位占位（先占再干）：自动校验未占位 + VCS 干净
python "{{TOOLSET_PY}}" launcher-ctl seat claim --link <linkName> --summary "任务简述" --detail "当前分支与范围" --ref "https://..." --owner "agent-name" --tone warn --json

# 或自动挑选空闲可认领席位并占位
python "{{TOOLSET_PY}}" launcher-ctl seat claim --auto --pool <poolId> --branch <branch> --summary "任务简述" --json

# 推进中更新占位描述与语气
python "{{TOOLSET_PY}}" launcher-ctl seat update --link <linkName> --detail "构建与验收通过，待提交/确认释放" --tone ok --json

# 任务结束释放占位（干完再放）：仅在收尾彻底完成、工作副本干净且用户明确确认不用时执行
python "{{TOOLSET_PY}}" launcher-ctl seat release --link <linkName> --json

# 开启或停用某张卡片的「可认领席位」属性
python "{{TOOLSET_PY}}" launcher-ctl seat config --link <linkName> --enable --json
```

**占位语气（`--tone`）自动判定规范**：
- `warn`（黄，**默认**）：刚认领、开发中、调试/构建中，或留存未提交改动（防误认领）。
- `info`（蓝）：本地阶段告一段落，等待外部流转（如已提测、待审阅、待联调/外部确认）。
- `ok`（绿）：构建与验收全量通过，已就绪待提交或待用户确认释放（未获用户确认前不自动 `release`）。
- `error`（红）：构建/验收失败、冲突或环境阻塞，需人工介入排查。

**关联链接（`--ref`）填写约定**：
- 凡是关联了外部任务单、Issue、PR/MR 或文档链接的工作，在 `seat claim` 时尽量通过 `--ref` 填入完整可点击的 `https://` URL（FiLauncher 卡片会自动渲染为可点击外链）。
- 遵循「先占再干」开场认领时若尚未拿到完整 URL，查到外部单据后可用 `seat update --ref "https://..."` 补齐。

## 能力发现、工具执行与槽位租约

```powershell
# 检查本机 FiLauncher 服务健康状态
python "{{TOOLSET_PY}}" launcher-ctl health --json

# 列出工程卡片（支持 --branch / --type / --tag / --origin / --claimable / --unclaimed-only）
python "{{TOOLSET_PY}}" launcher-ctl list --json

# 发现可用能力（L1 → L2）
python "{{TOOLSET_PY}}" launcher-ctl catalog --link <linkName> --json
python "{{TOOLSET_PY}}" launcher-ctl describe <toolId> --link <linkName>

# 执行已配置工具（或加 --standalone 脱离卡片约束执行）
python "{{TOOLSET_PY}}" launcher-ctl run --link <linkName> --tool <toolId> --param key=value --wait --json
python "{{TOOLSET_PY}}" launcher-ctl run --standalone --tool <toolId> --project-root <absPath> --wait --json

# 解析并短时锁定空闲槽位（可选按 --target-revision 选最近版本，无空闲槽时可加 --auto-expand）
python "{{TOOLSET_PY}}" launcher-ctl resolve --pool <poolId> --branch <branch> --target-revision <rev> --idle-only --auto-expand --max-branch-slots 4 --hold --holder <holder> --ttl 1h --json

# 解除短时 Agent 保护锁
python "{{TOOLSET_PY}}" launcher-ctl unhold --link <linkName> --holder <holder> --json

# 作用域执行命令（resolve → hold → exec → finally unhold，自动注入 FI_PHYSICAL_PATH）
python "{{TOOLSET_PY}}" launcher-ctl exec --link <linkName> -- <cmd> [args...]
```

> **工作区生命周期自描述（`workspace.lifecycle`）**：`resolve` 与 `hold` 的返回值会附带通用的 `workspace.lifecycle`（含 `slotMode`、`cachePolicy`、`stateSummary`、`beforeUse`、`afterUse`、`unholdHint` 与 `poolNotes`）。使用任何池化工作区时请直接遵循该字段的指引（如用完必 `unhold`、默认保留缓存勿随意 `vhdx reset`、及时拷出需留存的产物）。

## 纯只读调查 vs 改代码任务

- **纯只读调查 / 代码分析**：**不要认领和占用可认领席位**，优先通过 `launcher-ctl resolve --branch <branch> --idle-only --json` 找对应分支的空闲卡片只读查阅。
- **需要改代码的任务**：走上面的 `launcher-ctl seat claim` 流程。

## 差分 VHDX 子盘、工程池缩容、工具源与远端节点速查

```powershell
# 查看母盘与子盘状态 / 审计空间 / 审计事件
python "{{TOOLSET_PY}}" launcher-ctl vhdx status --link <linkName> --json
python "{{TOOLSET_PY}}" launcher-ctl vhdx audit --link <linkName> --json
python "{{TOOLSET_PY}}" launcher-ctl vhdx events --limit 50 --json

# 秒级重置子盘回干净母盘（配合 --unhold --holder 先解自身 Agent 锁再重置）
python "{{TOOLSET_PY}}" launcher-ctl vhdx reset --link <linkName> --unhold --holder <holder> --json

# 按 pool.toml [autoExpand] 默认保留数量缩容超限空闲自动扩容槽（建议先 --dry-run 预览）
python "{{TOOLSET_PY}}" launcher-ctl pool shrink --pool <poolId> --dry-run --json

# 查看或同步外部工具源 Git 仓库
python "{{TOOLSET_PY}}" launcher-ctl tool-source status --json
python "{{TOOLSET_PY}}" launcher-ctl tool-source sync --json

# 管理远端 filauncherd 节点
python "{{TOOLSET_PY}}" launcher-ctl remotes list --json
python "{{TOOLSET_PY}}" launcher-ctl remotes add <name> --url <http://host:port> --token-env <ENV_VAR>
python "{{TOOLSET_PY}}" launcher-ctl remotes remove <name>
```

## 退出码速查（`launcher-ctl`）

- `0`：成功。
- `2` `INVALID_PARAMS`：参数不合法或缺少必填参数。
- `10` `LAUNCHER_NOT_RUNNING`：FiLauncher 未运行或未找到 `discovery.json`。
- `11` `AUTH_FAILED`：Bearer 令牌校验失败。
- `20` `NO_MATCHING_WORKSPACE` / `PROJECT_NOT_FOUND` / `TOOL_NOT_FOUND` / `REMOTE_NOT_FOUND`：未找到对应卡片、工具或远端节点。
- `21` `WORKSPACE_BUSY` / `SLOT_LIMIT_REACHED` / `SEAT_OCCUPIED` / `INSPECTION_BUSY`：被占用/正在执行互斥任务或自动扩容已达上限（严禁擅自 `--force`）。
- `22` `WORKSPACE_UNMOUNTED`：工程未挂槽（可按需加 `--prepare`）。
- `23` `WORKSPACE_DIRTY`：工作副本有未提交改动（严禁擅自 `--force`）。
- `30` `TOOL_FAILED` / `EXPAND_FAILED`：工具执行或自动扩容失败，查看返回 JSON 中的 `logTail`。
- `31` `WAIT_TIMEOUT`：等待任务完成超时。
- `40` `TOOL_NOT_ALLOWED` / `TOOL_NOT_EXPOSED` / `NOT_CLAIMED` / `HOLD_FAILED` / `REQUEST_REJECTED`：请求被拒绝（如工具未开放给 Agent 或席位无占位）。
