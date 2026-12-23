from __future__ import annotations

import os
import sys
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset.rider_config import apply, idea_targets, reference_idea
from fitoolset.runtime import ToolContext, ToolError

IDEA_REL = Path("AppCore/Build/build_win/.idea/.idea.AppCore/.idea")

# 与 D:/workspace/Demo_Trunk1/AppCore/Build/build_win/.idea 一致的参考规格。
VCS_REF = """<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="VcsDirectoryMappings">
    <mapping directory="$PROJECT_DIR$/../../.." vcs="svn" />
    <mapping directory="$PROJECT_DIR$/../../../DocAgent" vcs="Git" />
    <mapping directory="$PROJECT_DIR$/../../../LocalNotes" vcs="Git" />
    <mapping directory="$PROJECT_DIR$/../../../SchemaRepo" vcs="Git" />
  </component>
</project>
"""
LAYOUT_REF = """<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="UserContentModel">
    <attachedFolders>
      <Path>../../../</Path>
    </attachedFolders>
    <explicitIncludes />
    <explicitExcludes>
      <Path>../../../Project/Library</Path>
      <Path>../../../UnityEngine</Path>
    </explicitExcludes>
  </component>
</project>
"""


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class RiderConfigTests(unittest.TestCase):
    def _tool_dir(self, base: Path, *, vcs: bool = True, layout: bool = True,
                  cfg: str = '{"label": "Rider 配置", "assetsDir": "assets", "relativeTargets": ["AppCore/Build/build_win/.idea/.idea.AppCore/.idea"]}') -> Path:
        tool = base / "tool"
        (tool / "reference").mkdir(parents=True, exist_ok=True)
        write(tool / "tool.json", cfg)
        if vcs:
            write(tool / "reference/vcs.xml", VCS_REF)
        if layout:
            write(tool / "reference/indexLayout.xml", LAYOUT_REF)
        return tool

    def _attr(self, xml: Path, xpath: str, key: str) -> str | None:
        root = ET.parse(xml).getroot()
        el = root.find(xpath)
        return None if el is None else el.get(key)

    def test_vcs_and_index_spec_use_relative_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            tool = self._tool_dir(base)
            apply(ToolContext(project_root=root), root, tool)
            target = root / IDEA_REL
            doc = ET.parse(target / "vcs.xml").getroot()
            dirs = [m.get("directory") for m in doc.findall(".//mapping")]
            self.assertEqual(dirs, ["$PROJECT_DIR$/../../..", "$PROJECT_DIR$/../../../DocAgent",
                                    "$PROJECT_DIR$/../../../LocalNotes", "$PROJECT_DIR$/../../../SchemaRepo"])
            self.assertEqual([m.get("vcs") for m in doc.findall(".//mapping")], ["svn", "Git", "Git", "Git"])
            layout = ET.parse(target / "indexLayout.xml").getroot()
            self.assertEqual(layout.findtext(".//attachedFolders/Path"), "../../../")
            self.assertIsNotNone(layout.find(".//explicitIncludes"))
            self.assertIn("../../../UnityEngine", [p.text for p in layout.findall(".//explicitExcludes/Path")])

    def test_relative_literal_is_portable_not_absolute(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            tool = self._tool_dir(base)
            # 同一份 reference 配到两个不同盘符/不同池的槽位，写出的字面量必须完全一致。
            results = []
            for name in ("E:/demo-pool-full/slots/s01", "G:/Demo-Pool-Full-Slots/s05"):
                target_root = base / name.replace(":", "_").replace("/", "_")
                apply(ToolContext(project_root=target_root), target_root, tool)
                t = target_root / IDEA_REL
                results.append((t / "vcs.xml").read_text(encoding="utf-8"))
                results.append((t / "indexLayout.xml").read_text(encoding="utf-8"))
            self.assertEqual(results[0], results[2])
            self.assertEqual(results[1], results[3])
            self.assertNotIn(str(base).replace("\\", "/"), results[0])
            self.assertNotIn(str(base).replace("\\", "/"), results[1])

    def test_relative_targets_override_defaults(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            cfg = '{"assetsDir": "assets", "relativeTargets": ["Other/.idea/.idea.Something/.idea"]}'
            tool = self._tool_dir(base, cfg=cfg)
            apply(ToolContext(project_root=root), root, tool)
            custom = root / "Other/.idea/.idea.Something/.idea"
            self.assertTrue((custom / "vcs.xml").is_file())
            self.assertFalse((root / IDEA_REL / "vcs.xml").exists())

    def test_relative_targets_rejects_escape(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            cfg = '{"assetsDir": "assets", "relativeTargets": ["../outside/.idea"]}'
            tool = self._tool_dir(base, cfg=cfg)
            with self.assertRaises(ToolError):
                idea_targets(root, __import__("json").loads(cfg))
            with self.assertRaises(ToolError):
                apply(ToolContext(project_root=root), root, tool)
            with self.assertRaises(ToolError):
                idea_targets(root, {"assetsDir": "assets"})

    def test_merge_preserves_other_components(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            tool = self._tool_dir(base)
            target = root / IDEA_REL
            write(target / "vcs.xml", """<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="Other"><option name="keep" value="1" /></component>
  <component name="VcsDirectoryMappings"><mapping directory="OLD" vcs="Git" /></component>
</project>
""")
            apply(ToolContext(project_root=root), root, tool)
            doc = ET.parse(target / "vcs.xml").getroot()
            self.assertIsNotNone(doc.find(".//component[@name='Other']/option[@name='keep']"))
            mappings = doc.findall(".//component[@name='VcsDirectoryMappings']/mapping")
            self.assertEqual([m.get("directory") for m in mappings],
                             ["$PROJECT_DIR$/../../..", "$PROJECT_DIR$/../../../DocAgent",
                              "$PROJECT_DIR$/../../../LocalNotes", "$PROJECT_DIR$/../../../SchemaRepo"])

    def test_requires_vcs_or_index_spec(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            tool = self._tool_dir(base, vcs=False, layout=False)
            with self.assertRaises(ToolError) as ctx:
                apply(ToolContext(project_root=root), root, tool)
            self.assertIn("vcs.xml", str(ctx.exception))
            self.assertEqual(ctx.exception.exit_code, 20)

    def test_reference_idea_finds_solution_specific_inner(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            outer = base / "AppCore/Build/build_win/.idea"
            inner = outer / ".idea.SomethingElse" / ".idea"
            write(inner / "vcs.xml", VCS_REF)
            # 发现式解析：SolutionName 不必是 AppCore。
            self.assertEqual(reference_idea(outer), inner)
            tool = base / "tool"
            write(tool / "tool.json", '{"referenceIdea": "' + str(outer).replace("\\", "/") + '", "relativeTargets": ["AppCore/Build/build_win/.idea/.idea.AppCore/.idea"]}')
            root = base / "slot"
            apply(ToolContext(project_root=root), root, tool)
            self.assertEqual(
                self._attr(root / IDEA_REL / "vcs.xml", ".//mapping", "directory"),
                "$PROJECT_DIR$/../../..")

    def test_reference_idea_accepts_inner_and_legacy(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            inner = base / "inner/.idea"
            write(inner / "vcs.xml", VCS_REF)
            self.assertEqual(reference_idea(inner), inner)
            outer = base / "outer/.idea"
            write(outer / ".idea/vcs.xml", VCS_REF)
            self.assertEqual(reference_idea(outer), outer / ".idea")

    def test_idea_targets_requires_explicit_list(self):
        with tempfile.TemporaryDirectory() as tmp:
            targets = idea_targets(Path(tmp), {"relativeTargets": ["App/.idea/.idea.App/.idea", "Sub/.idea/.idea.Sub/.idea"]})
            self.assertEqual(len(targets), 2)
            self.assertTrue(str(targets[0]).endswith(str(Path(".idea.App/.idea"))))
            self.assertTrue(str(targets[1]).endswith(str(Path(".idea.Sub/.idea"))))

    def test_apply_is_strictly_idempotent_no_writes_when_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / "slot"
            tool = self._tool_dir(base)
            write(tool / "assets/icon.svg", "<svg>icon</svg>\n")
            write(tool / "assets/bg.svg", "<svg>bg</svg>\n")
            target = root / IDEA_REL
            write(
                target / "workspace.xml",
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<project version="4">\n'
                '  <component name="PropertiesComponent">{"keyToString": {}}</component>\n'
                '</project>\n',
            )
            apply(ToolContext(project_root=root), root, tool)

            tracked = [
                target / "vcs.xml",
                target / "indexLayout.xml",
                target / "icon.svg",
                target / "bg.svg",
                target / "workspace.xml",
            ]
            old_ts = time.time() - 20
            for f in tracked:
                os.utime(f, (old_ts, old_ts))
            mtimes_before = {f: f.stat().st_mtime_ns for f in tracked}

            # 1. 无任何变化时重跑：汇总提示跳过，且所有文件 mtime 分毫未动（零写入）
            summary = apply(ToolContext(project_root=root), root, tool)
            self.assertIn("跳过", summary)
            self.assertEqual({f: f.stat().st_mtime_ns for f in tracked}, mtimes_before)

            # 2. 模拟 Rider 保存后重排 XML 缩进/属性顺序：语义一致仍应跳过零写入
            write(
                target / "vcs.xml",
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<project version="4">\n'
                '    <component name="VcsDirectoryMappings">\n'
                '        <mapping vcs="svn" directory="$PROJECT_DIR$/../../.." />\n'
                '        <mapping vcs="Git" directory="$PROJECT_DIR$/../../../DocAgent" />\n'
                '        <mapping vcs="Git" directory="$PROJECT_DIR$/../../../LocalNotes" />\n'
                '        <mapping vcs="Git" directory="$PROJECT_DIR$/../../../SchemaRepo" />\n'
                '    </component>\n'
                '</project>\n',
            )
            os.utime(target / "vcs.xml", (old_ts, old_ts))
            reformat_mtime = (target / "vcs.xml").stat().st_mtime_ns
            summary2 = apply(ToolContext(project_root=root), root, tool)
            self.assertIn("跳过", summary2)
            self.assertEqual((target / "vcs.xml").stat().st_mtime_ns, reformat_mtime)

            # 3. 真正篡改一个 mapping：仅 vcs.xml 被恢复写入，其余文件仍保持旧 mtime
            write(
                target / "vcs.xml",
                '<?xml version="1.0" encoding="UTF-8"?>\n'
                '<project version="4">\n'
                '  <component name="VcsDirectoryMappings">\n'
                '    <mapping directory="$PROJECT_DIR$/../../.." vcs="Git" />\n'
                '  </component>\n'
                '</project>\n',
            )
            os.utime(target / "vcs.xml", (old_ts, old_ts))
            bad_mtime = (target / "vcs.xml").stat().st_mtime_ns
            summary3 = apply(ToolContext(project_root=root), root, tool)
            self.assertIn("合并 4 项", summary3)
            self.assertNotEqual((target / "vcs.xml").stat().st_mtime_ns, bad_mtime)
            for unchanged in tracked[1:]:
                self.assertEqual(unchanged.stat().st_mtime_ns, mtimes_before[unchanged])


if __name__ == "__main__":
    unittest.main()
