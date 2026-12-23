"""Rider 配置工具：把一份「参考 .idea 配置」同步到工程槽位的 .idea 目录。

Rider（基于 IntelliJ 平台）的 solution-specific 配置固定放在
`<解决方案目录>/.idea/.idea.<SolutionName>/.idea` 下（Directory-based settings 格式）。

配置要求：
- `tool.json` 必须通过 `relativeTargets` 列出相对工程根的 `.idea` 目标目录（数组，不含 `..` 或绝对路径）。
- `referenceIdea` 可指向本机某个工作副本的 `.idea` 外层或内层目录，未配置或不存在时回退 `<toolDir>/reference`。
- 参考配置至少要给出 `vcs.xml`（VCS 规格）或 `indexLayout.xml`（索引规格）之一。
"""
from __future__ import annotations

import argparse
import copy
import json
import shutil
import xml.etree.ElementTree as ET
from pathlib import Path

from .runtime import ToolContext, ToolError


def idea_targets(root: Path, config: dict) -> list[Path]:
    """从 tool.json 的 relativeTargets 读取相对工程根的 .idea 目标目录。

    只接受相对、不含 `..` 的路径，避免把配置写到工程根之外。
    """
    raw = config.get("relativeTargets")
    if not isinstance(raw, list) or not raw:
        raise ToolError("tool.json 缺少非空的 relativeTargets 数组，无法确定 Rider .idea 目标目录", exit_code=64)
    targets: list[Path] = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            rel = Path(item.strip())
            if not rel.is_absolute() and ".." not in rel.parts:
                targets.append(root / rel)
    if not targets:
        raise ToolError("tool.json 的 relativeTargets 不包含任何有效的相对路径（不允许绝对路径或 '..'）", exit_code=64)
    return targets


def read_config(tool_dir: Path) -> dict:
    path = tool_dir / "tool.json"
    if not path.is_file():
        raise ToolError(f"工具目录缺少 {path.name}", exit_code=64)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ToolError(f"读取 {path.name} 失败：{exc}", exit_code=64) from exc
    if not isinstance(data, dict):
        raise ToolError("tool.json 必须是对象", exit_code=64)
    return data


def _elements_equal(a: ET.Element, b: ET.Element) -> bool:
    """结构化比较两个 XML 节点（忽略属性顺序与空白文本差异）。"""
    if a.tag != b.tag or a.attrib != b.attrib:
        return False
    if (a.text or "").strip() != (b.text or "").strip():
        return False
    if len(a) != len(b):
        return False
    return all(_elements_equal(ca, cb) for ca, cb in zip(a, b))


def _element_lists_equal(xs: list[ET.Element], ys: list[ET.Element]) -> bool:
    return len(xs) == len(ys) and all(_elements_equal(a, b) for a, b in zip(xs, ys))


def _normalize_xml_declaration(target: Path) -> None:
    text = target.read_text(encoding="utf-8")
    old_decl = "<?xml version='1.0' encoding='utf-8'?>"
    if text.startswith(old_decl):
        target.write_text('<?xml version="1.0" encoding="UTF-8"?>' + text[len(old_decl):], encoding="utf-8")


def _merge_xml(target: Path, source: Path, component: str, keys: tuple[str, ...]) -> tuple[bool, str]:
    """幂等合并：目标节点已与参考完全一致时不写入文件，避免触发 Rider 无谓重载。"""
    if not source.is_file():
        return False, "跳过（参考文件不存在）"
    try:
        src = ET.parse(source).getroot()
        dst_tree = ET.parse(target) if target.is_file() else ET.ElementTree(ET.Element("project", {"version": "4"}))
        dst = dst_tree.getroot()
    except ET.ParseError as exc:
        return False, f"跳过（XML 解析失败：{exc}）"
    src_comp = src.find(f".//component[@name='{component}']")
    if src_comp is None:
        return False, "跳过（参考文件无该 component）"
    src_elements = [el for el in list(src_comp) if el.tag in keys]
    dst_comp = dst.find(f".//component[@name='{component}']")
    if target.is_file() and dst_comp is not None:
        dst_elements = [el for el in list(dst_comp) if el.tag in keys]
        if _element_lists_equal(dst_elements, src_elements):
            return False, "无变更（跳过）"
    if dst_comp is None:
        dst_comp = ET.SubElement(dst, "component", {"name": component})
    for element in list(dst_comp):
        if element.tag in keys:
            dst_comp.remove(element)
    for element in src_elements:
        dst_comp.append(copy.deepcopy(element))
    target.parent.mkdir(parents=True, exist_ok=True)
    dst_tree.write(target, encoding="utf-8", xml_declaration=True)
    _normalize_xml_declaration(target)
    return True, f"合并 {len(src_elements)} 项"


def merge_xml(target: Path, source: Path, component: str, keys: tuple[str, ...]) -> str:
    """把参考 XML 里指定 component 的指定字段幂等合并进目标 XML 的同名 component。"""
    return _merge_xml(target, source, component, keys)[1]


