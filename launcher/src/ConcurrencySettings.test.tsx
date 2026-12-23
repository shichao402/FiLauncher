// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ConcurrencySettings, ToolConcurrencyPicker } from './ConcurrencySettings';
import { previewSettings, type Settings } from './lib/api';

afterEach(cleanup);

function ConcurrencyHarness({ initial }: { initial: Settings }) {
  const [draft, setDraft] = useState(initial);
  return (
    <>
      <ConcurrencySettings
        draft={draft}
        setDraft={setDraft}
        view={{
          limits: draft.concurrency ?? {},
          keys: [
            { key: 'unity-warmup', limit: 3, configured: true, active: 2, waiting: 1, activeTasks: ['t1', 't2'], waitingTasks: ['t3'] },
          ],
          workingTotal: 2,
          maxWorking: 16,
          waitingTotal: 1,
        }}
      />
      <pre data-testid="conc-json">{JSON.stringify(draft.concurrency)}</pre>
    </>
  );
}

function PickerHarness({ initial }: { initial: Settings }) {
  const [draft, setDraft] = useState(initial);
  const profile = draft.apps[0];
  return (
    <>
      <ToolConcurrencyPicker
        profile={profile}
        draft={draft}
        setDraft={setDraft}
        updateProfile={patch => setDraft({ ...draft, apps: draft.apps.map(a => (a.id === profile.id ? { ...a, ...patch } : a)) })}
      />
      <pre data-testid="picker-state">{JSON.stringify({ app: profile.concurrency ?? [], map: draft.concurrency })}</pre>
    </>
  );
}

describe('ConcurrencySettings', () => {
  it('displays live occupancy, edits limits, adds and deletes keys', () => {
    const initial: Settings = {
      ...structuredClone(previewSettings),
      concurrency: { 'unity-warmup': 3 },
      apps: previewSettings.apps.map((a, i) => (i === 1 ? { ...a, concurrency: ['unity-warmup'] } : a)),
    };
    render(<ConcurrencyHarness initial={initial} />);

    expect(screen.getByText('2/3 · 1 排队')).toBeTruthy();
    expect(screen.getByText(/引用工具：Cursor/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('unity-warmup 最大并发数'), { target: { value: '4' } });
    expect(JSON.parse(screen.getByTestId('conc-json').textContent || '{}')).toEqual({ 'unity-warmup': 4 });

    fireEvent.change(screen.getByLabelText('新增并发 key'), { target: { value: 'svn-io' } });
    fireEvent.change(screen.getByLabelText('新增并发上限'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /添加/ }));
    expect(JSON.parse(screen.getByTestId('conc-json').textContent || '{}')).toEqual({ 'unity-warmup': 4, 'svn-io': 2 });

    fireEvent.click(screen.getByLabelText('删除配额 svn-io'));
    expect(JSON.parse(screen.getByTestId('conc-json').textContent || '{}')).toEqual({ 'unity-warmup': 4 });
  });

  it('quick-creates a brand-new concurrency key from the tool editor and writes into the central table', () => {
    const initial: Settings = {
      ...structuredClone(previewSettings),
      concurrency: { 'svn-io': 2 },
    };
    render(<PickerHarness initial={initial} />);

    const combo = screen.getByLabelText('选择或新建并发配额 key');
    fireEvent.change(combo, { target: { value: 'unity-warmup' } });
    fireEvent.click(screen.getByRole('option', { name: /使用输入值：unity-warmup/ }));

    const limitInput = screen.getByLabelText('新并发 key 上限');
    fireEvent.change(limitInput, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /绑定并写入配额表/ }));

    const state = JSON.parse(screen.getByTestId('picker-state').textContent || '{}');
    expect(state.app).toEqual(['unity-warmup']);
    expect(state.map).toEqual({ 'svn-io': 2, 'unity-warmup': 3 });

    fireEvent.click(screen.getByLabelText('移除并发 key unity-warmup'));
    const after = JSON.parse(screen.getByTestId('picker-state').textContent || '{}');
    expect(after.app).toEqual([]);
    expect(after.map).toEqual({ 'svn-io': 2, 'unity-warmup': 3 });
  });
});
