"""方案A兜底：池化工程默认用物理槽位路径打开，可用选项恢复链接入口。

根因见 fitoolset.launcher 顶部注释：稳定分支入口是 junction，部分原生引擎/编辑器
在校验资源路径时把物理真实路径与传入路径逐字比对，链接入口与物理槽位
前缀不同会导致文件查找失败甚至原生层异常。
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fitoolset.launcher import allow_links, open_root, perform
from fitoolset.runtime import ToolContext


class LinkOptionTests(unittest.TestCase):
    def test_allow_links_defaults_off(self):
        self.assertFalse(allow_links({}))
        self.assertFalse(allow_links({'launch': {}}))
        self.assertFalse(allow_links({'launch': {'allowLinks': False}}))
        self.assertFalse(allow_links({'launch': 'junk'}))
        self.assertTrue(allow_links({'launch': {'allowLinks': True}}))

    def test_open_root_picks_physical_by_default(self):
        logical = Path('D:/pool/work/trunk')
        physical = Path('G:/slots/s03')
        self.assertEqual(open_root({}, logical, physical), physical)
        self.assertEqual(open_root({'launch': {'allowLinks': False}}, logical, physical), physical)
        self.assertEqual(open_root({'launch': {'allowLinks': True}}, logical, physical), logical)

    def _open_and_capture(self, settings, logical, physical):
        request = {'action': 'open', 'settings': settings,
                   'project': {'id': 'p', 'branch': 'trunk', 'poolRoot': '.'},
                   'profile': {'id': 'rider', 'command': 'rider.exe {projectRoot}'}}
        captured = {}

        def capture(profile, variables):
            captured.update(variables)
            return {'argv': ['rider.exe'], 'cwd': str(variables['projectRoot']), 'track': ''}

        inspection = {'state': 'ready', 'path': str(logical), 'physicalPath': str(physical),
                      'rider': {'ok': True, 'path': str(logical / 'AppCore/Build/build_win/AppCore.slnx')},
                      'unity': {'ok': True}}
        with patch('fitoolset.launcher.ensure_slot', return_value=({}, logical, physical, False)), \
                                patch('fitoolset.launcher.verify_svn'), \
                patch('fitoolset.launcher.pool_call'), \
                patch('fitoolset.launcher.inspect_project', return_value=inspection), \
                patch('fitoolset.launcher.launch_plan', side_effect=capture), \
                patch('fitoolset.launcher.launch_program', return_value=1):
            perform(ToolContext(project_root=physical), request)
        return captured

    def test_pool_open_defaults_to_physical_path(self):
        logical = Path('D:/pool/work/trunk')
        physical = Path('G:/slots/s03')
        captured = self._open_and_capture({'runtime': {}}, logical, physical)
        self.assertEqual(captured['projectRoot'], str(physical))
        self.assertNotIn('target', captured)
        self.assertEqual(captured['physicalPath'], str(physical))

    def test_pool_open_uses_link_when_allowed(self):
        logical = Path('D:/pool/work/trunk')
        physical = Path('G:/slots/s03')
        captured = self._open_and_capture({'runtime': {}, 'launch': {'allowLinks': True}}, logical, physical)
        self.assertEqual(captured['projectRoot'], str(logical))
        self.assertNotIn('target', captured)
        # 物理路径变量不受链接开关影响，始终给真实槽位路径。
        self.assertEqual(captured['physicalPath'], str(physical))

    def test_card_open_renders_pool_and_slot_variables(self):
        """卡片按钮走 open 也能取到当前上下文里的池实例与槽实例变量。"""
        with tempfile.TemporaryDirectory() as temp:
            physical = Path(temp)
            logical = Path('D:/pool/work/trunk')
            settings = {'runtime': {}, 'pools': [{'id': 'lite', 'root': temp,
                                                  'variables': {'wc_profile': 'tiny'}}]}
            request = {'action': 'open', 'settings': settings,
                       'project': {'id': 'p', 'branch': 'trunk', 'poolRoot': temp},
                       'profile': {'id': 'app-svn-cleanup', 'target': 'root',
                                   'command': 'cleanup.exe --project-root {pool.RootPath}'}}
            captured = {}

            def capture(profile, variables):
                captured.update(variables)
                return {'argv': ['cleanup.exe'], 'cwd': str(variables['projectRoot']), 'track': ''}

            inspection = {'state': 'ready', 'path': str(logical), 'physicalPath': str(physical)}
            slot = {'id': 's01', 'branch': 'trunk', 'path': str(physical)}
            with patch('fitoolset.launcher.ensure_slot', return_value=(slot, logical, physical, False)), \
                                        patch('fitoolset.launcher.verify_svn'), \
                    patch('fitoolset.launcher.pool_call'), \
                    patch('fitoolset.launcher.inspect_project', return_value=inspection), \
                    patch('fitoolset.launcher.pool_status',
                          return_value={'slots': [slot], 'projects': ['trunk'], 'variables': {'wc_profile': 'tiny'}}), \
                    patch('fitoolset.launcher.launch_plan', side_effect=capture), \
                    patch('fitoolset.launcher.launch_program', return_value=1):
                perform(ToolContext(project_root=physical), request)
            self.assertEqual(captured['pool.RootPath'], temp)
            self.assertEqual(captured['pool.Id'], 'lite')
            self.assertEqual(captured['pool.PresetBranches'], 'trunk')
            self.assertEqual(captured['pool.wc_profile'], 'tiny')
            self.assertEqual(captured['slot.Id'], 's01')
            self.assertEqual(captured['slot.bind_svn_branch'], 'trunk')

if __name__ == '__main__':
    unittest.main()
