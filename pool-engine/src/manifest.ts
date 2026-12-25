import type { ToolManifest, ToolsetManifest } from "../shared/types";

// 规格：docs/pool-v2.md。所有工具的 cwd 都是池根；不声明 requiresExclusiveWorkspace。
const branch = { name: "branch", type: "string", required: true, label: "分支" } as const;
const copyParam = { name: "copy", type: "string", label: "任务副本 ID" } as const;
const slotParam = { name: "slot", type: "string", required: true, label: "槽位 ID" } as const;
const revision = { name: "revision", type: "number", label: "SVN 版本号", description: "可选；不填按 HEAD" } as const;

const candidates: ToolManifest = {
  id: "candidates", displayName: "候选分支",
  description: "开分支的候选项：池中已有、projects、最近使用、listFrom 下最近有提交的分支",
  kind: "query", idempotent: true, supportsDryRun: true, supportsResultJson: true,
};
const occupied: ToolManifest = {
  id: "occupied", displayName: "占用中的分支",
  description: "释放分支的候选项：当前有有效租约的分支",
  kind: "query", idempotent: true, supportsDryRun: true, supportsResultJson: true,
};
const status: ToolManifest = {
  id: "status", displayName: "池状态",
  description: "每个槽位的分支、状态、租约、版本、实际存放路径；加 --reconcile 时先按磁盘 .svn 校正池外改动",
  kind: "query", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [
    { name: "brief", type: "boolean", default: false, label: "快速模式" },
    { name: "reconcile", type: "boolean", default: false, label: "对账磁盘事实" },
  ],
};
const plan: ToolManifest = {
  id: "plan", displayName: "放置计划", description: "只读回显目标与候选，不占槽",
  kind: "query", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch, copyParam, { name: "purpose", type: "string", label: "用途（open/copy/maintain）" }, revision],
};
const claim: ToolManifest = {
  id: "claim", displayName: "登记占用分支",
  description: "选槽并登记（写 state/租约/op），不跑 svn、不建目录、不建链接；槽位不够明确失败。登记后由编排层调工程准备工具跑 svn，再调 complete 收养",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch, copyParam,
    { name: "linkName", type: "string", label: "独立入口链接名", description: "可选；写入 work/<名称> 稳定入口（仅限 ASCII）" },
    { name: "pin", type: "boolean", label: "固定独占槽位", description: "可选；显式指定是否挂持久锁，缺省时对带 copy 的槽位保持兼容" },
    { name: "pinHoldId", type: "string", label: "持久锁 ID", description: "可选；固定独占时使用的 holdId" },
    { name: "inplaceSlot", type: "string", label: "原地切换槽位 ID", description: "可选；固定独占卡片原地切分支时指定自身当前槽位" },
    { name: "approvedSlot", type: "string", label: "已批准的槽位" },
    { name: "approvedPath", type: "string", label: "已批准的槽位路径" },
    { name: "ttl", type: "string", label: "保留时长" },
    { name: "tag", type: "string", label: "标签" },
    { name: "ownerPid", type: "number", label: "编排进程 PID", description: "op 属主；编排层长驻进程 pid，避免被 gc 按 pidAlive 误回收" },
    revision],
};
const setLink: ToolManifest = {
  id: "set-link", displayName: "修改槽位入口链接名",
  description: "原子更新指定槽位的稳定入口链接名（work/<名称>）并清理旧链接",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch, copyParam,
    { name: "linkName", type: "string", label: "新入口链接名", description: "留空字符串表示恢复默认" }],
};
const complete: ToolManifest = {
  id: "complete", displayName: "完成登记", description: "工程准备工具跑完 svn 后收养：清 op、就绪、回填 revision、建分支入口与历史",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam, revision],
};
const abandon: ToolManifest = {
  id: "abandon", displayName: "放弃登记", description: "工程准备工具失败时回滚登记的 op（保留槽位）",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam],
};
const release: ToolManifest = {
  id: "release", displayName: "释放分支", description: "清除租约，不动文件",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch, copyParam],
};
const hold: ToolManifest = {
  id: "hold", displayName: "保护工作副本", description: "外部应用使用工作副本时加保护",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch,
    { name: "holdId", type: "string", required: true, label: "持有者 ID" },
    copyParam,
    { name: "expectedPath", type: "string", required: true, label: "确认的目录" },
    { name: "ownerPid", type: "number", label: "属主进程 PID" },
    { name: "ttl", type: "string", label: "租约时长", description: "可选，例如 30m、2h；到期后自动回收" },
    { name: "mode", type: "string", label: "保护模式", description: "可选：exclusive（独占）或 attach（协作附着）" },
    { name: "label", type: "string", label: "说明" }],
};
const unhold: ToolManifest = {
  id: "unhold", displayName: "解除保护", description: "解除指定 holdId 的保护",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [branch,
    { name: "holdId", type: "string", required: true, label: "持有者 ID" },
    copyParam,
    { name: "confirmClosed", type: "boolean", default: false, label: "已关闭相关应用" },
    { name: "releaseLease", type: "boolean", default: false, label: "同时释放租约" },
    { name: "clearLink", type: "boolean", default: false, label: "同时清理专属入口链接" }],
};
const gc: ToolManifest = {
  id: "gc", displayName: "池回收",
  description: "推进中断恢复、校正池外改动、缩容、清理失效入口与过期存档",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
};
const slotVars = { name: "vars", type: "string", label: "槽级变量（JSON 对象字符串）" } as const;
const diskFree: ToolManifest = {
  id: "disk-free", displayName: "存储目录剩余空间",
  description: "列出 [storage].roots 每个目录的剩余空间与下限；只读",
  kind: "query", idempotent: true, supportsDryRun: true, supportsResultJson: true,
};
const slotAdd: ToolManifest = {
  id: "slot-add", displayName: "新增槽位",
  description: "按 [storage].roots 落点准入新增一个空槽，只写 state.json，不检出、不创建目录",
  kind: "action", idempotent: false, supportsDryRun: true, supportsResultJson: true,
};
const slotRemove: ToolManifest = {
  id: "slot-remove", displayName: "剔除槽位",
  description: "阶段 1 标记删除：将空闲槽位剔除出池并转入 retired 清单，物理目录原路径保留不动；受保护、有效租约、任务副本或进行中操作的槽拒绝剔除",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam],
};
const slotRestore: ToolManifest = {
  id: "slot-restore", displayName: "恢复已剔除槽位",
  description: "将尚未开始物理清理的 retired 槽位原样恢复回池",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam],
};
const slotForget: ToolManifest = {
  id: "slot-forget", displayName: "移出待删清单",
  description: "将已剔除槽位从 state.retired 移出，物理目录保留交由用户自行管理",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam],
};
const slotPurgeBegin: ToolManifest = {
  id: "slot-purge-begin", displayName: "开始彻底删除退役槽位",
  description: "阶段 2 登记 purging 状态并返回经安全校验的物理目录路径（实际删除在池锁外执行）",
  kind: "action", idempotent: false, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam, { name: "ownerPid", type: "number", label: "清理进程 PID" }],
};
const slotPurgeFinish: ToolManifest = {
  id: "slot-purge-finish", displayName: "结束彻底删除退役槽位",
  description: "阶段 2 清理完成后回写 state.retired（成功移除记录，未完则标 failed 可断点续删）",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam, { name: "ok", type: "boolean", default: false, label: "是否已彻底删净" }, { name: "error", type: "string", label: "失败或中断说明" }],
};
const slotEdit: ToolManifest = {
  id: "slot-edit", displayName: "编辑槽位变量",
  description: "设置槽级 variables（如 bind_svn_branch），命令与参数可用 {slot.xxx} 引用",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [slotParam, slotVars],
};
const slotBindVhdx: ToolManifest = {
  id: "slot-bind-vhdx", displayName: "绑定槽位 VHDX 子盘",
  description: "在 state.json 中记录或清除槽位关联的差分 VHDX 子盘元信息",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [
    slotParam,
    { name: "base", type: "string", label: "隐藏母盘键名" },
    { name: "child", type: "string", label: "子盘名称" },
    { name: "vhdxPath", type: "string", label: "子盘文件绝对路径" },
    { name: "blockSizeMb", type: "number", label: "子盘块大小（MB）" },
    { name: "clear", type: "boolean", default: false, label: "清除绑定" },
  ],
};

