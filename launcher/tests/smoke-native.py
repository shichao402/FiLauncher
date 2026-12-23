from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EXE = ROOT / 'launcher/src-tauri/target/release/FiLauncher.exe'
# 随 Launcher 内置的池引擎；设置里池入口留空时 Launcher 用的就是它。
DEFAULT_POOL_ENTRY = ROOT / 'pool-engine/dist/pack.mjs'


class ApiError(RuntimeError):
    def __init__(self, code, detail):
        self.code, self.detail = code, detail
        super().__init__(f'HTTP {code}: {detail}')


def command(args):
    result = subprocess.run([str(a) for a in args], capture_output=True, encoding='utf-8', errors='replace')
    if result.returncode:
        raise RuntimeError(result.stderr or result.stdout)
    return result.stdout


def run(pool_entry: Path, skip_auto_release: bool = False, *, exe: Path = EXE, verify_schedule: bool = False, verify_copies: bool = False):
    exe = exe.resolve()
    if not exe.is_file() or not pool_entry.is_file():
        raise RuntimeError('先构建 Launcher EXE；池引擎缺失时运行 npm --prefix pool-engine run build')
    checks = []
    with tempfile.TemporaryDirectory(prefix='filauncher-smoke-') as temp:
        base = Path(temp)
        home = base / 'state'
        home.mkdir()
        repo, seed = base / 'repo', base / 'seed'
        seed.mkdir()
        command(['svnadmin', 'create', repo])
        for rel in ['branches/daily/AppCore', 'branches/daily/Tools/Python/scripts', 'branches/daily/Unused']:
            (seed / rel).mkdir(parents=True)
        (seed / 'branches/daily/AppCore/source.txt').write_text('untouched')
        command(['svn', 'import', seed, repo.as_uri(), '-m', 'fixture'])
        pool = base / 'pool'
        pool.mkdir()
        # 引擎不会自动创建存储目录（防止磁盘未挂载时误放槽位），夹具需先建好。
        (base / 'slots').mkdir()
        (pool / 'pool.toml').write_text('maxSlots = 1\nsvnRoot = ' + json.dumps(repo.as_uri()) + '\nprojects = ["daily"]\n\n[storage]\nroots = ['
                                        + json.dumps((base / 'slots').as_posix()) + ']\n', encoding='utf-8')
        capture, capture_script = base / 'capture.json', base / 'capture.py'
        capture_script.write_text('import json,sys;from pathlib import Path;Path(sys.argv[3]).write_text(json.dumps(sys.argv[1:3]),encoding="utf-8")')
        settings = {
            'runtime': {'python': sys.executable, 'node': shutil.which('node.exe'), 'toolsetRoot': str(ROOT), 'poolEntry': '' if pool_entry == DEFAULT_POOL_ENTRY else str(pool_entry)},
            'pools': [{'id': 'lite', 'label': 'fixture', 'root': str(pool)}],
            'apps': [{'id': app_id, 'label': f'{app_id} test double', 'command': f'"{sys.executable}" "{capture_script}" {{projectRoot}} {{branch}} "{capture}"',
                      'track': '', 'console': False, 'cwd': '{projectRoot}'}
                     for app_id in ('rider', 'cursor')],
            'appearance': {'theme': 'dark', 'closeToTray': True, 'notifications': False},
            'occupancy': {'graceMinutes': 30},
            'launch': {'allowLinks': False},
            'update': {'channel': 'local'},
            'toolSource': {'url': '', 'keyPath': '', 'username': '', 'passwordEnc': ''},
            'sets': [],
            'maintenance': {'enabled': False, 'time': '03:00'},
            'palette': {'enabled': False, 'hotkey': 'Alt+Shift+Space'},
        }
        (home / 'settings.json').write_text(json.dumps(settings), encoding='utf-8')
        env = dict(os.environ, FILAUNCHER_DATA_DIR=str(home), PYTHONUTF8='1', PYTHONIOENCODING='utf-8')
        primary = None
        token, port = '', 0

        def launch():
            nonlocal primary, token, port
            primary = subprocess.Popen([str(exe), '--background'], env=env)
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if primary.poll() is not None:
                    raise RuntimeError(f'原生进程提前退出: {primary.returncode}')
                try:
                    discovery = json.loads((home / 'discovery.json').read_text())
                    if discovery['pid'] == primary.pid:
                        token, port = discovery['token'], discovery['port']
                        return
                except (OSError, ValueError):
                    pass
                time.sleep(.2)
            raise RuntimeError('测试主实例未发布发现信息；可能已有其他实例，停止测试')

        def request(method, route, body=None, auth=True, origin=None, host=None, override_token=None):
            headers = {'Content-Type': 'application/json'}
            if auth:
                headers['Authorization'] = 'Bearer ' + (override_token or token)
            if origin:
                headers['Origin'] = origin
            if host:
                headers['Host'] = host
            req = urllib.request.Request(f'http://127.0.0.1:{port}{route}', method=method,
                                         data=json.dumps(body).encode() if body is not None else None, headers=headers)
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                with opener.open(req, timeout=30) as response:
                    return json.loads(response.read())
            except urllib.error.HTTPError as exc:
                detail = json.loads(exc.read().decode('utf-8', errors='replace'))
                raise ApiError(exc.code, detail) from None

        def expect_denied(code, method, route, body=None, **kwargs):
            try:
                request(method, route, body, **kwargs)
            except ApiError as exc:
                assert exc.code == code, exc
            else:
                raise AssertionError('access was not blocked')

        def wait_task(receipt, expected='succeeded'):
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                snapshot = request('GET', '/api/tasks/' + receipt['taskId'])
                if snapshot['state'] not in ['queued', 'working']:
                    assert snapshot['state'] == expected, snapshot.get('message')
                    return snapshot
                time.sleep(.15)
            raise RuntimeError('任务超时')

        def submit(route, body=None):
            deadline = time.monotonic() + 45
            while True:
                try:
                    return request('POST', route, body or {})
                except ApiError as exc:
                    if exc.code != 400 or not exc.detail.get('error', '').startswith('工程已有') or time.monotonic() > deadline:
                        raise
                    time.sleep(.15)

        def task(route, body=None, expected='succeeded'):
            return wait_task(submit(route, body), expected)

        def wait_idle(project_id):
            deadline, quiet = time.monotonic() + 45, time.monotonic()
            while time.monotonic() < deadline:
                busy = any(t['projectId'] == project_id and t['state'] in ['queued', 'working'] for t in request('GET', '/api/tasks'))
                if busy:
                    quiet = time.monotonic()
                elif time.monotonic() - quiet > .4:
                    return
                time.sleep(.1)
            raise RuntimeError('工程未进入空闲状态')

        def check_copies(main, physical):
            config = pool / 'pool.toml'
            original = config.read_text(encoding='utf-8').replace('maxSlots = 1', 'maxSlots = 3')
            config.write_text(original.replace('[storage]\n', '[storage]\nfullCheckoutGiB = 1\nreserveGiB = 0\n'), encoding='utf-8')
            command(['svn', 'copy', repo.as_uri() + '/branches/daily', repo.as_uri() + '/branches/extra', '-m', 'temp branch'])
            cards = lambda: {p['id']: p for p in request('GET', '/api/projects')}
            task_id = lambda r: '/api/projects/' + r['projectId']
            body = {'poolId': 'lite', 'branch': 'daily', 'name': '结算排查 / A', 'linkName': 'settle-a'}
            cleanup_route = '/api/pools/lite/cleanup'
            rules = {'directories': ['AppCore'], 'patterns': ['*.lua', '*.c?'],
                     'preserveDirectories': ['LocalNotes', 'SchemaRepo']}
            baseline = dict(rules, directories=[], patterns=[])
            assert request('GET', cleanup_route) == baseline
            expect_denied(400, 'PUT', cleanup_route, {'rules': dict(rules, patterns=[])})
            assert request('PUT', cleanup_route, {'rules': rules}) == rules
            assert request('GET', cleanup_route) == rules
            assert request('PUT', cleanup_route, {'rules': baseline}) == baseline
            expect_denied(403, 'POST', '/api/copies', body, auth=False)
            expect_denied(400, 'POST', '/api/copies', dict(body, name=' spaces '))
            candidates = task('/api/copies/candidates', {'poolId': 'lite'})
            assert any(c['value'] == 'daily' for c in candidates['result']['result']['choices'])
            planned = task('/api/copies/plan', body)['result']['result']['placement']
            selected = planned['selected']
            assert selected['mode'] == 'create' and not selected['far'] and selected['fullCreate']['allowed'], planned
            unconfirmed = task('/api/copies', dict(body, allowFar=True), expected='failed')
            assert unconfirmed['result']['result']['requiresCreate'] and not Path(selected['path']).exists()
            confirmed = dict(body, createPath=selected['path'])
            first = request('POST', '/api/copies', confirmed)
            repeat = request('POST', '/api/copies', confirmed)
            assert repeat['projectId'] == first['projectId'] == unconfirmed['projectId'] and (repeat['taskId'] in (first['taskId'], None)), repeat
            wait_task(first)
            config.write_text(original, encoding='utf-8')
            checks.append('pool cleanup settings save directly; full checkout still requires approval for the planned directory')
            second = request('POST', '/api/copies', dict(body, name='结算排查 B', linkName='settle-b'))
            wait_task(second)
            first_card, second_card = cards()[first['projectId']], cards()[second['projectId']]
            assert first_card['origin'] == 'pool' and first_card['source'] == 'api' and not first_card['copyPending'], first_card
            assert first_card.get('pinnedSlot') is True and first_card.get('copyId'), first_card
            # 独立副本现在也有自己的稳定入口 work/<linkName>（指向其物理槽，硬限制 ASCII）
            assert first_card['inspection'].get('linkName') == first_card['linkName'] == 'settle-a', first_card
            first_wc, second_wc = map(lambda p: Path(p['inspection']['physicalPath']), (first_card, second_card))
            assert len({physical.resolve(), first_wc.resolve(), second_wc.resolve()}) == 3
            for receipt, wc in [(first, first_wc), (second, second_wc)]:
                capture.unlink(missing_ok=True)
                launched = task(task_id(receipt) + '/open', {'appId': 'cursor'})['result']['result']
                assert launched['session']['holdId'] == '', launched
                deadline = time.monotonic() + 10
                while not capture.exists() and time.monotonic() < deadline:
                    time.sleep(.1)
                args = json.loads(capture.read_text(encoding='utf-8'))
                assert Path(args[0]).resolve() == wc.resolve() and args[1] == 'daily', args
            source = Path('AppCore/source.txt')
            (first_wc / source).write_text('first edit', encoding='utf-8')
            (second_wc / source).write_text('second edit', encoding='utf-8')
            # 新模型：固定独占卡不再禁用 DELETE（移除即解除持久锁、工作副本原地保留），
            # 这里仅校验 finish 仍需 confirmedClosed、release 对固定独占卡仍拒绝、重名仍拦截。
            expect_denied(400, 'POST', task_id(first) + '/finish', {})
            expect_denied(400, 'POST', task_id(first) + '/release', {})
            expect_denied(400, 'PATCH', task_id(first), {'name': second_card['name']})
            new_name = '𠮷' * 64
            renamed = request('PATCH', task_id(first), {'name': new_name})
            assert renamed['copyId'] == first_card['copyId'] and renamed['name'] == new_name
            request('POST', '/api/sync')
            task('/api/pools/lite/maintain')
            assert (first_wc / source).read_text() == 'first edit'
            assert (second_wc / source).read_text() == 'second edit'
            assert (physical / source).read_text() == 'untouched'
            task(task_id(first) + '/update')
            assert (first_wc / source).read_text() == 'first edit'
            marker = base / 'copy-process'
            sleeper = subprocess.Popen([sys.executable, '-c', 'import sys,time;from pathlib import Path;Path(sys.argv[2]).touch();time.sleep(60)', str(first_wc), str(marker)])
            try:
                deadline = time.monotonic() + 10
                while not marker.exists() and time.monotonic() < deadline:
                    time.sleep(.05)
                assert marker.exists()
                assert '仍发现' in task(task_id(first) + '/finish', {'confirmedClosed': True}, expected='failed')['message']
            finally:
                sleeper.terminate()
                sleeper.wait(timeout=10)
            task(task_id(first) + '/finish', {'confirmedClosed': True})
            assert first['projectId'] not in cards() and (first_wc / source).read_text() == 'first edit'
            with config.open('a', encoding='utf-8') as stream:
                stream.write('\n[placement]\nfarSpan = 1\n')
            external_body = dict(body, branch='extra', name='清单外', linkName='unlisted-a')
            planned = task('/api/copies/plan', external_body)['result']['result']['placement']
            assert planned['selected']['far'] and planned['selected']['fromBranch'] == 'daily', planned
            rejected = task('/api/copies', external_body, expected='failed')
            assert rejected['result']['result']['requiresFar'] is True and rejected['retry']['body'] == external_body
            pending = cards()[rejected['projectId']]
            assert pending['copyPending'] and (first_wc / source).read_text() == 'first edit'
            expect_denied(400, 'POST', '/api/projects/' + pending['id'] + '/directory', {})
            external = request('POST', '/api/copies', dict(external_body, allowFar=True))
            wait_task(external)
            assert external['projectId'] == pending['id'] and cards()[external['projectId']]['branch'] == 'extra'
            assert not (pool / 'work/extra').exists()
            assert (pool / 'patches/daily' / first_card['copyId']).is_dir()
            primary.terminate()
            primary.wait(timeout=10)
            launch()
            assert external['projectId'] in cards() and second['projectId'] in cards() and main['id'] in cards()
            for receipt in (external, second):
                task(task_id(receipt) + '/finish', {'confirmedClosed': True})
            checks.append('API borrows independent copies, deduplicates and renames, preserves edits, checks occupancy, persists across restart and supports unlisted branches')

        def check_schedule():
            second_pool, second_slots = base / 'second-pool', base / 'second-slots'
            second_pool.mkdir()
            second_slots.mkdir()
            (second_pool / 'pool.toml').write_text(
                'maxSlots = 1\nsvnRoot = ' + json.dumps(repo.as_uri()) + '\nprojects = ["daily"]\n\n[storage]\nroots = ['
                + json.dumps(second_slots.as_posix()) + ']\n', encoding='utf-8')
            current = request('GET', '/api/settings')
            current['pools'].append({'id': 'full', 'label': 'second fixture', 'root': str(second_pool)})
            current['maintenance'] = {'enabled': True, 'time': (datetime.now() - timedelta(minutes=5)).strftime('%H:%M')}
            primary.terminate()
            primary.wait(timeout=10)
            (home / 'settings.json').write_text(json.dumps(current), encoding='utf-8')
            launch()
            planned = request('GET', '/api/maintenance')['pools']
            assert len(planned) == 2 and all(p['pending'] and not p['runningTaskId'] for p in planned), planned
            scheduled_at = planned[0]['nextAt']
            assert scheduled_at == planned[1]['nextAt']
            deadline = time.monotonic() + 210
            while time.monotonic() < deadline:
                views = request('GET', '/api/maintenance')['pools']
                assert sum(bool(p['runningTaskId']) for p in views) <= 1, views
                if all(not p['pending'] and not p['runningTaskId'] for p in views):
                    break
                time.sleep(1)
            else:
                raise AssertionError(f'工程池没有补跑计划：{views}')
            for p in views:
                assert p['last']['state'] == 'succeeded' and p['last']['scheduledFor'] == scheduled_at, p
            assert (second_pool / 'work/daily').is_dir()
            assert len([t for t in request('GET', '/api/tasks') if t['action'] == 'maintain']) == 3
            primary.terminate()
            primary.wait(timeout=10)
            launch()
            persisted = request('GET', '/api/maintenance')['pools']
            assert all(not p['pending'] and p['last']['scheduledFor'] == scheduled_at for p in persisted), persisted
            current['maintenance']['enabled'] = False
            request('PUT', '/api/settings', current)
            checks.append('startup catches up both pools serially, mounts a missing branch and persists the completed occurrence')

        try:
            launch()
            assert request('GET', '/api/health')['ok']
            checks.append('authenticated local HTTP')
            expect_denied(403, 'GET', '/api/health', auth=False)
            expect_denied(403, 'GET', '/api/health', origin='https://evil.example')
            expect_denied(403, 'GET', '/api/health', host='evil.example')
            expect_denied(405, 'OPTIONS', '/api/health')
            expect_denied(413, 'POST', '/api/projects', {'padding': 'x' * (1024 * 1024)})
            checks.append('reject unauthenticated, foreign-Origin/Host, CORS and oversized calls')
            secondary = subprocess.Popen([str(exe), '--background'], env=env)
            assert secondary.wait(timeout=10) == 0
            assert json.loads((home / 'discovery.json').read_text())['pid'] == primary.pid
            checks.append('single instance handoff')
            request('POST', '/api/sync', {})
            # 卡片任意手建：pool.toml 的 projects 不再自动生成卡片，池化分支卡由添加入口显式建立。
            assert request('GET', '/api/projects') == []
            project = request('POST', '/api/projects', {'poolId': 'lite', 'branch': 'daily'})
            cards = request('GET', '/api/projects')
            assert [(c['branch'], c['origin']) for c in cards] == [('daily', 'pool')], cards
            prefix = '/api/projects/' + project['id']
            expect_denied(400, 'POST', '/api/projects', {'root': str(pool / 'work/daily')})
            snapshot = task(prefix + '/inspect')
            assert snapshot['result']['result']['state'] == 'unmounted', snapshot['result']
            assert request('GET', '/api/projects')[0]['inspection']['state'] == 'unmounted'
            assert not (pool / 'work/daily').exists()
            checks.append('pool branch card is created explicitly; unmounted branch has no stable entry')
            task(prefix + '/prepare')
            state = json.loads((pool / '.pool/state.json').read_text())
            assert (state['slots'][0].get('lease') or {}).get('tag') == 'FiLauncher', state['slots'][0]
            assert not state['slots'][0].get('holds')
            assert (pool / 'work/daily').is_dir()
            checks.append('prepare through actual SVN pool takes a Launcher lease without a hold')
            wait_idle(project['id'])
            physical = Path(state['slots'][0].get('path') or pool / 'slots' / state['slots'][0]['id'])
            snapshot = task(prefix + '/inspect')
            assert snapshot['result']['result']['state'] == 'ready', snapshot['result']
            request('PATCH', prefix, {'name': 'Daily Review', 'tags': ['fixture'], 'pinned': True})
            assert request('GET', '/api/projects')[0]['name'] == 'Daily Review'
            checks.append('inspection and card editing')
            wait_idle(project['id'])
            with ThreadPoolExecutor(max_workers=2) as executor:
                receipts = list(executor.map(lambda _: request('POST', prefix + '/inspect', {}), range(2)))
            assert receipts[0]['taskId'] == receipts[1]['taskId'], receipts
            expect_denied(400, 'POST', prefix + '/open', {'appId': 'rider'})
            task(prefix + '/prepare')
            wait_task(receipts[0])
            checks.append('duplicate read-only inspection reuses receipt; writes remain exclusive')
            checks.append('prepare submitted during an active inspection waits for it and succeeds')
            expect_denied(400, 'POST', prefix + '/open', {'appId': '../shell'})
            task(prefix + '/open', {'appId': 'rider'})
            deadline = time.monotonic() + 10
            while not capture.exists() and time.monotonic() < deadline:
                time.sleep(.1)
            args = json.loads(capture.read_text())
            assert Path(args[0]).resolve() == physical.resolve() and args[1] == 'daily', args
            checks.append('command-line launch defaults to the physical slot without changing the branch name')
            board = {e['id']: e for e in request('GET', '/api/occupancy')}
            assert any(h.startswith('filauncher:') for h in board[project['id']]['holdIds']), board
            first_view = request('GET', '/api/projects')[0]
            assert first_view['occupancy']['state'] in ['active', 'idle']
            assert isinstance(first_view.get('activity'), dict) and 'runningToolIds' in first_view['activity'], first_view
            assert isinstance(first_view.get('capabilities'), dict) and 'canUpdate' in first_view['capabilities'], first_view
            checks.append('open registers a tracked occupancy session and exposes activity/capabilities SSOT')
            # 脱离启动跨进程存活门禁（防止 Windows ProcessJob 误杀 GUI / Explorer 进程回归）
            current_cfg = request('GET', '/api/settings')
            current_cfg['apps'].append({
                'id': 'detach-probe', 'label': 'Detach Probe', 'runMode': 'detach', 'console': False,
                'command': f'"{sys.executable}" -c "import time; time.sleep(30)"', 'track': '', 'cwd': '{projectRoot}',
            })
            request('PUT', '/api/settings', current_cfg)
            request('PATCH', prefix, {'buttons': request('GET', '/api/projects')[0]['buttons'] + ['detach-probe']})
            opened = task(prefix + '/open', {'appId': 'detach-probe'})['result']['result']
            detached_pid = int(opened['pid'])
            time.sleep(.6)
            listed = [p['pid'] for p in request('GET', prefix + '/processes')['processes']]
            assert detached_pid in listed, f'detached process {detached_pid} died after launcher-action exited (listed={listed})'
            killed = request('POST', prefix + '/processes', {'pids': [detached_pid]})
            assert detached_pid in killed.get('killed', []), killed
            checks.append('detached GUI process survives launcher-action ProcessJob closure and can be stopped via /processes')
            wait_idle(project['id'])
            # 受保护槽位在 capabilities 中标记不可直接更新（canUpdate=False），由后端 SSOT 约束前端按钮；独立 update 接口仍可运行 svn-workcopy。
            protected_view = request('GET', '/api/projects')[0]
            assert protected_view['capabilities']['canUpdate'] is False, protected_view['capabilities']
            updated_protected = task(prefix + '/update')
            assert updated_protected['result']['result']['inspection']['state'] == 'ready', updated_protected['result']
            checks.append('protected slot reports capabilities.canUpdate=false while standalone update stays healthy')
            result = subprocess.run([shutil.which('node.exe'), str(pool_entry), 'release', '--project-root', str(pool), '--branch', 'daily'], capture_output=True)
            # 引擎的普通 release 只释放租约；Launcher 的 hold 必须原样保留，槽位不被切换或回收。
            after = json.loads((pool / '.pool/state.json').read_text())['slots'][0]
            assert after.get('holds') and after.get('branch') == 'daily', (result.returncode, after)
            checks.append('ordinary external release cannot bypass hold')
            expect_denied(400, 'POST', prefix + '/tool', {'toolId': 'cmake-generate', 'params': {}})
            checks.append('legacy /tool endpoint is removed')
            primary.terminate()
            primary.wait(timeout=10)
            previous_token = token
            saved = json.loads((home / 'tasks.json').read_text())
            interrupted_id, orphan_id = str(uuid.uuid4()), str(uuid.uuid4())
            saved[interrupted_id] = {'id': interrupted_id, 'projectId': project['id'], 'branch': 'daily', 'action': 'inspect', 'state': 'working', 'startedAt': 1, 'lines': []}
            (home / 'tasks.json').write_text(json.dumps(saved))
            (home / 'requests' / orphan_id).mkdir()
            (home / 'requests' / 'not-owned').mkdir()
            launch()
            assert token != previous_token
            expect_denied(403, 'GET', '/api/health', override_token=previous_token)
            assert request('GET', '/api/tasks/' + interrupted_id)['state'] == 'interrupted'
            assert json.loads((home / 'tasks.json').read_text())[interrupted_id]['state'] == 'interrupted'
            assert not (home / 'requests' / orphan_id).exists() and (home / 'requests' / 'not-owned').exists()
            assert json.loads((pool / '.pool/state.json').read_text())['slots'][0].get('holds')
            assert project['id'] in {e['id'] for e in request('GET', '/api/occupancy')}
            checks.append('restart rotates credentials, persists interrupted state and retains pool protection')
            checks.append('request retention removes only owned orphan UUID directories')
            task(prefix + '/release', {}, expected='failed')
            task(prefix + '/release', {'confirmedClosed': True})
            final = json.loads((pool / '.pool/state.json').read_text())['slots'][0]
            assert not final.get('holds') and final.get('lease') is None
            assert (physical / 'AppCore/source.txt').read_text() == 'untouched'
            assert request('GET', '/api/projects')[0]['occupancy'] is None
            checks.append('confirmed release clears own protection and lease without changing source')
            wait_idle(project['id'])
            updated = task(prefix + '/update')
            assert updated['result']['result']['skipped'] is False, updated['result']
            assert updated['result']['result']['inspection']['state'] == 'ready', updated['result']
            checks.append('manual update runs the standalone svn-workcopy tool on the idle slot')
            source = physical / 'AppCore/source.txt'
            source.write_text('local experiment', encoding='utf-8')
            checked = task(prefix + '/inspect')
            assert checked['result']['result']['dirty'] is True, checked['result']
            sched_view = request('GET', '/api/schedules')
            assert isinstance(sched_view.get('schedules'), list), sched_view
            checks.append('schedules view is readable and healthy')
            if verify_schedule:
                check_schedule()
            if verify_copies:
                check_copies(project, physical)
            probe = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/hostname.exe'
            if skip_auto_release or not probe.is_file():
                checks.append('SKIPPED automatic release: ' + ('--skip-auto-release' if skip_auto_release else 'hostname.exe unavailable'))
                return {'ok': True, 'checks': checks}
            # 独立的短命程序：测试替身 python 会被单实例交接到运行本脚本的 python 上，永远不会空闲。
            current = request('GET', '/api/settings')
            current['occupancy'] = {'graceMinutes': 1}
            current['apps'].append({'id': 'probe', 'label': 'Short-lived probe', 'command': f'"{probe}"', 'track': '', 'console': False,
                                    'cwd': '{projectRoot}'})
            request('PUT', '/api/settings', current)
            # 项目集挂接是硬约束：没挂到工程上的应用即使有配置也不能打开。
            expect_denied(400, 'POST', prefix + '/open', {'appId': 'probe'})
            probe_buttons = request('GET', '/api/projects')[0]['buttons'] + ['probe']
            request('PATCH', prefix, {'buttons': probe_buttons})
            checks.append('open refuses an app not attached to the project')
            wait_idle(project['id'])
            releases = lambda: sum(t['action'] == 'release' and t['state'] == 'succeeded' and t['projectId'] == project['id'] for t in request('GET', '/api/tasks'))
            manual_releases = releases()
            task(prefix + '/open', {'appId': 'probe'})
            held = json.loads((pool / '.pool/state.json').read_text())['slots'][0]
            # open 用会话 hold 保护槽位，不保留租约。
            assert any(h.startswith('filauncher:') for h in held.get('holds') or {}), held
            seen, deadline = set(), time.monotonic() + 240
            while time.monotonic() < deadline:
                view = request('GET', '/api/projects')[0]['occupancy']
                slot = json.loads((pool / '.pool/state.json').read_text())['slots'][0]
                if view:
                    seen.add(view['state'])
                    assert view['state'] != 'idle' or view.get('releaseAt'), view
                if not slot.get('holds') and slot.get('lease') is None and not view:
                    break
                time.sleep(1)
            else:
                raise AssertionError(f'automatic release did not finish; states seen {sorted(seen)}')
            assert 'idle' in seen, seen
            assert releases() == manual_releases + 1
            checks.append('idle session past grace period is released automatically (Launcher hold and lease only)')
            return {'ok': True, 'checks': checks}
        finally:
            if primary is not None and primary.poll() is None:
                primary.terminate()
                primary.wait(timeout=10)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--exe', type=Path, default=EXE, help='指定独立标识的测试构建，避免与正式版冲突')
    parser.add_argument('--pool-entry', type=Path, default=DEFAULT_POOL_ENTRY)
    parser.add_argument('--report', type=Path)
    parser.add_argument('--skip-auto-release', action='store_true', help='跳过约 2 分钟的自动收工端到端检查')
    parser.add_argument('--verify-schedule', action='store_true', help='额外验证两池启动补跑与重启恢复（约 3 分钟）')
    parser.add_argument('--verify-copies', action='store_true', help='额外验证同分支三副本、任务保护和清单外借调')
    args = parser.parse_args()
    report = run(args.pool_entry, args.skip_auto_release, exe=args.exe, verify_schedule=args.verify_schedule, verify_copies=args.verify_copies)
    text = json.dumps(report, ensure_ascii=False, indent=2)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(text, encoding='utf-8')
    print(text)
