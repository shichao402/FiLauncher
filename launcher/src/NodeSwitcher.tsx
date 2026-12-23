import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  Check, CheckCircle2, ChevronDown, Eye, EyeOff, Globe, KeyRound,
  Loader2, Monitor, Pencil, Plus, RefreshCw, Server, ShieldCheck, Trash2, X,
} from 'lucide-react';
import { Button } from './components/ui/button';
import { native } from './lib/api';
import {
  makeLocalNode, makeSameOriginNode, nodeDisplayLabel, normalizeNodeUrl,
  platformLabel, testNodeConnection,
  type HostedWebInfo, type KernelHealth, type KernelNode,
} from './lib/nodes';

export type NodeSwitcherProps = {
  activeNode: KernelNode | null;
  health: KernelHealth | null;
  nodes: KernelNode[];
  hostedWeb: HostedWebInfo | null;
  connected: boolean;
  authRequired: boolean;
  connectionError: string;
  onSelectNode: (node: KernelNode | null) => void;
  onSaveNodes: (nodes: KernelNode[]) => void;
  onHostedTokenSubmit: (token: string) => Promise<void>;
  onRefreshHealth?: () => void;
};

type FormState = {
  editingId: string | null;
  name: string;
  url: string;
  token: string;
};

const EMPTY_FORM: FormState = { editingId: null, name: '', url: '', token: '' };

