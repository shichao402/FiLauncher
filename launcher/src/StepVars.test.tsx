// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StepVars, type StepVarsValue } from './StepVars';
import { VARIABLE_SUGGESTIONS } from './lib/api';

afterEach(() => cleanup());

function setup(initial:StepVarsValue={}) {
  const onChange=vi.fn();
  render(<StepVars vars={['xxx1','xxx2','xxx3']} value={initial} onChange={onChange}/>);
  return {onChange};
}

describe('StepVars variable bindings', () => {
  it('renders a row per declared var and writes back the ignore array', () => {
    const {onChange}=setup();
    expect(screen.getByLabelText('变量 xxx1')).toBeTruthy();
    expect(screen.getByLabelText('变量 xxx2')).toBeTruthy();
    expect(screen.getByLabelText('变量 xxx3')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('xxx1 忽略'));
    expect(onChange).toHaveBeenLastCalledWith({ignore:['xxx1']});
  });

  it('accumulates multiple ignored vars and can un-ignore', () => {
    const {onChange}=setup({ignore:['xxx1']});
    fireEvent.click(screen.getByLabelText('xxx2 忽略'));
    expect(onChange).toHaveBeenLastCalledWith({ignore:['xxx1','xxx2']});
  });

  it('selects a source variable into use and clears it when emptied', () => {
    const {onChange}=setup();
    fireEvent.change(screen.getByLabelText('xxx1 来源变量'), {target:{value:'pool.abcX'}});
    expect(onChange).toHaveBeenLastCalledWith({use:{xxx1:'pool.abcX'}});
  });

  it('use and literal are mutually exclusive', () => {
    const {onChange}=setup({use:{xxx1:'pool.PresetBranches'}});
    fireEvent.change(screen.getByLabelText('xxx1 字面量'), {target:{value:'hello'}});
    expect(onChange).toHaveBeenLastCalledWith({literal:{xxx1:'hello'}});
  });

  it('writing a literal clears use for the same var', () => {
    const {onChange}=setup({literal:{xxx1:'hello'},use:{xxx2:'slot.abc1'}});
    fireEvent.change(screen.getByLabelText('xxx1 来源变量'), {target:{value:'branch'}});
    expect(onChange).toHaveBeenLastCalledWith({use:{xxx2:'slot.abc1',xxx1:'branch'},literal:undefined});
  });

  it('disables source and literal inputs when ignored', () => {
    setup({ignore:['xxx2']});
    expect((screen.getByLabelText('xxx2 来源变量') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('xxx2 字面量') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('xxx1 来源变量') as HTMLInputElement).disabled).toBe(false);
  });

  it('exposes flat launch vars and pool/slot namespace examples as suggestions', () => {
    setup();
    expect(VARIABLE_SUGGESTIONS).toContain('pool.PresetBranches');
    expect(VARIABLE_SUGGESTIONS).toContain('pool.RootPath');
    expect(VARIABLE_SUGGESTIONS).toContain('slot.Id');
    expect(VARIABLE_SUGGESTIONS).not.toContain('poolRoot');
    expect(VARIABLE_SUGGESTIONS).not.toContain('slotId');
    expect(VARIABLE_SUGGESTIONS).toContain('pool.SvnRoot');
    expect(VARIABLE_SUGGESTIONS).toContain('slot.bind_svn_branch');
    const sourceInput = screen.getByLabelText('xxx1 来源变量');
    expect(sourceInput.getAttribute('role')).toBe('combobox');
    fireEvent.click(sourceInput);
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.getByText('pool.PresetBranches')).toBeTruthy();
  });
});
