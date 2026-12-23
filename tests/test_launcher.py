from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fitoolset.launcher import (
    cmd_tail,
    effective_run_mode,
    inspect_git,
    inspect_project,
    is_git,
    launch_plan,
    launch_program,
    parse_git_remote,
    perform,
    run_captured_plan,
    split_command,
)
from fitoolset.runtime import ToolContext, ToolError

ROOT = Path(__file__).resolve().parents[1]


class LauncherTests(unittest.TestCase):
    def test_copy_candidates_requires_only_a_pool_root(self):
        settings, ctx = {}, ToolContext(project_root=ROOT)
        choices = [{'value': 'daily'}]
        with patch('fitoolset.launcher.pool_run', return_value={'choices': choices}) as run:
            request = {'action': 'copy-candidates', 'settings': settings, 'project': {'poolRoot': str(ROOT)}}
            self.assertEqual(perform(ctx, request)['choices'], choices)
            run.assert_called_once_with(ctx, settings, str(ROOT), 'candidates', [])
            with self.assertRaises(ToolError):
                perform(ctx, {**request, 'action': 'copy-plan'})


    def test_generic_plan_preserves_spaces_and_arguments(self):
        with tempfile.TemporaryDirectory(prefix='fi space ') as temp:
            plan = launch_plan({'command':f'"{sys.executable}" {{projectRoot}} --name {{branch}}','cwd':'{projectRoot}'},
                               {'projectRoot':temp,'branch':'Daily Review'})
            self.assertEqual(plan['argv'], [sys.executable, temp, '--name', 'Daily Review'])
            self.assertEqual(plan['cwd'],temp)
            self.assertEqual(plan['kind'],'exe')
            self.assertFalse(plan['console'])

    def test_physical_path_variable_renders_as_one_argument(self):
        with tempfile.TemporaryDirectory(prefix='fi space ') as temp:
            plan = launch_plan({'command':f'"{sys.executable}" --physical {{physicalPath}}','cwd':'{projectRoot}'},
                               {'projectRoot':temp,'physicalPath':'G:/slots/s03','branch':'trunk'})
            self.assertEqual(plan['argv'], [sys.executable, '--physical', 'G:/slots/s03'])

    def test_legacy_executable_and_args_still_launch(self):
        with tempfile.TemporaryDirectory(prefix='fi space ') as temp:
            plan = launch_plan({'executable':sys.executable,'args':['{projectRoot}','--name','{branch}'],'cwd':'{projectRoot}'},
                               {'projectRoot':temp,'branch':'Daily Review'})
            self.assertEqual(plan['argv'], [sys.executable, temp, '--name', 'Daily Review'])

    def test_split_command_groups_quotes_without_backslash_escapes(self):
        words, end = split_command('"C:\\Program Files\\x.exe" -a "" "say ""hi""" C:\\d\\ --p={projectRoot}')
        self.assertEqual(words, ['C:\\Program Files\\x.exe', '-a', '', 'say "hi"', 'C:\\d\\', '--p={projectRoot}'])
        self.assertEqual(end, len('"C:\\Program Files\\x.exe"'))
        for bad in ('"C:/x.exe {projectRoot}', 'a.exe\nb'):
            with self.assertRaises(ToolError):
                split_command(bad)

    def test_unknown_template_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(ToolError):
                launch_plan({'command':f'"{sys.executable}" {{unknown}}'},{'projectRoot':temp})

    def test_value_with_braces_is_not_expanded_again(self):
        with tempfile.TemporaryDirectory() as temp:
            plan = launch_plan({'command':f'"{sys.executable}" {{branch}}'},{'projectRoot':temp,'branch':'x{projectRoot}'})
            self.assertEqual(plan['argv'][1], 'x{projectRoot}')

    def test_runtime_variable_without_value_is_reported(self):
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(ToolError) as caught:
                launch_plan({'command':'{node} x.js'},{'projectRoot':temp,'node':None})
            self.assertIn('{node}', str(caught.exception))

    def test_relative_entry_resolves_against_working_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            (Path(temp)/'tools').mkdir()
            (Path(temp)/'tools/run.py').write_text('pass')
            plan = launch_plan({'command':'tools/run.py {projectRoot}','cwd':'{projectRoot}'},{'projectRoot':temp})
            self.assertEqual(plan['argv'], [sys.executable, str(Path(temp)/'tools/run.py'), temp])
            self.assertEqual(plan['kind'], 'python')

    @unittest.skipUnless(os.name == 'nt', 'Windows 脚本入口规则仅在 Windows 上适用')
    def test_powershell_entry_uses_file_mode(self):
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp)/'open.ps1'
            script.write_text('param($p)')
            plan = launch_plan({'command':f'"{script}" -Path {{projectRoot}}'},{'projectRoot':temp})
            self.assertTrue(plan['argv'][0].lower().endswith('powershell.exe'))
            self.assertEqual(plan['argv'][1:], ['-NoProfile','-ExecutionPolicy','Bypass','-File',str(script),'-Path',temp])

    @unittest.skipUnless(os.name == 'nt', 'Windows 脚本入口规则仅在 Windows 上适用')
    def test_unsupported_entry_type_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp)/'run.sh'
            script.write_text('echo bad')
            with self.assertRaises(ToolError):
                launch_plan({'command':str(script)}, {'projectRoot':temp})

    @unittest.skipUnless(os.name == 'nt', 'Windows 脚本入口规则仅在 Windows 上适用')
    def test_track_defaults_to_native_entry_only(self):
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp)/'run.cmd'
            script.write_text('@echo off')
            variables = {'projectRoot':temp}
            self.assertEqual(launch_plan({'command':str(script)}, variables)['track'], '')
            self.assertEqual(launch_plan({'command':f'"{sys.executable}"'}, variables)['track'], '')
            self.assertEqual(launch_plan({'command':str(script),'track':' rider64.exe '}, variables)['track'], 'rider64.exe')
            native = Path(os.environ.get('SystemRoot', r'C:\Windows'))/'System32/hostname.exe'
            if native.is_file():
                self.assertEqual(launch_plan({'command':str(native)}, variables)['track'], str(native))

    @unittest.skipUnless(os.name == 'nt', 'Windows 脚本入口规则仅在 Windows 上适用')
    def test_batch_line_quotes_arguments_and_refuses_percent(self):
        with tempfile.TemporaryDirectory(prefix='fi & (x) ') as temp:
            script = Path(temp)/'run.cmd'
            script.write_text('@echo off')
            plan = launch_plan({'command':f'"{script}" {{projectRoot}} {{branch}} plain'},{'projectRoot':temp,'branch':'a&b'})
            self.assertEqual(plan['kind'], 'batch')
            self.assertTrue(plan['commandLine'].endswith(f'/d /v:off /s /c ""{script}" "{temp}" "a&b" plain"'))
            for branch in ('100%', 'say "x"'):
                with self.assertRaises(ToolError):
                    launch_plan({'command':f'"{script}" {{branch}}'},{'projectRoot':temp,'branch':branch})

    def test_explicit_cmd_tail_quotes_values_outside_user_quotes(self):
        tail = cmd_tail(' /c echo {branch} & echo "{projectRoot}\\x"', {'branch':'a&b','projectRoot':'D:\\p q'})
        self.assertEqual(tail, ' /c echo "a&b" & echo "D:\\p q\\x"')
        for value in ('5%', 'hi!', 'a"b'):
            with self.assertRaises(ToolError):
                cmd_tail(' /c echo {branch}', {'branch':value})

    def test_console_option_controls_window_and_streams(self):
        plan = {'argv':['x.exe'],'cwd':'.','console':True}
        with patch('fitoolset.launcher.subprocess.Popen') as popen:
            popen.return_value.pid = 7
            self.assertEqual(launch_program(plan), 7)
            kwargs = popen.call_args.kwargs
            self.assertNotIn('stdout', kwargs)
            if os.name == 'nt':
                self.assertTrue(kwargs['creationflags'] & subprocess.CREATE_NEW_CONSOLE)
            launch_program({**plan,'console':False})
            kwargs = popen.call_args.kwargs
            self.assertEqual(kwargs['stdout'], subprocess.DEVNULL)
            if os.name == 'nt':
                self.assertTrue(kwargs['creationflags'] & subprocess.CREATE_NO_WINDOW)

    @unittest.skipUnless(os.name == 'nt', 'cmd.exe 仅在 Windows 上可用')
    def test_batch_and_cmd_entries_receive_values_verbatim(self):
        with tempfile.TemporaryDirectory(prefix='fi & (x) ', ignore_cleanup_errors=True) as temp:
            root, out = Path(temp), Path(temp)/'args.json'
            script = root/'run.cmd'
            writer = "import sys,json;open(sys.argv[1],'w',encoding='utf-8').write(json.dumps(sys.argv[2:]))"
            script.write_text(f'@echo off\r\n"{sys.executable}" -c "{writer}" %*\r\n')
            variables = {'projectRoot':temp,'branch':'a&b (c)'}
            launch_program(launch_plan({'command':f'"{script}" "{out}" {{projectRoot}} {{branch}}'}, variables))
            self.assertEqual(json.loads(self.wait_file(out)), [temp, 'a&b (c)'])
            echoed = root/'echo.txt'
            launch_program(launch_plan({'command':'cmd /d /c echo {branch}>{projectRoot}\\echo.txt'}, variables))
            self.assertEqual(self.wait_file(echoed).strip(), '"a&b (c)"')

    def wait_file(self, path: Path) -> str:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if path.is_file() and path.stat().st_size:
                time.sleep(.2)
                return path.read_text(encoding='utf-8', errors='replace')
            time.sleep(.1)
        self.fail(f'{path.name} 未生成')

    def test_blocked_pool_is_not_ready(self):
        with tempfile.TemporaryDirectory() as temp:
            view = {'slots': [{'id': 's01', 'path': str(Path(temp) / 's01'), 'branch': 'trunk', 'phase': 'blocked', 'blockedReason': 'conflict'}]}
            with patch('fitoolset.launcher.pool_status', return_value=view):
                result = inspect_project(ToolContext(project_root=Path(temp)), {'runtime': {}}, {'poolRoot': temp, 'branch': 'trunk'})
            self.assertEqual(result['state'], 'blocked')
            self.assertIn('conflict', result['reason'])
            self.assertNotIn('rider', result)
            self.assertNotIn('unity', result)
            self.assertNotIn('builder', result)


