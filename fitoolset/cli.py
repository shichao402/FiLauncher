from __future__ import annotations

import _thread
import argparse
import json
import os
import signal
import sys
import threading
from pathlib import Path
from typing import IO, Callable

from .runtime import ToolContext, ToolError, terminate_active, write_result_json
from .tools import TOOL_SPECS, TOOLS


def boolean(value: str) -> bool:
    text = value.lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("false", "0", "no", "off"):
        return False
    raise argparse.ArgumentTypeError("应为 true 或 false")


class ProtocolParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(64, f"参数错误: {message}\n")


def build_parser() -> argparse.ArgumentParser:
    parser = ProtocolParser(
        prog="toolset.py",
        description="FiLauncher 通用工具入口（FiLauncher 后端，也可直接命令行调用）",
        epilog="另提供独立子命令：toolset.py launcher-ctl <subcmd> ...（FiLauncher 本机/远端 HTTP 客户端，无需 --project-root）",
    )
    parser.add_argument("tool", choices=sorted(TOOLS.keys()), help="工具名")
    parser.add_argument("--project-root", default="", help="目标工程/目录（部分工具可省略，按工具要求校验）")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--result-json", default="", help="结构化结果输出路径")
    parser.add_argument("--request-file", default="", help="本机结构化请求文件")
    # 通用动作与版本控制参数（svn-tool / git-tool）
    parser.add_argument("--action", default="", help="子动作（svn-tool: unlock/cleanup/update/switch/checkout/status/revert/add；git-tool: sync/pull/fetch/checkout/status/clean）")
    parser.add_argument("--url", default="", help="远端仓库 URL（svn switch/checkout 或 git clone）")
    parser.add_argument("--branch", default="", help="分支名（git-tool / provider-svn-branches）")
    parser.add_argument("--fallback-branch", default="", help="git-tool 分支不存在时的回退分支名")
    parser.add_argument("--clean-reset", nargs="?", const=True, default=False, type=boolean, help="git-tool sync/checkout 时强制重置脏改动并对齐远端")
    parser.add_argument("--revision", default="", help="SVN 版本号（正整数，留空按 HEAD）")
    parser.add_argument("--paths", default="", help="逗号或分号分隔的相对路径清单（供 svn-tool revert/add 使用）")
    parser.add_argument("--rule", default="", help="规则类别名（供 svn-tool revert 使用，需配合 --rules-file）")
    parser.add_argument("--rules-file", default="", help="TOML 规则文件路径（供 svn-tool revert --rule 使用）")
    parser.add_argument("--pool-root", default="", help="工程池根目录（供 provider-svn-branches 读取池分支配置与缓存）")
    parser.add_argument("--sub-dir", default="", help="相对工程根的子目录（供 provider-git-branches 指定子仓目录）")
    parser.add_argument("--search-dir", default="", help="相对工程根的搜索目录（供 provider-cmake-presets 指定目录）")
    parser.add_argument("--rebase", nargs="?", const=True, default=False, type=boolean, help="git pull 时使用 --rebase")
    parser.add_argument("--recurse-submodules", nargs="?", const=True, default=False, type=boolean, help="git 操作包含子模块")
    # 通用 CMake 构建参数（cmake-build）
    parser.add_argument("--build-dir", default="", help="CMake 构建目录（相对 project-root 或绝对路径）")
    parser.add_argument("--config", default="Debug", help="CMake 构建配置（默认 Debug）")
    parser.add_argument("--target", default="", help="CMake 构建目标（支持逗号或空格分隔多目标顺序构建）")
    # 内部卡片引擎工具参数（card-update / card-switch-branch）
    parser.add_argument("--project-id", default="", help="目标卡片 UUID（{projectId}）")
    parser.add_argument("--type", default="", help="工作副本类型提示（透传给 card-switch-branch）")
    parser.add_argument("--name", default="", help="card-update：新卡片名称")
    parser.add_argument("--custom-name", default=None, type=boolean, help="card-update：显式标记是否手工改名（true/false）")
    parser.add_argument("--note", default=None, help="card-update：用户备注内容（传空字符串清空）")
    parser.add_argument("--meta-key", default="", help="card-update：工具状态徽章键名")
    parser.add_argument("--meta-label", default="", help="card-update：工具状态徽章显示标签")
    parser.add_argument("--meta-value", default="", help="card-update：工具状态徽章值")
    parser.add_argument("--meta-tone", default="", choices=["", "info", "ok", "warn", "error"], help="card-update：徽章语气")
    parser.add_argument("--clear-meta", action="store_true", help="card-update：清除指定 --meta-key 对应的徽章")
    parser.add_argument("--rename", default="auto", choices=["auto", "always", "never"], help="card-switch-branch：分支切换后的改名策略")
    # 工程池缩容与子盘维护参数（pool-shrink）
    parser.add_argument("--pool", default="", help="pool-shrink：目标工程池 ID（留空处理全部工程池）")
    parser.add_argument("--default-keep", default="", help="pool-shrink：覆盖默认保留数量（0..99）")
    parser.add_argument("--reset-idle", nargs="?", const=True, default=False, type=boolean, help="pool-shrink：Reset 保留的空闲 VHDX 子盘")
    parser.add_argument("--reset-over-gb", default="", help="pool-shrink：仅 Reset 超过指定 GiB 的保留空闲 VHDX 子盘")
    parser.add_argument("--preview", nargs="?", const=True, default=False, type=boolean, help="pool-shrink：仅预览缩容/重置计划")
    return parser


