#!/usr/bin/env bash
# Install filauncherd headless service from an extracted bundle or tarball.
set -euo pipefail

PREFIX="/opt/filauncher"
DATA_DIR="/var/lib/filauncher"
ENV_DIR="/etc/filauncher"
SERVICE_USER="filauncher"
SERVICE_GROUP="filauncher"
UNIT_PATH="/etc/systemd/system/filauncherd.service"
FROM_DIR=""
BUNDLE_TAR=""
ENABLE_SERVICE="false"
START_SERVICE="false"
SKIP_USER="false"

usage() {
  cat <<'EOF'
用法: sudo ./install-filauncherd.sh [选项]

安装 filauncherd Linux 无头守护进程及 systemd 服务。

选项:
  --from <dir>          已解压的 filauncherd-linux 目录（默认自动识别脚本上级目录）
  --bundle <tar.gz>     直接从 filauncherd-linux.tar.gz 解压安装
  --prefix <dir>        程序安装目录（默认 /opt/filauncher）
  --data-dir <dir>      数据目录（默认 /var/lib/filauncher）
  --env-dir <dir>       配置文件目录（默认 /etc/filauncher）
  --user <name>         systemd 运行用户（默认 filauncher）
  --group <name>        systemd 运行用户组（默认 filauncher）
  --skip-user           不自动创建系统用户
  --enable              安装后执行 systemctl enable filauncherd
  --start               安装后执行 systemctl start/restart filauncherd
  -h, --help            显示本帮助
EOF
}

