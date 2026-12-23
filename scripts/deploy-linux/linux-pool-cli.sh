#!/usr/bin/env bash
# Zero-daemon Linux CLI wrapper for FiLauncher working-copy pool (Tier 1).
# Wraps pool-engine/dist/pack.mjs and pool-engine/dist/svn-workcopy.mjs directly.
set -euo pipefail

usage() {
  cat <<'EOF'
用法: linux-pool-cli.sh [--pool <池根目录>] <命令> [参数...]

零守护进程 Linux 工作副本池命令行入口（直接调用 pool-engine/dist/{pack,svn-workcopy}.mjs）。

全局选项:
  --pool <dir>          池根目录（含 pool.toml），默认取 $FILAUNCHER_POOL_ROOT 或当前目录
  -h, --help            显示本帮助

命令:
  status [--brief] [--reconcile]
      查看池槽位与存储状态

  prepare --branch <name> [选项]
      占槽登记 -> 准备工作副本 (checkout/switch/update/sparse) -> 完成收养
      失败时自动执行 abandon 回滚 op 占位
      选项:
        --url <url>              显式指定目标 SVN URL（默认由 pool.toml 的 svnRoot + branch 拼装）
        --revision <rev>         可选 SVN 版本号
        --link-name <name>       可选稳定入口名 (work/<name>)
        --ttl <dur>              租约时长（如 1d、12h、forever）
        --tag <text>             租约标签
        --copy <id>              任务副本 ID
        --pin                    固定独占保护
        --pin-hold-id <id>       固定独占 holdId
        --inplace-slot <id>      原地切换指定槽位
        --svn-root <url>         显式覆盖 pool.toml 中的 svnRoot
        --sparse-file <json>     可选稀疏规则 JSON 文件（{ root, paths }）
        --preserve <dirs>        可选原地保留目录（逗号分隔）
        --backup-policy-file <f> 可选备份策略 JSON 文件
        --update-on-hit          命中已有槽位时也执行 svn-workcopy prepare 刷新
        --dry-run                仅预览，不执行实际操作

  switch --branch <name> [选项]
      prepare 的别名，语义完全一致

  hold --branch <name> --hold-id <id> --expected-path <abs-path> [选项]
      给指定工作副本加保护
      选项: --owner-pid <pid> --ttl <dur> --mode <exclusive|attach> --label <text> --copy <id>

  unhold --branch <name> --hold-id <id> [选项]
      解除保护
      选项: --confirm-closed --release-lease --clear-link --copy <id>

  release --branch <name> [--copy <id>]
      释放分支租约（不动工作副本文件）

  gc [--dry-run]
      恢复中断、校正池外改动、缩容并清理过期存档

环境变量:
  FILAUNCHER_POOL_ROOT         默认池根目录
  FILAUNCHER_POOL_ENGINE_DIR   显式指定 pool-engine 目录（需包含 dist/pack.mjs 与 dist/svn-workcopy.mjs）
EOF
}

die() {
  printf '[linux-pool-cli] 错误: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "未找到依赖命令: $1"
}

find_engine_dir() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local candidates=()
  if [[ -n "${FILAUNCHER_POOL_ENGINE_DIR:-}" ]]; then
    candidates+=("$FILAUNCHER_POOL_ENGINE_DIR")
  fi
  candidates+=(
    "$script_dir/../../pool-engine"
    "$script_dir/../toolset-runtime/pool-engine"
    "/opt/filauncher/toolset-runtime/pool-engine"
  )
  local d
  for d in "${candidates[@]}"; do
    if [[ -f "$d/dist/pack.mjs" && -f "$d/dist/svn-workcopy.mjs" ]]; then
      (cd "$d" && pwd)
      return 0
    fi
  done
  die "找不到 pool-engine/dist/{pack.mjs,svn-workcopy.mjs}，请先运行 npm --prefix pool-engine run build 或设置 FILAUNCHER_POOL_ENGINE_DIR"
}