const vhdxConfigSet: ToolManifest = {
  id: "vhdx-config-set", displayName: "配置 VHDX 隐藏母盘策略",
  description: "启用、修改或关闭 pool.toml 的 [vhdx] 段（支持多母盘目录 storeRoots）",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [
    { name: "storeRoots", type: "string", label: "母盘目录列表（JSON 字符串数组）" },
    { name: "baseBlockSizeMb", type: "number", label: "母盘块大小（MB）" },
    { name: "childBlockSizeMb", type: "number", label: "子盘块大小（MB）" },
    { name: "defaultBaseSizeGb", type: "number", label: "默认母盘上限（GiB）" },
    { name: "createDirs", type: "boolean", default: true, label: "目录不存在时自动创建" },
    { name: "clear", type: "boolean", default: false, label: "关闭 [vhdx]" },
  ],
};

const storageAdd: ToolManifest = {
  id: "storage-add", displayName: "新增存储目录",
  description: "向 pool.toml 的 [storage].roots 新增一条槽位存储目录配置（可选自动创建目录）",
  kind: "action", idempotent: false, supportsDryRun: true, supportsResultJson: true,
  params: [
    { name: "path", type: "string", required: true, label: "目录路径" },
    { name: "minFreeGib", type: "number", label: "安全下限（GiB）" },
    { name: "createDir", type: "boolean", default: true, label: "目录不存在时自动创建" },
  ],
};
const storageUpdate: ToolManifest = {
  id: "storage-update", displayName: "修改存储目录",
  description: "修改 pool.toml 的 [storage].roots 中指定目录的路径或安全下限（有槽位时只允许调整下限）",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [
    { name: "oldPath", type: "string", required: true, label: "原目录路径" },
    { name: "path", type: "string", required: true, label: "新目录路径" },
    { name: "minFreeGib", type: "number", label: "安全下限（GiB）" },
    { name: "createDir", type: "boolean", default: true, label: "目录不存在时自动创建" },
  ],
};
const storageRemove: ToolManifest = {
  id: "storage-remove", displayName: "移除存储目录",
  description: "从 pool.toml 的 [storage].roots 移除无槽位占用的存储目录（至少保留 1 个，不删物理文件）",
  kind: "action", idempotent: true, supportsDryRun: true, supportsResultJson: true,
  params: [{ name: "path", type: "string", required: true, label: "目录路径" }],
};

export const manifest: ToolsetManifest = {
  id: "workingCopyPool",
  displayName: "工作副本池",
  schemaVersion: 1,
  runtime: "node",
  entry: "dist/pack.mjs",
  tools: [candidates, occupied, status, plan, claim, complete, abandon, release, hold, unhold, setLink, gc,
    diskFree, slotAdd, slotRemove, slotRestore, slotForget, slotPurgeBegin, slotPurgeFinish, slotEdit, slotBindVhdx, vhdxConfigSet,
    storageAdd, storageUpdate, storageRemove],
};
