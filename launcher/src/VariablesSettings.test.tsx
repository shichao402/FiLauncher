// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { VariablesSettings } from './VariablesSettings';
import { previewDeps, previewSettings } from './lib/api';

afterEach(() => cleanup());

describe('变量速查分层', () => {
  it('按 L0-L3 四层分组，并标明 L2/L3 按可用实例叠加', () => {
    render(<VariablesSettings settings={previewSettings} projects={[]} deps={previewDeps} />);
    for (const title of ['L0 全局运行时', 'L1 工程层', 'L2 池层', 'L3 槽层']) {
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    }
    expect(screen.getByText(/上下文里拿到池实例时叠加/)).toBeTruthy();
    expect(screen.getByText(/上下文里拿到槽实例时叠加/)).toBeTruthy();
    expect(screen.queryByText('{poolKind}')).toBeNull();
    expect(screen.getByText('{pool.*}')).toBeTruthy();
    expect(screen.getByText('{slot.*}')).toBeTruthy();
  });

  it('运行时注入的变量显示为中性说明而不是暂无可用值', () => {
    render(<VariablesSettings settings={previewSettings} projects={[]} deps={previewDeps} />);
    const marks = screen.getAllByText('（运行时注入）');
    expect(marks.length).toBeGreaterThanOrEqual(5);
    const cell = marks[0].closest('.var-value') as HTMLElement;
    expect(cell.className).toContain('is-injected');
    expect(cell.className).not.toContain('is-empty');
  });
});
