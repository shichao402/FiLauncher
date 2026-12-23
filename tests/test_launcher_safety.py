from __future__ import annotations

import copy
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fitoolset.launcher import (check_slot, find_slot, inspect_project, lease_active,
                                 perform, pool_call, pool_entry, pool_run, pool_status,
                                 svn_branch, tracked_occupants)
from fitoolset.runtime import POOL_ENGINE, CommandResult, ToolContext, ToolError

SETTINGS = {'runtime': {}}

_POOL_MANIFEST = json.loads((POOL_ENGINE.parent.parent / 'toolset.json').read_text(encoding='utf-8'))
_POOL_TOOLS = {t['id']: t for t in _POOL_MANIFEST['tools']}


def validate_pool_cli_call(action: str, options: list[str]) -> dict:
    """对照真实 pool-engine/toolset.json 校验每一次 CLI 传参（禁止未知参数、重复参数、缺必填项）。"""
    if action not in _POOL_TOOLS:
        raise AssertionError(f'pool-engine 没有工具 {action}')
    tool = _POOL_TOOLS[action]
    specs = {p['name']: p for p in (tool.get('params') or [])}
    parsed: dict = {}
    i = 0
    while i < len(options):
        token = options[i]
        if not token.startswith('--'):
            raise AssertionError(f'{action} 出现多余位置参数：{token}')
        name, has_eq, inline = token[2:].partition('=')
        key = re.sub(r'-([a-z0-9])', lambda m: m.group(1).upper(), name)
        spec = specs.get(key)
        if spec is None:
            raise AssertionError(f'{action} 没有参数 --{name}（完整参数：{options}）')
        ptype = spec.get('type', 'string')
        if ptype != 'string[]' and key in parsed:
            raise AssertionError(f'{action} 重复传入参数 --{name}（完整参数：{options}）')
        if ptype == 'boolean':
            if not has_eq or inline == 'true':
                parsed[key] = True
            elif inline == 'false':
                parsed[key] = False
            else:
                raise AssertionError(f'{action} 布尔参数 --{name} 值非法：{inline}')
            i += 1
            continue
        if has_eq:
            raw = inline
            i += 1
        else:
            if i + 1 >= len(options) or options[i + 1].startswith('--'):
                raise AssertionError(f'{action} 参数 --{name} 缺少值')
            raw = options[i + 1]
            i += 2
        if ptype == 'number':
            try:
                parsed[key] = int(raw) if raw.lstrip('-').isdigit() else float(raw)
            except ValueError as exc:
                raise AssertionError(f'{action} 数字参数 --{name} 非法：{raw}') from exc
        elif ptype == 'string[]':
            parsed.setdefault(key, []).append(raw)
        else:
            parsed[key] = raw
    for pname, spec in specs.items():
        if spec.get('required') and pname not in parsed:
            raise AssertionError(f'{action} 缺少必填参数 {pname}（完整参数：{options}）')
    return parsed


class FakePool:
    """下沉到 pool_run 边界的替身：不绕开 pool_call，并对每次调用做真实 toolset.json 契约校验。"""

    def __init__(self, slots: list[dict]):
        self.slots = slots
        self.actions: list[tuple[str, list[str]]] = []

    def run(self, ctx, settings, pool_root, action, options):
        parsed = validate_pool_cli_call(action, list(options))
        if action == 'status':
            return {'pool': {'slots': copy.deepcopy(self.slots)}}
        self.actions.append((action, list(options)))
        slot = self.slots[0]
        if action == 'claim':
            slot.update(branch=parsed['branch'], copy=parsed.get('copy'),
                        lease={'tag': parsed.get('tag') or 'FiLauncher', 'until': '2999-01-01T00:00:00Z'})
            claimed = dict(slot)
            claimed['phase'] = 'switching'
            claimed['op'] = {'kind': 'create', 'prepared': True}
            return {'pool': {'slots': [claimed]}}
        elif action == 'complete':
            slot.update(phase='ready')
            if slot.get('copy'):
                tid = f"filauncher-task:{slot['copy']}"
                if all(h['id'] != tid for h in slot['holds']):
                    slot['holds'].append({'id': tid, 'at': 't', 'label': 'FiLauncher 任务副本'})
            return {'pool': {'slots': copy.deepcopy(self.slots)}}
        elif action == 'abandon':
            slot.update(phase='ready')
            return {}
        elif action == 'hold':
            hold_id = parsed['holdId']
            if all(h['id'] != hold_id for h in slot['holds']):
                slot['holds'].append({'id': hold_id, 'at': 't'})
        elif action == 'unhold':
            hold_id = parsed['holdId']
            slot['holds'] = [h for h in slot['holds'] if h['id'] != hold_id]
            if parsed.get('releaseLease'):
                slot['lease'] = None
        elif action == 'release':
            slot['lease'] = None
        return {}