export function HostedAuthPrompt({
  error,
  onSubmit,
}: {
  error?: string;
  onSubmit: (token: string) => Promise<void>;
}) {
  const [token, setToken] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setLocalError('请输入访问令牌');
      return;
    }
    setBusy(true);
    setLocalError('');
    try {
      await onSubmit(trimmed);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const displayError = localError || error;

  return (
    <div
      className="mx-auto my-8 max-w-md rounded-xl border border-[var(--border)] bg-[var(--card)] p-6 shadow-sm"
      role="region"
      aria-label="托管服务访问认证"
    >
      <div className="mb-3 flex items-center gap-2.5">
        <div className="grid h-9 w-9 place-items-center rounded-lg bg-[color-mix(in_oklch,var(--primary)_12%,transparent)] text-[var(--primary)]">
          <KeyRound size={18} />
        </div>
        <div>
          <h2 className="text-base font-semibold text-[var(--foreground)]">连接 FiLauncher 服务</h2>
          <p className="text-xs text-[var(--muted)]">此页面由 filauncherd 托管，需要 Bearer 访问令牌</p>
        </div>
      </div>
      <form className="flex flex-col gap-3" onSubmit={e => void handleSubmit(e)}>
        <label className="flex flex-col gap-1.5 text-xs">
          <span className="font-medium text-[var(--foreground)]">访问令牌（Token）</span>
          <div className="relative flex items-center">
            <input
              type={show ? 'text' : 'password'}
              value={token}
              onChange={e => { setToken(e.target.value); setLocalError(''); }}
              placeholder="输入 filauncherd 的 daemon-token"
              aria-label="托管服务访问令牌"
              autoComplete="off"
              className="pr-9 font-mono text-xs"
            />
            <button
              type="button"
              className="absolute right-2 flex items-center text-[var(--muted)] hover:text-[var(--foreground)]"
              aria-label={show ? '隐藏令牌' : '显示令牌'}
              onClick={() => setShow(s => !s)}
            >
              {show ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </label>
        {displayError && (
          <div role="alert" className="rounded-lg border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning)_6%,var(--card))] px-3 py-2 text-xs text-[var(--warning)]">
            {displayError}
          </div>
        )}
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-[var(--muted)]">仅通过 Authorization 请求头发送，不写入 URL</span>
          <Button type="submit" size="sm" variant="default" disabled={busy || !token.trim()}>
            {busy && <Loader2 size={13} className="spin" />}
            连接
          </Button>
        </div>
      </form>
    </div>
  );
}

export function NodeSwitcher({
  activeNode,
  health,
  nodes,
  hostedWeb,
  connected,
  authRequired,
  connectionError,
  onSelectNode,
  onSaveNodes,
  onHostedTokenSubmit,
  onRefreshHealth,
}: NodeSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [showToken, setShowToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<KernelHealth | null>(null);
  const [testError, setTestError] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [hostedTokenDraft, setHostedTokenDraft] = useState('');
  const [hostedBusy, setHostedBusy] = useState(false);
  const [hostedError, setHostedError] = useState('');
  const [showHostedTokenForm, setShowHostedTokenForm] = useState(false);

  const remoteNodes = nodes.filter(n => n.kind === 'remote');
  const savedSameOrigin = nodes.find(n => n.kind === 'same-origin');

  const statusColor = authRequired
    ? 'bg-[var(--warning)]'
    : connectionError
      ? 'bg-[var(--destructive)]'
      : activeNode === null
        ? 'bg-[var(--warning)]'
        : connected
          ? 'bg-[var(--success)]'
          : 'bg-[var(--muted)]';

  const label = nodeDisplayLabel(activeNode, health, authRequired);
  const PillIcon = activeNode === null
    ? Globe
    : activeNode.kind === 'local'
      ? Monitor
      : health?.mode === 'headless' || activeNode.kind === 'remote'
        ? Server
        : Globe;

  const openAddForm = () => {
    setForm(EMPTY_FORM);
    setTestResult(null);
    setTestError('');
    setShowToken(false);
    setFormOpen(true);
  };

  const openEditForm = (node: KernelNode) => {
    setForm({ editingId: node.id, name: node.name, url: node.url, token: node.token });
    setTestResult(null);
    setTestError('');
    setShowToken(false);
    setFormOpen(true);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError('');
    try {
      if (!form.url.trim()) {
        throw new Error('请填写远程服务地址');
      }
      const res = await testNodeConnection(form.url, form.token);
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSaveNode = (switchAfter: boolean) => {
    setTestError('');
    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeNodeUrl(form.url);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!normalizedUrl) {
      setTestError('请填写远程服务地址');
      return;
    }
    const name = form.name.trim() || testResult?.hostname || normalizedUrl.replace(/^https?:\/\//, '');
    const id = form.editingId ?? `remote-${Date.now().toString(36)}`;
    const nextNode: KernelNode = {
      id,
      name,
      url: normalizedUrl,
      token: form.token.trim(),
      kind: 'remote',
    };
    const nextNodes = form.editingId
      ? nodes.map(n => (n.id === form.editingId ? nextNode : n))
      : [...nodes, nextNode];
    onSaveNodes(nextNodes);
    setFormOpen(false);
    setForm(EMPTY_FORM);
    setTestResult(null);
    if (switchAfter || activeNode?.id === id) {
      onSelectNode(nextNode);
      setOpen(false);
    }
  };

  const handleDeleteNode = (id: string) => {
    const nextNodes = nodes.filter(n => n.id !== id);
    onSaveNodes(nextNodes);
    setConfirmDeleteId(null);
    if (activeNode?.id === id) {
      if (native) onSelectNode(makeLocalNode());
      else if (hostedWeb?.hosted) onSelectNode(savedSameOrigin ?? makeSameOriginNode());
      else onSelectNode(null);
    }
  };

  const submitHostedToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = hostedTokenDraft.trim();
    if (!trimmed) {
      setHostedError('请输入访问令牌');
      return;
    }
    setHostedBusy(true);
    setHostedError('');
    try {
      await onHostedTokenSubmit(trimmed);
      setHostedTokenDraft('');
      setShowHostedTokenForm(false);
      setOpen(false);
    } catch (err) {
      setHostedError(err instanceof Error ? err.message : String(err));
    } finally {
      setHostedBusy(false);
    }
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (!next) {
          setFormOpen(false);
          setConfirmDeleteId(null);
          setShowHostedTokenForm(false);
          setHostedError('');
        }
      }}
    >
      <Popover.Trigger
        render={
          <button
            type="button"
            aria-label={`切换内核节点：${label}`}
            className="inline-flex h-8 max-w-[260px] items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--background)] px-3 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
            title={
              connectionError
                ? `连接异常：${connectionError}`
                : authRequired
                  ? '需要访问令牌以连接服务'
                  : health
                    ? `${health.name} v${health.version} · ${platformLabel(health.platform)} ${health.mode}${health.hostname ? ` · ${health.hostname}` : ''}`
                    : label
            }
          />
        }
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${statusColor}`} aria-hidden="true" />
        <PillIcon size={13} className="shrink-0 text-[var(--muted)]" />
        <span className="truncate">{label}</span>
        <ChevronDown size={13} className="shrink-0 text-[var(--muted)]" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={8} collisionPadding={12} className="z-50 outline-none">
          <Popover.Popup
            role="dialog"
            aria-label="内核节点管理"
            className="w-[360px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--border)] bg-[var(--card)] p-3 text-[var(--foreground)] shadow-xl"
          >
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-1.5">
                <Server size={14} className="text-[var(--primary)]" />
                <strong className="text-xs font-semibold">内核节点</strong>
              </div>
              <div className="flex items-center gap-1">
                {onRefreshHealth && activeNode && (
                  <button
                    type="button"
                    aria-label="刷新节点状态"
                    title="刷新节点健康状态"
                    onClick={onRefreshHealth}
                    className="grid h-6 w-6 place-items-center rounded-md text-[var(--muted)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
                  >
                    <RefreshCw size={12} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label="关闭节点菜单"
                  onClick={() => setOpen(false)}
                  className="grid h-6 w-6 place-items-center rounded-md text-[var(--muted)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            {hostedWeb?.hosted && (authRequired || showHostedTokenForm) && (
              <form
                onSubmit={e => void submitHostedToken(e)}
                className="mb-2 rounded-lg border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning)_6%,var(--card))] p-2.5"
              >
                <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--warning)]">
                  <KeyRound size={12} />
                  <span>{authRequired ? '当前托管服务需要访问令牌' : '更新当前主机令牌'}</span>
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="password"
                    value={hostedTokenDraft}
                    onChange={e => { setHostedTokenDraft(e.target.value); setHostedError(''); }}
                    placeholder="输入 daemon-token"
                    aria-label="当前主机访问令牌"
                    autoComplete="off"
                    className="!min-h-0 h-8 flex-1 rounded-md px-2 font-mono text-xs"
                  />
                  <Button type="submit" size="sm" variant="default" disabled={hostedBusy || !hostedTokenDraft.trim()}>
                    {hostedBusy && <Loader2 size={12} className="spin" />}
                    连接
                  </Button>
                </div>
                {hostedError && <p role="alert" className="mt-1.5 text-[11px] text-[var(--warning)]">{hostedError}</p>}
              </form>
            )}

            <div className="flex flex-col gap-1" role="listbox" aria-label="可用节点列表">
              {native && (
                <button
                  type="button"
                  role="option"
                  aria-selected={activeNode?.kind === 'local'}
                  onClick={() => { onSelectNode(makeLocalNode()); setOpen(false); }}
                  className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${activeNode?.kind === 'local' ? 'bg-[var(--accent)] font-medium' : 'hover:bg-[color-mix(in_oklch,var(--accent)_60%,transparent)]'}`}
                >
                  <Monitor size={14} className="shrink-0 text-[var(--muted)]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">本机</div>
                    <div className="truncate text-[11px] text-[var(--muted)]">桌面内置服务</div>
                  </div>
                  {activeNode?.kind === 'local' && <Check size={14} className="shrink-0 text-[var(--primary)]" />}
                </button>
              )}

              {hostedWeb?.hosted && (
                <div className={`flex items-center gap-1 rounded-lg px-2.5 py-2 text-xs transition-colors ${activeNode?.kind === 'same-origin' ? 'bg-[var(--accent)] font-medium' : 'hover:bg-[color-mix(in_oklch,var(--accent)_60%,transparent)]'}`}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeNode?.kind === 'same-origin'}
                    onClick={() => {
                      onSelectNode(savedSameOrigin ?? makeSameOriginNode());
                      setOpen(false);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <Server size={14} className="shrink-0 text-[var(--muted)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate">当前主机</div>
                      <div className="truncate text-[11px] text-[var(--muted)]">
                        {authRequired ? '等待输入访问令牌' : '同源托管 filauncherd'}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    aria-label="配置当前主机令牌"
                    title="更新访问令牌"
                    onClick={() => setShowHostedTokenForm(v => !v)}
                    className="grid h-6 w-6 place-items-center rounded text-[var(--muted)] hover:bg-[var(--background)] hover:text-[var(--foreground)]"
                  >
                    <KeyRound size={12} />
                  </button>
                  {activeNode?.kind === 'same-origin' && <Check size={14} className="shrink-0 text-[var(--primary)]" />}
                </div>
              )}

              {!native && !hostedWeb?.hosted && (
                <button
                  type="button"
                  role="option"
                  aria-selected={activeNode === null}
                  onClick={() => { onSelectNode(null); setOpen(false); }}
                  className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${activeNode === null ? 'bg-[var(--accent)] font-medium' : 'hover:bg-[color-mix(in_oklch,var(--accent)_60%,transparent)]'}`}
                >
                  <Globe size={14} className="shrink-0 text-[var(--muted)]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate">预览模式</div>
                    <div className="truncate text-[11px] text-[var(--muted)]">内置示例数据，不连接服务</div>
                  </div>
                  {activeNode === null && <Check size={14} className="shrink-0 text-[var(--primary)]" />}
                </button>
              )}

              {remoteNodes.map(node => {
                const isSelected = activeNode?.id === node.id;
                const confirming = confirmDeleteId === node.id;
                return (
                  <div
                    key={node.id}
                    className={`rounded-lg px-2.5 py-2 text-xs transition-colors ${isSelected ? 'bg-[var(--accent)]' : 'hover:bg-[color-mix(in_oklch,var(--accent)_60%,transparent)]'}`}
                  >
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => { onSelectNode(node); setOpen(false); }}
                        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      >
                        <Server size={14} className="shrink-0 text-[var(--muted)]" />
                        <div className="min-w-0 flex-1">
                          <div className={`truncate ${isSelected ? 'font-medium' : ''}`}>{node.name}</div>
                          <div className="truncate font-mono text-[10.5px] text-[var(--muted)]">{node.url}</div>
                        </div>
                      </button>
                      <button
                        type="button"
                        aria-label={`编辑节点 ${node.name}`}
                        title="编辑节点"
                        onClick={() => openEditForm(node)}
                        className="grid h-6 w-6 place-items-center rounded text-[var(--muted)] hover:bg-[var(--background)] hover:text-[var(--foreground)]"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        aria-label={`移除节点 ${node.name}`}
                        title="移除节点"
                        onClick={() => setConfirmDeleteId(confirming ? null : node.id)}
                        className="grid h-6 w-6 place-items-center rounded text-[var(--muted)] hover:bg-[var(--background)] hover:text-[var(--destructive)]"
                      >
                        <Trash2 size={12} />
                      </button>
                      {isSelected && <Check size={14} className="shrink-0 text-[var(--primary)]" />}
                    </div>
                    {confirming && (
                      <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2">
                        <span className="text-[11px] text-[var(--warning)]">确认移除「{node.name}」？</span>
                        <div className="flex gap-1">
                          <Button size="sm" variant="destructive" className="h-6 px-2 text-[11px]" onClick={() => handleDeleteNode(node.id)}>
                            确认移除
                          </Button>
                          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => setConfirmDeleteId(null)}>
                            取消
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {formOpen ? (
              <div className="mt-2.5 flex flex-col gap-2 rounded-lg border border-[var(--border)] bg-[var(--background)] p-2.5">
                <div className="flex items-center justify-between">
                  <strong className="text-xs font-medium">{form.editingId ? '编辑远程节点' : '添加远程节点'}</strong>
                  <button
                    type="button"
                    aria-label="关闭编辑表单"
                    onClick={() => { setFormOpen(false); setTestError(''); setTestResult(null); }}
                    className="text-[var(--muted)] hover:text-[var(--foreground)]"
                  >
                    <X size={13} />
                  </button>
                </div>
                <label className="flex flex-col gap-1 text-[11px]">
                  <span className="text-[var(--muted)]">名称</span>
                  <input
                    value={form.name}
                    onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                    placeholder="例如：Linux 构建机"
                    aria-label="节点名称"
                    className="!min-h-0 h-8 rounded-md px-2 text-xs"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px]">
                  <span className="text-[var(--muted)]">服务地址（URL）</span>
                  <input
                    value={form.url}
                    onChange={e => { setForm(f => ({ ...f, url: e.target.value })); setTestResult(null); setTestError(''); }}
                    placeholder="http://127.0.0.1:17650"
                    aria-label="节点服务地址"
                    spellCheck={false}
                    className="!min-h-0 h-8 rounded-md px-2 font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-1 text-[11px]">
                  <span className="text-[var(--muted)]">访问令牌（Bearer Token）</span>
                  <div className="relative flex items-center">
                    <input
                      type={showToken ? 'text' : 'password'}
                      value={form.token}
                      onChange={e => { setForm(f => ({ ...f, token: e.target.value })); setTestResult(null); setTestError(''); }}
                      placeholder="粘贴 daemon-token"
                      aria-label="节点访问令牌"
                      autoComplete="off"
                      className="!min-h-0 h-8 rounded-md px-2 pr-8 font-mono text-xs"
                    />
                    <button
                      type="button"
                      aria-label={showToken ? '隐藏节点令牌' : '显示节点令牌'}
                      onClick={() => setShowToken(s => !s)}
                      className="absolute right-2 text-[var(--muted)] hover:text-[var(--foreground)]"
                    >
                      {showToken ? <EyeOff size={13} /> : <Eye size={13} />}
                    </button>
                  </div>
                </label>

                {testResult && (
                  <div role="status" className="flex items-start gap-1.5 rounded-md border border-[var(--success)] bg-[color-mix(in_oklch,var(--success)_8%,transparent)] px-2 py-1.5 text-[11px] text-[var(--success)]">
                    <CheckCircle2 size={13} className="mt-0.5 shrink-0" />
                    <div>
                      连接成功：{platformLabel(testResult.platform)} · {testResult.mode === 'headless' ? '无头' : '桌面'}
                      {testResult.version ? ` · v${testResult.version}` : ''}
                      {testResult.hostname ? ` · ${testResult.hostname}` : ''}
                    </div>
                  </div>
                )}

                {testError && (
                  <div role="alert" className="rounded-md border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning)_6%,var(--card))] px-2 py-1.5 text-[11px] text-[var(--warning)]">
                    {testError}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
                  <Button type="button" size="sm" variant="outline" disabled={testing || !form.url.trim()} onClick={() => void handleTest()}>
                    {testing && <Loader2 size={12} className="spin" />}
                    测试连接
                  </Button>
                  <div className="flex gap-1.5">
                    <Button type="button" size="sm" variant="outline" onClick={() => handleSaveNode(false)}>
                      保存
                    </Button>
                    <Button type="button" size="sm" variant="default" onClick={() => handleSaveNode(true)}>
                      保存并切换
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-2 border-t border-[var(--border)] pt-2">
                <Button type="button" size="sm" variant="outline" className="w-full" onClick={openAddForm}>
                  <Plus size={13} />
                  添加远程节点
                </Button>
              </div>
            )}

            <div className="mt-2 flex items-start gap-1.5 px-1 text-[10.5px] leading-relaxed text-[var(--muted)]">
              <ShieldCheck size={12} className="mt-0.5 shrink-0 text-[var(--success)]" />
              <span>令牌仅通过 Authorization: Bearer 请求头发送，绝不写入 URL；公网/内网建议搭配 SSH 隧道或 HTTPS 反代。</span>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
