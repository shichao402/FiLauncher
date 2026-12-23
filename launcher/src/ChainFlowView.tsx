import { useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, Layers, ShieldAlert } from 'lucide-react';
import {
  buildChainTree,
  lockPolicyLabel,
  type ChainCatalogItem,
  type ChainFlowNode,
  type ChainStep,
} from './lib/api';

function collectSubChainKeys(nodes: readonly ChainFlowNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.kind === 'chain' && node.children.length > 0) {
      out.push(node.key);
      collectSubChainKeys(node.children, out);
    }
  }
  return out;
}

/** 统一嵌套工具链流程树视图：复用于工具链详情页、工具源卡片、定时任务与执行参数弹窗。 */
export function ChainFlowView({
  steps,
  allApps,
  chainId,
  outerValues,
  defaultExpanded = false,
  compact = false,
  onNavigateChain,
  ariaLabel = '工具链执行流程',
}: {
  steps: readonly ChainStep[];
  allApps: readonly ChainCatalogItem[];
  chainId?: string;
  outerValues?: Record<string, string>;
  defaultExpanded?: boolean;
  compact?: boolean;
  onNavigateChain?: (id: string) => void;
  ariaLabel?: string;
}) {
  const tree = useMemo(
    () => buildChainTree(steps, allApps, { chainId, outerValues }),
    [steps, allApps, chainId, outerValues],
  );
  const subChainKeys = useMemo(() => collectSubChainKeys(tree), [tree]);
  const totalAtomic = useMemo(() => tree.reduce((sum, n) => sum + n.atomicCount, 0), [tree]);
  const hasSubChains = subChainKeys.length > 0;

  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => (
    defaultExpanded ? new Set(subChainKeys) : new Set()
  ));

  const allExpanded = hasSubChains && subChainKeys.every(k => expandedKeys.has(k));

  const toggleKey = (key: string) => {
    setExpandedKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    setExpandedKeys(allExpanded ? new Set() : new Set(subChainKeys));
  };

  if (!tree.length) {
    return (
      <div className={`chain-flow${compact ? ' compact' : ''}`} aria-label={ariaLabel}>
        <div className="chain-flow-empty">尚未配置执行步骤</div>
      </div>
    );
  }

  const renderNode = (node: ChainFlowNode, prefix: string, depth: number) => {
    const num = prefix ? `${prefix}.${node.index}` : `${node.index}`;
    const isSub = node.kind === 'chain';
    const isExpanded = isSub && expandedKeys.has(node.key);

    if (isSub) {
      return (
        <div
          key={node.key}
          className={`chain-node chain-subchain${isExpanded ? ' expanded' : ''}`}
          data-depth={depth}
        >
          <div className="chain-node-row">
            <button
              type="button"
              className="chain-toggle"
              aria-expanded={isExpanded}
              aria-label={`${isExpanded ? '收起' : '展开'}子链 ${node.label}`}
              onClick={() => toggleKey(node.key)}
            >
              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            <span className="chain-step-num">{num}</span>
            <Layers size={13} className="chain-sub-icon" />
            <strong className="chain-node-label" title={node.description || node.id}>{node.label}</strong>
            <span className="badge ready">子链 · {node.atomicCount} 步</span>
            {node.internal && !compact && <span className="chain-internal-tag">内部</span>}
            {node.bindings.length > 0 && (
              <span className="chain-pills">
                {node.bindings.map((b, i) => (
                  <span key={`${b.key}-${i}`} className={`chain-pill ${b.kind}`} title={`${b.key}: ${b.value}`}>
                    {b.display}
                  </span>
                ))}
              </span>
            )}
            {node.recoveries.length > 0 && (
              <span className="chain-pills">
                {node.recoveries.map((r, i) => (
                  <span key={`${r.code}-${i}`} className="chain-pill recovery" title={`错误码 ${r.code}`}>
                    <ShieldAlert size={11} />
                    {r.display}
                  </span>
                ))}
              </span>
            )}
            {node.lockPolicy && (
              <span className="chain-pill lock" title="本步骤覆写了文件锁处理策略">
                锁：{lockPolicyLabel(node.lockPolicy)}
              </span>
            )}
            {onNavigateChain && (
              <button
                type="button"
                className="chain-nav-btn"
                title={`跳转编辑子链 ${node.label}`}
                onClick={() => onNavigateChain(node.id)}
              >
                <ArrowUpRight size={12} />
                编辑
              </button>
            )}
          </div>
          {isExpanded && (
            <div className="chain-children" role="group" aria-label={`${node.label} 子步骤`}>
              {node.children.length > 0
                ? node.children.map(child => renderNode(child, num, depth + 1))
                : <div className="chain-flow-empty">该子链尚未配置步骤</div>}
            </div>
          )}
        </div>
      );
    }

    return (
      <div
        key={node.key}
        className={`chain-node chain-atomic${node.kind === 'missing' || node.kind === 'cycle' ? ' warn' : ''}`}
        data-depth={depth}
      >
        <div className="chain-node-row">
          <span className="chain-step-num">{num}</span>
          <span className="chain-node-label" title={node.description || node.id}>{node.label}</span>
          {node.kind === 'missing' && <span className="badge warn">工具不存在</span>}
          {node.kind === 'cycle' && <span className="badge warn">循环引用</span>}
          {node.rawParams && (
            <code className="chain-pill use" title={`附加参数：${node.rawParams}`}>
              {node.rawParams}
            </code>
          )}
          {node.bindings.length > 0 && (
            <span className="chain-pills">
              {node.bindings.map((b, i) => (
                <span key={`${b.key}-${i}`} className={`chain-pill ${b.kind}`} title={`${b.key}: ${b.value}`}>
                  {b.display}
                </span>
              ))}
            </span>
          )}
          {node.recoveries.length > 0 && (
            <span className="chain-pills">
              {node.recoveries.map((r, i) => (
                <span key={`${r.code}-${i}`} className="chain-pill recovery" title={`错误码 ${r.code}`}>
                  <ShieldAlert size={11} />
                  {r.display}
                </span>
              ))}
            </span>
          )}
          {node.lockPolicy && (
            <span className="chain-pill lock" title="本步骤覆写了文件锁处理策略">
              锁：{lockPolicyLabel(node.lockPolicy)}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className={`chain-flow${compact ? ' compact' : ''}`} aria-label={ariaLabel}>
      <div className="chain-flow-head">
        <span className="chain-flow-summary">
          {hasSubChains
            ? `顶层 ${tree.length} 步 · 共 ${totalAtomic} 个原子步骤`
            : `共 ${totalAtomic} 个原子步骤`}
        </span>
        {hasSubChains && (
          <button type="button" className="text-action chain-toggle-all" onClick={toggleAll}>
            {allExpanded ? '收起子链' : '展开全部子链'}
          </button>
        )}
      </div>
      <div className="chain-flow-body">
        {tree.map(node => renderNode(node, '', 0))}
      </div>
    </div>
  );
}
