// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';
import * as launcherApi from './lib/api';
import type { SkillsSyncResult, SkillsView } from './lib/api';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function makeSkillsView(overrides: Partial<SkillsView> = {}): SkillsView {
  return {
    appVersion: '0.3.0',
    releaseCode: 0,
    flavor: 'stable',
    autoUpdate: true,
    targets: ['with', 'antigravity'],
    sourceDir: 'D:\\workspace\\FiLauncher\\skills',
    sourceAvailable: true,
    skills: [
      {
        name: 'filauncher',
        description: 'FiLauncher generic skill',
        fileCount: 2,
        sourceDigest: 'sha256:abc',
      },
    ],
    needsUpdate: true,
    outdatedCount: 1,
    ides: [
      {
        id: 'with',
        label: 'With',
        skillsRoot: 'C:\\Users\\demo\\.bg-agent\\config-with-app\\skills',
        targetDir: 'C:\\Users\\demo\\.bg-agent\\config-with-app\\skills\\filauncher',
        detected: true,
        enabled: true,
        installed: true,
        status: 'outdated',
        installedVersion: '0.2.0',
      },
      {
        id: 'antigravity',
        label: 'Antigravity',
        skillsRoot: 'C:\\Users\\demo\\.gemini\\config\\skills',
        targetDir: 'C:\\Users\\demo\\.gemini\\config\\skills\\filauncher',
        detected: true,
        enabled: true,
        installed: true,
        status: 'up-to-date',
        installedVersion: '0.3.0',
      },
      {
        id: 'codebuddy',
        label: 'CodeBuddy',
        skillsRoot: 'C:\\Users\\demo\\.codebuddy\\skills',
        targetDir: 'C:\\Users\\demo\\.codebuddy\\skills\\filauncher',
        detected: true,
        enabled: false,
        installed: false,
        status: 'disabled',
      },
      {
        id: 'cursor',
        label: 'Cursor',
        skillsRoot: 'C:\\Users\\demo\\.cursor\\skills',
        targetDir: 'C:\\Users\\demo\\.cursor\\skills\\filauncher',
        detected: false,
        enabled: false,
        installed: false,
        status: 'disabled',
      },
      {
        id: 'codex',
        label: 'Codex',
        skillsRoot: 'C:\\Users\\demo\\.codex\\skills',
        targetDir: 'C:\\Users\\demo\\.codex\\skills\\filauncher',
        detected: false,
        enabled: false,
        installed: false,
        status: 'disabled',
      },
    ],
    ...overrides,
  };
}

describe('Skills sync UI', () => {
  it('shows header 更新 Skill button with outdated count and triggers manual sync', async () => {
    const real = launcherApi.api;
    const view = makeSkillsView();
    const syncSpy = vi.fn(async () => {
      const nextView = makeSkillsView({
        needsUpdate: false,
        outdatedCount: 0,
        ides: view.ides.map(ide =>
          ide.id === 'with' ? { ...ide, status: 'up-to-date', installedVersion: '0.3.0' } : ide,
        ),
      });
      return {
        ok: true,
        mode: 'manual',
        updated: ['with', 'antigravity'],
        removed: [],
        errors: [],
        view: nextView,
      } satisfies SkillsSyncResult;
    });

    vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'GET' && route === '/api/skills') return view as never;
      if (method === 'POST' && route === '/api/skills/sync') {
        expect(body).toEqual({ mode: 'manual' });
        return (await syncSpy()) as never;
      }
      return real(method, route, body) as never;
    });

    render(<App />);
    const btn = await screen.findByRole('button', { name: /更新 Skill/ });
    await waitFor(() => expect(btn.textContent).toContain('1'));

    fireEvent.click(btn);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已更新 Skill v0.3.0'));
  });

  it('redirects to Skill 同步 settings when no target IDE is checked', async () => {
    const real = launcherApi.api;
    const emptyView = makeSkillsView({
      targets: [],
      needsUpdate: false,
      outdatedCount: 0,
      ides: makeSkillsView().ides.map(ide => ({ ...ide, enabled: false, status: 'disabled' })),
    });

    vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'GET' && route === '/api/skills') return emptyView as never;
      return real(method, route, body) as never;
    });

    render(<App />);
    const btn = await screen.findByRole('button', { name: /更新 Skill/ });
    fireEvent.click(btn);

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Skill 同步' })).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('请先勾选需要同步 Skill 的 IDE');
  });

  it('lists all 5 IDEs in settings, allows checking undetected IDE, unchecking, and toggling autoUpdate', async () => {
    const real = launcherApi.api;
    let current = makeSkillsView();
    const putCalls: Array<{ autoUpdate?: boolean; targets?: string[] }> = [];

    vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'GET' && route === '/api/skills') return current as never;
      if (method === 'PUT' && route === '/api/skills/config') {
        const patch = body as { autoUpdate?: boolean; targets?: string[] };
        putCalls.push(patch);
        const nextTargets = patch.targets ?? current.targets;
        const nextAuto = patch.autoUpdate ?? current.autoUpdate;
        const added = nextTargets.filter(id => !current.targets.includes(id));
        const removed = current.targets.filter(id => !nextTargets.includes(id));
        current = makeSkillsView({
          autoUpdate: nextAuto,
          targets: nextTargets,
          ides: current.ides.map(ide => ({
            ...ide,
            enabled: nextTargets.includes(ide.id),
            installed: nextTargets.includes(ide.id) ? true : ide.installed && !removed.includes(ide.id),
            status: nextTargets.includes(ide.id) ? 'up-to-date' : 'disabled',
          })),
        });
        return {
          ok: true,
          updated: added,
          removed,
          errors: [],
          view: current,
        } satisfies SkillsSyncResult as never;
      }
      return real(method, route, body) as never;
    });

    render(<App />);
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(6));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: 'Skill 同步' }));

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Skill 同步' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull();

    for (const label of ['With', 'Antigravity', 'CodeBuddy', 'Cursor', 'Codex']) {
      expect(screen.getByRole('checkbox', { name: `同步到 ${label}` })).toBeTruthy();
    }

    // Check undetected Cursor
    const cursorCb = screen.getByRole('checkbox', { name: '同步到 Cursor' }) as HTMLInputElement;
    expect(cursorCb.disabled).toBe(false);
    expect(cursorCb.checked).toBe(false);
    fireEvent.click(cursorCb);
    await waitFor(() => expect(putCalls[0]).toEqual({ targets: ['with', 'antigravity', 'cursor'] }));

    // Uncheck With
    fireEvent.click(screen.getByRole('checkbox', { name: '同步到 With' }));
    await waitFor(() => expect(putCalls[1]).toEqual({ targets: ['antigravity', 'cursor'] }));

    // Toggle autoUpdate
    fireEvent.click(screen.getByRole('checkbox', { name: /新版本启动时自动检查并更新 Skill/ }));
    await waitFor(() => expect(putCalls[2]).toEqual({ autoUpdate: false }));
  });
});