def _copy_asset(source: Path, target: Path) -> tuple[bool, str]:
    if not source.is_file():
        return False, "跳过（参考文件不存在）"
    if target.is_file():
        try:
            if target.stat().st_size == source.stat().st_size and target.read_bytes() == source.read_bytes():
                return False, "无变更（跳过）"
        except OSError:
            pass
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)
    return True, "已复制"


def copy_asset(source: Path, target: Path) -> str:
    return _copy_asset(source, target)[1]


def _update_background(workspace: Path, bg: Path) -> tuple[bool, str]:
    """幂等更新 workspace.xml 的 PropertiesComponent 里 idea.background.editor 指向新的 bg.svg。"""
    if not workspace.is_file() or not bg.is_file():
        return False, "跳过（workspace.xml 或 bg.svg 不存在）"
    try:
        tree = ET.parse(workspace)
        root = tree.getroot()
        comp = root.find(".//component[@name='PropertiesComponent']")
        if comp is None or not comp.text:
            return False, "跳过（无 PropertiesComponent）"
        data = json.loads(comp.text)
        desired = f"{bg},9,plain,bottom_right"
        if data.get("keyToString", {}).get("idea.background.editor") == desired:
            return False, "无变更（跳过）"
        data.setdefault("keyToString", {})["idea.background.editor"] = desired
        comp.text = json.dumps(data, indent=2, ensure_ascii=False)
        tree.write(workspace, encoding="utf-8", xml_declaration=True)
        _normalize_xml_declaration(workspace)
        return True, "已更新背景字段"
    except (ET.ParseError, ValueError, OSError) as exc:
        return False, f"跳过（更新失败：{exc}）"


def update_background(workspace: Path, bg: Path) -> str:
    return _update_background(workspace, bg)[1]


def reference_idea(reference: Path) -> Path:
    """把参考目录统一到「含规格 xml 的那一层 .idea」。"""
    def has_spec(p: Path) -> bool:
        return (p / "vcs.xml").is_file() or (p / "indexLayout.xml").is_file()
    if has_spec(reference):
        return reference
    for inner in sorted(reference.glob(".idea.*/.idea")):
        if has_spec(inner):
            return inner
    legacy = reference / ".idea"
    if has_spec(legacy):
        return legacy
    return reference


def apply(ctx: ToolContext, root: Path, tool_dir: Path) -> str:
    config = read_config(tool_dir)
    raw = str(config.get("referenceIdea") or "").strip()
    if raw and Path(raw).is_dir():
        reference = Path(raw)
    else:
        reference = tool_dir / "reference"
    if not reference.is_dir():
        raise ToolError("未找到参考 .idea 配置（referenceIdea 或工具目录下的 reference/）", exit_code=20)
    reference = reference_idea(reference)
    if not (reference / "vcs.xml").is_file() and not (reference / "indexLayout.xml").is_file():
        raise ToolError("参考配置缺少 vcs.xml 与 indexLayout.xml（至少要有一个来指定 VCS / 索引规格）", exit_code=20)
    assets = Path(str(config.get("assetsDir") or "."))
    if not assets.is_absolute():
        assets = tool_dir / assets
    notes = []
    changed_count = 0

    def record(label: str, result: tuple[bool, str]) -> None:
        nonlocal changed_count
        changed, note = result
        if changed:
            changed_count += 1
        notes.append(f"{label}: {note}")

    for target_dir in idea_targets(root, config):
        target_dir.mkdir(parents=True, exist_ok=True)
        record(target_dir.name, _merge_xml(target_dir / "vcs.xml", reference / "vcs.xml",
            "VcsDirectoryMappings", ("mapping",)))
        record(target_dir.name, _merge_xml(target_dir / "misc.xml", reference / "misc.xml",
            "SvnBranchConfigurationManager", ("option",)))
        record(target_dir.name, _merge_xml(target_dir / "indexLayout.xml", reference / "indexLayout.xml",
            "UserContentModel", ("attachedFolders", "explicitIncludes", "explicitExcludes")))
        record(target_dir.name, _merge_xml(target_dir / "encodings.xml", reference / "encodings.xml",
            "Encoding", ("file",)))
        for name in ("icon.svg", "bg.svg"):
            if (assets / name).is_file():
                record(f"{target_dir.name}/{name}", _copy_asset(assets / name, target_dir / name))
        bg = target_dir / "bg.svg"
        if bg.is_file():
            record(target_dir.name, _update_background(target_dir / "workspace.xml", bg))
    if changed_count == 0:
        return "Rider 配置无偏差，已跳过同步"
    return "；".join(notes)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="同步参考 Rider .idea 配置到工程槽位")
    parser.add_argument("--project-root", required=True, help="工作副本根目录")
    parser.add_argument("--tool-dir", required=True, help="工具目录（含 tool.json）")
    args = parser.parse_args(argv)
    root = Path(args.project_root).resolve()
    tool_dir = Path(args.tool_dir).resolve()
    if not root.is_dir():
        print(f"工程根不存在：{root}")
        return 20
    try:
        summary = apply(ToolContext(project_root=root), root, tool_dir)
        print(summary)
        return 0
    except ToolError as exc:
        print(str(exc))
        return int(exc.exit_code)


if __name__ == "__main__":
    raise SystemExit(main())
