# Linux 无头服务部署与使用指南

本文档描述 FiLauncher 在 Linux 环境下的三层部署形态、HTTP/SSE 接口契约以及安全最佳实践。

## 总览：三层部署架构

| 层级 | 形态 | 适用场景 | 是否常驻守护进程 |
| --- | --- | --- | --- |
| **Tier 1** | `scripts/deploy-linux/linux-pool-cli.sh` | 在 Linux 构建机或开发机直接管理工作副本池（`status` / `prepare` / `switch` / `hold` / `unhold` / `gc`） | 否（零守护进程） |
| **Tier 2** | `filauncherd` + `systemd` + `launcher-ctl` | 常驻无头 HTTP 守护进程，提供任务调度、日志流与远程 CLI 控制 | 是 |
| **Tier 3** | 托管 Web 控制台（`--web-dir`）与桌面端多节点切换（`NodeSwitcher`） | 浏览器直接访问远端 Linux 节点，或在 Windows 桌面端切换/管理多台 Linux 节点 | 是（基于 Tier 2） |

---

## Tier 1：零守护进程 Linux 池 CLI（`linux-pool-cli.sh`）

无需安装或启动 `filauncherd`，直接通过 `node` 调用 `pool-engine/dist/pack.mjs` 与 `pool-engine/dist/svn-workcopy.mjs`。

### 前置依赖

- `bash`、`node >= 20`、`svn`（如需要 Git 仓库操作则需 `git`）
- 已构建产物：`pool-engine/dist/pack.mjs`、`pool-engine/dist/svn-workcopy.mjs`（可通过 `npm --prefix pool-engine run build` 生成，或使用部署包内自带的 `toolset-runtime/pool-engine`）

### 常用命令

```bash
# 方式 1：在仓库根目录直接运行
./scripts/deploy-linux/linux-pool-cli.sh --pool /srv/my-pool status --brief

# 方式 2：通过环境变量指定池目录与引擎目录
export FILAUNCHER_POOL_ROOT=/srv/my-pool
export FILAUNCHER_POOL_ENGINE_DIR=/opt/filauncher/toolset-runtime/pool-engine

# 查看状态并按磁盘 .svn 对账
./scripts/deploy-linux/linux-pool-cli.sh status --reconcile

# 占槽并准备工作副本（内部自动串联 claim -> svn-workcopy prepare -> complete；失败自动 abandon）
./scripts/deploy-linux/linux-pool-cli.sh prepare --branch trunk --url https://svn.example.com/repo/trunk
./scripts/deploy-linux/linux-pool-cli.sh switch --branch Release_S2_20261106 --sparse-file /srv/my-pool/sparse.json --revision 867082

# 保护与解除保护
./scripts/deploy-linux/linux-pool-cli.sh hold \
  --branch trunk \
  --hold-id ci-job-42 \
  --expected-path /data/pool-slots/s01 \
  --ttl 2h \
  --label "CI Build #42"

./scripts/deploy-linux/linux-pool-cli.sh unhold \
  --branch trunk \
  --hold-id ci-job-42 \
  --confirm-closed \
  --release-lease

# 释放租约与回收
./scripts/deploy-linux/linux-pool-cli.sh release --branch trunk
./scripts/deploy-linux/linux-pool-cli.sh gc
```

> 说明：当 `claim` 命中池中已就绪的分支槽位时，`prepare` / `switch` 默认跳过重复检出；如需强制刷新该工作副本，请追加 `--update-on-hit`。

---

## Tier 2：`filauncherd` 常驻无头服务（systemd + SSH 隧道 / 局域网）

### 1. 构建部署包

在 Linux 构建机（或交叉编译环境）执行：

```bash
./scripts/deploy-linux/build-linux-bundle.sh
# 输出: dist/filauncherd-linux.tar.gz
```

部署包结构：

- `bin/filauncherd`：无头守护进程二进制（`cargo build --release --no-default-features --features headless --bin filauncherd`）
- `bin/linux-pool-cli.sh`：Tier 1 零守护进程 CLI
- `toolset-runtime/`：与 `launcher/scripts/prepare-runtime.mjs` 对齐（`toolset.py`、`requirements.txt`、`fitoolset/`、`builtin-tools/`、`scripts/prepare-python.py`、`pool-engine/dist/{pack.mjs,svn-workcopy.mjs}`、`pool-engine/toolset.json`）
- `web/`：`launcher/dist/` 前端静态资源
- `deploy/`：`install-filauncherd.sh`、`filauncherd.service`、`filauncherd.env.example`