def run_cli(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv and raw_argv[0] == "launcher-ctl":
        from .launcher_ctl import main as run_launcher_ctl

        return run_launcher_ctl(raw_argv[1:])
    if raw_argv and raw_argv[0] == "vhdx":
        from .vhdx import main as run_vhdx

        return run_vhdx(raw_argv[1:])
    if raw_argv and raw_argv[0] == "rider-config":
        print(
            "内置工具 rider-config 已移除，请改用外部工具源中的自包含配置工具"
            "（在「设置 → 工具管理 → 工具源与导入」同步并覆盖更新）。",
            file=sys.stderr,
        )
        return 64
    parser = build_parser()
    args = parser.parse_args(raw_argv)
    spec = TOOL_SPECS.get(args.tool)
    root_policy = spec.root if spec is not None else "required"
    raw_root = str(args.project_root or "").strip()
    if raw_root:
        root = Path(raw_root).resolve()
        if not root.exists() and root_policy not in ("allow_missing", "optional"):
            print(f"工程根不存在: {root}", file=sys.stderr)
            return 64
    else:
        if root_policy != "optional":
            print(f"工具 {args.tool} 需要指定 --project-root", file=sys.stderr)
            return 64
        root = Path.cwd().resolve()

    side_result = os.environ.get("FILAUNCHER_STEP_RESULT_JSON", "").strip()
    result_path = Path(args.result_json) if args.result_json else (Path(side_result) if side_result else None)
    ctx = ToolContext(project_root=root, dry_run=args.dry_run, result_json=result_path)
    tool_args = {
        "requestFile": args.request_file,
        "action": args.action,
        "url": args.url,
        "branch": args.branch,
        "fallbackBranch": args.fallback_branch,
        "cleanReset": args.clean_reset,
        "revision": args.revision,
        "paths": args.paths,
        "rule": args.rule,
        "rulesFile": args.rules_file,
        "poolRoot": args.pool_root,
        "subDir": args.sub_dir,
        "searchDir": args.search_dir,
        "rebase": args.rebase,
        "recurseSubmodules": args.recurse_submodules,
        "buildDir": args.build_dir,
        "config": args.config,
        "target": args.target,
        "type": args.type,
        "projectId": args.project_id,
        "name": args.name,
        "customName": args.custom_name,
        "note": args.note,
        "metaKey": args.meta_key,
        "metaLabel": args.meta_label,
        "metaValue": args.meta_value,
        "metaTone": args.meta_tone,
        "clearMeta": args.clear_meta,
        "rename": args.rename,
        "pool": args.pool,
        "defaultKeep": args.default_keep,
        "resetIdle": args.reset_idle,
        "resetOverGb": args.reset_over_gb,
        "preview": args.preview,
    }

    restore_signals = install_signal_handlers()
    if not dry_run_or_tty(args.dry_run):
        watch_cancel_line(sys.stdin)
    try:
        summary = TOOLS[args.tool](ctx, tool_args)
        if result_path:
            write_result_json(result_path, ok=True, summary=summary, exit_code=0, extra=ctx.result_extra)
        if not (spec is not None and spec.raw_stdout):
            ctx.log(f"[OK] {summary}")
        return 0
    except ToolError as exc:
        detail = str(exc)
        if exc.tail:
            detail = detail + "\n--- tail ---\n" + "\n".join(exc.tail)
        print(detail, file=sys.stderr)
        if result_path:
            extra = dict(ctx.result_extra) if ctx.result_extra else {}
            if "error" not in extra:
                extra["error"] = exc.to_error_dict()
            write_result_json(
                result_path,
                ok=False,
                summary=str(exc),
                detail=detail,
                exit_code=exc.exit_code,
                extra=extra or None,
            )
        return int(exc.exit_code)
    except KeyboardInterrupt:
        print("已取消", file=sys.stderr)
        if result_path:
            write_result_json(result_path, ok=False, summary="已取消", exit_code=130)
        return 130
    except Exception as exc:  # noqa: BLE001
        print(f"未预期错误: {exc}", file=sys.stderr)
        if result_path:
            write_result_json(
                result_path,
                ok=False,
                summary=str(exc),
                exit_code=99,
            )
        return 99
    finally:
        restore_signals()


def _raise_interrupt(_signum: int, _frame: object) -> None:
    raise KeyboardInterrupt


def dry_run_or_tty(dry_run: bool) -> bool:
    """dry-run 或交互终端下不读 stdin（手动调试时 stdin 是键盘）。"""
    if dry_run:
        return True
    try:
        return sys.stdin is None or sys.stdin.isatty()
    except (ValueError, OSError):
        return True


def is_cancel_line(line: str) -> bool:
    """是否为取消指令行 `{"type":"cancel"}`（FiLauncher 取消任务时写入 stdin）。"""
    text = line.strip()
    if not text.startswith("{"):
        return False
    try:
        value = json.loads(text)
    except ValueError:
        return False
    return isinstance(value, dict) and value.get("type") == "cancel"


def _on_cancel() -> None:
    _thread.interrupt_main()
    terminate_active()


def watch_cancel_line(stream: IO[str] | None, on_cancel: Callable[[], None] = _on_cancel) -> threading.Thread | None:
    """后台线程逐行读 stream，读到取消指令就调用 on_cancel；守护线程，不拖住退出。"""
    if stream is None:
        return None

    def loop() -> None:
        try:
            for line in stream:
                if is_cancel_line(line):
                    on_cancel()
                    return
        except (ValueError, OSError):
            return

    thread = threading.Thread(target=loop, name="fi-cancel-stdin", daemon=True)
    thread.start()
    return thread


def install_signal_handlers() -> Callable[[], None]:
    """把 SIGTERM（Windows 另含 SIGBREAK）转成 KeyboardInterrupt，返回恢复函数。"""
    previous: list[tuple[int, object]] = []
    for name in ("SIGTERM", "SIGBREAK", "SIGINT"):
        signum = getattr(signal, name, None)
        if signum is None:
            continue
        try:
            previous.append((signum, signal.signal(signum, _raise_interrupt)))
        except (ValueError, OSError):
            continue

    def restore() -> None:
        for signum, handler in previous:
            try:
                signal.signal(signum, handler)  # type: ignore[arg-type]
            except (ValueError, OSError):
                pass

    return restore