read_svn_root_from_toml() {
  local toml="$1/pool.toml"
  [[ -f "$toml" ]] || return 0
  node -e '
    const fs = require("node:fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const m = text.match(/^\s*svnRoot\s*=\s*"([^"]+)"/m) || text.match(/^\s*svnRoot\s*=\s*'\''([^'\'']+)'\''/m);
    if (m) process.stdout.write(m[1]);
  ' "$toml"
}

TMP_FILES=()
cleanup_tmp() {
  local f
  for f in "${TMP_FILES[@]:-}"; do
    [[ -n "$f" && -e "$f" ]] && rm -f "$f"
  done
}
trap cleanup_tmp EXIT

make_tmp_json() {
  local f
  f="$(mktemp "${TMPDIR:-/tmp}/fi-pool-result.XXXXXX.json")"
  TMP_FILES+=("$f")
  printf '%s\n' "$f"
}

POOL_ROOT="${FILAUNCHER_POOL_ROOT:-$PWD}"
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pool)
      [[ $# -ge 2 ]] || die "--pool 需要目录参数"
      POOL_ROOT="$2"
      shift 2
      ;;
    --pool=*)
      POOL_ROOT="${1#*=}"
      shift
      ;;
    -h|--help)
      if [[ ${#POSITIONAL[@]} -eq 0 ]]; then
        usage
        exit 0
      fi
      POSITIONAL+=("$1")
      shift
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [[ ${#POSITIONAL[@]} -eq 0 ]]; then
  usage
  exit 64
fi

CMD="${POSITIONAL[0]}"
ARGS=("${POSITIONAL[@]:1}")

if [[ "$CMD" == "help" ]]; then
  usage
  exit 0
fi

require_cmd node
ENGINE_DIR="$(find_engine_dir)"
PACK_MJS="$ENGINE_DIR/dist/pack.mjs"
WORKCOPY_MJS="$ENGINE_DIR/dist/svn-workcopy.mjs"

[[ -d "$POOL_ROOT" ]] || die "池根目录不存在: $POOL_ROOT"
POOL_ROOT="$(cd "$POOL_ROOT" && pwd)"
[[ -f "$POOL_ROOT/pool.toml" ]] || die "池根目录缺少 pool.toml: $POOL_ROOT"

run_prepare_or_switch() {
  local branch="" url="" revision="" link_name="" ttl="" tag="" copy=""
  local pin="false" pin_hold_id="" inplace_slot="" svn_root=""
  local sparse_file="" preserve="" backup_policy_file=""
  local update_on_hit="false" dry_run="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --branch) [[ $# -ge 2 ]] || die "--branch 需要值"; branch="$2"; shift 2 ;;
      --branch=*) branch="${1#*=}"; shift ;;
      --url) [[ $# -ge 2 ]] || die "--url 需要值"; url="$2"; shift 2 ;;
      --url=*) url="${1#*=}"; shift ;;
      --revision) [[ $# -ge 2 ]] || die "--revision 需要值"; revision="$2"; shift 2 ;;
      --revision=*) revision="${1#*=}"; shift ;;
      --link-name) [[ $# -ge 2 ]] || die "--link-name 需要值"; link_name="$2"; shift 2 ;;
      --link-name=*) link_name="${1#*=}"; shift ;;
      --ttl) [[ $# -ge 2 ]] || die "--ttl 需要值"; ttl="$2"; shift 2 ;;
      --ttl=*) ttl="${1#*=}"; shift ;;
      --tag) [[ $# -ge 2 ]] || die "--tag 需要值"; tag="$2"; shift 2 ;;
      --tag=*) tag="${1#*=}"; shift ;;
      --copy) [[ $# -ge 2 ]] || die "--copy 需要值"; copy="$2"; shift 2 ;;
      --copy=*) copy="${1#*=}"; shift ;;
      --pin) pin="true"; shift ;;
      --pin=*) pin="${1#*=}"; shift ;;
      --pin-hold-id) [[ $# -ge 2 ]] || die "--pin-hold-id 需要值"; pin_hold_id="$2"; shift 2 ;;
      --pin-hold-id=*) pin_hold_id="${1#*=}"; shift ;;
      --inplace-slot) [[ $# -ge 2 ]] || die "--inplace-slot 需要值"; inplace_slot="$2"; shift 2 ;;
      --inplace-slot=*) inplace_slot="${1#*=}"; shift ;;
      --svn-root) [[ $# -ge 2 ]] || die "--svn-root 需要值"; svn_root="$2"; shift 2 ;;
      --svn-root=*) svn_root="${1#*=}"; shift ;;
      --sparse-file) [[ $# -ge 2 ]] || die "--sparse-file 需要值"; sparse_file="$2"; shift 2 ;;
      --sparse-file=*) sparse_file="${1#*=}"; shift ;;
      --preserve) [[ $# -ge 2 ]] || die "--preserve 需要值"; preserve="$2"; shift 2 ;;
      --preserve=*) preserve="${1#*=}"; shift ;;
      --backup-policy-file) [[ $# -ge 2 ]] || die "--backup-policy-file 需要值"; backup_policy_file="$2"; shift 2 ;;
      --backup-policy-file=*) backup_policy_file="${1#*=}"; shift ;;
      --update-on-hit) update_on_hit="true"; shift ;;
      --dry-run) dry_run="true"; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "未知参数: $1" ;;
    esac
  done

  [[ -n "$branch" ]] || die "$CMD 需要 --branch <分支名>"
  if [[ "$dry_run" != "true" ]]; then
    require_cmd svn
  fi
  if [[ -z "$svn_root" ]]; then
    svn_root="$(read_svn_root_from_toml "$POOL_ROOT")"
  fi

  local claim_args=(claim --project-root "$POOL_ROOT" --branch "$branch" --owner-pid "$$")
  [[ -n "$revision" ]] && claim_args+=(--revision "$revision")
  [[ -n "$link_name" ]] && claim_args+=(--link-name "$link_name")
  [[ -n "$ttl" ]] && claim_args+=(--ttl "$ttl")
  [[ -n "$tag" ]] && claim_args+=(--tag "$tag")
  [[ -n "$copy" ]] && claim_args+=(--copy "$copy")
  [[ "$pin" == "true" ]] && claim_args+=(--pin)
  [[ -n "$pin_hold_id" ]] && claim_args+=(--pin-hold-id "$pin_hold_id")
  [[ -n "$inplace_slot" ]] && claim_args+=(--inplace-slot "$inplace_slot")

  local wc_common=()
  [[ -n "$url" ]] && wc_common+=(--url "$url")
  [[ -n "$svn_root" ]] && wc_common+=(--svn-root "$svn_root")
  [[ -n "$branch" ]] && wc_common+=(--branch "$branch" --branch-label "$branch")
  [[ -n "$revision" ]] && wc_common+=(--revision "$revision")
  [[ -n "$sparse_file" ]] && wc_common+=(--sparse-file "$sparse_file")
  [[ -n "$preserve" ]] && wc_common+=(--preserve "$preserve")
  [[ -n "$backup_policy_file" ]] && wc_common+=(--backup-policy-file "$backup_policy_file")

  if [[ "$dry_run" == "true" ]]; then
    node "$PACK_MJS" "${claim_args[@]}" --dry-run
    node "$WORKCOPY_MJS" prepare --project-root "<slot-path>" "${wc_common[@]}" --dry-run
    return 0
  fi

  local result_json
  result_json="$(make_tmp_json)"
  printf '[linux-pool-cli] 1/3 claim 占槽登记: branch=%s\n' "$branch"
  node "$PACK_MJS" "${claim_args[@]}" --result-json "$result_json"

  local parsed
  parsed="$(node -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const summary = String(data.summary || "");
    const detail = String(data.detail || "");
    const slotMatch = summary.match(/（(s\d{2,3})，(已在池中|切换|新建)）/);
    const pathMatch = detail.match(/^实际目录：(.+)$/m);
    const linkMatch = detail.match(/^入口：(.+)$/m);
    if (!slotMatch || !pathMatch) {
      console.error("无法从 claim 结果解析槽位信息: " + summary);
      process.exit(1);
    }
    const mode = slotMatch[2] === "已在池中" ? "hit" : slotMatch[2] === "切换" ? "switch" : "create";
    process.stdout.write([slotMatch[1], mode, pathMatch[1].trim(), (linkMatch?.[1] || "").trim()].join("\t"));
  ' "$result_json")"

  local slot_id mode slot_path slot_link
  IFS=$'\t' read -r slot_id mode slot_path slot_link <<< "$parsed"
  printf '[linux-pool-cli] 已登记槽位: id=%s mode=%s path=%s\n' "$slot_id" "$mode" "$slot_path"

  if [[ "$mode" == "hit" ]]; then
    if [[ "$update_on_hit" == "true" ]]; then
      printf '[linux-pool-cli] 2/3 命中已有槽位，执行刷新: %s\n' "$slot_path"
      node "$WORKCOPY_MJS" prepare --project-root "$slot_path" "${wc_common[@]}"
    else
      printf '[linux-pool-cli] 2/3 分支已在池中就绪，跳过 svn 准备（如需刷新请加 --update-on-hit）\n'
    fi
    printf '[linux-pool-cli] 完成: slot=%s path=%s link=%s\n' "$slot_id" "$slot_path" "$slot_link"
    return 0
  fi

  printf '[linux-pool-cli] 2/3 准备工程工作副本: %s\n' "$slot_path"
  if ! node "$WORKCOPY_MJS" prepare --project-root "$slot_path" "${wc_common[@]}"; then
    printf '[linux-pool-cli] 工作副本准备失败，执行 abandon 回滚槽位 %s\n' "$slot_id" >&2
    node "$PACK_MJS" abandon --project-root "$POOL_ROOT" --slot "$slot_id" || true
    return 1
  fi

  local complete_args=(complete --project-root "$POOL_ROOT" --slot "$slot_id")
  [[ -n "$revision" ]] && complete_args+=(--revision "$revision")
  printf '[linux-pool-cli] 3/3 complete 收养槽位: %s\n' "$slot_id"
  node "$PACK_MJS" "${complete_args[@]}"
}

case "$CMD" in
  status)
    exec node "$PACK_MJS" status --project-root "$POOL_ROOT" "${ARGS[@]}"
    ;;
  prepare|switch)
    run_prepare_or_switch "${ARGS[@]}"
    ;;
  hold)
    exec node "$PACK_MJS" hold --project-root "$POOL_ROOT" "${ARGS[@]}"
    ;;
  unhold)
    exec node "$PACK_MJS" unhold --project-root "$POOL_ROOT" "${ARGS[@]}"
    ;;
  release)
    exec node "$PACK_MJS" release --project-root "$POOL_ROOT" "${ARGS[@]}"
    ;;
  gc)
    exec node "$PACK_MJS" gc --project-root "$POOL_ROOT" "${ARGS[@]}"
    ;;
  *)
    die "未知命令: $CMD（支持: status, prepare, switch, hold, unhold, release, gc, help）"
    ;;
esac
