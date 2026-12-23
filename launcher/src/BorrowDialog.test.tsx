import { describe, expect, it } from 'vitest';
import { placementOptionText, placementText, type Placement } from './lib/api';

describe('placement text helpers', () => {
  it('shows the peg revision and recommendation reason in placement text', () => {
    const plan: Placement = { branch: 'trunk', revision: 42, candidates: [],
      selected: { mode: 'switch', slot: 's01', path: 'p', fromBranch: 'a', reason: '工程空闲槽（日期差 10 天）' } };
    const text = placementText(plan);
    expect(text).toContain('a → trunk@42');
    expect(text).toContain('日期差 10 天');
  });

  it('honors an alternate chosen candidate and falls back to the reason when no slot is available', () => {
    const plan: Placement = {
      branch: 'RelPub_S1_20260815',
      selected: { mode: 'switch', slot: 's02', path: 'G:/s02', fromBranch: 'RelPub_S1_20260727', reason: '同系列分支' },
      candidates: [
        { mode: 'switch', slot: 's02', path: 'G:/s02', fromBranch: 'RelPub_S1_20260727' },
        { mode: 'switch', slot: 's03', path: 'G:/s03', fromBranch: 'RelPub_S2_20261106', reason: '日期差 83 天' },
      ],
    };
    expect(placementText(plan)).toContain('同系列分支');
    expect(placementText(plan, plan.candidates[1])).toContain('s03');
    expect(placementText(plan, plan.candidates[1])).toContain('日期差 83 天');
    expect(placementOptionText({ mode: 'create', slot: 's09', path: 'G:/s09' }, 'trunk')).toContain('新建 s09');
    expect(placementText({ branch: 'x', selected: null, candidates: [], reason: '池满，需先释放' })).toBe('池满，需先释放');
  });
});