### 2. 安装与启动服务

```bash
sudo ./scripts/deploy-linux/install-filauncherd.sh \
  --bundle dist/filauncherd-linux.tar.gz \
  --enable \
  --start
```

安装完成后：

- 程序目录：`/opt/filauncher`
- 数据目录：`/var/lib/filauncher`（权限 `0700`）
- 配置文件：`/etc/filauncher/filauncherd.env`（权限 `0640`）
- Systemd 单元：`/etc/systemd/system/filauncherd.service`（默认启用 `KillMode=control-group`、`Restart=on-failure`、`NoNewPrivileges=true`、`ProtectSystem=strict`、`UMask=0077`）

> 若工作副本池或存储根目录不在 `/var/lib/filauncher` 下，请编辑 `/etc/systemd/system/filauncherd.service`，在 `ReadWritePaths=` 中追加对应目录，然后执行 `sudo systemctl daemon-reload && sudo systemctl restart filauncherd`。

### 3. 环境变量说明（`/etc/filauncher/filauncherd.env`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `FILAUNCHER_DATA_DIR` | `/var/lib/filauncher`（或 `$XDG_DATA_HOME/filauncher`） | 配置、状态、日志与 `daemon-token` 持久化目录 |
| `FILAUNCHER_BIND` | `127.0.0.1:17650` | HTTP 监听地址；默认仅绑定回环接口 |
| `FILAUNCHER_TOKEN` | 空（自动生成） | Bearer Token；留空时自动生成并写入 `<data_dir>/daemon-token`（`0600`） |
| `FILAUNCHER_ALLOW_HOSTS` | 空 | 允许的额外 `Host` 请求头（逗号分隔，局域网 IP/域名或反代访问时必填） |
| `FILAUNCHER_WEB_DIR` | 空 | Tier 3 托管 Web UI 静态目录（如 `/opt/filauncher/web`） |
| `FILAUNCHER_CORS` | 空（关闭） | 允许跨域的 `Origin` 列表（对应 `--cors <ORIGIN>`，支持逗号分隔多个来源或 `*`；例如 `http://localhost:1420,http://tauri.localhost` 或 `*`，不要填 `true`） |
| `FILAUNCHER_TOOLSET_ROOT` | `/opt/filauncher/toolset-runtime` | `toolset.py`、`fitoolset/`、`pool-engine/dist/` 所在目录 |

### 4. 访问方式对比：SSH 隧道（默认推荐）vs 局域网直连

**方式 A：SSH 隧道（默认推荐，零暴露面）**

服务端保持默认 `FILAUNCHER_BIND=127.0.0.1:17650`，在本地终端建立隧道：

```bash
ssh -L 17650:127.0.0.1:17650 <user>@<linux-host>
```

**方式 B：局域网直连 / 反向代理**

仅在可信内网或前置 HTTPS 反向代理（Nginx / Caddy）时修改 `/etc/filauncher/filauncherd.env`：

```ini
FILAUNCHER_BIND=0.0.0.0:17650
FILAUNCHER_ALLOW_HOSTS=build01.internal:17650,10.0.1.20:17650
# 推荐按实际来源填写（逗号分隔）；仅可信内网或反代场景可使用 *
FILAUNCHER_CORS=http://localhost:1420,http://tauri.localhost
```

### 5. 使用 `launcher-ctl` 远程控制

```bash
# 查看自动生成的 Token（切勿粘贴到 URL 查询参数）
TOKEN="$(sudo cat /var/lib/filauncher/daemon-token)"

# 一次性指定 URL 和 Token
python toolset.py launcher-ctl --url http://127.0.0.1:17650 --token "$TOKEN" health

# 登记命名远端节点（写入 ~/.config/filauncher/remotes.json，POSIX 权限 0600）
python toolset.py launcher-ctl remotes add build01 \
  --url http://127.0.0.1:17650 \
  --token "$TOKEN"

# 列出已保存节点（输出中隐藏明文 Token）
python toolset.py launcher-ctl remotes list

# 使用命名节点执行命令
python toolset.py launcher-ctl --remote build01 health
```

---

## Tier 3：托管 Web 控制台与桌面端多节点切换

