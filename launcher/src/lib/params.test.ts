import { describe, expect, it } from 'vitest';
import type { ParamDef, ParamHistory } from './api';
import {
  allowsCustomInput,
  filterParamOptions,
  formatStaticOptionsText,
  hasInteractiveParams,
  initialParamValues,
  mergeParamOptions,
  parseStaticOptionsText,
  recordParamHistoryInMemory,
  validateParamValues,
} from './params';

describe('tool params helpers', () => {
  it('merges MRU history ahead of static and dynamic options without duplicates', () => {
    const def: ParamDef = {
      name: 'type',
      options: [
        { value: 'aaa', label: '模式 A', desc: '静态说明' },
        { value: 'bbb', label: '模式 B' },
      ],
    };
    const merged = mergeParamOptions(
      def,
      [
        { value: 'bbb', label: '重复应被静态优先保留' },
        { value: 'ccc', label: '动态 C', desc: '来自辅助工具' },
      ],
      [
        { value: 'custom-old', usedAt: 100 },
        { value: 'bbb', usedAt: 300 },
        { value: 'ccc', usedAt: 200 },
      ],
    );
    expect(merged.map(o => [o.value, o.source, o.label])).toEqual([
      ['bbb', 'history', '模式 B'],
      ['ccc', 'history', '动态 C'],
      ['custom-old', 'history', undefined],
      ['aaa', 'static', '模式 A'],
    ]);
  });

  it('filters options and prepends custom entry when custom input is allowed', () => {
    const def: ParamDef = { name: 'mode', options: [{ value: 'aaa', label: 'Alpha' }, { value: 'bbb', label: 'Beta' }] };
    const merged = mergeParamOptions(def);
    expect(filterParamOptions(merged, 'alp', false).map(o => o.value)).toEqual(['aaa']);
    const customList = filterParamOptions(merged, 'zzz', true);
    expect(customList[0]).toMatchObject({ value: 'zzz', source: 'custom' });
    // Exact match should not add duplicate custom row
    expect(filterParamOptions(merged, 'aaa', true).map(o => [o.value, o.source])).toEqual([['aaa', 'static']]);
  });

  it('computes initial values by priority: lastRun > latest history > rendered default > empty', () => {
    const defs: ParamDef[] = [
      { name: 'a', default: 'def-a' },
      { name: 'b', default: 'def-b' },
      { name: 'c', default: 'branch-{branch}' },
      { name: 'd' },
    ];
    const history: ParamHistory = {
      lastRun: { build: { a: 'last-a' } },
      values: { build: { b: [{ value: 'hist-b', usedAt: 500 }] } },
    };
    expect(initialParamValues('build', defs, history, { branch: 'trunk' })).toEqual({
      a: 'last-a',
      b: 'hist-b',
      c: 'branch-trunk',
      d: '',
    });
  });

  it('prefers live dynamic context defaults over history and isolates non-context params by projectId', () => {
    const defs: ParamDef[] = [
      { name: 'type', default: '{workcopy.type}' },
      { name: 'branch', default: '{branch}' },
      { name: 'preset', default: 'default-preset' },
    ];
    const history: ParamHistory = {
      lastRun: { prep: { type: 'full', branch: 'trunk', preset: 'proj-a-preset' } },
      lastRunByProject: {
        'proj-a': { prep: { type: 'full', branch: 'trunk', preset: 'proj-a-preset' } },
      },
      values: { prep: { type: [{ value: 'full', usedAt: 999 }] } },
    };
    // 精简池 proj-b 上打开：动态上下文 workcopy.type/branch 始终优先，静态默认不被 proj-a 污染
    expect(initialParamValues('prep', defs, history, { 'workcopy.type': 'tiny', branch: 'App_Daily' }, 'proj-b')).toEqual({
      type: 'tiny',
      branch: 'App_Daily',
      preset: 'default-preset',
    });
    // 回到 proj-a 上打开：静态参数命中断面工程专属历史，动态参数仍走当前上下文
    expect(initialParamValues('prep', defs, history, { 'workcopy.type': 'full', branch: 'trunk' }, 'proj-a')).toEqual({
      type: 'full',
      branch: 'trunk',
      preset: 'proj-a-preset',
    });
  });

  it('validates required and strict-choice parameters with dynamic-failure fallback', () => {
    const defs: ParamDef[] = [
      { name: 'type', label: '类型', required: true, allowCustom: false, options: [{ value: 'aaa' }, { value: 'bbb' }] },
      { name: 'target', label: '目标', required: false, allowCustom: false, provider: 'list-targets' },
    ];
    expect(validateParamValues(defs, { type: '', target: '' })?.paramName).toBe('type');
    expect(validateParamValues(defs, { type: 'zzz', target: '' })?.paramName).toBe('type');
    expect(validateParamValues(defs, { type: 'aaa', target: '' })).toBeNull();
    // 动态候选正常返回时拒绝候选外的值
    expect(validateParamValues(defs, { type: 'aaa', target: 'unknown' }, { target: [{ value: 'win64' }] })?.paramName).toBe('target');
    // 动态获取失败时自动降级允许手动输入
    expect(allowsCustomInput(defs[1], true)).toBe(true);
    expect(validateParamValues(defs, { type: 'aaa', target: 'manual' }, {}, { target: 'timeout' })).toBeNull();
  });

  it('parses and formats static options text round-trip', () => {
    const opts = parseStaticOptionsText('aaa | 模式A | 说明A\nbbb\naaa | duplicate\n');
    expect(opts).toEqual([
      { value: 'aaa', label: '模式A', desc: '说明A' },
      { value: 'bbb' },
    ]);
    expect(formatStaticOptionsText(opts)).toBe('aaa | 模式A | 说明A\nbbb');
  });

  it('records param history in MRU order and caps at 20 items', () => {
    let h: ParamHistory = { values: {}, lastRun: {} };
    for (let i = 0; i < 25; i++) {
      h = recordParamHistoryInMemory(h, 'tool', { p: `v${i}` }, 1000 + i);
    }
    expect(h.values.tool.p).toHaveLength(20);
    expect(h.values.tool.p[0]).toEqual({ value: 'v24', usedAt: 1024 });
    // Reusing an older value promotes it to the front
    h = recordParamHistoryInMemory(h, 'tool', { p: 'v10' }, 2000);
    expect(h.values.tool.p[0]).toEqual({ value: 'v10', usedAt: 2000 });
    expect(h.lastRun.tool.p).toBe('v10');
    expect(hasInteractiveParams({ paramDefs: [{ name: 'p' }] })).toBe(true);
    expect(hasInteractiveParams({ paramDefs: [] })).toBe(false);
  });
});
