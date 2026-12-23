// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProjectRow } from './App';
import { depsIssue, previewDeps, type DepsView, type Profile, type Project, type Task } from './lib/api';

afterEach(cleanup);
const project:Project = {id:'full-pub',poolId:'pool-b',poolRoot:'E:/demo-pool-full',branch:'RelPub_S2_20261106',name:'RelPub_S2_20261106',tags:[],buttons:['rider','cmake-generate'],pinned:false,
  inspection:{state:'ready',held:false}};
const riderProfile:Profile = {id:'rider',label:'Rider',category:'general',command:'"C:/Apps/Rider/bin/rider.exe" {projectRoot}/AppCore/Build/build_win/AppCore.slnx',track:'',console:false,cwd:'{projectRoot}'};
const cmakeProfile:Profile = {
  id:'cmake-generate',
  label:'生成工程',
  category:'project',
  command:'{python} {toolsetRoot}/toolset.py cmake-generate --project-root {projectRoot}',
  params:'--preset {preset} --fresh {fresh}',
  paramDefs:[
    {name:'preset',label:'CMake Preset',default:'windows_visual_studio',allowCustom:true,options:[{value:'windows_visual_studio',label:'Windows Visual Studio'}]},
    {name:'fresh',label:'重置缓存 (--fresh)',default:'false',allowCustom:false,options:[{value:'false',label:'自动'},{value:'true',label:'强制重置'}]},
  ],
  track:'',
  console:true,
  cwd:'{projectRoot}',
  once:true,
};
const deps:DepsView = structuredClone(previewDeps);
const withDep=(id:string,patch:Record<string,unknown>):DepsView=>({...deps,items:deps.items.map(d=>d.id===id?{...d,...patch}:d)});
const failure:Task = {id:'failed-task',projectId:project.id,branch:project.branch,action:'open',state:'failed',message:'工作副本池工具入口未配置或不存在',startedAt:1,lines:[]};
const props = () => ({project, profiles:[riderProfile, cmakeProfile], deps:deps as DepsView|null, onViewTask:vi.fn(), onRun:vi.fn().mockResolvedValue({taskId:'new-task'}), onCopy:vi.fn(), onSave:vi.fn()});

describe('project card tool & refresh behavior', () => {
  it('does not render a hardcoded generate-project button when not configured in buttons', () => {
    const p = props();
    p.project = { ...project, buttons: ['rider'] };
    render(<ProjectRow {...p} />);
    expect(screen.queryByRole('button', { name: /生成工程/ })).toBeNull();
    expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
  });

  it('runs cmake-generate as a normal configurable tool with parameter dialog', async () => {
    const p = props();
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: /生成工程/ }));
    const presetInput = await screen.findByLabelText('CMake Preset') as HTMLInputElement;
    expect(presetInput.value).toBe('windows_visual_studio');
    fireEvent.click(screen.getByRole('button', { name: /执行/ }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', {
      appId: 'cmake-generate',
      paramValues: { preset: 'windows_visual_studio', fresh: 'false' },
    }));
  });

  it('opens an unmounted branch directly with automatic slot allocation', async () => {
    const p = props();
    p.project = { ...project, inspection: { state: 'unmounted', reason: '分支未挂槽，打开或执行工具时自动分配' } };
    render(<ProjectRow {...p} />);
    const rider = screen.getByRole('button', { name: 'Rider' }) as HTMLButtonElement;
    expect(rider.disabled).toBe(false);
    fireEvent.click(rider);
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'rider' }));
  });

  it('retains failed operation on card and triggers refresh action on click', async () => {
    const p = props();
    render(<ProjectRow {...p} latestTask={failure} />);
    expect(screen.getByText('最近操作 · 失败')).toBeTruthy();
    expect(screen.getByText('工作副本池工具入口未配置或不存在')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看任务详情' }));
    expect(p.onViewTask).toHaveBeenCalledWith('failed-task');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('inspect', undefined));
  });

  it('reports missing, outdated and installing dependencies accurately', () => {
    expect(depsIssue(deps)).toBe('');
    expect(depsIssue(deps, ['python'])).toBe('');
    expect(depsIssue(withDep('node', { state: 'missing', installable: true }))).toContain('Node');
    expect(depsIssue(withDep('node', { state: 'missing', installable: true }))).toContain('可一键安装');
    expect(depsIssue(withDep('cmake', { state: 'outdated', installable: false }))).toContain('CMake（版本过低）');
    expect(depsIssue(withDep('cmake', { state: 'outdated', installable: false }))).toContain('设置 → 工具运行时');
    expect(depsIssue(withDep('git', { state: 'missing', installable: true }), ['python', 'cmake'])).toBe('');
    expect(depsIssue(withDep('svn', { state: 'installing', installable: false }))).toContain('正在安装 SVN 命令行');
    expect(depsIssue(null)).toContain('尚未加载');
  });

  it('updates an idle ready branch on request and refuses while it is protected', async () => {
    const p = props();
    const { unmount } = render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('update', undefined));
    unmount();
    const held = props();
    held.project = { ...project, inspection: { ...project.inspection, held: true } };
    render(<ProjectRow {...held} />);
    const button = screen.getByRole('button', { name: '更新' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toContain('受保护或被占用时池不更新');
  });
});
