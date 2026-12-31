from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fitoolset import launcher, vhdx


class TestVhdxHelpers(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="fi-vhdx-py-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_list_bases_and_manifest_roundtrip(self) -> None:
        store = self.tmp / "store" / "trunk"
        base_file = store / "base.vhdx"
        store.mkdir(parents=True)
        base_file.write_bytes(b"x" * 1024)
        vhdx.save_manifest(
            store,
            {
                "version": 1,
                "base": str(base_file),
                "dailyChain": [],
                "head": str(base_file),
                "children": {},
                "pendingDaily": None,
                "blockSizeMB": 4,
                "createdAt": "2026-12-25T00:00:00Z",
            },
        )
        bases = vhdx.list_bases(self.tmp / "store")
        self.assertEqual(len(bases), 1)
        self.assertEqual(bases[0]["baseKey"], "trunk")
        self.assertEqual(bases[0]["chainDepth"], 0)
        self.assertEqual(bases[0]["childrenCount"], 0)

    def test_clean_stale_cmake_cache(self) -> None:
        mount = self.tmp / "mount"
        build_dir = mount / "Build" / "build_win"
        cf_dir = build_dir / "CMakeFiles"
        cf_dir.mkdir(parents=True)
        cache = build_dir / "CMakeCache.txt"
        cache.write_text("CMAKE_CACHEFILE_DIR:INTERNAL=G:/other/Build/build_win\n", encoding="utf-8")
        res = vhdx._clean_stale_cmake_cache(str(mount), ("Build\\build_win",))
        self.assertTrue(res["cleaned"])
        self.assertFalse(cache.exists())
        self.assertFalse(cf_dir.exists())

        cf_dir.mkdir(parents=True)
        expected = str(build_dir).replace("\\", "/")
        cache.write_text(f"CMAKE_CACHEFILE_DIR:INTERNAL={expected}\n", encoding="utf-8")
        res2 = vhdx._clean_stale_cmake_cache(str(mount), ("Build\\build_win",))
        self.assertFalse(res2["cleaned"])
        self.assertTrue(cache.exists())

    def test_pool_vhdx_config_and_base_lookup(self) -> None:
        pool_root = self.tmp / "pool"
        store_root = self.tmp / "vhdx"
        base_store = store_root / "trunk"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {"version": 1, "base": str(base_store / "base.vhdx"), "dailyChain": [], "head": str(base_store / "base.vhdx"), "children": {}})
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(
            f'svnRoot = "http://svn.example.com/r"\n[storage]\nroots = [{{ path = "{(self.tmp / "slots").as_posix()}" }}]\n[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n',
            encoding="utf-8",
        )
        cfg = launcher._pool_vhdx_config(pool_root)
        self.assertIsNotNone(cfg)
        assert cfg is not None
        self.assertEqual(cfg["childBlockSizeMB"], 1)
        key, found = launcher._vhdx_base_store(cfg, "trunk")
        self.assertEqual(key, "trunk")
        self.assertEqual(found, base_store)

    def test_vhdx_base_maintain_begin_and_end_ephemeral_followers(self) -> None:
        pool_root = self.tmp / "pool"
        store_root = self.tmp / "vhdx"
        base_store = store_root / "trunk"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {"version": 1, "base": str(base_store / "base.vhdx"), "dailyChain": [], "head": str(base_store / "base.vhdx"), "children": {}})
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(
            f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n',
            encoding="utf-8",
        )
        fake_view = {
            "slots": [
                {
                    "id": "s01",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s01"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": [],
                    "lease": None,
                    "vhdx": {"base": "trunk", "child": "s01", "vhdxPath": str(base_store / "verify-s01.vhdx"), "blockSizeMB": 1},
                },
                {
                    "id": "s02",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s02"),
                    "phase": "ready",
                    "state": "held",
                    "holds": [{"id": "filauncher-pin:story1"}],
                    "lease": None,
                    "vhdx": {"base": "trunk", "child": "s02", "vhdxPath": str(base_store / "verify-s02.vhdx"), "blockSizeMB": 1},
                },
            ]
        }
        ctx = mock.MagicMock()
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "status_dirty", return_value=False),
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(vhdx, "destroy_child") as m_destroy,
            mock.patch.object(vhdx, "daily_begin", return_value={"mode": "daily", "mount": str(self.tmp / "slots" / "s01")}) as m_begin,
            mock.patch.object(vhdx, "daily_end", return_value={"mode": "daily", "chainDepth": 1}) as m_end,
            mock.patch.object(vhdx, "create_child") as m_create,
        ):
            res = launcher.vhdx_base_maintain_begin(
                ctx, {}, {"poolRoot": str(pool_root), "branch": "trunk", "occupiedSlotIds": [], "ownerPid": 4242}
            )
            self.assertTrue(res["useVhdxBase"])
            self.assertEqual(len(res["detachedFollowers"]), 1)
            self.assertEqual(res["detachedFollowers"][0]["slotId"], "s01")
            self.assertEqual(res["detachedFollowers"][0]["holdId"], "filauncher:op:vhdx-maint:s01")
            m_pool_call.assert_called_once()
            self.assertEqual(m_pool_call.call_args.args[3], "hold")
            self.assertIn("--owner-pid", m_pool_call.call_args.args[4])
            self.assertIn("4242", m_pool_call.call_args.args[4])
            m_destroy.assert_called_once_with(base_store, "s01", force_unmount=False)
            m_begin.assert_called_once()

            m_pool_call.reset_mock()
            end_res = launcher.vhdx_base_maintain_end(
                ctx,
                {},
                {"baseStore": str(base_store), "ok": True, "detachedFollowers": res["detachedFollowers"]},
            )
            m_end.assert_called_once_with(base_store, abort=False, force_unmount=True)
            m_create.assert_called_once()
            m_pool_call.assert_called_once()
            self.assertEqual(m_pool_call.call_args.args[3], "unhold")
            self.assertIn("filauncher:op:vhdx-maint:s01", m_pool_call.call_args.args[4])
            self.assertEqual(end_res["restored"], ["s01"])

    def test_vhdx_base_maintain_skips_different_branch_affinity_children(self) -> None:
        pool_root = self.tmp / "pool_aff"
        store_root = self.tmp / "vhdx_aff"
        base_store = store_root / "b02"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(
            base_store,
            {
                "version": 1,
                "branch": "Rel_S2",
                "matchPatterns": ["Rel_S2_*"],
                "base": str(base_store / "base.vhdx"),
                "dailyChain": [],
                "head": str(base_store / "base.vhdx"),
                "children": {},
            },
        )
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        (self.tmp / "slots" / "s01").mkdir(parents=True, exist_ok=True)
        (self.tmp / "slots" / "s02").mkdir(parents=True, exist_ok=True)
        fake_view = {
            "slots": [
                {
                    "id": "s01",
                    "branch": "Rel_S2",
                    "path": str(self.tmp / "slots" / "s01"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": [],
                    "lease": None,
                    "vhdx": {"base": "b02", "child": "s01", "vhdxPath": str(base_store / "verify-s01.vhdx"), "blockSizeMB": 1},
                },
                {
                    "id": "s02",
                    "branch": "Rel_S2_Hotfix",
                    "path": str(self.tmp / "slots" / "s02"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": [],
                    "lease": None,
                    "vhdx": {"base": "b02", "child": "s02", "vhdxPath": str(base_store / "verify-s02.vhdx"), "blockSizeMB": 1},
                },
            ]
        }
        ctx = mock.MagicMock()
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "status_dirty", return_value=False) as m_dirty,
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(vhdx, "destroy_child") as m_destroy,
            mock.patch.object(vhdx, "daily_begin", return_value={"mode": "daily", "mount": str(self.tmp / "slots" / "s01")}),
        ):
            res = launcher.vhdx_base_maintain_begin(ctx, {}, {"poolRoot": str(pool_root), "branch": "Rel_S2", "occupiedSlotIds": []})
            self.assertEqual([d["slotId"] for d in res["detachedFollowers"]], ["s01"])
            # status_dirty must only be called for same-branch s01, never for affinity child s02
            self.assertEqual(m_dirty.call_count, 1)
            self.assertEqual(m_dirty.call_args.args[1], Path(self.tmp / "slots" / "s01"))
            m_destroy.assert_called_once_with(base_store, "s01", force_unmount=False)
            self.assertEqual(m_pool_call.call_count, 1)

    def test_vhdx_base_maintain_two_phase_and_rollback(self) -> None:
        pool_root = self.tmp / "pool_rb"
        store_root = self.tmp / "vhdx_rb"
        base_store = store_root / "b01"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(
            base_store,
            {
                "version": 1,
                "branch": "trunk",
                "base": str(base_store / "base.vhdx"),
                "dailyChain": [],
                "head": str(base_store / "base.vhdx"),
                "children": {},
            },
        )
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        (self.tmp / "slots" / "s01").mkdir(parents=True, exist_ok=True)
        (self.tmp / "slots" / "s02").mkdir(parents=True, exist_ok=True)
        fake_view = {
            "slots": [
                {
                    "id": "s01",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s01"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": [],
                    "lease": None,
                    "vhdx": {"base": "b01", "child": "s01", "vhdxPath": str(base_store / "verify-s01.vhdx"), "blockSizeMB": 1},
                },
                {
                    "id": "s02",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s02"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": [],
                    "lease": None,
                    "vhdx": {"base": "b01", "child": "s02", "vhdxPath": str(base_store / "verify-s02.vhdx"), "blockSizeMB": 1},
                },
            ]
        }
        ctx = mock.MagicMock()
        # (a) Failure during Phase 1 inspection must not destroy or hold any slot
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "status_dirty", side_effect=[False, RuntimeError("svn timeout")]),
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(vhdx, "destroy_child") as m_destroy,
            mock.patch.object(vhdx, "daily_begin") as m_begin,
        ):
            with self.assertRaises(RuntimeError):
                launcher.vhdx_base_maintain_begin(ctx, {}, {"poolRoot": str(pool_root), "branch": "trunk", "occupiedSlotIds": []})
            m_destroy.assert_not_called()
            m_pool_call.assert_not_called()
            m_begin.assert_not_called()

        # (b) Failure in daily_begin must restore detached children and release holds
        one_slot_view = {"slots": [fake_view["slots"][0]]}
        with (
            mock.patch.object(launcher, "pool_status", return_value=one_slot_view),
            mock.patch.object(launcher, "status_dirty", return_value=False),
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(vhdx, "destroy_child") as m_destroy,
            mock.patch.object(vhdx, "daily_begin", side_effect=vhdx.VhdxError("mount failed")),
            mock.patch.object(vhdx, "create_child") as m_create,
        ):
            with self.assertRaises(vhdx.VhdxError):
                launcher.vhdx_base_maintain_begin(ctx, {}, {"poolRoot": str(pool_root), "branch": "trunk", "occupiedSlotIds": []})
            m_destroy.assert_called_once()
            m_create.assert_called_once()
            self.assertEqual([c.args[3] for c in m_pool_call.call_args_list], ["hold", "unhold"])

    def test_vhdx_base_lookup_falls_back_to_manifest_branch(self) -> None:
        store_root = self.tmp / "vhdx"
        base_store = store_root / "trunk-verify"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(
            base_store,
            {
                "version": 1,
                "branch": "trunk",
                "base": str(base_store / "base.vhdx"),
                "dailyChain": [],
                "head": str(base_store / "base.vhdx"),
                "children": {},
            },
        )
        cfg = {"storeRoot": str(store_root), "baseBlockSizeMB": 4, "childBlockSizeMB": 1, "maintRoot": str(store_root / ".maint")}
        key, found = launcher._vhdx_base_store(cfg, "trunk", "story2-verify")
        self.assertEqual(key, "trunk-verify")
        self.assertEqual(found, base_store)
        bases = vhdx.list_bases(store_root)
        self.assertEqual(bases[0]["branch"], "trunk")

    def test_execute_chain_step_schedule_mode_honors_maint_override_root(self) -> None:
        pool_root = self.tmp / "pool"
        slot_dir = self.tmp / "slots" / "s05"
        maint_dir = self.tmp / "maint" / "trunk-verify"
        pool_root.mkdir(parents=True)
        slot_dir.mkdir(parents=True)
        maint_dir.mkdir(parents=True)
        settings = {
            "pools": [{"id": "full", "root": str(pool_root)}],
            "apps": [{"id": "dummy-tool", "label": "Dummy", "command": "echo {projectRoot}", "cwd": "{projectRoot}"}],
        }
        project = {
            "id": "card1",
            "origin": "pool",
            "poolId": "full",
            "poolRoot": str(pool_root),
            "branch": "trunk",
        }
        fake_view = {
            "slots": [
                {
                    "id": "s05",
                    "branch": "trunk",
                    "phase": "ready",
                    "path": str(slot_dir),
                    "copy": None,
                }
            ]
        }
        ctx = mock.MagicMock()
        captured: dict[str, object] = {}

        def fake_launch_vars(_settings, **kwargs):
            captured.update(kwargs)
            return {"projectRoot": kwargs["projectRoot"], "physicalPath": kwargs["physicalPath"]}

        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(launcher, "launch_variables", side_effect=fake_launch_vars),
            mock.patch.object(launcher, "build_step_plan", return_value={"cmd": []}),
            mock.patch.object(launcher, "run_captured_plan", return_value=0),
        ):
            res = launcher.execute_chain_step(
                ctx,
                settings,
                project,
                {"id": "dummy-tool"},
                project_root=str(maint_dir),
                schedule_mode=True,
            )
        self.assertEqual(res["exitCode"], 0)
        self.assertEqual(captured["projectRoot"], str(maint_dir))
        self.assertEqual(captured["physicalPath"], str(maint_dir))
        m_pool_call.assert_not_called()

    def test_vhdx_slot_audit_skip_file_map_default_and_opt_in(self) -> None:
        pool_root = self.tmp / "pool"
        pool_root.mkdir(parents=True)
        fake_view = {
            "slots": [
                {
                    "id": "s05",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s05"),
                    "vhdx": {"base": "trunk-verify", "child": "s05", "vhdxPath": str(self.tmp / "s05.vhdx"), "blockSizeMB": 1},
                }
            ]
        }
        fake_audit = {"batSummary": {"fileSizeGB": 0.05}}
        ctx = mock.MagicMock()
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(vhdx, "audit_space", return_value=fake_audit) as m_audit,
        ):
            launcher.vhdx_slot_audit(ctx, {}, {"poolRoot": str(pool_root), "slot": "s05"})
            self.assertTrue(m_audit.call_args.kwargs["skip_file_map"])
            launcher.vhdx_slot_audit(ctx, {}, {"poolRoot": str(pool_root), "slot": "s05", "skipFileMap": False})
            self.assertFalse(m_audit.call_args.kwargs["skip_file_map"])

    def test_multi_root_affinity_and_maintain_ignores_patterns(self) -> None:
        pool_root = self.tmp / "pool"
        root_a = self.tmp / "vhdx-a"
        root_b = self.tmp / "vhdx-b"
        base_trunk = root_a / "trunk-verify"
        base_pub = root_b / "pub-s2"
        base_trunk.mkdir(parents=True)
        base_pub.mkdir(parents=True)
        (base_trunk / "base.vhdx").write_bytes(b"0")
        (base_pub / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_trunk, {"version": 1, "branch": "trunk", "matchPatterns": ["App_Daily", "Dev_*"], "base": str(base_trunk / "base.vhdx"), "dailyChain": [], "head": str(base_trunk / "base.vhdx"), "children": {}})
        vhdx.save_manifest(base_pub, {"version": 1, "branch": "Rel_S2_20261106", "matchPatterns": ["Rel_S2_Hotfix_*"], "base": str(base_pub / "base.vhdx"), "dailyChain": [], "head": str(base_pub / "base.vhdx"), "children": {}})
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(
            f'[vhdx]\nstoreRoots = ["{root_a.as_posix()}", "{root_b.as_posix()}"]\ndefaultBaseSizeGB = 1500\n',
            encoding="utf-8",
        )
        cfg = launcher._pool_vhdx_config(pool_root)
        assert cfg is not None
        self.assertEqual(len(cfg["storeRoots"]), 2)
        self.assertEqual(cfg["defaultBaseSizeGB"], 1500)
        # Exact match works regardless of allow_pattern
        self.assertEqual(launcher._vhdx_base_store(cfg, "Rel_S2_20261106", allow_pattern=False)[0], "pub-s2")
        # Pattern match only works when allow_pattern=True
        self.assertIsNone(launcher._vhdx_base_store(cfg, "Rel_S2_Hotfix_20261130", allow_pattern=False)[0])
        self.assertEqual(launcher._vhdx_base_store(cfg, "Rel_S2_Hotfix_20261130", allow_pattern=True)[0], "pub-s2")
        self.assertEqual(launcher._vhdx_base_store(cfg, "App_Daily", allow_pattern=True)[0], "trunk-verify")
        self.assertIsNone(launcher._vhdx_base_store(cfg, "Unrelated_Branch", allow_pattern=True)[0])

    def test_update_meta_and_delete_base_guards_children(self) -> None:
        store = self.tmp / "store" / "pub-s2"
        store.mkdir(parents=True)
        base_file = store / "base.vhdx"
        base_file.write_bytes(b"0")
        vhdx.save_manifest(store, {
            "version": 1, "branch": "old", "matchPatterns": [],
            "base": str(base_file), "dailyChain": [], "head": str(base_file),
            "children": {"c1": {"vhdx": str(store / "verify-c1.vhdx")}},
        })
        meta = vhdx.update_base_meta(store, branch="Rel_S2_20261106", match_patterns=["Rel_S2_Hotfix_*", "rel_s2_hotfix_*"])
        self.assertEqual(meta["branch"], "Rel_S2_20261106")
        self.assertEqual(meta["matchPatterns"], ["Rel_S2_Hotfix_*"])
        with self.assertRaises(vhdx.VhdxError) as ctx_err:
            vhdx.delete_base(store)
        self.assertEqual(ctx_err.exception.code, "BASE_HAS_CHILDREN")
        m = vhdx.load_manifest(store)
        m["children"] = {}
        vhdx.save_manifest(store, m)
        with mock.patch.object(vhdx, "set_readonly"):
            res = vhdx.delete_base(store)
        self.assertTrue(res["ok"])
        self.assertFalse(store.exists())

    def test_vhdx_child_destroy_blocks_pool_bound_child(self) -> None:
        pool_root = self.tmp / "pool"
        store_root = self.tmp / "vhdx"
        base_store = store_root / "trunk"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {
            "version": 1, "branch": "trunk", "base": str(base_store / "base.vhdx"),
            "dailyChain": [], "head": str(base_store / "base.vhdx"),
            "children": {
                "s05": {"vhdx": str(base_store / "verify-s05.vhdx"), "mount": ""},
                "ext1": {"vhdx": str(base_store / "verify-ext1.vhdx"), "mount": ""},
            },
        })
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        fake_view = {"slots": [{"id": "s05", "vhdx": {"base": "trunk", "child": "s05"}}], "retired": []}
        ctx = mock.MagicMock()
        with mock.patch.object(launcher, "pool_status", return_value=fake_view):
            with self.assertRaises(launcher.ToolError):
                launcher.vhdx_child_destroy(ctx, {}, {"poolRoot": str(pool_root), "baseKey": "trunk", "child": "s05", "confirmChild": "s05"})
            with mock.patch.object(vhdx, "destroy_child", return_value={"ok": True}) as m_destroy:
                res = launcher.vhdx_child_destroy(ctx, {}, {"poolRoot": str(pool_root), "baseKey": "trunk", "child": "ext1", "confirmChild": "ext1"})
                m_destroy.assert_called_once_with(base_store, "ext1", force_unmount=True)
                self.assertIn("ext1", res["summary"])

    def test_vhdx_convert_rejects_existing_vhdx_slot_and_detach_clears_binding(self) -> None:
        pool_root = self.tmp / "pool"
        store_root = self.tmp / "vhdx"
        base_store = store_root / "trunk"
        slot_dir = self.tmp / "slots" / "s01"
        base_store.mkdir(parents=True)
        slot_dir.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {"version": 1, "branch": "trunk", "base": str(base_store / "base.vhdx"), "dailyChain": [], "head": str(base_store / "base.vhdx"), "children": {}})
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        fake_vhdx_slot = {
            "id": "s01", "branch": "trunk", "phase": "ready", "state": "idle", "path": str(slot_dir), "holds": [], "lease": None,
            "vhdx": {"base": "trunk", "child": "s01", "vhdxPath": str(base_store / "verify-s01.vhdx"), "blockSizeMB": 1},
        }
        ctx = mock.MagicMock()
        with mock.patch.object(launcher, "pool_status", return_value={"slots": [fake_vhdx_slot]}):
            with self.assertRaises(launcher.ToolError):
                launcher.vhdx_convert_slot(ctx, {}, {"poolRoot": str(pool_root), "slot": "s01"})
            with (
                mock.patch.object(launcher, "_check_dir_occupants", return_value=[]),
                mock.patch.object(launcher, "_estimate_dir_bytes", return_value=1024),
                mock.patch.object(launcher.shutil, "disk_usage", return_value=mock.Mock(free=200 * (1024 ** 3))),
                mock.patch.object(launcher, "pool_call"),
                mock.patch.object(launcher, "pool_run") as m_pool_run,
                mock.patch.object(vhdx, "detach_child_to_physical", return_value={"ok": True, "elapsedSec": 1.2}) as m_det,
            ):
                res = launcher.vhdx_detach_slot(ctx, {}, {"poolRoot": str(pool_root), "slot": "s01"})
                m_det.assert_called_once()
                m_pool_run.assert_called_once_with(ctx, {}, str(pool_root), "slot-bind-vhdx", ["--slot", "s01", "--clear"])
                self.assertIn("转回普通物理目录", res["summary"])

    def test_mount_vhdx_dangling_does_not_makedirs(self) -> None:
        if os.name != "nt":
            self.skipTest("Windows only")
        fake_vhdx = str(self.tmp / "fake.vhdx")
        Path(fake_vhdx).write_bytes(b"0")
        mount_dir = str(self.tmp / "dangling-mount")
        with (
            mock.patch.object(vhdx.os.path, "exists", return_value=False),
            mock.patch.object(vhdx.os.path, "lexists", return_value=True),
            mock.patch.object(vhdx.os.path, "isfile", return_value=True),
            mock.patch.object(vhdx.os, "makedirs") as m_mkdir,
            mock.patch.object(vhdx, "run_ps", return_value=mount_dir),
        ):
            out = vhdx.mount_vhdx(fake_vhdx, mount_dir)
            m_mkdir.assert_not_called()
            self.assertEqual(out, mount_dir)

    def test_run_robocopy_monitored_large_output_no_deadlock(self) -> None:
        import sys
        real_popen = vhdx.subprocess.Popen
        seen_stdout: list[object] = []
        seen_cmds: list[list[str]] = []

        def fake_popen(cmd, *args, **kwargs):
            seen_cmds.append(list(cmd))
            seen_stdout.append(kwargs.get("stdout"))
            script = "import sys; sys.stdout.write('A'*65536); sys.stderr.write('B'*65536)"
            return real_popen([sys.executable, "-c", script], *args, **kwargs)

        with mock.patch.object(vhdx.subprocess, "Popen", side_effect=fake_popen):
            rc = vhdx._run_robocopy_monitored("src", "dst", label="test-large-ok")
        self.assertEqual(rc, 0)
        self.assertNotEqual(seen_stdout[0], vhdx.subprocess.PIPE)
        self.assertIn("/XD", seen_cmds[0])
        self.assertIn("System Volume Information", seen_cmds[0])
        self.assertIn("$RECYCLE.BIN", seen_cmds[0])

        def fake_popen_fail(cmd, *args, **kwargs):
            script = "import sys; sys.stdout.write('A'*4096 + 'ERR_TAIL_MARKER'); sys.stderr.write('STDERR_END'); sys.exit(8)"
            return real_popen([sys.executable, "-c", script], *args, **kwargs)

        with mock.patch.object(vhdx.subprocess, "Popen", side_effect=fake_popen_fail):
            with self.assertRaises(vhdx.VhdxError) as cm:
                vhdx._run_robocopy_monitored("src", "dst", label="test-large-fail")
        self.assertEqual(cm.exception.code, "ROBOCOPY_FAILED")
        self.assertIn("ERR_TAIL_MARKER", cm.exception.message)
        self.assertIn("STDERR_END", cm.exception.message)

    def test_next_base_key_and_label_tags_note_meta(self) -> None:
        r1 = self.tmp / "vhdx-r1"
        r2 = self.tmp / "vhdx-r2"
        (r1 / "b01").mkdir(parents=True)
        (r2 / "b02").mkdir(parents=True)
        (r1 / "legacy-named").mkdir(parents=True)
        self.assertEqual(vhdx.next_base_key([r1, r2]), "b03")

        base_store = r1 / "b01"
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {
            "version": 1,
            "branch": "trunk",
            "matchPatterns": ["App_Daily"],
            "base": str(base_store / "base.vhdx"),
            "dailyChain": [],
            "head": str(base_store / "base.vhdx"),
            "children": {},
        })
        res = vhdx.update_base_meta(
            base_store,
            label="主干母盘",
            tags=["主干", "Trunk", "主干"],
            note="主干基准母盘",
        )
        self.assertEqual(res["label"], "主干母盘")
        self.assertEqual(res["tags"], ["主干", "Trunk"])
        self.assertEqual(res["note"], "主干基准母盘")
        self.assertEqual(res["branch"], "trunk")
        self.assertEqual(res["matchPatterns"], ["App_Daily"])

        # Updating only matchPatterns must preserve label/tags/note
        res2 = vhdx.update_base_meta(base_store, match_patterns=["App_Daily", "Dev_*"])
        self.assertEqual(res2["label"], "主干母盘")
        self.assertEqual(res2["tags"], ["主干", "Trunk"])
        self.assertEqual(res2["note"], "主干基准母盘")
        self.assertEqual(res2["matchPatterns"], ["App_Daily", "Dev_*"])

        listed = vhdx.list_bases([r1, r2])
        self.assertEqual(len(listed), 1)
        self.assertEqual(listed[0]["label"], "主干母盘")
        self.assertEqual(listed[0]["tags"], ["主干", "Trunk"])
        self.assertEqual(listed[0]["note"], "主干基准母盘")

    def test_reparent_vhdx_and_rename_base_windows(self) -> None:
        if os.name != "nt":
            self.skipTest("Windows only")
        root = self.tmp / "vhdx-rename"
        old_store = root / "old-name"
        old_store.mkdir(parents=True)
        base_vhdx = str(old_store / "base.vhdx")
        vhdx.create_base_vhdx(base_vhdx, size_gb=1, block_size_mb=4)
        # Format base VHDX quickly via free drive letter
        letter = vhdx.pick_free_drive_letter()
        vhdx.run_ps(f"""
$img = Mount-DiskImage -ImagePath {vhdx.ps_quote(base_vhdx)} -NoDriveLetter -PassThru
$d = $img | Get-Disk
if ($d.IsOffline) {{ Set-Disk -Number $d.Number -IsOffline $false }}
if ($d.IsReadOnly) {{ Set-Disk -Number $d.Number -IsReadOnly $false }}
Initialize-Disk -Number $d.Number -PartitionStyle GPT | Out-Null
$part = New-Partition -DiskNumber $d.Number -UseMaximumSize
Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel 'FI_TEST' -Confirm:$false | Out-Null
Set-Partition -InputObject $part -NewDriveLetter {vhdx.ps_quote(letter)} | Out-Null
""")
        try:
            Path(f"{letter}:\\base-marker.txt").write_text("from-base", encoding="utf-8")
        finally:
            vhdx.unmount_vhdx(base_vhdx, force=True)
        vhdx.set_readonly(base_vhdx, True)
        vhdx.save_manifest(old_store, {
            "version": 1,
            "branch": "trunk",
            "matchPatterns": [],
            "base": base_vhdx,
            "dailyChain": [],
            "head": base_vhdx,
            "children": {},
            "pendingDaily": None,
            "blockSizeMB": 4,
            "createdAt": vhdx.utc_now(),
        })
        mount_dir = str(self.tmp / "child-mount")
        vhdx.create_child(old_store, "c1", mount=mount_dir, note="test-child", block_size_mb=1)
        marker = Path(mount_dir) / "child-marker.txt"
        marker.write_text("hello-reparent", encoding="utf-8")

        new_store = root / "b01"
        try:
            res = vhdx.rename_base(old_store, "b01")
            self.assertEqual(res["newBaseKey"], "b01")
            self.assertFalse(old_store.exists())
            self.assertTrue((new_store / "base.vhdx").is_file())
            self.assertTrue((new_store / "verify-c1.vhdx").is_file())
            self.assertEqual((Path(mount_dir) / "base-marker.txt").read_text(encoding="utf-8"), "from-base")
            self.assertEqual((Path(mount_dir) / "child-marker.txt").read_text(encoding="utf-8"), "hello-reparent")
            m = vhdx.load_manifest(new_store)
            self.assertEqual(m["base"], str(new_store / "base.vhdx"))
            self.assertEqual(m["children"]["c1"]["parent"], str(new_store / "base.vhdx"))
            self.assertEqual(m["children"]["c1"]["vhdx"], str(new_store / "verify-c1.vhdx"))
        finally:
            if new_store.exists():
                try:
                    vhdx.destroy_child(new_store, "c1", force_unmount=True)
                except Exception:
                    pass
                try:
                    vhdx.delete_base(new_store)
                except Exception:
                    pass
            elif old_store.exists():
                try:
                    vhdx.destroy_child(old_store, "c1", force_unmount=True)
                except Exception:
                    pass
                try:
                    vhdx.delete_base(old_store)
                except Exception:
                    pass

    def test_vhdx_slot_reset_ignore_hold_id(self) -> None:
        pool_root = self.tmp / "pool_reset"
        store_root = self.tmp / "vhdx_reset"
        base_store = store_root / "b01"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {"version": 1, "base": str(base_store / "base.vhdx"), "dailyChain": [], "head": str(base_store / "base.vhdx"), "children": {}})
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")

        def make_view(holds: list[dict]) -> dict:
            return {
                "slots": [{
                    "id": "s05",
                    "branch": "trunk",
                    "path": str(self.tmp / "slots" / "s05"),
                    "phase": "ready",
                    "state": "idle",
                    "holds": holds,
                    "lease": None,
                    "vhdx": {"base": "b01", "child": "s05", "vhdxPath": str(base_store / "verify-s05.vhdx"), "blockSizeMB": 1},
                }]
            }

        ctx = mock.MagicMock()
        # 1) Matching filauncher-agent:* hold is ignored
        with (
            mock.patch.object(launcher, "pool_status", return_value=make_view([{"id": "filauncher-agent:video-1"}])),
            mock.patch.object(vhdx, "reset_child", return_value={"vhdx": str(base_store / "verify-s05.vhdx"), "createMethod": "virtdisk:1MB", "elapsedMs": 12}) as m_reset,
        ):
            res = launcher.vhdx_slot_reset(ctx, {}, {"poolRoot": str(pool_root), "slot": "s05", "ignoreHoldId": "filauncher-agent:video-1"})
            self.assertIn("已重置", res["summary"])
            m_reset.assert_called_once()

        # 2) Different agent hold still blocks
        with mock.patch.object(launcher, "pool_status", return_value=make_view([{"id": "filauncher-agent:other"}])):
            with self.assertRaises(launcher.ToolError) as cm:
                launcher.vhdx_slot_reset(ctx, {}, {"poolRoot": str(pool_root), "slot": "s05", "ignoreHoldId": "filauncher-agent:video-1"})
            self.assertEqual(cm.exception.exit_code, 21)

        # 3) Non-agent hold (e.g. pin / session) cannot be ignored even if passed
        with mock.patch.object(launcher, "pool_status", return_value=make_view([{"id": "filauncher-pin:story1"}])):
            with self.assertRaises(launcher.ToolError) as cm:
                launcher.vhdx_slot_reset(ctx, {}, {"poolRoot": str(pool_root), "slot": "s05", "ignoreHoldId": "filauncher-pin:story1"})
            self.assertEqual(cm.exception.exit_code, 21)

    def test_vhdx_reconcile_mounts_returns_checked_count(self) -> None:
        if os.name != "nt":
            self.skipTest("Windows only")
        pool_root = self.tmp / "pool_rec"
        store_root = self.tmp / "vhdx_rec"
        pool_root.mkdir(parents=True)
        store_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        ctx = mock.MagicMock()
        with mock.patch.object(vhdx, "reconcile_mounts", return_value={"ok": True, "checkedCount": 3, "remounted": [], "errors": []}):
            res = launcher.vhdx_reconcile_mounts(ctx, {"pools": [{"root": str(pool_root)}]})
        self.assertEqual(res["checkedCount"], 3)
        self.assertIn("检查 3 个子盘", res["summary"])

    def test_vhdx_base_maintain_begin_reports_skipped_followers(self) -> None:
        pool_root = self.tmp / "pool_skip"
        store_root = self.tmp / "vhdx_skip"
        base_store = store_root / "b01"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {
            "version": 1, "branch": "trunk",
            "base": str(base_store / "base.vhdx"), "dailyChain": [],
            "head": str(base_store / "base.vhdx"), "children": {},
        })
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        fake_view = {
            "slots": [
                {
                    "id": "s01", "branch": "trunk", "path": str(self.tmp / "s01"),
                    "phase": "ready", "state": "idle", "holds": [], "lease": None,
                    "vhdx": {"base": "b01", "child": "s01", "blockSizeMB": 1},
                },
                {
                    "id": "s02", "branch": "Rel_Other", "path": str(self.tmp / "s02"),
                    "phase": "ready", "state": "idle", "holds": [], "lease": None,
                    "vhdx": {"base": "b01", "child": "s02", "blockSizeMB": 1},
                },
            ]
        }
        ctx = mock.MagicMock()
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "_slot_is_ephemeral_clean", return_value=False),
            mock.patch.object(vhdx, "daily_begin", return_value={"mode": "daily", "mount": str(self.tmp / "m")}),
        ):
            res = launcher.vhdx_base_maintain_begin(ctx, {}, {"poolRoot": str(pool_root), "branch": "trunk", "occupiedSlotIds": []})
        self.assertEqual(res["skippedFollowers"], [
            {"slotId": "s01", "branch": "trunk", "reason": "occupied_or_dirty"},
            {"slotId": "s02", "branch": "Rel_Other", "reason": "different_branch"},
        ])
        self.assertIn("跳过 2 个", res["summary"])

    def test_1mb_child_creation_on_4mb_parent_windows(self) -> None:
        if os.name != "nt":
            self.skipTest("Windows only")
        base = str(self.tmp / "base4m.vhdx")
        child = str(self.tmp / "child1m.vhdx")
        vhdx.create_base_vhdx(base, size_gb=1, block_size_mb=4)
        _, method = vhdx.create_differencing(child, base)
        self.assertEqual(method, "virtdisk:1MB")
        bat_sum, _, _ = vhdx._inspect_vhdx_bat(child)
        self.assertEqual(bat_sum["blockSizeMB"], 1.0)

    def test_daily_begin_avoids_same_second_filename_collision(self) -> None:
        store = self.tmp / "b_collide"
        store.mkdir(parents=True)
        base_vhdx = store / "base.vhdx"
        base_vhdx.write_bytes(b"0")
        vhdx.save_manifest(store, {
            "version": 1,
            "branch": "trunk",
            "base": str(base_vhdx),
            "dailyChain": [],
            "head": str(base_vhdx),
            "children": {"s01": {"vhdx": str(store / "verify-s01.vhdx"), "mount": str(self.tmp / "s01")}},
            "pendingDaily": None,
        })
        fixed_now = vhdx.dt.datetime(2026, 12, 29, 17, 2, 9, tzinfo=vhdx.dt.timezone.utc)
        # Pre-create the exact timestamp file to simulate a same-second collision
        (store / "daily-20261229-170209.vhdx").write_bytes(b"existing")
        created_paths: list[str] = []

        def fake_create_diff(path: str, parent: str, block_size_mb: int = 4):
            created_paths.append(path)
            Path(path).write_bytes(b"new")
            return (1.0, "virtdisk:4MB")

        class FixedDatetime(vhdx.dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return fixed_now

        with (
            mock.patch.object(vhdx.dt, "datetime", FixedDatetime),
            mock.patch.object(vhdx, "create_differencing", side_effect=fake_create_diff),
            mock.patch.object(vhdx, "mount_vhdx", return_value=str(self.tmp / "maint")),
        ):
            res = vhdx.daily_begin(store, str(self.tmp / "maint"), policy="adaptive")
        self.assertTrue(res["ok"])
        self.assertEqual(res["mode"], "daily")
        self.assertTrue(res["vhdx"].endswith("daily-20261229-170209-2.vhdx"))
        self.assertEqual(len(created_paths), 1)

    def test_vhdx_base_maintain_detaches_clean_auto_expand_copy_with_copy_id(self) -> None:
        pool_root = self.tmp / "pool_ae"
        store_root = self.tmp / "vhdx_ae"
        base_store = store_root / "b01"
        base_store.mkdir(parents=True)
        (base_store / "base.vhdx").write_bytes(b"0")
        vhdx.save_manifest(base_store, {
            "version": 1, "branch": "trunk",
            "base": str(base_store / "base.vhdx"), "dailyChain": [],
            "head": str(base_store / "base.vhdx"), "children": {},
        })
        pool_root.mkdir(parents=True)
        (pool_root / "pool.toml").write_text(f'[vhdx]\nstoreRoot = "{store_root.as_posix()}"\n', encoding="utf-8")
        fake_view = {
            "slots": [
                {
                    "id": "s03", "branch": "trunk", "copy": "ae-copy-1",
                    "path": str(self.tmp / "s03"), "phase": "ready", "state": "idle",
                    "holds": [], "lease": None,
                    "vhdx": {"base": "b01", "child": "s03", "blockSizeMB": 1},
                },
                {
                    "id": "s04", "branch": "trunk", "copy": "pinned-copy-2",
                    "path": str(self.tmp / "s04"), "phase": "ready", "state": "idle",
                    "holds": [{"id": "filauncher-pin:story1"}], "lease": None,
                    "vhdx": {"base": "b01", "child": "s04", "blockSizeMB": 1},
                },
            ]
        }
        ctx = mock.MagicMock()
        with (
            mock.patch.object(launcher, "pool_status", return_value=fake_view),
            mock.patch.object(launcher, "status_dirty", return_value=False),
            mock.patch.object(launcher, "pool_call") as m_pool_call,
            mock.patch.object(vhdx, "destroy_child") as m_destroy,
            mock.patch.object(vhdx, "daily_begin", return_value={"mode": "daily", "mount": str(self.tmp / "s03")}),
            mock.patch.object(vhdx, "daily_end", return_value={"mode": "daily", "chainDepth": 1}),
            mock.patch.object(vhdx, "create_child"),
        ):
            res = launcher.vhdx_base_maintain_begin(ctx, {}, {"poolRoot": str(pool_root), "branch": "trunk", "occupiedSlotIds": []})
            self.assertEqual([d["slotId"] for d in res["detachedFollowers"]], ["s03"])
            self.assertEqual(res["detachedFollowers"][0]["copyId"], "ae-copy-1")
            self.assertEqual([s["slotId"] for s in res["skippedFollowers"]], ["s04"])
            self.assertEqual(m_pool_call.call_args.args[2].get("copyId"), "ae-copy-1")
            m_destroy.assert_called_once_with(base_store, "s03", force_unmount=False)

            m_pool_call.reset_mock()
            launcher.vhdx_base_maintain_end(ctx, {}, {"baseStore": str(base_store), "ok": True, "detachedFollowers": res["detachedFollowers"]})
            self.assertEqual(m_pool_call.call_args.args[2].get("copyId"), "ae-copy-1")

    def test_init_base_does_not_promote_when_unmount_fails(self) -> None:
        if os.name != "nt":
            self.skipTest("Windows only")
        src = self.tmp / "src_dir"
        src.mkdir(parents=True)
        (src / "a.txt").write_text("ok", encoding="utf-8")
        store = self.tmp / "b_fail"

        def fake_create_base(path: str, size_gb: int, bs: int):
            Path(path).write_bytes(b"tmp")
            return "virtdisk:4MB"

        with (
            mock.patch.object(vhdx, "create_base_vhdx", side_effect=fake_create_base),
            mock.patch.object(vhdx, "pick_free_drive_letter", return_value="Z"),
            mock.patch.object(vhdx, "run_ps", return_value=""),
            mock.patch.object(vhdx, "_run_robocopy_monitored", return_value=1),
            mock.patch.object(vhdx, "unmount_vhdx", side_effect=vhdx.VhdxError("dismount failed")),
        ):
            with self.assertRaises(vhdx.VhdxError):
                vhdx.init_base(store, str(src), size_gb=1, allow_dirty=True)
        self.assertFalse((store / "base.vhdx").exists())
        self.assertFalse((store / "base.tmp.vhdx").exists())

    def test_squash_unreferenced_daily_layers_keeps_base_pinned_child_safe(self) -> None:
        store = self.tmp / "b_squash"
        store.mkdir(parents=True)
        base = store / "base.vhdx"
        d1 = store / "daily-1.vhdx"
        d2 = store / "daily-2.vhdx"
        d3 = store / "daily-3.vhdx"
        for p in (base, d1, d2, d3):
            p.write_bytes(b"0")
        vhdx.save_manifest(store, {
            "version": 1,
            "branch": "trunk",
            "base": str(base),
            "dailyChain": [str(d1), str(d2), str(d3)],
            "head": str(d3),
            "children": {"s05": {"vhdx": str(store / "verify-s05.vhdx"), "parent": str(base), "mount": str(self.tmp / "s05")}},
            "pendingDaily": None,
        })
        merges: list[list[str]] = []
        with (
            mock.patch.object(vhdx, "unmount_vhdx", return_value=False),
            mock.patch.object(vhdx, "set_readonly"),
            mock.patch.object(vhdx, "run_diskpart", side_effect=lambda lines: merges.append(lines) or ""),
        ):
            res = vhdx.squash_unreferenced_daily_layers(store)
        self.assertTrue(res["ok"])
        self.assertFalse(res["alreadyCompact"])
        self.assertEqual(res["chainDepth"], 1)
        self.assertEqual(res["head"], str(d1))
        self.assertEqual(len(merges), 2)
        self.assertTrue(base.exists())
        self.assertTrue(d1.exists())
        self.assertFalse(d2.exists())
        self.assertFalse(d3.exists())
        m = vhdx.load_manifest(store)
        self.assertEqual(m["dailyChain"], [str(d1)])
        self.assertEqual(m["head"], str(d1))


if __name__ == "__main__":
    unittest.main()
