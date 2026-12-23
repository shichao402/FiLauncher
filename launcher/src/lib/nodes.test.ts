import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_NODE_STORAGE_KEY,
  buildNodeRequestUrl,
  createSseParser,
  httpApi,
  KernelApiError,
  loadActiveNodeId,
  loadNodes,
  nodeDisplayLabel,
  NODES_STORAGE_KEY,
  normalizeNodeUrl,
  probeHostedWeb,
  resetActiveNodeOverride,
  resolveInitialActiveNode,
  saveActiveNodeId,
  saveNodes,
  subscribeKernelEvents,
  testNodeConnection,
  type KernelEvent,
  type KernelHealth,
  type KernelNode,
} from './nodes';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

function makeStreamResponse(chunks: string[], status = 200, headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

afterEach(() => {
  resetActiveNodeOverride();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('node URL normalization & persistence', () => {
  it('normalizes URLs, strips trailing slashes, query and hash', () => {
    expect(normalizeNodeUrl('http://10.0.0.5:17650/')).toBe('http://10.0.0.5:17650');
    expect(normalizeNodeUrl('10.0.0.5:17650///')).toBe('http://10.0.0.5:17650');
    expect(normalizeNodeUrl('https://build.example.com/demo/?token=bad#frag')).toBe('https://build.example.com/demo');
    expect(normalizeNodeUrl('  ')).toBe('');
    expect(() => normalizeNodeUrl('ftp://invalid-scheme')).toThrow();
  });

  it('builds request URLs cleanly without leaking token into query string', () => {
    const remote: KernelNode = { id: 'r1', name: 'Linux', url: 'http://10.0.0.8:17650/', token: 'secret-xyz', kind: 'remote' };
    const sameOrigin: KernelNode = { id: 'same-origin', name: '当前主机', url: '', token: 'secret-xyz', kind: 'same-origin' };
    expect(buildNodeRequestUrl(remote, '/api/health')).toBe('http://10.0.0.8:17650/api/health');
    expect(buildNodeRequestUrl(remote, 'api/events')).toBe('http://10.0.0.8:17650/api/events');
    expect(buildNodeRequestUrl(remote, '/api/events')).not.toContain('secret-xyz');
    expect(buildNodeRequestUrl(sameOrigin, '/api/projects')).toBe('/api/projects');
    expect(buildNodeRequestUrl(sameOrigin, '/api/events')).not.toContain('secret-xyz');
  });

  it('persists remote/same-origin nodes and gracefully ignores corrupt storage', () => {
    const store = makeMemoryStorage();
    const list: KernelNode[] = [
      { id: 'local', name: '本机', url: '', token: '', kind: 'local' },
      { id: 'r1', name: '构建机', url: 'http://10.0.0.9:17650/', token: 'tok-1', kind: 'remote' },
      { id: 'same-origin', name: '当前主机', url: '', token: 'tok-2', kind: 'same-origin' },
    ];
    saveNodes(list, store);
    saveActiveNodeId('r1', store);
    expect(loadActiveNodeId(store)).toBe('r1');
    const loaded = loadNodes(store);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({ id: 'r1', name: '构建机', url: 'http://10.0.0.9:17650', token: 'tok-1', kind: 'remote' });
    expect(loaded[1]).toMatchObject({ id: 'same-origin', token: 'tok-2', kind: 'same-origin' });

    store.setItem(NODES_STORAGE_KEY, '{not json');
    expect(loadNodes(store)).toEqual([]);
    store.setItem(NODES_STORAGE_KEY, JSON.stringify([{ bad: true }, { id: 'ok', url: 'http://127.0.0.1:17650', token: 'a', kind: 'remote' }]));
    expect(loadNodes(store).map(n => n.id)).toEqual(['ok']);
    saveActiveNodeId(null, store);
    expect(store.getItem(ACTIVE_NODE_STORAGE_KEY)).toBeNull();
  });

  it('resolves initial active node by environment and saved preference', () => {
    const remote: KernelNode = { id: 'r1', name: 'Linux', url: 'http://10.0.0.1:17650', token: 't', kind: 'remote' };
    const same: KernelNode = { id: 'same-origin', name: '当前主机', url: '', token: 's', kind: 'same-origin' };
    expect(resolveInitialActiveNode([remote], '', { isTauri: true, hosted: false })?.kind).toBe('local');
    expect(resolveInitialActiveNode([remote], '', { isTauri: false, hosted: true })?.kind).toBe('same-origin');
    expect(resolveInitialActiveNode([same], '', { isTauri: false, hosted: true })?.token).toBe('s');
    expect(resolveInitialActiveNode([remote], '', { isTauri: false, hosted: false })).toBeNull();
    expect(resolveInitialActiveNode([remote], 'r1', { isTauri: true, hosted: false })?.id).toBe('r1');
    expect(resolveInitialActiveNode([remote], 'r1', { isTauri: false, hosted: false })?.id).toBe('r1');
    expect(resolveInitialActiveNode([same], 'same-origin', { isTauri: false, hosted: false })).toBeNull();
  });
});

describe('httpApi & structured error handling', () => {
  it('sends Bearer token in header and Content-Type only when body is present', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ taskId: 't1' }), { status: 200 }));
    const node: KernelNode = { id: 'r1', name: 'Linux', url: 'http://127.0.0.1:17650', token: 'my-secret', kind: 'remote' };

    const getRes = await httpApi<{ ok: boolean }>(node, 'GET', '/api/health', undefined, { fetchImpl: fetchMock });
    expect(getRes).toEqual({ ok: true });
    const [getUrl, getInit] = fetchMock.mock.calls[0];
    expect(getUrl).toBe('http://127.0.0.1:17650/api/health');
    expect(getUrl).not.toContain('my-secret');
    expect((getInit?.headers as Record<string, string>).Authorization).toBe('Bearer my-secret');
    expect((getInit?.headers as Record<string, string>)['Content-Type']).toBeUndefined();

    await httpApi(node, 'POST', '/api/sync', { reconcile: true }, { fetchImpl: fetchMock });
    const [, postInit] = fetchMock.mock.calls[1];
    expect((postInit?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(postInit?.body).toBe('{"reconcile":true}');
  });

  it('extracts structured {error, errorCode} errors cleanly', async () => {
    const node: KernelNode = { id: 'r1', name: 'Linux', url: 'http://127.0.0.1:17650', token: 'bad', kind: 'remote' };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: '访问令牌无效', errorCode: 'UNAUTHORIZED' }), { status: 403 }),
    );
    try {
      await httpApi(node, 'GET', '/api/health', undefined, { fetchImpl: fetchMock });
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(KernelApiError);
      const apiErr = err as KernelApiError;
      expect(apiErr.status).toBe(403);
      expect(apiErr.errorCode).toBe('UNAUTHORIZED');
      expect(apiErr.message).toBe('访问令牌无效 (UNAUTHORIZED)');
    }
  });
});

