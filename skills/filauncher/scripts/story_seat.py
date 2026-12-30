"""Thin compatibility wrapper for FiLauncher's native generic seat/claim API (stdlib only).

Prefer using `launcher-ctl seat <list|claim|update|release|config>` directly.
This script keeps legacy `story_seat.py` invocations working while removing
all `storyN` naming and `meta.story` hardcoding.

Usage:
    python story_seat.py status [--link <name>] [--tag <tag>...] [--pool <id>] [--svn] [--check-dirty]
    python story_seat.py claim --link <name> (--summary "..." | --story "...") [--detail "..."] [--note "..."] [--ref "..."] [--owner "..."] [--tone warn|info|ok|error] [--force]
    python story_seat.py update --link <name> [--summary "..."] [--story "..."] [--detail "..."] [--note "..."] [--ref "..."] [--owner "..."] [--tone warn|info|ok|error]
    python story_seat.py release --link <name> [--force]
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

EXIT_OK = 0
EXIT_INVALID = 2
EXIT_NOT_RUNNING = 10
EXIT_NOT_FOUND = 20
EXIT_OCCUPIED = 21
EXIT_DIRTY = 23
EXIT_ERROR = 40

IDLE_VALUE = "空闲"

ERROR_CODE_TO_EXIT: dict[str, int] = {
    "INVALID_PARAMS": EXIT_INVALID,
    "LAUNCHER_NOT_RUNNING": EXIT_NOT_RUNNING,
    "NO_MATCHING_WORKSPACE": EXIT_NOT_FOUND,
    "PROJECT_NOT_FOUND": EXIT_NOT_FOUND,
    "SEAT_OCCUPIED": EXIT_OCCUPIED,
    "WORKSPACE_BUSY": EXIT_OCCUPIED,
    "WORKSPACE_DIRTY": EXIT_DIRTY,
    "NOT_CLAIMED": EXIT_ERROR,
}


class SeatError(Exception):
    def __init__(self, message: str, code: str = "REQUEST_REJECTED", exit_code: int = EXIT_ERROR) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.exit_code = exit_code


def _resolve_data_dir() -> Path:
    override = os.environ.get("FILAUNCHER_DATA_DIR", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "FiLauncher"
    xdg = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg:
        return Path(xdg) / "filauncher"
    return Path.home() / ".local" / "share" / "filauncher"


def _load_client() -> tuple[str, int, str, urllib.request.OpenerDirector]:
    disc_path = _resolve_data_dir() / "discovery.json"
    if not disc_path.is_file():
        raise SeatError(f"FiLauncher 未运行或未找到 {disc_path}", "LAUNCHER_NOT_RUNNING", EXIT_NOT_RUNNING)
    try:
        info = json.loads(disc_path.read_text(encoding="utf-8-sig"))
        port = int(info["port"])
        token = str(info["token"]).strip()
    except Exception as exc:
        raise SeatError(f"无法读取 discovery.json: {exc}", "LAUNCHER_NOT_RUNNING", EXIT_NOT_RUNNING) from exc
    if not port or not token:
        raise SeatError("discovery.json 缺少有效的 port 或 token", "LAUNCHER_NOT_RUNNING", EXIT_NOT_RUNNING)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return f"http://127.0.0.1:{port}", port, token, opener


def _api(method: str, route: str, body: dict[str, Any] | None = None, timeout: float = 60.0) -> Any:
    base, port, token, opener = _load_client()
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Host": f"127.0.0.1:{port}",
        "Accept": "application/json",
    }
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(base + route, data=data, method=method, headers=headers)
    try:
        with opener.open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            obj = json.loads(raw)
            msg = str(obj.get("error") or raw)
            code = str(obj.get("errorCode") or "REQUEST_REJECTED").upper()
        except Exception:
            msg, code = raw, "REQUEST_REJECTED"
        raise SeatError(msg, code, ERROR_CODE_TO_EXIT.get(code, EXIT_ERROR)) from exc
    except urllib.error.URLError as exc:
        raise SeatError(f"无法连接 FiLauncher ({base}): {exc}", "LAUNCHER_NOT_RUNNING", EXIT_NOT_RUNNING) from exc


def _parse_svn_changelist_header(trimmed: str) -> str | None:
    """Match `svn status -q` changelist header across locales (e.g. Changelist / 修改列表 / 变更列表)."""
    if not trimmed.startswith("--- "):
        return None
    rest = trimmed[4:]
    if not (rest.endswith(":") or rest.endswith("：")):
        return None
    without_colon = rest[:-1]
    if not without_colon.endswith("'"):
        return None
    without_closing_quote = without_colon[:-1]
    open_quote = without_closing_quote.find("'")
    if open_quote < 0:
        return None
    label = without_closing_quote[:open_quote].strip()
    if not label:
        return None
    return without_closing_quote[open_quote + 1 :].strip()


def _parse_svn_dirty_lines(stdout: str) -> list[str]:
    lines: list[str] = []
    in_ignored = False
    for raw in stdout.splitlines():
        trimmed = raw.strip()
        if not trimmed:
            continue
        header_name = _parse_svn_changelist_header(trimmed)
        if header_name is not None:
            in_ignored = header_name.lower() in ("ignore", "ignore-on-commit")
            continue
        if in_ignored:
            continue
        lines.append(trimmed)
    return lines


def _check_workspace_dirty(physical_path: str, timeout: float = 30.0) -> tuple[bool | None, list[str]]:
    if not physical_path or not Path(physical_path).is_dir():
        return None, []
    root = Path(physical_path)
    if (root / ".svn").is_dir():
        try:
            proc = subprocess.run(
                ["svn", "status", "-q", physical_path],
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
                errors="replace",
                env={**os.environ, "LC_ALL": "C", "LANG": "C", "LANGUAGE": "en"},
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None, []
        if proc.returncode != 0:
            return None, []
        lines = _parse_svn_dirty_lines(proc.stdout)
        return bool(lines), lines[:20]
    if (root / ".git").exists():
        try:
            proc = subprocess.run(
                ["git", "-C", physical_path, "status", "--porcelain"],
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
                errors="replace",
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None, []
        if proc.returncode != 0:
            return None, []
        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        return bool(lines), lines[:20]
    return None, []


def _seat_view(card: dict[str, Any], check_dirty: bool = False) -> dict[str, Any]:
    insp = card.get("inspection") if isinstance(card.get("inspection"), dict) else {}
    holds_obj = insp.get("holds") if isinstance(insp.get("holds"), dict) else {}
    hold_ids = list(holds_obj.keys())
    card_id = str(card.get("id") or "")
    phys = str(insp.get("physicalPath") or card.get("root") or "")
    raw_claim = card.get("claim")
    claim = raw_claim if isinstance(raw_claim, dict) and str(raw_claim.get("summary") or "").strip() else None
    claimed = claim is not None

    dirty = insp.get("dirty")
    dirty_sample: list[str] = []
    if check_dirty:
        vcs_dirty, dirty_sample = _check_workspace_dirty(phys)
        if vcs_dirty is not None:
            dirty = vcs_dirty

    return {
        "projectId": card_id,
        "linkName": str(card.get("linkName") or insp.get("linkName") or ""),
        "name": str(card.get("name") or ""),
        "poolId": str(card.get("poolId") or ""),
        "branch": str(card.get("branch") or insp.get("branch") or ""),
        "slotId": str(insp.get("slotId") or ""),
        "state": str(insp.get("state") or ""),
        "physicalPath": phys,
        "workPath": str(insp.get("path") or card.get("root") or ""),
        "pinnedSlot": bool(card.get("pinnedSlot")),
        "hasPinLock": f"filauncher-pin:{card_id}" in hold_ids,
        "claimable": bool(card.get("claimable")),
        "claimed": claimed,
        "claim": claim,
        "holds": hold_ids,
        "story": str(claim.get("summary") or "") if claim else IDLE_VALUE,
        "storyTone": str(claim.get("tone") or "ok") if claim else "ok",
        "isIdle": not claimed,
        "note": str(card.get("note") or ""),
        "tags": list(card.get("tags") or []) if isinstance(card.get("tags"), list) else [],
        "dirty": dirty,
        "dirtySample": dirty_sample,
        "agentHolds": [h for h in hold_ids if h.startswith("filauncher-agent:")],
    }


def _find_card(projects: list[dict[str, Any]], link: str) -> dict[str, Any]:
    needle = link.strip().lower()
    for p in projects:
        if str(p.get("linkName") or "").strip().lower() == needle:
            return p
    for p in projects:
        if str(p.get("id") or "").strip().lower() == needle or str(p.get("name") or "").strip().lower() == needle:
            return p
    raise SeatError(f"未找到席位/卡片：{link}", "NO_MATCHING_WORKSPACE", EXIT_NOT_FOUND)


def _matches_tags_and_pool(card: dict[str, Any], tags: list[str], pool: str) -> bool:
    if pool and str(card.get("poolId") or "").strip().lower() != pool.strip().lower():
        return False
    if tags:
        card_tags = {
            str(t).strip().lower()
            for field in ("tags", "poolTags")
            for t in (card.get(field) or [])
            if str(t).strip()
        }
        for req in tags:
            if req.strip().lower() not in card_tags:
                return False
    return True


def _emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def cmd_status(args: argparse.Namespace) -> int:
    projects = _api("GET", "/api/projects")
    check_dirty = bool(args.svn or args.check_dirty)
    if args.link:
        cards = [_find_card(projects, args.link)]
    else:
        cards = [
            p for p in projects
            if (args.all or bool(p.get("claimable")) or (isinstance(p.get("claim"), dict) and str(p["claim"].get("summary") or "").strip()))
            and _matches_tags_and_pool(p, args.tags or [], args.pool or "")
        ]
        cards.sort(key=lambda p: str(p.get("linkName") or p.get("name") or "").lower())
    seats = [_seat_view(c, check_dirty=check_dirty) for c in cards]
    _emit({"ok": True, "count": len(seats), "seats": seats})
    return EXIT_OK


def cmd_claim(args: argparse.Namespace) -> int:
    summary = (args.summary if args.summary is not None else (args.story or "")).strip()
    if not summary:
        raise SeatError("必须提供 --summary（或兼容参数 --story）", "INVALID_PARAMS", EXIT_INVALID)
    detail = args.detail if args.detail is not None else args.note

    projects = _api("GET", "/api/projects")
    card = _find_card(projects, args.link)
    card_id = str(card["id"])

    payload: dict[str, Any] = {"summary": summary}
    if detail is not None and detail.strip():
        payload["detail"] = detail.strip()
    if args.ref is not None and args.ref.strip():
        payload["ref"] = args.ref.strip()
    if args.owner is not None and args.owner.strip():
        payload["owner"] = args.owner.strip()
    if args.tone:
        payload["tone"] = args.tone
    if args.force:
        payload["force"] = True
    if args.no_dirty_check:
        payload["checkDirty"] = False

    res = _api("POST", f"/api/projects/{urllib.parse.quote(card_id, safe='')}/claim", payload)
    _emit({"ok": True, "action": "claim", "seat": _seat_view(res.get("project") or card, check_dirty=False)})
    return EXIT_OK


def cmd_update(args: argparse.Namespace) -> int:
    summary = args.summary if args.summary is not None else args.story
    detail = args.detail if args.detail is not None else args.note
    payload: dict[str, Any] = {}
    if summary is not None:
        payload["summary"] = summary.strip()
    if detail is not None:
        payload["detail"] = detail.strip()
    if args.ref is not None:
        payload["ref"] = args.ref.strip()
    if args.owner is not None:
        payload["owner"] = args.owner.strip()
    if args.tone:
        payload["tone"] = args.tone
    if not payload:
        raise SeatError("至少提供 --summary/--story、--detail/--note、--ref、--owner 或 --tone 之一", "INVALID_PARAMS", EXIT_INVALID)

    projects = _api("GET", "/api/projects")
    card = _find_card(projects, args.link)
    card_id = str(card["id"])
    res = _api("PATCH", f"/api/projects/{urllib.parse.quote(card_id, safe='')}/claim", payload)
    _emit({"ok": True, "action": "update", "seat": _seat_view(res.get("project") or card, check_dirty=False)})
    return EXIT_OK


def cmd_release(args: argparse.Namespace) -> int:
    projects = _api("GET", "/api/projects")
    card = _find_card(projects, args.link)
    card_id = str(card["id"])
    payload: dict[str, Any] = {}
    if args.force:
        payload["force"] = True
    if args.no_dirty_check:
        payload["checkDirty"] = False
    res = _api("POST", f"/api/projects/{urllib.parse.quote(card_id, safe='')}/unclaim", payload)
    _emit({"ok": True, "action": "release", "seat": _seat_view(res.get("project") or card, check_dirty=False)})
    return EXIT_OK


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="FiLauncher 通用席位状态管理（兼容包装，推荐使用 launcher-ctl seat）")
    sub = p.add_subparsers(dest="cmd", required=True)

    ps = sub.add_parser("status", help="查询可认领或已占位的席位状态")
    ps.add_argument("--link", default="", help="指定入口名；留空列出全部 claimable/已占位席位")
    ps.add_argument("--tag", dest="tags", action="append", default=[], help="按标签筛选（可重复）")
    ps.add_argument("--pool", default="", help="按工程池 ID 筛选")
    ps.add_argument("--all", action="store_true", help="包含非 claimable 且未占位的全部卡片")
    ps.add_argument("--svn", action="store_true", help="实时检查 VCS 是否有未提交改动（同 --check-dirty）")
    ps.add_argument("--check-dirty", action="store_true", help="实时检查 SVN/Git 是否有未提交改动")
    ps.set_defaults(handler=cmd_status)

    pc = sub.add_parser("claim", help="认领空闲席位（防误占、防脏覆盖）")
    pc.add_argument("--link", required=True, help="入口名")
    pc.add_argument("--summary", default=None, help="占位简述")
    pc.add_argument("--story", default=None, help="兼容别名：同 --summary")
    pc.add_argument("--detail", default=None, help="补充说明")
    pc.add_argument("--note", default=None, help="兼容别名：同 --detail")
    pc.add_argument("--ref", default=None, help="外部引用或链接")
    pc.add_argument("--owner", default=None, help="占有人标识")
    pc.add_argument("--tone", choices=("info", "ok", "warn", "error"), default="", help="徽章语气")
    pc.add_argument("--force", action="store_true", help="仅在用户明确确认接管时使用")
    pc.add_argument("--no-dirty-check", action="store_true", help="跳过 VCS 脏检查")
    pc.set_defaults(handler=cmd_claim)

    pu = sub.add_parser("update", help="更新席位的占位描述")
    pu.add_argument("--link", required=True, help="入口名")
    pu.add_argument("--summary", default=None, help="新的占位简述")
    pu.add_argument("--story", default=None, help="兼容别名：同 --summary")
    pu.add_argument("--detail", default=None, help="新的补充说明")
    pu.add_argument("--note", default=None, help="兼容别名：同 --detail")
    pu.add_argument("--ref", default=None, help="新的外部引用")
    pu.add_argument("--owner", default=None, help="新的占有人标识")
    pu.add_argument("--tone", choices=("info", "ok", "warn", "error"), default="", help="徽章语气")
    pu.set_defaults(handler=cmd_update)

    pr = sub.add_parser("release", help="释放席位占位（保留槽位与持久锁）")
    pr.add_argument("--link", required=True, help="入口名")
    pr.add_argument("--force", action="store_true", help="仅在用户明确确认允许带脏释放时使用")
    pr.add_argument("--no-dirty-check", action="store_true", help="跳过 VCS 脏检查")
    pr.set_defaults(handler=cmd_release)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return int(args.handler(args))
    except SeatError as exc:
        _emit({"ok": False, "error": exc.message, "errorCode": exc.code})
        return exc.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
