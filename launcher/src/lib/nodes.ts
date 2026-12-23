import { isTauri } from '@tauri-apps/api/core';

export type NodeCapabilities = {
  desktop: boolean;
  guiLaunch: boolean;
  openDirectory: boolean;
  palette: boolean;
  updater: boolean;
  depsInstall: boolean;
  occupancy: boolean;
};

export type KernelHealth = {
  ok: boolean;
  name: string;
  version: string;
  platform: 'windows' | 'linux' | 'macos' | string;
  mode: 'desktop' | 'headless' | string;
  hostname: string;
  capabilities: NodeCapabilities;
};

export type KernelNodeKind = 'local' | 'same-origin' | 'remote';

export type KernelNode = {
  id: string;
  name: string;
  url: string;
  token: string;
  kind: KernelNodeKind;
};

export type HostedWebInfo = {
  hosted: true;
  name?: string;
  mode?: 'desktop' | 'headless' | string;
};

export type KernelEvent<T = unknown> = {
  event: string;
  data: T;
};

export const NODES_STORAGE_KEY = 'filauncher.nodes';
export const ACTIVE_NODE_STORAGE_KEY = 'filauncher.activeNode';
export const LOCAL_NODE_ID = 'local';
export const SAME_ORIGIN_NODE_ID = 'same-origin';
export const PREVIEW_NODE_ID = 'preview';

export const DEFAULT_DESKTOP_CAPABILITIES: NodeCapabilities = {
  desktop: true,
  guiLaunch: true,
  openDirectory: true,
  palette: true,
  updater: true,
  depsInstall: true,
  occupancy: true,
};

export const DEFAULT_HEADLESS_CAPABILITIES: NodeCapabilities = {
  desktop: false,
  guiLaunch: false,
  openDirectory: false,
  palette: false,
  updater: false,
  depsInstall: false,
  occupancy: false,
};

export class KernelApiError extends Error {
  status: number;
  errorCode: string;

  constructor(message: string, status: number, errorCode = '') {
    super(errorCode ? `${message} (${errorCode})` : message);
    this.name = 'KernelApiError';
    this.status = status;
    this.errorCode = errorCode;
  }
}

export function makeLocalNode(): KernelNode {
  return {
    id: LOCAL_NODE_ID,
    name: '本机',
    url: '',
    token: '',
    kind: 'local',
  };
}

export function makeSameOriginNode(token = ''): KernelNode {
  return {
    id: SAME_ORIGIN_NODE_ID,
    name: '当前主机',
    url: '',
    token,
    kind: 'same-origin',
  };
}

export function isHttpNode(node: KernelNode | null | undefined): node is KernelNode {
  return !!node && (node.kind === 'same-origin' || node.kind === 'remote');
}