describe('probeHostedWeb & testNodeConnection', () => {
  it('detects hosted web UI and safely handles 404 / HTML / network errors', async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ hosted: true, name: 'FiLauncher', mode: 'headless' }), { status: 200 }),
    );
    expect(await probeHostedWeb({ fetchImpl: okFetch })).toEqual({ hosted: true, name: 'FiLauncher', mode: 'headless' });

    const notFoundFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await probeHostedWeb({ fetchImpl: notFoundFetch })).toBeNull();

    const htmlFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('<!doctype html><html></html>', { status: 200 }));
    expect(await probeHostedWeb({ fetchImpl: htmlFetch })).toBeNull();

    const netErrFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('network down'));
    expect(await probeHostedWeb({ fetchImpl: netErrFetch })).toBeNull();
  });

  it('tests node connection and normalizes KernelHealth', async () => {
    const sampleHealth: KernelHealth = {
      ok: true,
      name: 'FiLauncher',
      version: '0.1.1',
      platform: 'linux',
      mode: 'headless',
      hostname: 'build-box-01',
      capabilities: {
        desktop: false,
        guiLaunch: false,
        openDirectory: false,
        palette: false,
        updater: false,
        depsInstall: false,
        occupancy: false,
      },
    };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify(sampleHealth), { status: 200 }),
    );
    const res = await testNodeConnection('http://10.0.0.10:17650/', 'tok', { fetchImpl: fetchMock });
    expect(res).toEqual(sampleHealth);
    expect(nodeDisplayLabel({ id: 'r1', name: 'Build', url: 'http://10.0.0.10:17650', token: 'tok', kind: 'remote' }, res))
      .toBe('Linux 无头 · build-box-01');
  });
});

describe('SSE parser & subscribeKernelEvents', () => {
  it('parses events across arbitrary chunk boundaries, CRLF splits, and ignores keep-alive comments', () => {
    const events: KernelEvent[] = [];
    const parser = createSseParser(ev => events.push(ev));
    parser.push(': keep-alive\n\n');
    parser.push('event: task-fin');
    parser.push('ished\r');
    parser.push('\ndata: {"id":"t1","state":"succeeded"}\r\n\r\n');
    parser.push(': another comment\n');
    parser.push('event: tool-log-chunk\ndata: {"runId":"r1","lines":[{"s":"OUT","t":"12:00:00","m":"你好"}]}\n\n');

    expect(events).toEqual([
      { event: 'task-finished', data: { id: 't1', state: 'succeeded' } },
      { event: 'tool-log-chunk', data: { runId: 'r1', lines: [{ s: 'OUT', t: '12:00:00', m: '你好' }] } },
    ]);
  });

  it('connects with Bearer header (never in URL), streams events, reconnects on drop, and aborts cleanly', async () => {
    vi.useFakeTimers();
    const events: KernelEvent[] = [];
    const onOpen = vi.fn();
    let callCount = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      callCount++;
      expect(String(url)).toBe('http://10.0.0.20:17650/api/events');
      expect(String(url)).not.toContain('tok-secret');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok-secret');
      if (callCount === 1) {
        return makeStreamResponse([
          ': keep-alive\n\n',
          'event: task-finished\n',
          'data: {"id":"task-1"}\n\n',
        ]);
      }
      return makeStreamResponse([
        'event: tool-log-chunk\ndata: {"runId":"run-1","lines":[]}\n\n',
      ]);
    });

    const node: KernelNode = { id: 'r1', name: 'Linux', url: 'http://10.0.0.20:17650', token: 'tok-secret', kind: 'remote' };
    const unsub = subscribeKernelEvents(node, ev => events.push(ev), {
      fetchImpl: fetchMock,
      initialBackoffMs: 100,
      maxBackoffMs: 500,
      onOpen,
    });

    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual({ event: 'task-finished', data: { id: 'task-1' } });
    expect(onOpen).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120);
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toEqual({ event: 'tool-log-chunk', data: { runId: 'run-1', lines: [] } });

    unsub();
    const callsAfterUnsub = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock.mock.calls.length).toBe(callsAfterUnsub);
  });

  it('stops retrying on HTTP 403 authentication error', async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: 'forbidden', errorCode: 'UNAUTHORIZED' }), { status: 403 }),
    );
    const node: KernelNode = { id: 'r1', name: 'Linux', url: 'http://10.0.0.20:17650', token: 'wrong', kind: 'remote' };
    const unsub = subscribeKernelEvents(node, () => {}, {
      fetchImpl: fetchMock,
      initialBackoffMs: 100,
      onError,
    });

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unsub();
  });
});
