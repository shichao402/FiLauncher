import { Copy, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { Button } from './components/ui/button';
import type { SkillIdeStatus, SkillsView } from './lib/api';

const STATUS_META: Record<
  SkillIdeStatus['status'],
  { label: (ide: SkillIdeStatus) => string; tone: string }
> = {
  'up-to-date': {
    label: ide => `已同步${ide.installedVersion ? ` v${ide.installedVersion}` : ''}`,
    tone: 'ready',
  },
  outdated: {
    label: ide => `待更新${ide.installedVersion ? `（当前 v${ide.installedVersion}）` : ''}`,
    tone: 'blocked',
  },
  changed: {
    label: () => '内容有变更',
    tone: 'blocked',
  },
  legacy: {
    label: () => '旧版/外部托管',
    tone: 'blocked',
  },
  missing: {
    label: () => '未安装',
    tone: 'blocked',
  },
  newer: {
    label: ide => `更高版本${ide.installedVersion ? ` v${ide.installedVersion}` : ''}`,
    tone: 'info',
  },
  disabled: {
    label: ide => (ide.installed ? '已停用（保留残留）' : '未启用'),
    tone: 'unchecked',
  },
};

export function SkillsSettings({
  view,
  busy,
  onRefresh,
  onSyncAll,
  onSaveConfig,
  onCopy,
}: {
  view: SkillsView | null;
  busy: boolean;
  onRefresh: () => Promise<unknown>;
  onSyncAll: () => Promise<unknown>;
  onSaveConfig: (patch: { autoUpdate?: boolean; targets?: string[] }) => Promise<unknown>;
  onCopy: (text: string) => void;
}) {
  if (!view) {
    return (
      <p className="muted">
        <Loader2 size={13} className="spin" /> 正在读取 Skill 同步状态…
      </p>
    );
  }

  const primarySkill = view.skills[0];
  const hasTargets = view.targets.length > 0;
  const summaryTone = !hasTargets ? 'unchecked' : view.needsUpdate ? 'blocked' : 'ready';
  const summaryText = !hasTargets
    ? '未选择同步目标'
    : view.needsUpdate
      ? `${view.outdatedCount} 项待更新`
      : '全部最新';

  const toggleIde = (ideId: string, checked: boolean) => {
    const orderedIds = view.ides.map(i => i.id);
    const nextSet = new Set(view.targets);
    if (checked) nextSet.add(ideId);
    else nextSet.delete(ideId);
    const nextTargets = orderedIds.filter(id => nextSet.has(id));
    void onSaveConfig({ targets: nextTargets });
  };

  return (
    <>
      <div className="settings-card">
        <h2>
          内置 Skill（{primarySkill?.name ?? 'filauncher'}）
          <span className="badge info">v{view.appVersion}</span>
          <span className={`badge ${summaryTone}`}>{summaryText}</span>
        </h2>
        <p>
          来源：<code>{view.sourceDir}</code>
          {primarySkill ? ` · 包含 ${primarySkill.fileCount} 个文件` : ' · 未检测到内置 Skill 文件'}
        </p>
        {primarySkill?.description && <p>{primarySkill.description}</p>}
        <label className="check-row" style={{ margin: '12px 0' }}>
          <input
            type="checkbox"
            checked={view.autoUpdate}
            disabled={busy}
            onChange={e => void onSaveConfig({ autoUpdate: e.target.checked })}
          />
          新版本启动时自动检查并更新 Skill
        </label>
        <div className="skills-summary-actions">
          <Button
            size="sm"
            variant="default"
            disabled={busy || !hasTargets || !view.sourceAvailable}
            onClick={() => void onSyncAll()}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
            立即更新 Skill
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void onRefresh()}>
            <RefreshCw size={14} />
            刷新状态
          </Button>
        </div>
      </div>

      <div className="settings-card">
        <h2>同步目标（User 级别目录）</h2>
        <p>
          勾选即自动安装到对应 IDE 的用户级 Skill 目录；取消勾选会立即整目录删除。未检测到的 IDE 也允许手动勾选。
        </p>
        <div className="skills-ide-list">
          {view.ides.map(ide => {
            const meta = STATUS_META[ide.status];
            return (
              <div className="skills-ide-row" key={ide.id}>
                <div className="skills-ide-head">
                  <label className="check-row">
                    <input
                      type="checkbox"
                      aria-label={`同步到 ${ide.label}`}
                      checked={ide.enabled}
                      disabled={busy}
                      onChange={e => toggleIde(ide.id, e.target.checked)}
                    />
                    <strong>{ide.label}</strong>
                  </label>
                  <span className={`badge ${ide.detected ? 'ready' : 'unchecked'}`}>
                    {ide.detected ? '已检测到' : '未检测到'}
                  </span>
                  <span className={`badge ${meta.tone}`}>{meta.label(ide)}</span>
                </div>
                <div className="skills-ide-path">
                  <code title={ide.targetDir}>{ide.targetDir}</code>
                  <button
                    type="button"
                    aria-label={`复制 ${ide.label} Skill 目录`}
                    title="复制目录路径"
                    onClick={() => onCopy(ide.targetDir)}
                  >
                    <Copy size={13} />
                  </button>
                </div>
                {ide.error && (
                  <div role="alert" className="error-box" style={{ marginTop: 8, marginBottom: 0 }}>
                    {ide.error}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="info-box">
        更新采用<strong>目录级原子替换</strong>：先在同级暂存目录写入完整新版本与元数据，再整目录删除旧目录并替换就位，避免遗留陈旧文件。启动自动检查仅更新缺失、旧版/外部托管、版本更低或内容变更的目标，不会自动降级更高版本。
      </div>
    </>
  );
}
