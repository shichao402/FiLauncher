"""真实进程契约集成测试：launcher.py 直接驱动打包后的 pool-engine/dist/pack.mjs。

只替身外部 SVN 检出/切换（svn-workcopy.mjs），不替身 pool_call / pool_run / pack.mjs，
确保 claim / complete / abandon / plan / candidates / hold / unhold / release 跨进程参数契约真跑真验。
"""
from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fitoolset import launcher
from fitoolset.launcher import perform, pool_run
from fitoolset.runtime import POOL_ENGINE, CommandResult, ToolContext, ToolError

NODE = shutil.which("node")


def _make_pool(root: Path, *, max_slots: int = 2) -> tuple[Path, Path]:
    pool = root / "pool"
    slots = root / "slots"
    pool.mkdir(parents=True)
    slots.mkdir(parents=True)
    (pool / "pool.toml").write_text(
        f'maxSlots = {max_slots}\n'
        'svnRoot = "file:///tmp/fi-contract-repo"\n'
        'projects = ["trunk"]\n\n'
        '[storage]\n'
        f'roots = [{json.dumps(str(slots))}]\n'
        'minFreeGiB = 0\n',
        encoding="utf-8",
    )
    return pool, slots


def _make_workcopy_stub(real_run, *, fail_prepare: bool = False):
    """只拦截 svn-workcopy.mjs 进程调用，其他命令（含 node pack.mjs）全部真实执行。"""
    def _intercept(ctx, argv, **kwargs):
        cmd_str = " ".join(str(a) for a in argv)
        if "svn-workcopy" in cmd_str:
            if fail_prepare:
                return CommandResult(1, "", "simulated svn failure", ("simulated svn failure",))
            idx = argv.index("--project-root")
            target_dir = Path(argv[idx + 1])
            (target_dir / ".svn").mkdir(parents=True, exist_ok=True)
            (target_dir / "AppCore").mkdir(parents=True, exist_ok=True)
            return CommandResult(0, "ok", "", ())
        return real_run(ctx, argv, **kwargs)
    return _intercept


