// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as launcher from '../lib/api';
import Palette from './Palette';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })),
  });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

function mockPlan() {
  const previewApi = launcher.api;
  const placement:launcher.Placement = {branch:'hotfix-1',candidates:[],selected:{
    mode:'switch',slot:'s04',path:'E:/Pool-Full/slots/s04',fromBranch:'trunk'}};
  vi.spyOn(launcher,'finishTask').mockResolvedValue({placement});
  return vi.spyOn(launcher,'api').mockImplementation(async <T,>(method:string,route:string,body?:unknown):Promise<T>=>{
    if(route==='/api/copies/plan')return {taskId:'plan-id'} as T;
    if(route==='/api/projects/sample-4/directory')return {taskId:'open-id'} as T;
    return previewApi<T>(method,route,body);
  });
}

const input = () => screen.getByTestId('palette-query') as HTMLInputElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const options = () => screen.queryAllByRole('option').map(o => o.querySelector('strong')?.textContent);

describe('quick launch palette', () => {
  it('uses a real editable input so paste, select-all and caret work natively', async () => {
    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);
    const el = input();
    expect(el.tagName).toBe('INPUT');
    expect(el.readOnly).toBe(false);
    expect(el.disabled).toBe(false);
    type('s2 u');
    expect(el.value).toBe('s2 u');
  });
  it('shows the usage hint, then candidates for the typed fragments', async () => {
    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);
    type('t r');
    expect(input().value).toBe('t r');
    await waitFor(() => expect(options()).toEqual(['Rider · MyProject', 'Rider · trunk']));
    expect(screen.getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1].getAttribute('aria-selected')).toBe('true');
  });
  it('keeps the panel open with the reason when the request is refused', async () => {
    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);
    type('main r');
    await waitFor(() => expect(options()).toEqual(['Rider · main']));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain('界面预览');
    expect(localStorage.getItem('filauncher.palette.history')).toBeNull();
  });
  it('binds the placement slot directly, with no confirmation', async () => {
    const call = mockPlan();
    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);
    type('hotfix d');
    fireEvent.keyDown(window,{key:'Enter'});
    await waitFor(()=>expect(call).toHaveBeenCalledWith('POST','/api/projects/sample-4/directory',{approvedSlot:'s04',approvedPath:'E:/Pool-Full/slots/s04'}));
    expect(call).toHaveBeenCalledWith('POST','/api/copies/plan',{poolId:'pool-b',branch:'hotfix-1',purpose:'open'});
    expect(screen.queryByRole('button',{name:/确认|同意/})).toBeNull();
    await waitFor(()=>expect(input().value).toBe(''));
  });
  it('sanitizes pasted text and IME composition, ignoring unusable characters', async () => {
    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);
    type('s2x\n中!');
    expect(input().value).toBe('s2x');
    fireEvent.compositionStart(input());
    fireEvent.change(input(), { target: { value: 's2 w中' } });
    fireEvent.compositionEnd(input());
    expect(input().value).toBe('s2 w');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(input().value).toBe('');
  });
  it('lists recent pairs on empty input and marks unusable ones', async () => {
    localStorage.setItem('filauncher.palette.history', JSON.stringify({ 'sample-2|cursor': 2, 'sample-3|rider': 1 }));
    render(<Palette />);
    await screen.findByText('最近使用');
    expect(options()).toEqual(['Cursor · trunk', 'Rider · feat-alpha']);
    expect(screen.getAllByRole('option')[1].getAttribute('aria-disabled')).toBe('true');
  });

  it('enters keyboard-only step 2 for parameterized tools: Enter advances and submits on last field, Esc goes back', async () => {
    localStorage.setItem('filauncher.param.history', JSON.stringify({
      values: { builder: { mode: [{ value: 'bbb', usedAt: 2000 }] } },
      lastRun: { builder: { mode: 'bbb' } },
    }));
    const previewApi = launcher.api;
    const call = vi.spyOn(launcher, 'api').mockImplementation(async <T,>(method: string, route: string, body?: unknown): Promise<T> => {
      if (route === '/api/settings') {
        const base = await previewApi<launcher.Settings>(method, route, body);
        return {
          ...base,
          apps: [
            ...base.apps,
            {
              id: 'helper-modes',
              label: '模式枚举器',
              command: 'python modes.py',
              cwd: '{projectRoot}',
              track: '',
              console: false,
              helper: true,
            },
            {
              id: 'builder',
              label: 'Builder',
              command: 'python build.py',
              params: '--mode {mode} --tag {tag}',
              cwd: '{projectRoot}',
              track: '',
              console: false,
              paramDefs: [
                {
                  name: 'mode',
                  label: '模式',
                  required: true,
                  allowCustom: false,
                  options: [{ value: 'aaa', label: 'Alpha' }, { value: 'bbb', label: 'Beta' }],
                  provider: 'helper-modes',
                },
                {
                  name: 'tag',
                  label: '标签',
                  required: false,
                  allowCustom: true,
                },
              ],
            },
          ],
        } as T;
      }
      if (route === '/api/projects') {
        const list = await previewApi<launcher.Project[]>(method, route, body);
        return list.map(p => (p.id === 'sample-2' ? { ...p, buttons: [...p.buttons, 'builder', 'helper-modes'] } : p)) as T;
      }
      if (route === '/api/param-options') {
        return { options: [{ value: 'ccc', label: 'Gamma' }] } as T;
      }
      if (route === '/api/projects/sample-2/open') {
        return { taskId: 'open-builder' } as T;
      }
      return previewApi<T>(method, route, body);
    });

    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);

    // 辅助工具不会出现在快速启动候选里
    type('trunk m');
    await waitFor(() => expect(options().every(x => !x?.includes('模式枚举器'))).toBe(true));

    // 选中带参工具 Builder -> 进入 Step 2
    type('trunk bu');
    await waitFor(() => expect(options()).toEqual(['Builder · 参数 · trunk']));
    fireEvent.keyDown(window, { key: 'Enter' });

    const paramInput = await screen.findByTestId('palette-param-input') as HTMLInputElement;
    // 预填上次使用的 bbb，且动态候选 Gamma 也合并进来，MRU 历史排第一
    await waitFor(() => expect(paramInput.value).toBe('bbb'));
    await waitFor(() => expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([
      expect.stringContaining('Beta'),
      expect.stringContaining('Alpha'),
      expect.stringContaining('Gamma'),
    ]));

    // 按 Esc 返回 Step 1 并保留搜索词
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(input().value).toBe('trunk bu'));

    // 再次 Enter 进入 Step 2，按 ↓ 两次选中动态候选 Gamma，Enter 跳到第二个参数「标签」
    fireEvent.keyDown(window, { key: 'Enter' });
    await screen.findByTestId('palette-param-input');
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(3));
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });

    // 切换到第二个参数（2 / 2），手动输入值后按 Enter 直接提交
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy());
    const tagInput = screen.getByTestId('palette-param-input') as HTMLInputElement;
    fireEvent.change(tagInput, { target: { value: 'v1.2' } });
    fireEvent.keyDown(window, { key: 'Enter' });

    await waitFor(() => expect(call).toHaveBeenCalledWith('POST', '/api/projects/sample-2/open', {
      appId: 'builder',
      paramValues: { mode: 'ccc', tag: 'v1.2' },
      approvedSlot: '',
      approvedPath: '',
    }));
  });

  it('runs a standalone tool by picking target project/directory and params in step 2', async () => {
    const previewApi = launcher.api;
    const call = vi.spyOn(launcher, 'api').mockImplementation(async <T,>(method: string, route: string, body?: unknown): Promise<T> => {
      if (route === '/api/settings') {
        const base = await previewApi<launcher.Settings>(method, route, body);
        return {
          ...base,
          apps: [
            ...base.apps,
            {
              id: 'git-tool',
              label: 'Git 工具',
              category: 'general',
              projectTarget: 'required',
              command: 'python toolset.py',
              params: 'git-tool --project-root {projectRoot} --action {action}',
              cwd: '{projectRoot}',
              track: '',
              console: true,
              paramDefs: [
                { name: 'action', label: '操作', required: true, allowCustom: false, options: [{ value: 'status', label: '状态' }, { value: 'pull', label: '拉取' }], default: 'status' },
              ],
            },
          ],
        } as T;
      }
      if (route === '/api/apps/git-tool/run') {
        return { taskId: 'standalone-git' } as T;
      }
      return previewApi<T>(method, route, body);
    });

    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);

    type('git');
    await waitFor(() => expect(options()).toEqual(['Git 工具 · 参数 · 独立工具']));
    fireEvent.keyDown(window, { key: 'Enter' });

    // Step 2 第 1 项是目标工程/目录（1 / 2），直接输入自定义绝对路径后 Enter
    const targetInput = await screen.findByTestId('palette-param-input') as HTMLInputElement;
    expect(screen.getByText('1 / 2')).toBeTruthy();
    fireEvent.change(targetInput, { target: { value: 'D:/workspace/SampleReader' } });
    fireEvent.keyDown(window, { key: 'Enter' });

    // 第 2 项是操作（2 / 2），默认 status，按 ↓ 选中 pull 后 Enter 提交
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeTruthy());
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });

    await waitFor(() => expect(call).toHaveBeenCalledWith('POST', '/api/apps/git-tool/run', {
      projectRoot: 'D:/workspace/SampleReader',
      paramValues: { action: 'pull' },
    }));
  });

  it('plans isolated copy slots for unmounted multi-open cards and refuses pending cards', async () => {
    const previewApi = launcher.api;
    const multiOpen: Partial<launcher.Project> = {
      id: 'multi-1', origin: 'pool', poolId: 'pool-b', poolRoot: 'E:/demo-pool-full',
      branch: 'RelPub_S2_20261106', name: '结算排查', copyId: 'c1a2b3c4',
      pinnedSlot: true, linkName: 'settle-check', customName: true,
      inspection: { state: 'unmounted', reason: '分支未挂槽' },
      effectiveButtons: ['cursor'], buttons: ['cursor'], tags: [], pinned: false,
    };
    const pending: Partial<launcher.Project> = {
      ...multiOpen, id: 'pending-1', name: '待分配卡', copyPending: true,
      inspection: { state: 'unchecked', reason: '独立槽位尚未就绪' },
    };
    const call = vi.spyOn(launcher, 'api').mockImplementation(async <T,>(method: string, route: string, body?: unknown): Promise<T> => {
      if (route === '/api/projects') {
        const base = await previewApi<launcher.Project[]>(method, route, body);
        return [...base, multiOpen as launcher.Project, pending as launcher.Project] as T;
      }
      if (route === '/api/copies/plan') return { taskId: 'plan-copy-id' } as T;
      if (route.startsWith('/api/projects/multi-1/')) return { taskId: 'open-id' } as T;
      return previewApi<T>(method, route, body);
    });
    vi.spyOn(launcher, 'finishTask').mockResolvedValue({ placement: {
      branch: 'RelPub_S2_20261106', candidates: [],
      selected: { mode: 'switch', slot: 's09', path: 'E:/slots/s09' },
    } } as never);

    render(<Palette />);
    await screen.findByText(/只输入分支会列出它能打开的应用/);

    // 未挂槽的多开卡打开时按独立副本实例做放置计划（不能 purpose:open 撞主槽）
    type('结算排查 d');
    await waitFor(() => expect(options().some(o => o?.includes('目录'))).toBe(true));
    const targetOption = screen.getAllByRole('option').find(o => o.textContent?.includes('结算排查') && o.textContent?.includes('目录'));
    expect(targetOption).toBeTruthy();
    fireEvent.click(targetOption!);
    await waitFor(() => expect(call).toHaveBeenCalledWith('POST', '/api/copies/plan', {
      poolId: 'pool-b', branch: 'RelPub_S2_20261106', purpose: 'copy', planCopy: 'c1a2b3c4',
    }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('POST', '/api/projects/multi-1/directory', expect.objectContaining({
      approvedSlot: 's09', approvedPath: 'E:/slots/s09',
    })));
  });
});