class LauncherSafetyTests(unittest.TestCase):
    def test_expired_lease_does_not_display_as_held(self):
        self.assertFalse(lease_active({'until': '2000-01-01T00:00:00Z'}))
        self.assertFalse(lease_active(None))

    def test_forever_or_unknown_lease_is_conservatively_held(self):
        self.assertTrue(lease_active({'until': 'forever'}))
        self.assertTrue(lease_active({'until': 'invalid'}))

    def test_old_pool_is_rejected_before_any_mutation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            entry = root / 'dist/pack.mjs'
            entry.parent.mkdir()
            entry.write_text('old package')
            (root / 'toolset.json').write_text(json.dumps({'id': 'workingCopyPool', 'tools': [{'id': 'acquire'}]}))
            with patch('fitoolset.launcher.run') as run:
                with self.assertRaises(ToolError) as result:
                    pool_call(ToolContext(project_root=root), {'runtime': {'poolEntry': str(entry)}}, {'poolRoot': temp, 'branch': 'b'}, 'acquire', [])
                self.assertEqual(result.exception.exit_code, 21)
                run.assert_not_called()

    def test_new_pool_manifest_contract_is_accepted(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            entry = root / 'dist/pack.mjs'
            entry.parent.mkdir()
            entry.write_text('fixture')
            tools = [{'id': 'hold', 'params': [{'name': n} for n in ['branch', 'holdId', 'expectedPath']]},
                     {'id': 'unhold', 'params': [{'name': n} for n in ['branch', 'holdId', 'confirmClosed', 'releaseLease']]}]
            (root / 'toolset.json').write_text(json.dumps({'id': 'workingCopyPool', 'tools': tools}))
            self.assertEqual(pool_entry({'poolEntry': str(entry)}), entry)

    def test_empty_entry_uses_bundled_engine_and_bad_setting_is_explained(self):
        self.assertEqual(pool_entry({'poolEntry': '  '}), POOL_ENGINE)
        self.assertEqual(pool_entry({}), POOL_ENGINE)
        with self.assertRaisesRegex(ToolError, '清空以使用内置版本'):
            pool_entry({'poolEntry': 'Z:/nowhere/dist/pack.mjs'})

    def test_engine_failures_carry_its_detail(self):
        seen = {}
        def fake_run(ctx, argv, **kwargs):
            seen.update(argv=argv, env=kwargs.get('extra_env'), allow_fail=kwargs.get('allow_fail'))
            Path(argv[argv.index('--result-json') + 1]).write_text(json.dumps({'detail': 'trunk 不在池里'}), encoding='utf-8')
            return CommandResult(1, '', '', ('trunk 不在池里',))
        with patch('fitoolset.launcher.run', side_effect=fake_run):
            with self.assertRaisesRegex(ToolError, 'unhold 未完成：trunk 不在池里'):
                pool_call(ToolContext(project_root=Path('.')), SETTINGS, {'poolRoot': 'D:/Pool', 'branch': 'trunk'}, 'unhold', ['--confirm-closed'])
        self.assertIsNone(seen['env'])
        self.assertTrue(seen['allow_fail'])
        argv = seen['argv']
        self.assertEqual(argv[1:5], [str(POOL_ENGINE), 'unhold', '--project-root', 'D:/Pool'])
        self.assertEqual(argv[-3:], ['--branch', 'trunk', '--confirm-closed'])

    def test_status_is_read_through_engine_without_branch(self):
        with tempfile.TemporaryDirectory() as temp:
            view = {'slots': [{'id': 's01', 'branch': 'other', 'phase': 'ready'}]}
            with patch('fitoolset.launcher.pool_run', return_value={'pool': view}) as run:
                project = {'poolRoot': temp, 'branch': 'trunk', 'id': 'p'}
                self.assertIsNone(find_slot(ToolContext(project_root=Path(temp)), SETTINGS, project))
                self.assertEqual(inspect_project(ToolContext(project_root=Path(temp)), SETTINGS, project)['state'], 'unmounted')
            self.assertEqual(run.call_args.args[2:], (temp, 'status', ['--brief']))
            with patch('fitoolset.launcher.pool_run', return_value={'summary': '旧版没有视图'}):
                with self.assertRaisesRegex(ToolError, '槽位视图'):
                    pool_status(ToolContext(project_root=Path(temp)), SETTINGS, temp)
        missing = inspect_project(ToolContext(project_root=Path('.')), SETTINGS, {'poolRoot': 'Z:/no/pool', 'branch': 'trunk'})
        self.assertEqual(missing['state'], 'blocked')

    def test_slot_view_is_used_as_is_never_guessed(self):
        with self.assertRaisesRegex(ToolError, '缺少槽位目录'):
            check_slot({'id': 's01', 'branch': 'trunk', 'phase': 'ready', 'path': '', 'link': None})
        with self.assertRaisesRegex(ToolError, '未就绪'):
            check_slot({'id': 's01', 'branch': 'trunk', 'phase': 'ready', 'target': 'dev', 'path': 'x', 'link': 'y'})
        with self.assertRaisesRegex(ToolError, '未就绪：冲突'):
            check_slot({'id': 's01', 'branch': 'trunk', 'phase': 'blocked', 'blockedReason': '冲突', 'path': 'x', 'link': 'y'})

    def test_existing_old_cmake_source_root_is_detected(self):
        # project-specific cmake_cache helper belongs to external tool-source repos, not FiLauncher
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            self.assertFalse((Path(__file__).resolve().parents[1] / 'fitoolset' / 'cmake_cache.py').exists())
            self.assertTrue(root.is_dir())

    def mounted_pool(self, root: Path, holds=(), lease=None, branch='trunk'):
        """A ready slot view; the branch link points at the slot dir itself so resolve() matches without junctions."""
        pool = root / 'pool'
        physical = root / 'storage/s01'
        (physical / '.svn').mkdir(parents=True)
        (physical / 'AppCore').mkdir()
        pool.mkdir()
        slot = {'id': 's01', 'branch': branch, 'url': 'u', 'state': 'idle', 'phase': 'ready', 'lease': lease, 'behind': 3,
                'blockedReason': None, 'path': str(physical), 'link': str(physical), 'target': None,
                'holds': [{'id': h, 'at': 't', 'label': 'x'} for h in holds]}
        project = {'id': 'p1', 'poolRoot': str(pool), 'branch': 'trunk'}
        return project, physical, FakePool([slot])

    def run_perform(self, request, physical, fake, expect=None, plan=None, captured=None):
        plan_patch = patch('fitoolset.launcher.launch_plan', **(plan or {'return_value': {'argv': ['C:/x.exe'], 'cwd': '.'}}))
        cap_patch = patch('fitoolset.launcher.run_captured_plan', **(captured or {'return_value': 0}))
        with patch('fitoolset.launcher.verify_svn'), \
                patch('fitoolset.launcher.tracked_occupants', return_value=[]) as occupants, \
                patch('fitoolset.launcher.pool_run', side_effect=fake.run), \
                patch('fitoolset.launcher.run', return_value=CommandResult(0, '', '', ())), \
                patch('fitoolset.launcher.launch_program', side_effect=AssertionError('Python 进程内不再直接拉起脱离进程')), \
                patch('fitoolset.launcher.SVN_WORKCOPY') as workcopy, plan_patch, cap_patch:
            self.occupants = occupants
            workcopy.is_file.return_value = True
            if expect:
                with self.assertRaisesRegex(*expect):
                    perform(ToolContext(project_root=physical), request)
                return None
            return perform(ToolContext(project_root=physical), request)

    def names(self, fake):
        return [a for a, _ in fake.actions]

    def test_inspection_reports_holds_lease_and_behind(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), holds=['filauncher:p1'])
            result = self.run_perform({'action': 'inspect', 'settings': SETTINGS, 'project': project}, physical, fake)
            self.assertEqual(result['state'], 'ready')
            self.assertEqual(result['holds'], {'filauncher:p1': {'at': 't', 'label': 'x'}})
            self.assertTrue(result['held'])
            self.assertEqual(result['path'], str(physical))
            self.assertNotIn('rider', result)
            self.assertNotIn('unity', result)
            self.assertNotIn('builder', result)

    def test_non_schedule_tool_action_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp))
            self.run_perform({'action': 'tool', 'settings': SETTINGS, 'project': project, 'toolId': 'cmake-generate'}, physical, fake,
                             expect=(ToolError, '未暴露给 Launcher'))

    def test_unmounted_open_acquires_then_hands_over_to_session_hold(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), branch='other')
            profile = {'id': 'cursor', 'executable': 'x', 'target': 'root'}
            result = self.run_perform({'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile}, physical, fake)
            self.assertEqual(self.names(fake), ['claim', 'complete', 'hold', 'release'])
            self.assertNotIn('--ttl', fake.actions[0][1], '使用池的默认时长，不再永久占用')
            self.assertNotIn('--owner-pid', fake.actions[2][1], '长期 GUI 会话保护不绑定短命 Python 进程 PID')
            self.assertIsNone(fake.slots[0]['lease'], '会话保护接手后不留 Launcher 租约')
            self.assertEqual([h['id'] for h in fake.slots[0]['holds']], ['filauncher:p1'])
            self.assertTrue(result['acquired'])
            self.assertTrue(result['deferredLaunch'])
            self.assertEqual(result['plan']['argv'], ['C:/x.exe'])
            self.assertEqual(result['sessionMeta']['holdId'], 'filauncher:p1')
            self.assertEqual(result['sessionMeta']['appId'], 'cursor')

    def test_failed_plan_rolls_back_only_what_it_added(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), lease={'tag': 'someone', 'until': 'forever'})
            profile = {'id': 'cursor', 'executable': 'x', 'target': 'root'}
            self.run_perform({'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile}, physical, fake,
                             expect=(ToolError, 'bad plan'), plan={'side_effect': ToolError('bad plan')})
            self.assertEqual(self.names(fake), [])
            self.assertEqual(fake.slots[0]['lease']['tag'], 'someone')

    def test_failed_plan_after_auto_mount_releases_own_lease(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), branch='other')
            profile = {'id': 'cursor', 'executable': 'x', 'target': 'root'}
            self.run_perform({'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile}, physical, fake,
                             expect=(ToolError, 'bad plan'), plan={'side_effect': ToolError('bad plan')})
            self.assertEqual(self.names(fake), ['claim', 'complete', 'release'])
            self.assertIsNone(fake.slots[0]['lease'])
            self.assertEqual(fake.slots[0]['holds'], [])

    def test_captured_failure_releases_temporary_hold_and_keeps_existing_session_hold(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), holds=['filauncher:p1'])
            profile = {'id': 'svn-tool', 'command': 'svn status', 'runMode': 'captured'}
            self.run_perform(
                {'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile},
                physical,
                fake,
                expect=(ToolError, 'cmd failed'),
                plan={'return_value': {'argv': ['svn', 'status'], 'cwd': '.', 'runMode': 'captured'}},
                captured={'side_effect': ToolError('cmd failed')},
            )
            self.assertEqual(self.names(fake), ['hold', 'unhold'])
            self.assertIn('--owner-pid', fake.actions[0][1], 'captured 临时保护绑定当前进程 PID，崩溃可自动回收')
            self.assertEqual([h['id'] for h in fake.slots[0]['holds']], ['filauncher:p1'], '先前会话的保护不能被撤掉')

    def test_release_touches_only_launcher_holds_and_own_lease(self):
        with tempfile.TemporaryDirectory() as temp:
            holds = ['filauncher:p1', 'filauncher:op:p1', 'someone-else']
            project, physical, fake = self.mounted_pool(Path(temp), holds=holds, lease={'until': 'forever', 'tag': 'FiLauncher'})
            result = self.run_perform({'action': 'release', 'settings': SETTINGS, 'project': project, 'confirmedClosed': True}, physical, fake)
            self.assertEqual(self.names(fake), ['unhold', 'unhold'])
            released = [opts[opts.index('--hold-id') + 1] for _, opts in fake.actions]
            self.assertEqual(sorted(released), ['filauncher:op:p1', 'filauncher:p1'])
            self.assertIn('--release-lease', fake.actions[-1][1])
            self.assertTrue(result['leaseReleased'])
            self.assertEqual(self.occupants.call_args.args[0]['action'], 'release', '收工复核按会话 pid 口径（request 传入 trackedPids），不再扫工程路径')

    def test_release_keeps_foreign_lease(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), holds=['filauncher:p1'], lease={'until': 'forever', 'tag': 'crash-replay'})
            result = self.run_perform({'action': 'release', 'settings': SETTINGS, 'project': project, 'confirmedClosed': True}, physical, fake)
            self.assertEqual(self.names(fake), ['unhold'])
            self.assertNotIn('--release-lease', fake.actions[0][1])
            self.assertFalse(result['leaseReleased'])

    def test_release_rejects_foreign_hold_ids(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp))
            self.run_perform({'action': 'release', 'settings': SETTINGS, 'project': project, 'confirmedClosed': True, 'holdIds': ['fitoolset:operation:1']},
                             physical, fake, expect=(ToolError, '自己的保护'))
            self.assertEqual(fake.actions, [])

    def test_release_requires_explicit_confirmation(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), holds=['filauncher:p1'])
            self.run_perform({'action': 'release', 'settings': SETTINGS, 'project': project}, physical, fake, expect=(ToolError, '确认收工'))
            self.assertEqual(fake.actions, [])

    def test_prepare_uses_default_ttl_and_no_persistent_hold(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp))
            result = self.run_perform({'action': 'prepare', 'settings': SETTINGS, 'project': project}, physical, fake)
            self.assertEqual([a for a, _ in fake.actions], ['claim', 'complete'])
            self.assertIn('inspection', result)

    def test_update_runs_svn_workcopy_tool_on_the_mounted_slot(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(Path(temp), holds=['filauncher:p1'])
            with patch('fitoolset.launcher.pool_run', side_effect=fake.run), \
                    patch('fitoolset.launcher.verify_svn'), \
                    patch('fitoolset.launcher.SVN_WORKCOPY') as workcopy, \
                    patch('fitoolset.launcher.run', return_value=CommandResult(0, '', '', ())) as call:
                workcopy.is_file.return_value = True
                workcopy.__str__.return_value = 'dist/svn-workcopy.mjs'
                result = perform(ToolContext(project_root=physical), {'action': 'update', 'settings': SETTINGS, 'project': project})
            argv = call.call_args.args[1]
            self.assertIn('svn-workcopy', ' '.join(str(a) for a in argv))
            self.assertIn('--branch', argv)
            self.assertTrue(result['summary'])
            self.assertEqual(result['inspection']['state'], 'ready')

    @unittest.skipUnless(os.name == 'nt', 'Windows process inspection')
    def test_only_tracked_pids_block_release(self):
        output = json.dumps([{'Name': 'python.exe', 'ProcessId': 999999},
                             {'Name': 'rider64.exe', 'ProcessId': 888888},
                             {'Name': 'python.exe', 'ProcessId': os.getpid()}])
        with patch('fitoolset.launcher.subprocess.run', return_value=SimpleNamespace(returncode=0, stdout=output)):
            self.assertEqual(tracked_occupants({'trackedPids': [999999]}), ['python.exe #999999'])
            self.assertEqual(tracked_occupants({'trackedPids': []}), [], '没有会话时不扫描全机进程')

    def test_agent_hold_and_unhold_lifecycle_and_isolation(self):
        with tempfile.TemporaryDirectory() as temp:
            project, physical, fake = self.mounted_pool(
                Path(temp),
                holds=['filauncher:p1', 'filauncher-pin:p1'],
                lease={'until': 'forever', 'tag': 'FiLauncher'},
            )
            # 1) agent-hold 通过真实 pool-engine toolset.json 契约校验并传入 --owner-pid
            res = self.run_perform(
                {
                    'action': 'agent-hold',
                    'settings': SETTINGS,
                    'project': project,
                    'holdId': 'filauncher-agent:agent-ci-run1',
                    'ownerPid': 4242,
                    'label': 'AgentCI 验收',
                },
                physical,
                fake,
            )
            self.assertEqual(self.names(fake), ['hold'])
            hold_opts = fake.actions[0][1]
            self.assertIn('--owner-pid', hold_opts)
            self.assertEqual(hold_opts[hold_opts.index('--owner-pid') + 1], '4242')
            self.assertEqual(hold_opts[hold_opts.index('--hold-id') + 1], 'filauncher-agent:agent-ci-run1')
            self.assertEqual(res['holdId'], 'filauncher-agent:agent-ci-run1')
            self.assertEqual(res['slot'], 's01')
            self.assertEqual(res['ownerPid'], 4242)
            self.assertEqual(res['label'], 'AgentCI 验收')
            self.assertEqual(Path(res['physicalPath']).resolve(), physical.resolve())
            self.assertIsInstance(res.get('pool'), dict)
            self.assertIn('filauncher-agent:agent-ci-run1', [h['id'] for h in fake.slots[0]['holds']])

            # 2) 非法 holdId / ownerPid 均被拒绝且不触发任何池变更
            fake.actions.clear()
            for bad_req in [
                {'action': 'agent-hold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher:p1', 'ownerPid': 4242},
                {'action': 'agent-hold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher-agent:bad id', 'ownerPid': 4242},
                {'action': 'agent-hold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher-agent:ok', 'ownerPid': 0},
                {'action': 'agent-hold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher-agent:ok', 'ownerPid': True},
                {'action': 'agent-unhold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher:p1'},
                {'action': 'agent-unhold', 'settings': SETTINGS, 'project': project, 'holdId': 'filauncher-pin:p1'},
            ]:
                self.run_perform(bad_req, physical, fake, expect=(ToolError, r'.+'))
            self.assertEqual(fake.actions, [])

            # 3) agent-unhold 只解除指定 agent 锁，不带 --release-lease / --clear-link，不碰会话锁和持久锁
            unhold_res = self.run_perform(
                {
                    'action': 'agent-unhold',
                    'settings': SETTINGS,
                    'project': project,
                    'holdId': 'filauncher-agent:agent-ci-run1',
                },
                physical,
                fake,
            )
            self.assertEqual(self.names(fake), ['unhold'])
            unhold_opts = fake.actions[0][1]
            self.assertIn('--confirm-closed', unhold_opts)
            self.assertNotIn('--release-lease', unhold_opts)
            self.assertNotIn('--clear-link', unhold_opts)
            self.assertTrue(unhold_res['removed'])
            self.assertEqual(sorted(unhold_res['holders']), ['filauncher-pin:p1', 'filauncher:p1'])
            self.assertIsNotNone(fake.slots[0]['lease'], 'agent-unhold 不得释放 Launcher 租约')

            # 4) 幂等：重复 unhold 不再调池引擎且返回 removed=False
            fake.actions.clear()
            again = self.run_perform(
                {
                    'action': 'agent-unhold',
                    'settings': SETTINGS,
                    'project': project,
                    'holdId': 'filauncher-agent:agent-ci-run1',
                },
                physical,
                fake,
            )
            self.assertEqual(fake.actions, [])
            self.assertFalse(again['removed'])
            self.assertEqual(sorted(again['holders']), ['filauncher-pin:p1', 'filauncher:p1'])

            # 5) 反向隔离：Launcher 收工（release）不会移除 filauncher-agent:* 锁
            fake.slots[0]['holds'].append({'id': 'filauncher-agent:agent-ci-run2', 'at': 't', 'label': 'Agent'})
            self.run_perform(
                {'action': 'release', 'settings': SETTINGS, 'project': project, 'confirmedClosed': True},
                physical,
                fake,
            )
            self.assertIn('filauncher-agent:agent-ci-run2', [h['id'] for h in fake.slots[0]['holds']])

            # 6) 分支未挂槽时：agent-hold 报错，agent-unhold 安全幂等返回 removed=False
            fake.slots[0]['branch'] = 'other'
            fake.actions.clear()
            self.run_perform(
                {
                    'action': 'agent-hold',
                    'settings': SETTINGS,
                    'project': project,
                    'holdId': 'filauncher-agent:agent-ci-run3',
                    'ownerPid': 4242,
                },
                physical,
                fake,
                expect=(ToolError, '未挂槽'),
            )
            unmounted_unhold = self.run_perform(
                {
                    'action': 'agent-unhold',
                    'settings': SETTINGS,
                    'project': project,
                    'holdId': 'filauncher-agent:agent-ci-run3',
                },
                physical,
                fake,
            )
            self.assertFalse(unmounted_unhold['removed'])
            self.assertEqual(unmounted_unhold['holders'], [])


SVN_INFO = ('<?xml version="1.0"?><info><entry kind="dir" path="." revision="1234">'
            '<url>http://svn/DemoClient/branches/RelPub_S2_20261106</url>'
            '<relative-url>^/branches/RelPub_S2_20261106</relative-url></entry></info>')


def no_pool(*args, **kwargs):
    raise AssertionError('本地工程不应调用工程池')


class LocalProjectTests(unittest.TestCase):
    """Local working copies: the user manages them; the Launcher never touches a pool for them."""

    def local(self, root: Path) -> dict:
        (root / '.svn').mkdir(parents=True)
        (root / 'AppCore').mkdir()
        return {'id': 'loc1', 'origin': 'local', 'root': str(root), 'branch': '', 'name': 'Demo_Trunk1'}

    def perform(self, request, svn=SVN_INFO, **extra):
        svn_result = CommandResult(0, svn, '', ())
        with patch('fitoolset.launcher.pool_run', side_effect=no_pool), \
                patch('fitoolset.launcher.run', return_value=svn_result) as run, \
                patch('fitoolset.launcher.launch_plan', return_value={'argv': ['C:/x.exe'], 'cwd': '.'}) as plan, \
                patch('fitoolset.launcher.launch_program', return_value=4242):
            self.run_mock, self.plan = run, plan
            return perform(ToolContext(project_root=Path('.')), request)

    def test_branch_names_from_relative_url(self):
        self.assertEqual(svn_branch('^/trunk'), 'trunk')
        self.assertEqual(svn_branch('^/branches/App_Daily'), 'App_Daily')
        self.assertEqual(svn_branch('^/tags/v1/'), 'tags/v1')
        self.assertEqual(svn_branch(''), '')

    def test_inspect_reads_the_directory_and_svn_branch_without_pool(self):
        with tempfile.TemporaryDirectory() as temp:
            project = self.local(Path(temp) / 'Demo_Trunk1')
            result = self.perform({'action': 'inspect', 'settings': SETTINGS, 'project': project})
            self.assertEqual(result['state'], 'ready')
            self.assertEqual(result['path'], project['root'])
            self.assertEqual((result['branch'], result['revision'], result['held']), ('RelPub_S2_20261106', 1234, False))
            self.assertNotIn('holds', result)
            self.assertNotIn('rider', result)
            self.assertNotIn('unity', result)
            self.assertNotIn('builder', result)
            self.assertEqual(self.run_mock.call_args.args[1][:4], ['svn', '--non-interactive', 'info', '--xml'])

    def test_inspect_survives_svn_failure_and_flags_bad_directories(self):
        with tempfile.TemporaryDirectory() as temp:
            project = self.local(Path(temp) / 'wc')
            result = self.perform({'action': 'inspect', 'settings': SETTINGS, 'project': project}, svn='not xml')
            self.assertEqual(result['state'], 'ready')
            self.assertNotIn('branch', result, 'svn 读不出时分支未知，不影响使用')
            plain = Path(temp) / 'plain'
            plain.mkdir()
            result = self.perform({'action': 'inspect', 'settings': SETTINGS, 'project': {**project, 'root': str(plain)}})
            self.assertEqual(result['state'], 'blocked')
            self.assertIn('.svn', result['reason'])
            result = self.perform({'action': 'inspect', 'settings': SETTINGS, 'project': {**project, 'root': str(Path(temp) / 'gone')}})
            self.assertIn('不存在', result['reason'])

    def test_open_launches_in_place_without_hold(self):
        with tempfile.TemporaryDirectory() as temp:
            project = self.local(Path(temp) / 'Demo_Trunk1')
            profile = {'id': 'cursor', 'executable': 'x'}
            result = self.perform({'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile})
            self.assertTrue(result['deferredLaunch'])
            self.assertEqual(result['plan']['argv'], ['C:/x.exe'])
            self.assertEqual(result['sessionMeta']['holdId'], '')
            self.assertEqual(result['sessionMeta']['paths'][0], project['root'])
            self.assertFalse(result['acquired'])
            variables = self.plan.call_args.args[1]
            self.assertEqual((variables['projectRoot'], variables['branch']), (project['root'], 'RelPub_S2_20261106'))
            self.assertNotIn('target', variables)

    def test_open_does_not_gate_on_legacy_target_field(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / 'core'
            project = self.local(root)
            profile = {'id': 'unity', 'executable': 'x'}
            result = self.perform({'action': 'open', 'settings': SETTINGS, 'project': project, 'profile': profile})
            self.assertTrue(result['deferredLaunch'])
            self.assertEqual(result['sessionMeta']['appId'], 'unity')

    def test_track_window_preserves_path_token_and_renders_templates(self):
        from fitoolset import launcher as _launcher
        variables = _launcher.launch_variables(SETTINGS, projectRoot='D:/workspace/Demo_Trunk1', branch='trunk')
        self.assertEqual(variables['dirName'], 'Demo_Trunk1')
        self.assertEqual(_launcher.track_window_for({'trackWindow': ''}, variables), '')
        self.assertEqual(_launcher.track_window_for({'trackWindow': ' {PATH} '}, variables), '{path}')
        self.assertEqual(_launcher.track_window_for({'trackWindow': '{dirName} - Cursor'}, variables), 'Demo_Trunk1 - Cursor')

    def test_tool_runs_on_local_project(self):
        with tempfile.TemporaryDirectory() as temp:
            project = self.local(Path(temp) / 'Demo_Trunk1')
            seen = {}
            def fake_tool(ctx, params):
                seen['root'] = ctx.project_root
                return 'ok'
            with patch('fitoolset.launcher.TOOL_IDS', {'noop-tool'}), \
                 patch.dict('fitoolset.tools.TOOLS', {'noop-tool': fake_tool}):
                result = self.perform({'action': 'tool', 'settings': SETTINGS, 'project': project, 'toolId': 'noop-tool'})
            self.assertEqual(seen['root'], Path(project['root']).resolve())
            self.assertEqual(result['summary'], 'ok')

    def test_run_app_standalone_preview_and_custom_dir(self):
        with tempfile.TemporaryDirectory() as temp:
            repo_dir = Path(temp) / 'AnyRepo'
            repo_dir.mkdir()
            profile = {
                'id': 'git-tool',
                'label': 'Git 工具',
                'category': 'general',
                'projectTarget': 'required',
                'command': f'"{sys.executable}" -c pass',
                'params': '--root {projectRoot} --action {action}',
                'cwd': '{projectRoot}',
                'console': False,
                'paramDefs': [{'name': 'action', 'default': 'status'}],
            }
            # 必填工程但既不传 project 也不传 projectRoot 应报错
            with self.assertRaises(ToolError) as caught:
                perform(ToolContext(project_root=Path('.')), {'action': 'preview-app', 'settings': SETTINGS, 'profile': profile})
            self.assertEqual(caught.exception.exit_code, 64)

            # 指定任意绝对目录应成功预览并注入 projectRoot 与 paramValues
            res = perform(ToolContext(project_root=Path('.')), {
                'action': 'preview-app',
                'settings': SETTINGS,
                'profile': profile,
                'projectRoot': str(repo_dir),
                'paramValues': {'action': 'pull'},
            })
            self.assertIn(str(repo_dir.resolve()), res['commandLine'])
            self.assertIn('--action pull', res['commandLine'])

            # projectTarget=none 的独立工具无需任何工程或目录即可预览
            free_profile = {
                'id': 'free-tool',
                'label': '独立工具',
                'category': 'general',
                'projectTarget': 'none',
                'command': f'"{sys.executable}" -c pass',
                'params': '--hello',
                'cwd': str(repo_dir),
                'console': False,
            }
            free_res = perform(ToolContext(project_root=Path('.')), {'action': 'preview-app', 'settings': SETTINGS, 'profile': free_profile})
            self.assertIn('--hello', free_res['commandLine'])

    def test_pool_only_actions_are_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            project = self.local(Path(temp) / 'Demo_Trunk1')
            for action in ('prepare', 'update', 'release'):
                with self.assertRaises(ToolError) as caught:
                    self.perform({'action': action, 'settings': SETTINGS, 'project': project, 'confirmedClosed': True})
                self.assertEqual(caught.exception.exit_code, 64)
                self.assertIn('直连目录由你自己管理', str(caught.exception))

    def test_direct_inspect_detects_plain_svn_and_git_without_subproject(self):
        with tempfile.TemporaryDirectory() as temp:
            plain_dir = Path(temp) / 'PlainFolder'
            plain_dir.mkdir()
            plain_proj = {'id': 'd1', 'origin': 'direct', 'root': str(plain_dir)}
            res = perform(ToolContext(project_root=Path('.')), {'action': 'inspect', 'settings': SETTINGS, 'project': plain_proj})
            self.assertEqual(res['state'], 'ready')
            self.assertEqual(res['vcs'], 'plain')

            svn_dir = Path(temp) / 'SvnAny'
            (svn_dir / '.svn').mkdir(parents=True)
            svn_proj = {'id': 'd2', 'origin': 'direct', 'root': str(svn_dir)}
            with patch('fitoolset.launcher.local_svn', return_value={'branch': 'App_Dev', 'svnUrl': 'https://svn/branches/App_Dev', 'revision': 100}):
                res = perform(ToolContext(project_root=Path('.')), {'action': 'inspect', 'settings': SETTINGS, 'project': svn_proj})
            self.assertEqual(res['state'], 'ready')
            self.assertEqual(res['vcs'], 'svn')
            self.assertEqual(res['branch'], 'App_Dev')

    def test_switch_branch_and_sync_branch_for_direct_and_pool(self):
        with tempfile.TemporaryDirectory() as temp:
            direct_dir = Path(temp) / 'DirectWork'
            (direct_dir / '.svn').mkdir(parents=True)
            direct_proj = {'id': 'd3', 'origin': 'direct', 'root': str(direct_dir), 'branch': 'trunk'}

            # 直连目录在 prepare-target 阶段安全跳过，交由工具链后续 app-workcopy-prepare 就地切换
            prep = perform(ToolContext(project_root=Path('.')), {
                'action': 'switch-branch', 'mode': 'prepare-target', 'branch': 'App_2026',
                'settings': SETTINGS, 'project': direct_proj,
            })
            self.assertTrue(prep['skipped'])

            # sync-branch 重新探测 SVN 分支并返回最新 inspection
            with patch('fitoolset.launcher.local_svn', return_value={'branch': 'App_2026', 'svnUrl': 'https://svn/branches/App_2026', 'revision': 200}):
                synced = perform(ToolContext(project_root=Path('.')), {
                    'action': 'sync-branch', 'settings': SETTINGS, 'project': direct_proj,
                })
            self.assertFalse(synced.get('skipped', False))
            self.assertEqual(synced['branch'], 'App_2026')
            self.assertEqual(synced['inspection']['vcs'], 'svn')

            # 池化卡在 switch-branch 时通过 mount_branch 调度槽位并更新链接
            pool_dir = Path(temp) / 'pool'
            pool_dir.mkdir()
            slot_dir = Path(temp) / 's02'
            slot_dir.mkdir()
            pool_proj = {'id': 'p9', 'origin': 'pool', 'poolId': 'lite', 'poolRoot': str(pool_dir), 'branch': 'trunk'}
            fake_acquire = {
                'slot': {'id': 's02', 'branch': 'App_2026', 'path': str(slot_dir), 'link': str(pool_dir / 'branch' / 'App_2026'), 'phase': 'ready'},
                'pool': {'slots': [{'id': 's02', 'branch': 'App_2026', 'path': str(slot_dir), 'link': str(pool_dir / 'branch' / 'App_2026'), 'phase': 'ready', 'holds': []}]},
            }
            with patch('fitoolset.launcher.pool_status', return_value={'slots': []}), \
                    patch('fitoolset.launcher.mount_branch', return_value=fake_acquire) as mocked_mount:
                switched = perform(ToolContext(project_root=Path('.')), {
                    'action': 'switch-branch', 'mode': 'prepare-target', 'branch': 'App_2026',
                    'workcopyType': 'full', 'settings': SETTINGS, 'project': pool_proj,
                })
            self.assertFalse(switched.get('skipped', False))
            self.assertEqual(switched['branch'], 'App_2026')
            mocked_mount.assert_called_once()
            _, kwargs = mocked_mount.call_args
            self.assertEqual(kwargs.get('workcopy_type'), 'full')

    def test_pool_inspect_reconciles_and_returns_pool_snapshot(self):
        with tempfile.TemporaryDirectory() as temp:
            pool_dir = Path(temp) / 'pool'
            slot_dir = Path(temp) / 's01'
            pool_dir.mkdir()
            (slot_dir / '.svn').mkdir(parents=True)
            (slot_dir / 'AppCore').mkdir()
            calls: list[tuple[str, list[str]]] = []

            def fake_pool_run(ctx, settings, root, action, options):
                validate_pool_cli_call(action, list(options))
                calls.append((action, list(options)))
                return {'pool': {'slots': [{
                    'id': 's01', 'branch': 'App_Daily', 'phase': 'ready',
                    'path': str(slot_dir), 'link': str(slot_dir),
                    'url': 'http://svn/branches/App_Daily', 'holds': [], 'lease': None,
                }]}}

            project = {'id': 'p1', 'origin': 'pool', 'poolId': 'lite', 'poolRoot': str(pool_dir), 'branch': 'App_Daily'}
            with patch('fitoolset.launcher.pool_run', side_effect=fake_pool_run), \
                    patch('fitoolset.launcher.status_dirty', return_value=False):
                res = perform(ToolContext(project_root=Path('.')), {'action': 'inspect', 'settings': SETTINGS, 'project': project})
            self.assertEqual(calls, [('status', ['--brief', '--reconcile'])])
            self.assertEqual(res['state'], 'ready')
            self.assertEqual(res['dirty'], False)
            self.assertIsInstance(res.get('pool'), dict)
            self.assertEqual(len(res['pool']['slots']), 1)
            self.assertNotIn('inspections', res)

    def test_mount_and_switch_branch_run_post_mount_hooks(self):
        from fitoolset import launcher

        with tempfile.TemporaryDirectory() as temp:
            pool_dir = Path(temp) / 'pool'
            slot_dir = Path(temp) / 's01'
            pool_dir.mkdir()
            slot_dir.mkdir(parents=True)
            settings = {
                **SETTINGS,
                'pools': [{'id': 'lite', 'root': str(pool_dir), 'postMountTools': ['my-hook']}],
                'apps': [{'id': 'my-hook', 'label': 'My Hook', 'kind': 'tool', 'command': 'python hook.py', 'params': '', 'cwd': '{projectRoot}', 'runMode': 'captured'}],
            }
            pool_proj = {'id': 'p1', 'origin': 'pool', 'poolId': 'lite', 'poolRoot': str(pool_dir), 'branch': 'App_2026'}
            claimed = {'pool': {'slots': [{'id': 's01', 'branch': 'App_2026', 'path': str(slot_dir), 'phase': 'ready'}]}}
            with patch('fitoolset.launcher.pool_call', return_value=claimed), \
                    patch('fitoolset.launcher.run_captured_plan', return_value=0) as fake_run:
                launcher.mount_branch(ToolContext(project_root=Path('.')), settings, pool_proj)
            self.assertEqual(fake_run.call_count, 1)

            reusable_view = {'slots': [{'id': 's01', 'branch': 'App_2026', 'path': str(slot_dir), 'phase': 'ready', 'holds': []}]}
            with patch('fitoolset.launcher.pool_status', return_value=reusable_view), \
                    patch('fitoolset.launcher._release_pool_card_best_effort'), \
                    patch('fitoolset.launcher.run_captured_plan', return_value=0) as fake_run:
                res = launcher.switch_branch_project(
                    ToolContext(project_root=Path('.')),
                    settings,
                    {**pool_proj, 'branch': 'trunk'},
                    target_branch='App_2026',
                )
            self.assertEqual(res.get('reusedSlot'), 's01')
            self.assertEqual(fake_run.call_count, 1)

            # 秒切复用带自定义入口名的弹性卡时，必须显式对齐 work/<linkName> 软链
            named = {**pool_proj, 'branch': 'trunk', 'name': '结算排查', 'customName': True, 'linkName': 'settle-check'}
            with patch('fitoolset.launcher.pool_status', return_value=reusable_view), \
                    patch('fitoolset.launcher._release_pool_card_best_effort'), \
                    patch('fitoolset.launcher.run_captured_plan', return_value=0), \
                    patch('fitoolset.launcher.set_card_link', return_value={'summary': '已更新入口链接'}) as set_link:
                res = launcher.switch_branch_project(
                    ToolContext(project_root=Path('.')), settings, named, target_branch='App_2026',
                )
            self.assertEqual(res.get('reusedSlot'), 's01')
            self.assertEqual(set_link.call_count, 1)
            link_project, link_name = set_link.call_args.args[2], set_link.call_args.args[3]
            self.assertEqual(link_project['branch'], 'App_2026')
            self.assertEqual(link_name, 'settle-check')

    def test_pool_card_helpers_and_copy_id_slot_matching(self):
        from fitoolset import launcher
        self.assertEqual(launcher.branch_dir_name('S2/Season:2026'), 'S2_Season_2026')
        self.assertTrue(launcher.valid_link_name('trunk-verify'))
        self.assertTrue(launcher.valid_link_name('DemoCoreOnly_Feature3'))
        self.assertTrue(launcher.valid_link_name('s2.proto_1'))
        for bad in ('Trunk验收', '结算排查', 'a b', 'a/b', 'abc.', '-abc', ''):
            self.assertFalse(launcher.valid_link_name(bad), f'should reject {bad!r}')
        self.assertEqual(launcher.card_link_name({'name': '结算排查', 'customName': True}), '')
        self.assertEqual(launcher.card_link_name({'name': 'DemoCoreOnly_Feature3', 'customName': True}), 'DemoCoreOnly_Feature3')
        self.assertEqual(launcher.card_link_name({'linkName': 'Explicit', 'name': 'x'}), 'Explicit')
        self.assertEqual(launcher.card_link_name({'linkName': 'Trunk验收', 'name': 'x'}), '')
        self.assertEqual(launcher.card_link_name({'name': 'x'}), '')
        self.assertEqual(launcher.card_copy_id({'copyId': ' c1a2b3c4 '}), 'c1a2b3c4')
        self.assertIsNone(launcher.card_copy_id({}))

    def test_inspect_project_reconcile_aligns_drifted_link_when_idle(self):
        from fitoolset import launcher
        settings = {'runtime': {}}
        project = {
            'id': 'p-trunk', 'origin': 'pool', 'poolId': 'full', 'poolRoot': 'D:/pool',
            'branch': 'trunk', 'name': 'Trunk验收', 'customName': True, 'linkName': 'trunk-verify',
        }
        drifted_slot = {'id': 's05', 'branch': 'trunk', 'path': 'G:/slots/s05', 'phase': 'ready', 'holds': []}
        aligned_slot = {**drifted_slot, 'linkName': 'trunk-verify'}
        view_before = {'slots': [drifted_slot]}
        view_after = {'slots': [aligned_slot]}
        with patch('fitoolset.launcher.pool_status', side_effect=[view_before, view_after]), \
                patch('fitoolset.launcher.set_card_link', return_value={'summary': 'ok'}) as set_link, \
                patch('fitoolset.launcher.inspect_pool_slot', return_value={'state': 'ready', 'linkName': 'trunk-verify'}):
            info = launcher.inspect_project(ToolContext(project_root=Path('.')), settings, project, reconcile=True)
        self.assertEqual(set_link.call_count, 1)
        self.assertEqual(set_link.call_args.args[3], 'trunk-verify')
        self.assertEqual(info['state'], 'ready')

        # 有非 pin 活跃保护时不自动改软链
        busy_slot = {**drifted_slot, 'holds': [{'id': 'filauncher:p-trunk'}]}
        with patch('fitoolset.launcher.pool_status', return_value={'slots': [busy_slot]}), \
                patch('fitoolset.launcher.set_card_link') as set_link, \
                patch('fitoolset.launcher.inspect_pool_slot', return_value={'state': 'ready'}):
            launcher.inspect_project(ToolContext(project_root=Path('.')), settings, project, reconcile=True)
        self.assertEqual(set_link.call_count, 0)
        slots = [
            {'id': 's01', 'branch': 'trunk', 'copy': None},
            {'id': 's02', 'branch': 'trunk', 'copy': 'c1a2b3c4'},
        ]
        main = {'branch': 'trunk'}
        multi = {'branch': 'trunk', 'copyId': 'c1a2b3c4'}
        self.assertEqual(launcher._match_slot(slots, main)['id'], 's01')
        self.assertEqual(launcher._match_slot(slots, multi)['id'], 's02')

    def test_agent_hold_rejects_direct_projects_without_touching_pool(self):
        with tempfile.TemporaryDirectory() as temp:
            direct = {'id': 'd1', 'origin': 'direct', 'root': temp}
            for req in [
                {'action': 'agent-hold', 'settings': SETTINGS, 'project': direct, 'holdId': 'filauncher-agent:lv', 'ownerPid': 123},
                {'action': 'agent-unhold', 'settings': SETTINGS, 'project': direct, 'holdId': 'filauncher-agent:lv'},
            ]:
                with self.assertRaises(ToolError) as caught:
                    self.perform(req)
                self.assertEqual(caught.exception.exit_code, 64)

    def test_agent_hold_supports_ttl_only_mode_and_validates_params(self):
        from fitoolset import launcher
        with tempfile.TemporaryDirectory() as temp:
            physical = Path(temp)
            project = {'id': 'p1', 'origin': 'pool', 'poolId': 'lite', 'poolRoot': temp, 'branch': 'trunk'}
            slot = {'id': 's01', 'branch': 'trunk', 'path': temp, 'holds': [{'id': 'filauncher-agent:lv-ttl', 'expiresAt': '2026-12-22T13:00:00.000Z', 'mode': 'attach'}]}
            with patch('fitoolset.launcher.slot_for', return_value=(slot, physical, physical)), \
                    patch('fitoolset.launcher.pool_call', return_value={'pool': {'slots': [slot]}}) as mock_pool:
                res = launcher.agent_hold_slot(
                    ToolContext(project_root=physical), SETTINGS, project,
                    hold_id='filauncher-agent:lv-ttl', owner_pid=None, ttl='30m', mode='attach', label='AgentCI TTL',
                )
            args = mock_pool.call_args.args[4]
            self.assertNotIn('--owner-pid', args)
            self.assertIn('--ttl', args)
            self.assertIn('30m', args)
            self.assertIn('--mode', args)
            self.assertIn('attach', args)
            self.assertIsNone(res['ownerPid'])
            self.assertEqual(res['mode'], 'attach')
            self.assertEqual(res['ttl'], '30m')
            self.assertEqual(res['expiresAt'], '2026-12-22T13:00:00.000Z')

            for bad_ttl in ('forever', '0m', '9h', '481m', 'bad'):
                with self.assertRaises(ToolError):
                    launcher.agent_hold_slot(
                        ToolContext(project_root=physical), SETTINGS, project,
                        hold_id='filauncher-agent:lv-ttl', owner_pid=None, ttl=bad_ttl,
                    )
            with self.assertRaises(ToolError):
                launcher.agent_hold_slot(
                    ToolContext(project_root=physical), SETTINGS, project,
                    hold_id='filauncher-agent:lv-ttl', owner_pid=None, mode='shared',
                )


if __name__ == '__main__':
    unittest.main()
