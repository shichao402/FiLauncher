#!/usr/bin/env bash
# Build a self-contained Linux headless deployment bundle (filauncherd-linux.tar.gz).
# Layout of toolset-runtime/ mirrors launcher/scripts/prepare-runtime.mjs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

OUT_FILE="$REPO_ROOT/dist/filauncherd-linux.tar.gz"
SKIP_BUILD="false"
SKIP_WEB="false"
SKIP_CARGO="false"
TARGET_TRIPLE=""

usage() {
  cat <<'EOF'
用法: build-linux-bundle.sh [选项]

构建并打包 Linux 无头部署包 filauncherd-linux.tar.gz，包含：
  - bin/filauncherd
  - bin/linux-pool-cli.sh
  - toolset-runtime/（与 launcher/scripts/prepare-runtime.mjs 对齐）
  - web/（launcher/dist 静态托管控制台）
  - deploy/（systemd unit、env 示例、安装脚本）

选项:
  --out <path>          输出 tar.gz 路径（默认 dist/filauncherd-linux.tar.gz）
  --target <triple>     传给 cargo build --target <triple>
  --skip-build          跳过 pool-engine / web / cargo 构建（仅打包已有产物）
  --skip-web            跳过 launcher 前端构建
  --skip-cargo          跳过 filauncherd Rust 构建
  -h, --help            显示本帮助
EOF
}

die() {
  printf '[build-linux-bundle] 错误: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) [[ $# -ge 2 ]] || die "--out 需要路径参数"; OUT_FILE="$2"; shift 2 ;;
    --out=*) OUT_FILE="${1#*=}"; shift ;;
    --target) [[ $# -ge 2 ]] || die "--target 需要 triple"; TARGET_TRIPLE="$2"; shift 2 ;;
    --target=*) TARGET_TRIPLE="${1#*=}"; shift ;;
    --skip-build) SKIP_BUILD="true"; shift ;;
    --skip-web) SKIP_WEB="true"; shift ;;
    --skip-cargo) SKIP_CARGO="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1" ;;
  esac
done

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/filauncherd-bundle.XXXXXX")"
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

BUNDLE_ROOT="$STAGE_DIR/filauncherd-linux"
mkdir -p "$BUNDLE_ROOT/bin" "$BUNDLE_ROOT/toolset-runtime" "$BUNDLE_ROOT/web" "$BUNDLE_ROOT/deploy"

if [[ "$SKIP_BUILD" != "true" ]]; then
  command -v npm >/dev/null 2>&1 || die "未找到 npm"
  printf '[build-linux-bundle] 1/3 构建 pool-engine...\n'
  npm --prefix "$REPO_ROOT/pool-engine" run build

  if [[ "$SKIP_WEB" != "true" ]]; then
    printf '[build-linux-bundle] 2/3 构建 launcher 前端 (web)...\n'
    npm --prefix "$REPO_ROOT/launcher" run build
  fi

  if [[ "$SKIP_CARGO" != "true" ]]; then
    command -v cargo >/dev/null 2>&1 || die "未找到 cargo"
    printf '[build-linux-bundle] 3/3 构建 filauncherd (headless release)...\n'
    cargo_args=(build --manifest-path "$REPO_ROOT/launcher/src-tauri/Cargo.toml" --release --no-default-features --features headless --bin filauncherd)
    if [[ -n "$TARGET_TRIPLE" ]]; then
      cargo_args+=(--target "$TARGET_TRIPLE")
    fi
    cargo "${cargo_args[@]}"
  fi
fi

# 1) bin/filauncherd
if [[ -n "$TARGET_TRIPLE" ]]; then
  BIN_SRC="$REPO_ROOT/launcher/src-tauri/target/$TARGET_TRIPLE/release/filauncherd"
else
  BIN_SRC="$REPO_ROOT/launcher/src-tauri/target/release/filauncherd"
fi
[[ -f "$BIN_SRC" ]] || die "未找到 filauncherd 二进制: $BIN_SRC"
install -m 0755 "$BIN_SRC" "$BUNDLE_ROOT/bin/filauncherd"
install -m 0755 "$SCRIPT_DIR/linux-pool-cli.sh" "$BUNDLE_ROOT/bin/linux-pool-cli.sh"

# 2) toolset-runtime/ (aligned with launcher/scripts/prepare-runtime.mjs)
RT_DEST="$BUNDLE_ROOT/toolset-runtime"
for f in toolset.py requirements.txt; do
  [[ -f "$REPO_ROOT/$f" ]] || die "缺少 runtime 文件: $REPO_ROOT/$f"
  cp "$REPO_ROOT/$f" "$RT_DEST/$f"
done

mkdir -p "$RT_DEST/fitoolset"
cp -R "$REPO_ROOT/fitoolset/." "$RT_DEST/fitoolset/"
find "$RT_DEST/fitoolset" -name '__pycache__' -type d -exec rm -rf {} +
find "$RT_DEST/fitoolset" -name '*.pyc' -type f -delete

mkdir -p "$RT_DEST/builtin-tools"
cp -R "$REPO_ROOT/builtin-tools/." "$RT_DEST/builtin-tools/"

mkdir -p "$RT_DEST/scripts"
cp "$REPO_ROOT/scripts/prepare-python.py" "$RT_DEST/scripts/prepare-python.py"

mkdir -p "$RT_DEST/pool-engine/dist"
for rel in dist/pack.mjs dist/svn-workcopy.mjs toolset.json; do
  src="$REPO_ROOT/pool-engine/$rel"
  [[ -f "$src" ]] || die "缺少 pool-engine 构建产物: $src"
  mkdir -p "$(dirname "$RT_DEST/pool-engine/$rel")"
  cp "$src" "$RT_DEST/pool-engine/$rel"
done

# 3) web/ (hosted Web UI)
if [[ -d "$REPO_ROOT/launcher/dist" ]]; then
  cp -R "$REPO_ROOT/launcher/dist/." "$BUNDLE_ROOT/web/"
else
  printf '[build-linux-bundle] 警告: 未找到 launcher/dist，web/ 目录将为空\n' >&2
fi

# 4) deploy/ (systemd unit + env + install script)
install -m 0755 "$SCRIPT_DIR/install-filauncherd.sh" "$BUNDLE_ROOT/deploy/install-filauncherd.sh"
install -m 0755 "$SCRIPT_DIR/linux-pool-cli.sh" "$BUNDLE_ROOT/deploy/linux-pool-cli.sh"
install -m 0644 "$SCRIPT_DIR/filauncherd.service" "$BUNDLE_ROOT/deploy/filauncherd.service"
install -m 0644 "$SCRIPT_DIR/filauncherd.env.example" "$BUNDLE_ROOT/deploy/filauncherd.env.example"

# 5) bundle metadata
VERSION="unknown"
if [[ -f "$REPO_ROOT/VERSION.json" ]]; then
  VERSION="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "$REPO_ROOT/VERSION.json" | head -n1 | sed -E 's/.*"([^"]+)"$/\1/' || echo "unknown")"
fi
{
  printf 'name=filauncherd-linux\n'
  printf 'version=%s\n' "$VERSION"
  printf 'target=%s\n' "${TARGET_TRIPLE:-$(uname -m)-linux}"
  printf 'built_at=%s\n' "$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
} > "$BUNDLE_ROOT/MANIFEST.txt"

mkdir -p "$(dirname "$OUT_FILE")"
tar -C "$STAGE_DIR" -czf "$OUT_FILE" "filauncherd-linux"
printf '[build-linux-bundle] 已生成部署包: %s\n' "$OUT_FILE"