export function normalizeNodeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasScheme && !/^https?:\/\//i.test(trimmed)) {
    throw new Error('服务地址仅支持 http:// 或 https://');
  }
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`无效的服务地址：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务地址仅支持 http:// 或 https://');
  }
  parsed.search = '';
  parsed.hash = '';
  let out = parsed.toString();
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

export function buildNodeRequestUrl(node: Pick<KernelNode, 'kind' | 'url'>, route: string): string {
  const path = route.startsWith('/') ? route : `/${route}`;
  if (node.kind === 'same-origin') {
    const base = node.url.trim() ? normalizeNodeUrl(node.url) : '';
    return base ? `${base}${path}` : path;
  }
  const base = normalizeNodeUrl(node.url);
  if (!base) throw new Error('远程节点未配置服务地址');
  return `${base}${path}`;
}

function getStorage(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>) {
  if (storage) return storage;
  try {
    return typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function loadNodes(storage?: Pick<Storage, 'getItem'>): KernelNode[] {
  const store = storage ?? getStorage();
  if (!store) return [];
  try {
    const raw = JSON.parse(store.getItem(NODES_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: KernelNode[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Partial<KernelNode>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const kind = obj.kind;
      if (!id || (kind !== 'remote' && kind !== 'same-origin')) continue;
      if (seen.has(id)) continue;
      let url = '';
      if (kind === 'remote') {
        try {
          url = normalizeNodeUrl(String(obj.url ?? ''));
        } catch {
          continue;
        }
        if (!url) continue;
      } else if (typeof obj.url === 'string' && obj.url.trim()) {
        try {
          url = normalizeNodeUrl(obj.url);
        } catch {
          url = '';
        }
      }
      seen.add(id);
      out.push({
        id,
        name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : (kind === 'same-origin' ? '当前主机' : url),
        url,
        token: typeof obj.token === 'string' ? obj.token : '',
        kind,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function saveNodes(
  nodes: readonly KernelNode[],
  storage?: Pick<Storage, 'setItem'>,
): KernelNode[] {
  const cleaned = nodes.filter(n => n.kind === 'remote' || n.kind === 'same-origin');
  const store = storage ?? getStorage();
  try {
    store?.setItem(NODES_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    // 存储不可用时仅本次会话生效
  }
  return cleaned;
}

export function loadActiveNodeId(storage?: Pick<Storage, 'getItem'>): string {
  const store = storage ?? getStorage();
  try {
    return (store?.getItem(ACTIVE_NODE_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

export function saveActiveNodeId(
  id: string | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  const store = storage ?? getStorage();
  try {
    if (!id) store?.removeItem(ACTIVE_NODE_STORAGE_KEY);
    else store?.setItem(ACTIVE_NODE_STORAGE_KEY, id);
  } catch {
    // 存储不可用时仅本次会话生效
  }
}

export function resolveInitialActiveNode(
  nodes: readonly KernelNode[],
  activeId: string,
  options: { isTauri: boolean; hosted: boolean },
): KernelNode | null {
  if (activeId) {
    if (activeId === LOCAL_NODE_ID && options.isTauri) {
      return makeLocalNode();
    }
    if (activeId === PREVIEW_NODE_ID && !options.isTauri) {
      return null;
    }
    if (activeId === SAME_ORIGIN_NODE_ID && options.hosted) {
      return nodes.find(n => n.id === SAME_ORIGIN_NODE_ID || n.kind === 'same-origin') ?? makeSameOriginNode();
    }
    const found = nodes.find(n => n.id === activeId);
    if (found && (found.kind === 'remote' || options.hosted)) {
      return found;
    }
  }
  if (options.isTauri) return makeLocalNode();
  if (options.hosted) {
    return nodes.find(n => n.id === SAME_ORIGIN_NODE_ID || n.kind === 'same-origin') ?? makeSameOriginNode();
  }
  return null;
}

// 模块级当前活动节点（供 api() 同步路由使用）
let activeNodeOverride: { set: boolean; value: KernelNode | null } = { set: false, value: null };
const activeNodeListeners = new Set<(node: KernelNode | null) => void>();

export function getActiveNode(): KernelNode | null {
  if (activeNodeOverride.set) return activeNodeOverride.value;
  return isTauri() ? makeLocalNode() : null;
}

export function setActiveNode(node: KernelNode | null, persist = true): void {
  activeNodeOverride = { set: true, value: node };
  if (persist) {
    saveActiveNodeId(node ? node.id : (isTauri() ? LOCAL_NODE_ID : PREVIEW_NODE_ID));
  }
  for (const listener of activeNodeListeners) {
    listener(node);
  }
}

export function resetActiveNodeOverride(): void {
  activeNodeOverride = { set: false, value: null };
}

export function onActiveNodeChange(listener: (node: KernelNode | null) => void): () => void {
  activeNodeListeners.add(listener);
  return () => {
    activeNodeListeners.delete(listener);
  };
}

function buildAuthHeaders(node: Pick<KernelNode, 'token'>, hasBody: boolean, accept = 'application/json'): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  const token = node.token.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (hasBody) headers['Content-Type'] = 'application/json';
  return headers;
}

async function parseErrorResponse(res: Response): Promise<KernelApiError> {
  let message = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
  let errorCode = '';
  try {
    const text = await res.text();
    if (text) {
      try {
        const json = JSON.parse(text) as { error?: unknown; errorCode?: unknown; message?: unknown };
        if (json && typeof json === 'object') {
          if (typeof json.error === 'string' && json.error.trim()) message = json.error.trim();
          else if (typeof json.message === 'string' && json.message.trim()) message = json.message.trim();
          if (typeof json.errorCode === 'string' && json.errorCode.trim()) errorCode = json.errorCode.trim();
        }
      } catch {
        const trimmed = text.trim();
        if (trimmed && !trimmed.startsWith('<')) message = trimmed.slice(0, 300);
      }
    }
  } catch {
    // 忽略读取错误体失败，回落到状态码文案
  }
  return new KernelApiError(message, res.status, errorCode);
}

export async function httpApi<T>(
  node: KernelNode,
  method: string,
  route: string,
  body?: unknown,
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<T> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('当前环境不支持 fetch HTTP 调用');
  }
  const url = buildNodeRequestUrl(node, route);
  const hasBody = body !== undefined && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD';
  const res = await fetchFn(url, {
    method: method.toUpperCase(),
    headers: buildAuthHeaders(node, hasBody),
    body: hasBody ? JSON.stringify(body) : undefined,
    signal: options?.signal,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

export async function probeHostedWeb(
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<HostedWebInfo | null> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 2500;
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn('/__filauncher_web.json', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text) return null;
    const data = JSON.parse(text) as Partial<HostedWebInfo>;
    if (!data || typeof data !== 'object' || data.hosted !== true) return null;
    return {
      hosted: true,
      name: typeof data.name === 'string' ? data.name : undefined,
      mode: typeof data.mode === 'string' ? data.mode : undefined,
    };
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export function normalizeHealth(raw: Partial<KernelHealth> & Record<string, unknown>): KernelHealth {
  const caps = (raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {}) as Partial<NodeCapabilities>;
  const mode = typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : 'desktop';
  const fallbackDesktop = mode !== 'headless';
  return {
    ok: raw.ok === true,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'FiLauncher',
    version: typeof raw.version === 'string' ? raw.version : '',
    platform: typeof raw.platform === 'string' && raw.platform.trim() ? raw.platform.trim() : 'unknown',
    mode,
    hostname: typeof raw.hostname === 'string' ? raw.hostname : '',
    capabilities: {
      desktop: typeof caps.desktop === 'boolean' ? caps.desktop : fallbackDesktop,
      guiLaunch: typeof caps.guiLaunch === 'boolean' ? caps.guiLaunch : fallbackDesktop,
      openDirectory: typeof caps.openDirectory === 'boolean' ? caps.openDirectory : fallbackDesktop,
      palette: typeof caps.palette === 'boolean' ? caps.palette : fallbackDesktop,
      updater: typeof caps.updater === 'boolean' ? caps.updater : fallbackDesktop,
      depsInstall: typeof caps.depsInstall === 'boolean' ? caps.depsInstall : fallbackDesktop,
      occupancy: typeof caps.occupancy === 'boolean' ? caps.occupancy : fallbackDesktop,
    },
  };
}

export async function testNodeConnection(
  url: string,
  token: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<KernelHealth> {
  const trimmedUrl = url.trim();
  const node: KernelNode = trimmedUrl
    ? { id: 'probe', name: '', url: normalizeNodeUrl(trimmedUrl), token: token.trim(), kind: 'remote' }
    : { id: 'probe', name: '', url: '', token: token.trim(), kind: 'same-origin' };
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 8000;
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const raw = await httpApi<Partial<KernelHealth> & Record<string, unknown>>(node, 'GET', '/api/health', undefined, {
      signal: controller.signal,
      fetchImpl: options?.fetchImpl,
    });
    if (!raw || typeof raw !== 'object' || raw.ok !== true) {
      throw new Error('目标服务返回的 /api/health 状态异常');
    }
    return normalizeHealth(raw);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export type SseParser = {
  push: (chunk: string) => void;
  reset: () => void;
};

export function createSseParser(onEvent: (event: KernelEvent) => void): SseParser {
  let buffer = '';
  let currentEvent = '';
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length > 0) {
      const rawData = dataLines.join('\n');
      let parsed: unknown = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // 保留原始文本数据
      }
      onEvent({
        event: currentEvent || 'message',
        data: parsed,
      });
    }
    currentEvent = '';
    dataLines = [];
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) {
      // 忽略 keep-alive 等注释行
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let idx = 0;
      while (idx < buffer.length) {
        const cr = buffer.indexOf('\r', idx);
        const lf = buffer.indexOf('\n', idx);
        let end = -1;
        let skip = 1;
        if (cr !== -1 && (lf === -1 || cr < lf)) {
          if (cr === buffer.length - 1) {
            // 可能是跨 chunk 的 \r\n，等待下一个 chunk 再判定
            break;
          }
          end = cr;
          skip = buffer[cr + 1] === '\n' ? 2 : 1;
        } else if (lf !== -1) {
          end = lf;
          skip = 1;
        } else {
          break;
        }
        processLine(buffer.slice(idx, end));
        idx = end + skip;
      }
      if (idx > 0) buffer = buffer.slice(idx);
    },
    reset() {
      buffer = '';
      currentEvent = '';
      dataLines = [];
    },
  };
}

export type SubscribeKernelEventsOptions = {
  fetchImpl?: typeof fetch;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  onOpen?: () => void;
  onError?: (error: unknown) => void;
};

export function subscribeKernelEvents(
  node: KernelNode,
  onEvent: (event: KernelEvent) => void,
  options?: SubscribeKernelEventsOptions,
): () => void {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const initialBackoff = Math.max(50, options?.initialBackoffMs ?? 1000);
  const maxBackoff = Math.max(initialBackoff, options?.maxBackoffMs ?? 30000);

  let closed = false;
  let activeController: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let backoff = initialBackoff;

  const scheduleReconnect = () => {
    if (closed) return;
    const delay = backoff;
    backoff = Math.min(maxBackoff, backoff * 2);
    retryTimer = globalThis.setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const connect = async () => {
    if (closed) return;
    if (typeof fetchFn !== 'function') {
      options?.onError?.(new Error('当前环境不支持 fetch 事件流'));
      return;
    }
    const controller = new AbortController();
    activeController = controller;
    let url: string;
    try {
      url = buildNodeRequestUrl(node, '/api/events');
    } catch (err) {
      options?.onError?.(err);
      return;
    }

    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers: buildAuthHeaders(node, false, 'text/event-stream'),
        cache: 'no-store',
        signal: controller.signal,
      });

      if (!res.ok) {
        const apiErr = await parseErrorResponse(res);
        options?.onError?.(apiErr);
        // 认证错误不自动死循环重试，等待用户更新令牌后重新订阅
        if (apiErr.status === 401 || apiErr.status === 403) {
          return;
        }
        scheduleReconnect();
        return;
      }

      backoff = initialBackoff;
      options?.onOpen?.();

      const body = res.body;
      if (!body || typeof body.getReader !== 'function') {
        scheduleReconnect();
        return;
      }

      const reader = body.getReader();
      const decoder = new TextDecoder('utf-8');
      const parser = createSseParser(onEvent);

      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parser.push(decoder.decode(value, { stream: true }));
          }
        }
        const tail = decoder.decode();
        if (tail) parser.push(tail);
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // 忽略已释放的 reader
        }
      }

      if (!closed) {
        scheduleReconnect();
      }
    } catch (err) {
      if (closed || controller.signal.aborted) return;
      options?.onError?.(err);
      scheduleReconnect();
    } finally {
      if (activeController === controller) activeController = null;
    }
  };

  void connect();

  return () => {
    closed = true;
    if (retryTimer !== null) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };
}

export function platformLabel(platform?: string): string {
  switch ((platform ?? '').toLowerCase()) {
    case 'windows': return 'Windows';
    case 'linux': return 'Linux';
    case 'macos':
    case 'darwin': return 'macOS';
    default: return platform ? platform : '未知平台';
  }
}

export function nodeDisplayLabel(
  node: KernelNode | null,
  health: KernelHealth | null,
  authRequired = false,
): string {
  if (!node) return '预览模式';
  if (authRequired) {
    return node.kind === 'same-origin' ? '当前主机 · 待认证' : `${node.name} · 待认证`;
  }
  if (health) {
    const plat = platformLabel(health.platform);
    if (health.mode === 'headless') {
      const host = health.hostname || node.name;
      return host ? `${plat} 无头 · ${host}` : `${plat} 无头`;
    }
    if (node.kind === 'local') {
      return `本机 · ${plat}`;
    }
    return `${node.name || health.hostname} · ${plat}`;
  }
  if (node.kind === 'local') return '本机';
  if (node.kind === 'same-origin') return '当前主机';
  return node.name || node.url;
}
