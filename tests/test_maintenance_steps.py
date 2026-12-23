from __future__ import annotations

import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from fitoolset.launcher import (maintenance_steps, schedule_steps, maintenance_tool, launch_variables,
                                 launch_plan, tool_dir_for, cmd_schedule_run, render)
from fitoolset.runtime import ToolContext, ToolError


class MaintenanceStepsTests(unittest.TestCase):
    def test_default_steps_are_empty_and_strings_normalized(self):
        self.assertEqual(schedule_steps(None), [])
        self.assertEqual(schedule_steps(["svn-cleanup", "warmup"]),
                         [{"id": "svn-cleanup", "params": "", "use": {}, "literal": {}, "ignore": []},
                          {"id": "warmup", "params": "", "use": {}, "literal": {}, "ignore": []}])

    def test_step_can_carry_params(self):
        self.assertEqual(schedule_steps([{"id": "svn-fill", "params": "--type full"}]),
                         [{"id": "svn-fill", "params": "--type full", "use": {}, "literal": {}, "ignore": []}])
        self.assertEqual(schedule_steps([{"id": "svn-fill"}]),
                         [{"id": "svn-fill", "params": "", "use": {}, "literal": {}, "ignore": []}])
        self.assertEqual(schedule_steps([{"id": "x", "params": 3}]),
                         [{"id": "x", "params": "", "use": {}, "literal": {}, "ignore": []}], "非字符串 params 忽略")

    def test_allows_repeated_tools_with_different_params_and_rejects_invalid(self):
        repeated = schedule_steps([{"id": "build", "params": "quick build"}, {"id": "build", "params": "full verify"}])
        self.assertEqual([s["params"] for s in repeated], ["quick build", "full verify"])
        with self.assertRaises(ToolError):
            schedule_steps([""])
        with self.assertRaises(ToolError):
            schedule_steps([f"t{i}" for i in range(33)])

    def test_keeps_running_after_a_failed_step_and_summarizes(self):
        with TemporaryDirectory() as temp:
            target_set = {"id": "set-a", "label": "A集", "pools": [], "projects": [], "rules": [], "buttons": []}
            calls = []

            def step(ctx, settings, s, projs, item, *, pool_views=None):
                name = item["id"]
                calls.append((name, item["params"]))
                if name == "step-a":
                    return {"summary": "failed", "ok": False, "errors": ["failed"], "details": []}
                return {"summary": "ok", "ok": True, "errors": [], "details": []}

            with patch("fitoolset.launcher.execute_step", side_effect=step):
                result = cmd_schedule_run(ToolContext(project_root=Path(temp)),
                                          {"settings": {}, "set": target_set, "projects": [], "label": "夜间任务",
                                           "steps": [{"id": "step-a"}, {"id": "warmup", "params": "--fast"}, {"id": "warmup", "params": "--deep"}]})
            self.assertEqual(calls, [("step-a", ""), ("warmup", "--fast"), ("warmup", "--deep")])
            self.assertTrue(result["failed"])
            self.assertEqual(result["failures"], ["step-a：failed"])
            self.assertIn("warmup", result["steps"])
            self.assertIn("warmup#3", result["steps"])
            self.assertEqual(len(result["stepResults"]), 3)

    def test_standalone_schedule_runs_without_set(self):
        """不关联项目集时，定时执行器按顺序直接运行工具并传入各自参数。"""
        with TemporaryDirectory() as temp:
            root = Path(temp)
            log_file = root / "runs.txt"
            script = root / "echo_step.py"
            script.write_text(
                "import sys\nfrom pathlib import Path\n"
                f"p = Path({str(log_file)!r})\n"
                "prev = p.read_text(encoding='utf-8') if p.exists() else ''\n"
                "p.write_text(prev + ' '.join(sys.argv[1:]) + '\\n', encoding='utf-8')\n",
                encoding="utf-8",
            )
            settings = {
                "runtime": {"python": sys.executable, "toolsetRoot": str(root)},
                "apps": [{"id": "echo", "command": f'"{sys.executable}" "{script}"', "params": "", "cwd": "{projectRoot}"}],
            }
            result = cmd_schedule_run(ToolContext(project_root=root), {
                "settings": settings, "set": None, "projects": [], "label": "独立测试",
                "steps": [{"id": "echo", "params": "first"}, {"id": "echo", "params": "second --flag"}],
            })
            self.assertFalse(result["failed"], result)
            self.assertEqual(log_file.read_text(encoding="utf-8").splitlines(), ["first", "second --flag"])

    def test_set_schedule_runs_mixed_local_and_pool_projects(self):
        """绑定项目集时：所有步骤均对就绪池化与本地工程逐一执行，并跳过任务副本与未挂槽。"""
        with TemporaryDirectory() as temp:
            base = Path(temp)
            pool_dir = base / "pool-a"
            slot_dir = base / "slot-s01"
            local_dir = base / "local-proj"
            for d in (pool_dir, slot_dir, local_dir):
                d.mkdir()
            log_file = base / "events.txt"
            script = base / "record.py"
            script.write_text(
                "import sys\nfrom pathlib import Path\n"
                f"p = Path({str(log_file)!r})\n"
                "prev = p.read_text(encoding='utf-8') if p.exists() else ''\n"
                "p.write_text(prev + '|'.join(sys.argv[1:]) + '\\n', encoding='utf-8')\n",
                encoding="utf-8",
            )
            settings = {
                "runtime": {"python": sys.executable, "toolsetRoot": str(base)},
                "pools": [{"id": "pa", "label": "池A", "root": str(pool_dir)}],
                "apps": [
                    {"id": "cleanup",
                     "command": f'"{sys.executable}" "{script}" clean "{{branch}}" "{{projectRoot}}"', "cwd": "{projectRoot}"},
                    {"id": "per-proj",
                     "command": f'"{sys.executable}" "{script}" proj "{{branch}}" "{{projectRoot}}"', "cwd": "{projectRoot}"},
                ],
            }
            target_set = {"id": "set-1", "label": "混合集", "pools": ["pa"], "projects": [], "rules": [], "buttons": []}
            projects = [
                {"id": "p1", "origin": "pool", "poolId": "pa", "poolRoot": str(pool_dir), "branch": "trunk", "name": "trunk"},
                {"id": "p2", "origin": "pool", "poolId": "pa", "poolRoot": str(pool_dir), "branch": "unmounted", "name": "unmounted"},
                {"id": "c1", "origin": "copy", "poolId": "pa", "poolRoot": str(pool_dir), "branch": "trunk", "name": "临时副本"},
                {"id": "l1", "origin": "local", "root": str(local_dir), "branch": "dev", "name": "本地工程"},
            ]
            fake_view = {"projects": ["trunk"], "variables": {}, "slots": [
                {"id": "s01", "branch": "trunk", "phase": "ready", "copy": "", "path": str(slot_dir), "variables": {}},
            ]}
            holds = []

            def fake_pool_call(ctx, st, ident, subcmd, extra):
                holds.append((subcmd, ident.get("branch")))
                return {}

            with patch("fitoolset.launcher.pool_status", return_value=fake_view) as status_mock, \
                 patch("fitoolset.launcher.pool_call", side_effect=fake_pool_call):
                result = cmd_schedule_run(ToolContext(project_root=base), {
                    "settings": settings, "set": target_set, "projects": projects, "label": "混合任务",
                    "steps": [{"id": "cleanup"}, {"id": "per-proj"}],
                })
            self.assertFalse(result["failed"], result)
            self.assertEqual(status_mock.call_count, 1, "同一池在一次定时任务中只查一次 pool_status")
            self.assertEqual(holds, [("hold", "trunk"), ("unhold", "trunk"), ("hold", "trunk"), ("unhold", "trunk")],
                             "每步均对就绪池化槽位加保护并释放")
            self.assertEqual(log_file.read_text(encoding="utf-8").splitlines(), [
                f"clean|trunk|{slot_dir}",
                f"clean|dev|{local_dir}",
                f"proj|trunk|{slot_dir}",
                f"proj|dev|{local_dir}",
            ])
            self.assertIn("跳过 1", result["steps"]["cleanup"]["summary"])
            self.assertIn("跳过 1", result["steps"]["per-proj"]["summary"])
            self.assertFalse(result["summary"].startswith("cleanup：cleanup："), result["summary"])

    def test_perform_schedule_run_forwards_set_projects_and_logs_step_errors(self):
        """回归测试：经由 perform -> run_tool 调度 schedule-run 时必须透传 set 与 projects，不再退化为独立运行。"""
        from fitoolset.launcher import perform
        with TemporaryDirectory() as temp:
            base = Path(temp)
            pool_dir = base / "pool-lite"
            slot_dir = base / "slot-s01"
            pool_dir.mkdir()
            slot_dir.mkdir()
            log_file = base / "runs.txt"
            script = base / "fake_tool.py"
            script.write_text(
                "import sys\nfrom pathlib import Path\n"
                f"p = Path({str(log_file)!r})\n"
                "prev = p.read_text(encoding='utf-8') if p.exists() else ''\n"
                "p.write_text(prev + ' '.join(sys.argv[1:]) + '\\n', encoding='utf-8')\n",
                encoding="utf-8",
            )
            settings = {
                "runtime": {"python": sys.executable, "toolsetRoot": str(base)},
                "pools": [{"id": "lite", "label": "精简池", "root": str(pool_dir)}],
                "apps": [
                    {
                        "id": "app-workcopy",
                        "command": f'"{sys.executable}" "{script}" --project-root "{{projectRoot}}"',
                        "params": "--action {action} --type {type} --branch {branch} --revision {revision}",
                        "cwd": "{projectRoot}",
                        "paramDefs": [
                            {"name": "action", "required": True, "default": "prepare"},
                            {"name": "type", "required": False, "default": "tiny"},
                            {"name": "branch", "required": False, "default": "{branch}"},
                            {"name": "revision", "required": False},
                        ],
                    },
                    {
                        "id": "broken-step",
                        "command": "{projectRoot}/missing-tool.exe",
                        "params": "",
                        "cwd": "{projectRoot}",
                    },
                ],
            }
            request = {
                "action": "tool",
                "toolId": "schedule-run",
                "label": "精简池每日同步",
                "settings": settings,
                "set": {"id": "set-lite", "label": "精简池集", "pools": ["lite"], "rules": [], "buttons": []},
                "projects": [
                    {"id": "p1", "origin": "pool", "poolId": "lite", "poolRoot": str(pool_dir), "branch": "trunk", "name": "trunk"},
                ],
                "steps": [
                    {"id": "app-workcopy", "literal": {"action": "prepare", "type": "tiny"}},
                    {"id": "broken-step"},
                ],
                "params": {},
                "project": {"id": "schedule:lite", "name": "精简池每日同步", "branch": "精简池每日同步", "origin": "schedule", "root": ""},
            }
            fake_view = {"projects": ["trunk"], "variables": {}, "slots": [
                {"id": "s01", "branch": "trunk", "phase": "ready", "copy": "", "path": str(slot_dir), "variables": {}},
            ]}
            logged: list[str] = []
            ctx = ToolContext(project_root=base)
            with patch("fitoolset.launcher.pool_status", return_value=fake_view), \
                 patch("fitoolset.launcher.pool_call", return_value={}), \
                 patch("fitoolset.runtime._echo", side_effect=logged.append):
                result = perform(ctx, request)
            self.assertEqual(
                log_file.read_text(encoding="utf-8").splitlines(),
                [f"--project-root {slot_dir} --action prepare --type tiny --branch trunk"],
            )
            self.assertTrue(result["failed"])
            self.assertTrue(result["steps"]["app-workcopy"]["ok"])
            self.assertFalse(result["steps"]["broken-step"]["ok"])
            self.assertIn("app-workcopy：执行 1 项，失败 0", result["summary"])
            self.assertNotIn("app-workcopy：app-workcopy：", result["summary"])
            self.assertTrue(any("[ERR] broken-step / trunk 失败：" in line for line in logged), logged)

    def test_maintenance_tool_comes_from_apps(self):
        settings = {"apps": [{"id": "warmup", "command": "{projectRoot}/warmup.bat"}]}
        self.assertEqual(maintenance_tool(settings, "warmup")["command"], "{projectRoot}/warmup.bat")
        with self.assertRaises(ToolError):
            maintenance_tool(settings, "missing")

    def test_variables_include_pool_root_and_preset_branches(self):
        values = launch_variables({"runtime": {}}, pool={"id": "pool-a", "root": "E:/pool"},
                                  view={"projects": ["trunk", "daily"]})
        self.assertEqual(values["pool.RootPath"], "E:/pool")
        self.assertEqual(values["pool.Id"], "pool-a")
        self.assertEqual(values["pool.PresetBranches"], "trunk daily")
        self.assertNotIn("poolKind", values)
        self.assertNotIn("poolRoot", values, "老扁平变量已断代")

    def test_layers_are_added_only_when_the_instance_exists(self):
        """没有池实例就没有 L2、没有槽实例就没有 L3：动作面不必按变量分层。"""
        base = launch_variables({"runtime": {}}, projectRoot="D:/work", target="D:/work")
        self.assertIn("projectRoot", base)
        self.assertNotIn("pool.RootPath", base)
        self.assertNotIn("slot.Id", base)
        with_pool = launch_variables({"runtime": {}}, pool={"id": "lite", "root": "D:/pool"},
                                     view={"projects": []}, projectRoot="D:/work")
        self.assertEqual(with_pool["pool.RootPath"], "D:/pool")
        self.assertNotIn("slot.Id", with_pool)
        with_slot = launch_variables({"runtime": {}}, pool={"id": "lite", "root": "D:/pool"},
                                     view={"projects": []}, slot={"id": "s01", "branch": "trunk"},
                                     projectRoot="D:/work")
        self.assertEqual(with_slot["slot.Id"], "s01")
        self.assertEqual(with_slot["slot.bind_svn_branch"], "trunk")

    def test_slot_instance_variables(self):
        values = launch_variables({"runtime": {}}, pool={"id": "p", "root": "E:/pool"}, view={"projects": []},
                                  slot={"id": "s01", "revision": 870843, "path": "E:/slots/s01",
                                        "branch": "trunk", "variables": {}})
        self.assertEqual(values["slot.Id"], "s01")
        self.assertEqual(values["slot.Revision"], "870843")
        self.assertEqual(values["pool.RootPath"], "E:/pool")
        self.assertNotIn("slotId", values)
        self.assertNotIn("revision", values)

    def test_namespaced_pool_and_slot_variables(self):
        values = launch_variables({"runtime": {}}, pool={"id": "p", "root": "E:/pool"},
                                  view={"projects": [], "variables": {"wc_profile": "full", "abc": "1"}},
                                  slot={"id": "s01", "path": "E:/slots/s01", "branch": "trunk",
                                        "variables": {"abc": "2", "bind_svn_branch": "branches/xxx"}})
        self.assertEqual(values["pool.wc_profile"], "full")
        self.assertEqual(values["pool.abc"], "1")
        self.assertEqual(values["slot.abc"], "2")
        self.assertEqual(values["slot.bind_svn_branch"], "branches/xxx")
        self.assertEqual(render("python.exe fill.py {pool.wc_profile} {slot.bind_svn_branch}", values),
                         "python.exe fill.py full branches/xxx")

    def test_slot_branch_variable_falls_back_to_current_branch(self):
        values = launch_variables({"runtime": {}}, pool={"id": "p", "root": "E:/pool"}, view={"projects": []},
                                  slot={"id": "s01", "path": "E:/slots/s01", "branch": "RelPub_S2", "variables": {}})
        self.assertEqual(values["slot.bind_svn_branch"], "RelPub_S2")

    def test_tool_dir_resolved_by_tool_id_from_scan(self):
        """toolDir 按当前工具 id 从工具源扫描结果取，不再读全局 settings.toolDir。"""
        settings = {"runtime": {}, "toolDir": "WRONG-GLOBAL-VALUE",
                    "toolSourceTools": [
                        {"id": "rider-config", "path": "C:/cache/tool-source/rider-config"},
                        {"id": "pool-maintain", "path": "C:/cache/tool-source/pool-maintain"},
                    ]}
        self.assertEqual(tool_dir_for(settings, "rider-config"), "C:/cache/tool-source/rider-config")
        self.assertEqual(tool_dir_for(settings, "pool-maintain"), "C:/cache/tool-source/pool-maintain")
        self.assertEqual(tool_dir_for(settings, "unknown"), "")
        self.assertEqual(tool_dir_for({}, "rider-config"), "")
        self.assertEqual(launch_variables(settings, tool_id="rider-config")["toolDir"],
                         "C:/cache/tool-source/rider-config")
        # 没传 tool_id 时为空串占位：render 不把 {toolDir} 当未知变量，但不误用旧全局值。
        self.assertEqual(launch_variables(settings)["toolDir"], "")

    def test_launch_plan_renders_tool_dir_for_current_tool(self):
        with TemporaryDirectory() as temp:
            settings = {"runtime": {},
                        "toolSourceTools": [{"id": "rider-config", "path": temp}]}
            profile = {"id": "rider-config", "command": f'"{sys.executable}" -c pass',
                       "params": "--tool-dir {toolDir}", "cwd": "{projectRoot}"}
            values = launch_variables(settings, tool_id="rider-config",
                                      projectRoot=temp, target=temp)
            plan = launch_plan(profile, values)
            self.assertIn(temp, plan["commandLine"])
            self.assertNotIn("{toolDir}", plan["commandLine"])

    def test_launch_plan_renders_params_as_arguments(self):
        from fitoolset.launcher import launch_plan
        with TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "runner.py").write_text("pass\n", encoding="utf-8")
            plan = launch_plan({"command": str(root / "runner.py"), "params": "{branch} {pool.PresetBranches}",
                                "cwd": str(root), "console": False, "track": "", "target": "root"},
                               {"python": "python", "node": None, "toolsetRoot": None, "branch": "trunk",
                                "pool.PresetBranches": "trunk daily", "projectRoot": str(root), "target": str(root)})
            self.assertIn("trunk daily", plan["commandLine"])
            self.assertIn("trunk", plan["commandLine"])

    def test_step_keeps_binding_fields(self):
        self.assertEqual(maintenance_steps(["svn-maintain"]),
                         [{"id": "svn-maintain", "params": "", "use": {}, "literal": {}, "ignore": []}])
        self.assertEqual(maintenance_steps([{"id": "t", "use": {"xxx1": "slot.abc1", "bad": 3},
                                             "literal": {"xxx2": "full"}, "ignore": ["xxx3", 9],
                                             "params": "--fixed"}]),
                         [{"id": "t", "params": "--fixed", "use": {"xxx1": "slot.abc1"},
                           "literal": {"xxx2": "full"}, "ignore": ["xxx3"]}])

    def test_bound_variables_resolves_use_and_literal_and_skips_ignored(self):
        from fitoolset.launcher import bound_variables
        base = {"slot.abc1": "s1", "pool.abcX": "full", "pool.RootPath": "E:/pool"}
        step = {"use": {"xxx1": "slot.abc1", "xxx2": "pool.abcX"}, "literal": {"xxx3": "tiny"},
                "ignore": ["xxx2"]}
        got = bound_variables(step, base)
        self.assertEqual(got["xxx1"], "s1")
        self.assertEqual(got["xxx3"], "tiny")
        self.assertNotIn("xxx2", got)
        with self.assertRaises(ToolError):
            bound_variables({"use": {"a": "not.there"}}, base)

    def test_strip_ignored_params_removes_flag_and_placeholder(self):
        from fitoolset.launcher import strip_ignored_params
        self.assertEqual(strip_ignored_params("--xxx1 {xxx1} --xxx2 {xxx2} --xxx3 {xxx3} --fixed 1", ["xxx3"]),
                         "--xxx1 {xxx1} --xxx2 {xxx2} --fixed 1")
        self.assertEqual(strip_ignored_params("{xxx1} {xxx2}", ["xxx1", "xxx2"]), "")

    def test_bound_variables_and_strip_produce_final_command(self):
        from fitoolset.launcher import bound_variables, launch_plan, strip_ignored_params
        with TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "runner.py").write_text("pass\n", encoding="utf-8")
            params = "--xxx1 {xxx1} --xxx2 {xxx2} --xxx3 {xxx3}"
            step = {"use": {"xxx1": "slot.abc1", "xxx2": "pool.abcX"}, "ignore": ["xxx3"]}
            variables = {"python": "python", "node": None, "toolsetRoot": None,
                         "slot.abc1": "s01", "pool.abcX": "full", "projectRoot": str(root), "target": str(root)}
            plan = launch_plan({"command": str(root / "runner.py"), "params": strip_ignored_params(params, step["ignore"]),
                                "cwd": str(root), "console": False, "track": "", "target": "root"},
                               bound_variables(step, variables))
            self.assertIn("--xxx1 s01", plan["commandLine"])
            self.assertIn("--xxx2 full", plan["commandLine"])
            self.assertNotIn("xxx3", plan["commandLine"])


if __name__ == "__main__":
    unittest.main()
