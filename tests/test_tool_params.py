from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fitoolset.launcher import (
    apply_param_values,
    fetch_param_options,
    launch_plan,
    parse_param_options,
    perform,
    run_maintenance_tool,
)
from fitoolset.runtime import ToolContext, ToolError


class ToolParamsTests(unittest.TestCase):
    def test_apply_param_values_resolves_supplied_default_and_strips_empty_optional(self):
        profile = {
            'id': 'builder',
            'command': f'"{sys.executable}" build.py --mode {{mode}}',
            'params': '--branch {branchArg} --extra {extra}',
            'paramDefs': [
                {'name': 'mode', 'label': '构建模式', 'required': True},
                {'name': 'branchArg', 'default': '{branch}'},
                {'name': 'extra', 'required': False},
            ],
        }
        variables = {'projectRoot': 'D:/p', 'branch': 'trunk'}
        eff, resolved = apply_param_values(profile, variables, {'mode': 'quick build', 'extra': ''})
        self.assertEqual(resolved['mode'], 'quick build')
        self.assertEqual(resolved['branchArg'], 'trunk')
        self.assertNotIn('extra', resolved)
        self.assertNotIn('--extra', eff['params'])
        self.assertIn('--branch {branchArg}', eff['params'])

    def test_apply_param_values_rejects_missing_required(self):
        profile = {
            'id': 'builder',
            'command': 'build.bat {mode}',
            'paramDefs': [{'name': 'mode', 'label': '构建模式', 'required': True}],
        }
        with self.assertRaisesRegex(ToolError, '缺少必填参数：构建模式'):
            apply_param_values(profile, {'projectRoot': 'D:/p'}, {})

    def test_parse_param_options_supports_strings_objects_wrapped_and_leading_logs(self):
        self.assertEqual(
            parse_param_options('["aaa", "bbb", "aaa"]'),
            [{'value': 'aaa'}, {'value': 'bbb'}],
        )
        self.assertEqual(
            parse_param_options('log line 1\n[{"value":"x","label":"X项","description":"说明"}]'),
            [{'value': 'x', 'label': 'X项', 'desc': '说明'}],
        )
        self.assertEqual(
            parse_param_options('{"options": [{"value": "v1", "label": "一"}]}'),
            [{'value': 'v1', 'label': '一'}],
        )
        self.assertEqual(parse_param_options('   '), [])
        with self.assertRaises(ToolError):
            parse_param_options('not json at all')

    def test_fetch_param_options_runs_helper_tool_and_normalizes_json(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            script = root / 'list_modes.py'
            script.write_text(
                'import json, sys\n'
                'print(json.dumps([{"value": sys.argv[1], "label": "当前分支"}, {"value": "all", "label": "全部"}]))\n',
                encoding='utf-8',
            )
            settings = {
                'runtime': {'python': sys.executable},
                'apps': [{
                    'id': 'mode-provider',
                    'label': '获取模式',
                    'helper': True,
                    'command': f'"{sys.executable}" "{script}" {{branch}}',
                    'cwd': '{projectRoot}',
                }],
            }
            project = {'id': 'local-1', 'origin': 'local', 'root': str(root), 'branch': 'RelPub_S2'}
            result = fetch_param_options(ToolContext(project_root=root), settings, project, 'mode-provider')
            self.assertEqual(
                result['options'],
                [{'value': 'RelPub_S2', 'label': '当前分支'}, {'value': 'all', 'label': '全部'}],
            )

    def test_perform_param_options_and_open_with_param_values(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / '.svn').mkdir()
            (root / 'AppCore').mkdir()
            provider = root / 'prov.py'
            provider.write_text('print(\'["aaa", "bbb"]\')', encoding='utf-8')
            settings = {
                'runtime': {'python': sys.executable},
                'apps': [
                    {'id': 'prov', 'helper': True, 'command': f'"{sys.executable}" "{provider}"', 'cwd': '{projectRoot}'},
                    {'id': 'runner', 'command': f'"{sys.executable}" run.py --type {{type}}', 'params': '--opt {opt}', 'cwd': '{projectRoot}',
                     'paramDefs': [{'name': 'type', 'required': True}, {'name': 'opt', 'required': False}]},
                ],
            }
            project = {'id': 'p1', 'origin': 'local', 'root': str(root), 'branch': 'trunk'}
            opts = perform(ToolContext(project_root=root), {
                'action': 'param-options', 'settings': settings, 'project': project, 'providerId': 'prov',
            })
            self.assertEqual(opts['options'], [{'value': 'aaa'}, {'value': 'bbb'}])

            with patch('fitoolset.launcher.local_svn', return_value={'branch': 'trunk'}), \
                    patch('fitoolset.launcher.launch_program', side_effect=AssertionError('不应在 Python 内启动脱离进程')):
                res = perform(ToolContext(project_root=root), {
                    'action': 'open', 'settings': settings, 'project': project,
                    'profile': settings['apps'][1],
                    'paramValues': {'type': 'aaa', 'opt': ''},
                })
                self.assertTrue(res['deferredLaunch'])
                self.assertEqual(res['plan']['argv'], [sys.executable, 'run.py', '--type', 'aaa'])

    def test_run_maintenance_tool_applies_param_def_defaults_and_strips_optional(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            profile = {
                'id': 'builder',
                'command': f'"{sys.executable}" -c "pass" --mode {{mode}}',
                'params': '--opt {opt}',
                'cwd': '{projectRoot}',
                'paramDefs': [
                    {'name': 'mode', 'default': 'tiny'},
                    {'name': 'opt', 'required': False},
                ],
            }
            captured = {}
            def fake_wait(ctx, plan):
                captured['argv'] = plan['argv']
                return type('R', (), {'returncode': 0})()
            with patch('fitoolset.launcher.wait_launch_plan', side_effect=fake_wait):
                run_maintenance_tool(ToolContext(project_root=root), {}, profile, {'projectRoot': str(root)}, 'step', {})
            self.assertEqual(captured['argv'], [sys.executable, '-c', 'pass', '--mode', 'tiny'])

    def test_fetch_param_options_uses_isolated_copy_slot_and_custom_link_path(self):
        """多开/独立入口池化卡上取动态参数时，不能错读同分支主槽的路径与逻辑入口。"""
        from fitoolset import launcher
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            script = root / 'list_modes.py'
            script.write_text('import json\nprint(json.dumps([{"value": "ok"}]))\n', encoding='utf-8')
            settings = {
                'runtime': {'python': sys.executable},
                'pools': [{'id': 'lite', 'root': str(root), 'label': 'Lite'}],
                'apps': [{
                    'id': 'mode-provider',
                    'label': '获取模式',
                    'helper': True,
                    'command': f'"{sys.executable}" "{script}" {{projectRoot}}',
                    'cwd': '{projectRoot}',
                }],
            }
            project = {'id': 'p-multi', 'origin': 'pool', 'poolId': 'lite', 'poolRoot': str(root),
                       'branch': 'trunk', 'name': '结算排查', 'copyId': 'c1a2b3c4', 'linkName': 'settle-check',
                       'pinnedSlot': True}
            view = {'slots': [
                {'id': 's01', 'branch': 'trunk', 'copy': None, 'path': str(root / 's01')},
                {'id': 's02', 'branch': 'trunk', 'copy': 'c1a2b3c4', 'path': str(root / 's02'),
                 'link': str(root / 'work' / 'settle-check')},
            ]}
            with patch('fitoolset.launcher.pool_status', return_value=view), \
                    patch('fitoolset.launcher.run') as fake_run:
                fake_run.return_value = type('R', (), {'returncode': 0, 'stdout': '[{"value":"ok"}]',
                                                       'stderr': '', 'tail': ()})()
                result = fetch_param_options(ToolContext(project_root=root), settings, project, 'mode-provider')
            self.assertEqual([o['value'] for o in result['options']], ['ok'])
            # 逻辑路径应拼成独立入口名，物理路径应命中 s02（独立槽）而非主槽 s01
            self.assertEqual(launcher.branch_dir_name('S2/Season:2026'), 'S2_Season_2026')
            self.assertEqual(launcher._match_slot(view['slots'], project)['id'], 's02')


if __name__ == '__main__':
    unittest.main()