die() {
  printf '[install-filauncherd] 错误: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) [[ $# -ge 2 ]] || die "--from 需要目录"; FROM_DIR="$2"; shift 2 ;;
    --bundle) [[ $# -ge 2 ]] || die "--bundle 需要文件路径"; BUNDLE_TAR="$2"; shift 2 ;;
    --prefix) [[ $# -ge 2 ]] || die "--prefix 需要目录"; PREFIX="$2"; shift 2 ;;
    --data-dir) [[ $# -ge 2 ]] || die "--data-dir 需要目录"; DATA_DIR="$2"; shift 2 ;;
    --env-dir) [[ $# -ge 2 ]] || die "--env-dir 需要目录"; ENV_DIR="$2"; shift 2 ;;
    --user) [[ $# -ge 2 ]] || die "--user 需要用户名"; SERVICE_USER="$2"; shift 2 ;;
    --group) [[ $# -ge 2 ]] || die "--group 需要用户组"; SERVICE_GROUP="$2"; shift 2 ;;
    --skip-user) SKIP_USER="true"; shift ;;
    --enable) ENABLE_SERVICE="true"; shift ;;
    --start) START_SERVICE="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1" ;;
  esac
done

TMP_EXTRACT=""
cleanup() {
  if [[ -n "$TMP_EXTRACT" && -d "$TMP_EXTRACT" ]]; then
    rm -rf "$TMP_EXTRACT"
  fi
}
trap cleanup EXIT

if [[ -n "$BUNDLE_TAR" ]]; then
  [[ -f "$BUNDLE_TAR" ]] || die "找不到部署包: $BUNDLE_TAR"
  TMP_EXTRACT="$(mktemp -d "${TMPDIR:-/tmp}/filauncherd-install.XXXXXX")"
  tar -xzf "$BUNDLE_TAR" -C "$TMP_EXTRACT"
  FROM_DIR="$TMP_EXTRACT/filauncherd-linux"
elif [[ -z "$FROM_DIR" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "$SCRIPT_DIR/../bin/filauncherd" ]]; then
    FROM_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
  else
    die "请通过 --bundle <tar.gz> 或 --from <dir> 指定部署包位置"
  fi
fi

[[ -f "$FROM_DIR/bin/filauncherd" ]] || die "部署包缺少 bin/filauncherd: $FROM_DIR"
[[ -d "$FROM_DIR/toolset-runtime" ]] || die "部署包缺少 toolset-runtime: $FROM_DIR"

if [[ "$(id -u)" -ne 0 ]]; then
  die "请使用 root / sudo 运行本安装脚本"
fi

if [[ "$SKIP_USER" != "true" ]]; then
  if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    groupadd --system "$SERVICE_GROUP"
  fi
  if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
fi

# 1) Install application files
mkdir -p "$PREFIX/bin" "$PREFIX/toolset-runtime" "$PREFIX/web"
install -m 0755 "$FROM_DIR/bin/filauncherd" "$PREFIX/bin/filauncherd"
if [[ -f "$FROM_DIR/bin/linux-pool-cli.sh" ]]; then
  install -m 0755 "$FROM_DIR/bin/linux-pool-cli.sh" "$PREFIX/bin/linux-pool-cli.sh"
fi

rm -rf "$PREFIX/toolset-runtime.new"
cp -R "$FROM_DIR/toolset-runtime" "$PREFIX/toolset-runtime.new"
rm -rf "$PREFIX/toolset-runtime"
mv "$PREFIX/toolset-runtime.new" "$PREFIX/toolset-runtime"

if [[ -d "$FROM_DIR/web" ]]; then
  rm -rf "$PREFIX/web.new"
  cp -R "$FROM_DIR/web" "$PREFIX/web.new"
  rm -rf "$PREFIX/web"
  mv "$PREFIX/web.new" "$PREFIX/web"
fi
chown -R root:"$SERVICE_GROUP" "$PREFIX"
chmod 0755 "$PREFIX" "$PREFIX/bin" "$PREFIX/bin/filauncherd"

# 2) Prepare data directory & env file (never overwrite existing env/token)
mkdir -p "$DATA_DIR" "$ENV_DIR"
chown "$SERVICE_USER:$SERVICE_GROUP" "$DATA_DIR"
chmod 0700 "$DATA_DIR"
chown root:"$SERVICE_GROUP" "$ENV_DIR"
chmod 0750 "$ENV_DIR"

ENV_FILE="$ENV_DIR/filauncherd.env"
ENV_EXAMPLE="$FROM_DIR/deploy/filauncherd.env.example"
if [[ ! -f "$ENV_EXAMPLE" ]]; then
  ENV_EXAMPLE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/filauncherd.env.example"
fi

if [[ ! -f "$ENV_FILE" ]]; then
  [[ -f "$ENV_EXAMPLE" ]] || die "找不到 filauncherd.env.example"
  sed \
    -e "s|^FILAUNCHER_DATA_DIR=.*|FILAUNCHER_DATA_DIR=$DATA_DIR|" \
    -e "s|^FILAUNCHER_TOOLSET_ROOT=.*|FILAUNCHER_TOOLSET_ROOT=$PREFIX/toolset-runtime|" \
    "$ENV_EXAMPLE" > "$ENV_FILE"
  chown root:"$SERVICE_GROUP" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  printf '[install-filauncherd] 已创建配置文件: %s\n' "$ENV_FILE"
else
  printf '[install-filauncherd] 保留现有配置文件: %s\n' "$ENV_FILE"
fi

# 3) Install systemd unit
UNIT_SRC="$FROM_DIR/deploy/filauncherd.service"
if [[ ! -f "$UNIT_SRC" ]]; then
  UNIT_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/filauncherd.service"
fi
[[ -f "$UNIT_SRC" ]] || die "找不到 filauncherd.service"

sed \
  -e "s|^User=.*|User=$SERVICE_USER|" \
  -e "s|^Group=.*|Group=$SERVICE_GROUP|" \
  -e "s|^EnvironmentFile=.*|EnvironmentFile=-$ENV_FILE|" \
  -e "s|^ExecStart=.*|ExecStart=$PREFIX/bin/filauncherd|" \
  -e "s|^ReadWritePaths=.*|ReadWritePaths=$DATA_DIR|" \
  "$UNIT_SRC" > "$UNIT_PATH"
chmod 0644 "$UNIT_PATH"

if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  if [[ "$ENABLE_SERVICE" == "true" ]]; then
    systemctl enable filauncherd
  fi
  if [[ "$START_SERVICE" == "true" ]]; then
    systemctl restart filauncherd
  fi
fi

cat <<EOF
[install-filauncherd] 安装完成。

下一步建议:
  1. 编辑 $ENV_FILE（按需设置 FILAUNCHER_BIND / FILAUNCHER_ALLOW_HOSTS / FILAUNCHER_WEB_DIR / FILAUNCHER_CORS）
  2. 若工作副本池位于其他磁盘目录，在 $UNIT_PATH 的 ReadWritePaths= 中追加对应路径后执行:
       sudo systemctl daemon-reload
  3. 启动服务并查看日志:
       sudo systemctl enable --now filauncherd
       sudo journalctl -u filauncherd -f
  4. 读取自动生成的 daemon-token（0600 权限，切勿通过 URL 查询参数传递）:
       sudo cat $DATA_DIR/daemon-token
  5. 默认仅监听 127.0.0.1:17650，推荐通过 SSH 隧道访问:
       ssh -L 17650:127.0.0.1:17650 <user>@<linux-host>
EOF