### 托管 Web 控制台（`--web-dir`）

在 `/etc/filauncher/filauncherd.env` 中启用：

```ini
FILAUNCHER_WEB_DIR=/opt/filauncher/web
```

浏览器访问 `http://127.0.0.1:17650/`（通过 SSH 隧道）或反代后的 HTTPS 地址：

1. 前端启动时自动探测未鉴权接口 `GET /__filauncher_web.json`。
2. 若返回 `{"hosted": true, ...}`，界面切换为同源 HTTP 节点模式。
3. 未输入 Token 或返回 `403` 时，顶部 `NodeSwitcher` 弹出 Token 连接提示，输入 `daemon-token` 后即可正常操作工程池、分支、副本、工具、定时任务与实时日志。

### 桌面端多节点切换（`NodeSwitcher`）

在 Windows 桌面端 FiLauncher 中点击顶部节点胶囊（`NodeSwitcher`）：

- 可新增/编辑/删除远端 `filauncherd` 节点（名称、URL、Token）。
- 点击「测试连接」验证 `GET /api/health` 并展示远端 `platform`、`mode`、`version`、`hostname`。
- 当目标节点返回 `capabilities.desktop === false` 时，桌面端会自动隐藏或标注仅本机桌面可用的能力（如 Relkit 更新、全局快捷键面板、退出本机应用、打开本机目录），池/分支/副本/工具/调度/日志流功能保持完整可用。

---

## HTTP 与 SSE 接口契约

### 1. `GET /api/health`

需要 `Authorization: Bearer <token>` 鉴权，返回向后兼容的扩展健康检查对象：

```json
{
  "ok": true,
  "name": "FiLauncher",
  "version": "<CARGO_PKG_VERSION>",
  "platform": "windows",
  "mode": "desktop",
  "hostname": "<hostname>",
  "capabilities": {
    "desktop": true,
    "guiLaunch": true,
    "openDirectory": true,
    "palette": true,
    "updater": true,
    "depsInstall": true,
    "occupancy": true
  }
}
```

- `platform`：`"windows" | "linux" | "macos"`
- `mode`：`"desktop" | "headless"`
- 在 Linux 无头模式下，`mode` 为 `"headless"`，`capabilities.desktop` 为 `false`。

### 2. `GET /__filauncher_web.json`

仅当 `filauncherd` 启用 `--web-dir` / `FILAUNCHER_WEB_DIR` 时提供；**无需鉴权**，不包含任何敏感信息：

```json
{
  "hosted": true,
  "name": "FiLauncher",
  "mode": "headless"
}
```

### 3. `GET /api/events`（SSE 事件流）

- **鉴权**：必须使用请求头 `Authorization: Bearer <token>`；**禁止通过 URL 查询参数传递 Token**。
- **响应头**：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`。
- **帧格式**：

```text
event: task-finished
data: {"id":"...","status":"..."}

event: tool-log-chunk
data: {"taskId":"...","chunk":"..."}

: keep-alive

```

---

## 安全建议

1. **只使用 Bearer 请求头传 Token**：所有 API 与 SSE 请求均使用 `Authorization: Bearer <token>`，严禁在 URL 查询参数、命令行历史或公开日志中暴露 Token。
2. **收紧凭据文件权限**：`<data_dir>/daemon-token` 与 `~/.config/filauncher/remotes.json` 在 POSIX 下应保持 `0600` 权限，`/etc/filauncher/filauncherd.env` 保持 `0600` 或 `0640`。
3. **默认走 SSH 隧道**：如无跨机直连需求，保持 `FILAUNCHER_BIND=127.0.0.1:17650` 并通过 `ssh -L` 转发。
4. **局域网访问必须加防护**：若需开放到局域网，务必配置 `FILAUNCHER_ALLOW_HOSTS` 限制允许的 `Host`，并在前方部署 HTTPS 反向代理（Nginx / Caddy）终止 TLS。
5. **最小化 systemd 写权限**：保持 `ProtectSystem=strict` 与 `NoNewPrivileges=true`，仅将实际数据目录和工作副本池存储目录加入 `ReadWritePaths=`。
6. **避免把 Token 写入共享仓库或截图**：前端 `NodeSwitcher` 仅将节点配置保存在当前用户浏览器/WebView 的 `localStorage` 中；多人共用构建机时建议按用户隔离或定期轮换 Token。