class GitRemoteTests(unittest.TestCase):
    def test_parse_https_remote(self):
        info = parse_git_remote('https://github.com/example-org/sample-reader.git')
        self.assertEqual(info['gitHost'], 'github')
        self.assertEqual(info['gitOwner'], 'example-org')
        self.assertEqual(info['gitRepo'], 'sample-reader')
        self.assertEqual(info['gitUrl'], 'https://github.com/example-org/sample-reader.git')

    def test_parse_scp_style_remote(self):
        info = parse_git_remote('git@github.com:example-org/sample-board.git')
        self.assertEqual(info['gitHost'], 'github')
        self.assertEqual(info['gitOwner'], 'example-org')
        self.assertEqual(info['gitRepo'], 'sample-board')

    def test_parse_cnb_remote(self):
        info = parse_git_remote('https://cnb.cool/example-org/sample-tool.git')
        self.assertEqual(info['gitHost'], 'cnb')
        self.assertEqual(info['gitOwner'], 'example-org')

    def test_is_git_and_inspect_dispatches(self):
        self.assertTrue(is_git({'origin': 'git'}))
        self.assertFalse(is_git({'origin': 'local'}))
        ctx = ToolContext(project_root=Path(ROOT))
        blocked = inspect_project(ctx, {}, {'origin': 'git', 'root': ''})
        self.assertEqual(blocked['state'], 'blocked')