@unittest.skipUnless(NODE and POOL_ENGINE.is_file(), "需要 node 与已打包的 pool-engine/dist/pack.mjs")
class RealPoolEngineContractTests(unittest.TestCase):
    def setUp(self):
        self.settings = {"runtime": {"node": NODE, "poolEntry": str(POOL_ENGINE)}}

    def test_prepare_and_copy_create_switch_and_finish_end_to_end(self):
        """完整走通：常驻分支 prepare → release → 任务副本 copy-plan & copy-create(switch) → finish。"""
        with tempfile.TemporaryDirectory(prefix="fi-contract-") as temp:
            pool, _ = _make_pool(Path(temp), max_slots=1)
            ctx = ToolContext(project_root=pool)
            real_run = launcher.run

            with patch("fitoolset.launcher.run", side_effect=_make_workcopy_stub(real_run)), \
                    patch("fitoolset.launcher.status_dirty", return_value=False), \
                    patch("fitoolset.launcher.tracked_occupants", return_value=[]):
                # 1. 常驻分支挂槽：真实执行 pack.mjs claim + complete
                resident = {"id": "p-trunk", "origin": "pool", "poolRoot": str(pool), "branch": "trunk"}
                prep = perform(ctx, {"action": "prepare", "settings": self.settings, "project": resident})
                self.assertEqual(prep["inspection"]["state"], "ready")
                self.assertEqual(prep["inspection"]["slotId"], "s01")

                # 2. 释放租约使 s01 空闲，供任务副本复用切换
                pool_run(ctx, self.settings, str(pool), "release", ["--branch", "trunk"])

                # 3. 任务副本预规划：真实执行 pack.mjs plan
                copy_proj = {
                    "id": "c-hotfix",
                    "origin": "copy",
                    "copyId": "96c2c0544b274b24",
                    "poolRoot": str(pool),
                    "branch": "AppDev_HotFix_20261130",
                    "name": "hotfix合入",
                }
                plan_res = perform(ctx, {
                    "action": "copy-plan",
                    "settings": self.settings,
                    "project": {**copy_proj, "origin": "pool"},
                    "forCopy": True,
                    "planCopy": copy_proj["copyId"],
                })
                selected = plan_res["placement"]["selected"]
                self.assertIsNotNone(selected)
                self.assertEqual(selected["slot"], "s01")
                self.assertEqual(selected["mode"], "switch")

                # 4. 任务副本借调：真实执行 pack.mjs claim(--copy 只传一次) → complete(不传 --branch/--copy 且自动加 task hold)
                created = perform(ctx, {
                    "action": "copy-create",
                    "settings": self.settings,
                    "project": copy_proj,
                    "approvedSlot": selected["slot"],
                    "approvedPath": selected["path"],
                })
                self.assertEqual(created["inspection"]["state"], "ready")
                self.assertEqual(created["inspection"]["slotId"], "s01")
                self.assertIn("filauncher-task:96c2c0544b274b24", created["inspection"]["holds"])

                # 5. 结束任务副本：真实执行 pack.mjs unhold
                finished = perform(ctx, {
                    "action": "finish",
                    "settings": self.settings,
                    "project": copy_proj,
                    "confirmedClosed": True,
                    "trackedPids": [],
                })
                self.assertIn("任务已结束", finished["summary"])

    def test_copy_create_failure_runs_real_abandon_and_restores_slot(self):
        """工作副本准备失败时，真实执行 pack.mjs abandon --slot（不带非法 --branch/--copy），槽位回滚干净。"""
        with tempfile.TemporaryDirectory(prefix="fi-contract-fail-") as temp:
            pool, _ = _make_pool(Path(temp), max_slots=1)
            ctx = ToolContext(project_root=pool)
            real_run = launcher.run

            with patch("fitoolset.launcher.run", side_effect=_make_workcopy_stub(real_run, fail_prepare=False)), \
                    patch("fitoolset.launcher.status_dirty", return_value=False):
                resident = {"id": "p-trunk", "origin": "pool", "poolRoot": str(pool), "branch": "trunk"}
                perform(ctx, {"action": "prepare", "settings": self.settings, "project": resident})
                pool_run(ctx, self.settings, str(pool), "release", ["--branch", "trunk"])

            copy_proj = {
                "id": "c-fail",
                "origin": "copy",
                "copyId": "abcdef1234567890",
                "poolRoot": str(pool),
                "branch": "AppDev_Fail_Test",
                "name": "失败回滚测试",
            }
            with patch("fitoolset.launcher.run", side_effect=_make_workcopy_stub(real_run, fail_prepare=True)):
                with self.assertRaisesRegex(ToolError, "工作副本准备未完成"):
                    perform(ctx, {
                        "action": "copy-create",
                        "settings": self.settings,
                        "project": copy_proj,
                        "approvedSlot": "s01",
                    })

            state = json.loads((pool / ".pool" / "state.json").read_text(encoding="utf-8"))
            slot = state["slots"][0]
            self.assertEqual(slot["phase"], "ready")
            self.assertNotIn("op", slot)
            self.assertNotIn("copy", slot)
            self.assertEqual(slot["branch"], "trunk")

    def test_unified_pool_multi_instance_link_pin_and_inplace_switch(self):
        """统一池化卡：同分支多开独立入口 → set-link 改入口 → 独占槽原地切分支 → set-pin 切共享 → release-card 归还。"""
        with tempfile.TemporaryDirectory(prefix="fi-contract-unified-") as temp:
            pool, _ = _make_pool(Path(temp), max_slots=2)
            ctx = ToolContext(project_root=pool)
            real_run = launcher.run

            with patch("fitoolset.launcher.run", side_effect=_make_workcopy_stub(real_run)), \
                    patch("fitoolset.launcher.status_dirty", return_value=False), \
                    patch("fitoolset.launcher.tracked_occupants", return_value=[]):
                # 1. 主卡 trunk 挂槽 s01（弹性共享）
                main_card = {
                    "id": "card-main",
                    "origin": "pool",
                    "poolRoot": str(pool),
                    "branch": "trunk",
                    "name": "trunk",
                }
                p_main = perform(ctx, {"action": "prepare", "settings": self.settings, "project": main_card})
                self.assertEqual(p_main["inspection"]["slotId"], "s01")
                self.assertTrue((pool / "work" / "trunk").exists())

                # 2. 同分支第二张固定独占卡 trunk_feat2 挂槽 s02，拥有独立稳定入口
                feat_card = {
                    "id": "card-feat2",
                    "origin": "pool",
                    "poolRoot": str(pool),
                    "branch": "trunk",
                    "copyId": "feat2001",
                    "name": "trunk_feat2",
                    "linkName": "trunk_feat2",
                    "pinnedSlot": True,
                }
                p_feat = perform(ctx, {"action": "prepare", "settings": self.settings, "project": feat_card})
                self.assertEqual(p_feat["inspection"]["slotId"], "s02")
                self.assertIn("filauncher-pin:card-feat2", p_feat["inspection"]["holds"])
                self.assertTrue((pool / "work" / "trunk_feat2").exists())
                # 主卡入口完好无损
                self.assertTrue((pool / "work" / "trunk").exists())

                # 3. 改入口名：set-link 迁移软链
                renamed = perform(ctx, {
                    "action": "set-link",
                    "settings": self.settings,
                    "project": feat_card,
                    "linkName": "trunk_feat2_v2",
                })
                feat_card["linkName"] = "trunk_feat2_v2"
                feat_card["name"] = "trunk_feat2_v2"
                s02 = next(s for s in renamed["pool"]["slots"] if s["id"] == "s02")
                self.assertEqual(s02["linkName"], "trunk_feat2_v2")
                self.assertFalse((pool / "work" / "trunk_feat2").exists())
                self.assertTrue((pool / "work" / "trunk_feat2_v2").exists())

                # 4. 固定独占卡原地切分支：保留 s02、copyId、持久锁与自定义入口名
                switched = perform(ctx, {
                    "action": "switch-branch",
                    "settings": self.settings,
                    "project": feat_card,
                    "branch": "AppDev_Feat2",
                    "linkName": "trunk_feat2_v2",
                })
                feat_card["branch"] = "AppDev_Feat2"
                self.assertEqual(switched["reusedSlot"], "s02")
                self.assertEqual(switched["branch"], "AppDev_Feat2")
                s02_sw = next(s for s in switched["pool"]["slots"] if s["id"] == "s02")
                self.assertEqual(s02_sw["branch"], "AppDev_Feat2")
                self.assertIn("filauncher-pin:card-feat2", [h["id"] for h in (s02_sw.get("holds") or [])])
                self.assertTrue((pool / "work" / "trunk_feat2_v2").exists())

                # 5. 一键切换回弹性共享：移除 pin hold，保留入口与槽位
                unpinned = perform(ctx, {
                    "action": "set-pin",
                    "settings": self.settings,
                    "project": feat_card,
                    "pinnedSlot": False,
                })
                s02_unpinned = next(s for s in unpinned["pool"]["slots"] if s["id"] == "s02")
                self.assertNotIn("filauncher-pin:card-feat2", [h["id"] for h in (s02_unpinned.get("holds") or [])])
                self.assertTrue((pool / "work" / "trunk_feat2_v2").exists())

                # 6. 归还并清理软链
                perform(ctx, {
                    "action": "release-card",
                    "settings": self.settings,
                    "project": {**feat_card, "pinnedSlot": False},
                    "clearLink": True,
                })
                self.assertFalse((pool / "work" / "trunk_feat2_v2").exists())
                self.assertTrue((pool / "work" / "trunk").exists())


if __name__ == "__main__":
    unittest.main()
