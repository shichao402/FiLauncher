/**
 * 工具包 manifest 与运行上下文类型（toolset schemaVersion 1）。
 */
export const SUPPORTED_SCHEMA_VERSION = 1;

export type ParamType = "string" | "number" | "boolean" | "string[]" | "enum";

export type Platform = "win32" | "darwin" | "linux";

export type ParamFormat = "path" | "duration" | "time";

export type ToolParamSpec = {
  name: string;
  type: ParamType;
  required?: boolean;
  default?: unknown;
  enum?: string[];
  description?: string;
  /** 表单上显示的名字，缺省用 name。 */
  label?: string;
  /** 表单控件提示：path 带目录选择（相对工程根），duration 如 10m，time 如 08:00。 */
  format?: ParamFormat;
};

export type ToolManifest = {
  id: string;
  displayName: string;
  description?: string;
  params?: ToolParamSpec[];
  idempotent?: boolean;
  requiresExclusiveWorkspace?: boolean;
  remoteWrite?: boolean;
  supportsDryRun?: boolean;
  supportsResultJson?: boolean;
  allowRawArgs?: boolean;
  lowPriority?: boolean;
  /** 缺省视为全平台。 */
  platforms?: Platform[];
  /** query：只读、快速返回候选项；缺省 action。 */
  kind?: "query" | "action";
};

export type ToolsetManifest = {
  id: string;
  displayName: string;
  schemaVersion: number;
  runtime: "node";
  entry: string;
  tools: ToolManifest[];
};

export type ToolRunContext = {
  cwd: string;
  timeoutMs: number;
  logFile: string;
  abortSignal: AbortSignal;
  dryRun?: boolean;
  resultJsonPath?: string;
  localDate?: string;
  workspacePath: string;
  /** 长任务运行中的实时进度（如 Unity 导入日志心跳、svn update 文件计数）；percent 0–100，未知时省略。 */
  onProgress?: ProgressFn;
};

export type ProgressFn = (message: string, percent?: number | null) => void;

/** 查询工具的候选项。 */
export type Choice = { value: string; label?: string; hint?: string };

export type ToolRunResult = {
  detail: string;
  code: number | null;
  skipped?: boolean;
  /** query 工具的候选项。 */
  choices?: Choice[];
  /** 一句话结果，供磁贴与会话展示。 */
  summary?: string;
  /** workingCopyPool 的结构化池状态（status、acquire）。 */
  pool?: unknown;
  /** disk-free 的存储目录剩余空间清单。 */
  disks?: unknown;
  /** slot-purge-begin 返回的待清理退役槽位目标信息。 */
  target?: unknown;
  maintenance?: unknown;
  placement?: unknown;
  cleanupSlots?: unknown;
};