class RunModeAndCaptureTests(unittest.TestCase):
    def test_effective_run_mode_prefers_explicit_and_migrates_console(self):
        self.assertEqual(effective_run_mode({'runMode': 'captured', 'console': False}), 'captured')
        self.assertEqual(effective_run_mode({'runMode': 'terminal', 'console': False}), 'terminal')
        self.assertEqual(effective_run_mode({'runMode': 'detach', 'console': True}), 'detach')
        self.assertEqual(effective_run_mode({'console': True}), 'captured')
        self.assertEqual(effective_run_mode({'console': False}), 'detach')
        self.assertEqual(effective_run_mode({}), 'detach')

    def test_launch_plan_sets_run_mode_and_terminal_console_flag(self):
        with tempfile.TemporaryDirectory() as temp:
            p_cap = launch_plan({'command': f'"{sys.executable}"', 'console': True}, {'projectRoot': temp})
            self.assertEqual(p_cap['runMode'], 'captured')
            self.assertFalse(p_cap['console'])
            p_term = launch_plan({'command': f'"{sys.executable}"', 'runMode': 'terminal'}, {'projectRoot': temp})
            self.assertEqual(p_term['runMode'], 'terminal')
            self.assertTrue(p_term['console'])
            p_det = launch_plan({'command': f'"{sys.executable}"', 'runMode': 'detach'}, {'projectRoot': temp})
            self.assertEqual(p_det['runMode'], 'detach')
            self.assertFalse(p_det['console'])

    def test_run_captured_plan_uses_zero_copy_inheritance_and_no_window(self):
        ctx = ToolContext(project_root=ROOT)
        plan = {'argv': [sys.executable, '-c', 'print("ok")'], 'cwd': str(ROOT), 'runMode': 'captured'}
        with patch('fitoolset.launcher.subprocess.Popen') as popen:
            proc = popen.return_value
            proc.wait.return_value = 0
            result = run_captured_plan(ctx, plan)
            self.assertEqual(result, 0)
            kwargs = popen.call_args.kwargs
            self.assertIsNone(kwargs['stdout'])
            self.assertIsNone(kwargs['stderr'])
            self.assertEqual(kwargs['env']['PYTHONUNBUFFERED'], '1')
            self.assertEqual(kwargs['env']['GIT_TERMINAL_PROMPT'], '0')
            if os.name == 'nt':
                self.assertTrue(kwargs['creationflags'] & subprocess.CREATE_NO_WINDOW)

    def test_run_captured_plan_raises_on_nonzero_exit(self):
        ctx = ToolContext(project_root=ROOT)
        plan = {'argv': [sys.executable, '-c', 'import sys; sys.exit(7)'], 'cwd': str(ROOT), 'runMode': 'captured'}
        with self.assertRaises(ToolError) as caught:
            run_captured_plan(ctx, plan)
        self.assertIn('7', str(caught.exception))


if __name__ == '__main__':
    unittest.main()
