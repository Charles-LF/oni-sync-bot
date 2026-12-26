#!/usr/bin/env bash
#
# 一键部署 Koishi 模板项目 + koishi-plugin-oni-sync-bot + Caddy HTTPS
# 适用：全新的 Debian 12 / Ubuntu 22.04+（2 核 2G，无 Docker）
#
# 用法（root）：
#   bash deploy-koishi.sh                 # 默认域名 klei.vip
#   bash deploy-koishi.sh klei.vip
#
# 可选环境变量：
#   DOMAIN=klei.vip bash deploy-koishi.sh
#   PLUGIN_SPEC=/root/koishi-plugin-oni-sync-bot-0.34.0.tgz bash deploy-koishi.sh
#   PLUGIN_SPEC=koishi-plugin-oni-sync-bot@latest bash deploy-koishi.sh
#
# 说明：
# - 脚本不会关闭防火墙，也不会修改 SSH 配置；如使用云安全组/UFW，请自行放行 TCP 80/443。
# - Koishi 以独立系统用户 koishi 运行，仅在 /etc/sudoers.d/koishi-ops 中放行
#   koishi.service / caddy.service 的 start/stop/restart/reload-or-restart/show。
# - 自动为非交互方式运行 `yarn create koishi koishi-app --yes`（依赖 create-koishi 的 --yes 参数）。
# - 安装快捷命令 /usr/local/bin/koishi：`koishi log` 跟踪日志（Ctrl-Z / Ctrl-C 退出查看），
#   以及 status / start / stop / restart / reload 子命令。

set -Eeuo pipefail

DOMAIN="${1:-${DOMAIN:-klei.vip}}"
PLUGIN_SPEC="${PLUGIN_SPEC:-koishi-plugin-oni-sync-bot}"

KOISHI_USER="koishi"
KOISHI_ROOT="/opt/koishi"
KOISHI_HOME="$KOISHI_ROOT"
PROJECT_NAME="koishi-app"
KOISHI_DIR="$KOISHI_ROOT/$PROJECT_NAME"
KOISHI_SERVICE="koishi"
CADDY_SERVICE="caddy"

SWAP_FILE="/swapfile"
SWAP_SIZE_GB=2
NODE_OLD_SPACE_MB=1024

SYSTEMCTL_BIN="/usr/bin/systemctl"
CREDENTIALS_FILE="/root/koishi-admin.txt"
AUTH_SCRIPT=""
CADDY_TMP=""

log()  { printf '\033[1;32m[deploy]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

cleanup() {
  if [[ -n "$AUTH_SCRIPT" && -f "$AUTH_SCRIPT" ]]; then rm -f "$AUTH_SCRIPT"; fi
  if [[ -n "$CADDY_TMP" && -f "$CADDY_TMP" ]]; then rm -f "$CADDY_TMP"; fi
}
trap cleanup EXIT

on_error() {
  local code=$?
  printf '\n\033[1;31m[error]\033[0m 部署失败（退出码 %s，脚本第 %s 行）\n' "$code" "${BASH_LINENO[0]:-?}" >&2
  printf '        请查看上方输出；Koishi 日志：journalctl -u koishi -n 100 --no-pager\n' >&2
  exit "$code"
}
trap on_error ERR

# ---------------------------------------------------------------------------
# 0. 前置检查
# ---------------------------------------------------------------------------

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  die "请以 root 运行本脚本（例如：sudo bash $0）"
fi

DOMAIN="$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed 's/^https\?:\/\///; s/\/.*$//')"
if [[ ! "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; then
  die "域名格式不合法：${DOMAIN:-（空）}。示例：klei.vip"
fi

[[ -r /etc/os-release ]] || die "无法读取 /etc/os-release，不支持的系统"
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}" in
  debian)
    dpkg --compare-versions "${VERSION_ID:-0}" ge 12 \
      || die "需要 Debian 12 及以上，当前为 ${PRETTY_NAME:-unknown}"
    ;;
  ubuntu)
    dpkg --compare-versions "${VERSION_ID:-0}" ge 22.04 \
      || die "需要 Ubuntu 22.04 及以上，当前为 ${PRETTY_NAME:-unknown}"
    ;;
  *)
    die "仅支持 Debian 12 / Ubuntu 22.04+，当前为 ${PRETTY_NAME:-unknown}"
    ;;
esac

[[ -d /run/systemd/system ]] || die "未检测到 systemd，本脚本需要 systemd 管理服务"
command -v apt-get >/dev/null 2>&1 || die "未找到 apt-get"

log "目标域名：$DOMAIN"
log "系统：${PRETTY_NAME:-$ID $VERSION_ID}"

# ---------------------------------------------------------------------------
# 1. 基础依赖 + Node.js LTS + Yarn Classic + Git
# ---------------------------------------------------------------------------

export DEBIAN_FRONTEND=noninteractive

log "安装基础依赖（curl / git / gnupg / sudo / openssl 等）"
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg git sudo openssl \
  lsb-release apt-transport-https \
  debian-keyring debian-archive-keyring

install_node() {
  local need_install=1
  if command -v node >/dev/null 2>&1; then
    if node -e 'const major = Number(process.versions.node.split(".")[0]); process.exit(major >= 20 ? 0 : 1)' 2>/dev/null; then
      need_install=0
      log "已检测到 Node.js $(node --version)，跳过安装"
    fi
  fi

  if [[ "$need_install" -eq 1 ]]; then
    log "通过 NodeSource 安装 Node.js LTS"
    local setup
    setup="$(mktemp /tmp/nodesource-setup.XXXXXX.sh)"
    curl -fsSL https://deb.nodesource.com/setup_lts.x -o "$setup"
    bash "$setup"
    rm -f "$setup"
    apt-get install -y nodejs
  fi

  node --version
  command -v npm >/dev/null 2>&1 || die "npm 未安装成功"
}

install_node

log "安装 Yarn Classic（yarn create koishi 需要 Yarn 1）"
npm install -g yarn@1.22.22
YARN_BIN="$(command -v yarn || true)"
[[ -n "$YARN_BIN" ]] || die "Yarn 安装失败"

# systemd 的 ExecStart 固定为 /usr/bin/yarn start，确保该路径存在且指向 Yarn Classic
if [[ "$YARN_BIN" != "/usr/bin/yarn" ]]; then
  if [[ ! -e /usr/bin/yarn || -L /usr/bin/yarn ]]; then
    ln -sf "$YARN_BIN" /usr/bin/yarn
  fi
fi
[[ -x /usr/bin/yarn ]] || die "/usr/bin/yarn 不存在，无法满足 systemd ExecStart"
if [[ "$(/usr/bin/yarn --version 2>/dev/null || true)" != 1.* ]]; then
  die "/usr/bin/yarn 不是 Yarn Classic（当前：$(/usr/bin/yarn --version 2>/dev/null || echo 未知)）"
fi
log "Yarn 版本：$(/usr/bin/yarn --version)"

# ---------------------------------------------------------------------------
# 2. 2G Swap（写入 /etc/fstab，降低 2G 内存机器安装依赖时 OOM 风险）
# ---------------------------------------------------------------------------

setup_swap() {
  log "配置 ${SWAP_SIZE_GB}G Swap：$SWAP_FILE"

  if swapon --show=NAME --noheadings 2>/dev/null | awk '{print $1}' | grep -qx "$SWAP_FILE"; then
    log "Swap 已启用：$SWAP_FILE"
  else
    if [[ ! -f "$SWAP_FILE" ]]; then
      fallocate -l "${SWAP_SIZE_GB}G" "$SWAP_FILE" 2>/dev/null \
        || dd if=/dev/zero of="$SWAP_FILE" bs=1M count=$((SWAP_SIZE_GB * 1024)) status=none
    fi
    chmod 600 "$SWAP_FILE"
    mkswap "$SWAP_FILE" >/dev/null
    if ! swapon "$SWAP_FILE" 2>/dev/null; then
      # 某些文件系统上 fallocate 的稀疏文件不能直接作为 swap，改用 dd 重新创建
      warn "fallocate 生成的 swap 文件无法启用，改用 dd 重新创建"
      rm -f "$SWAP_FILE"
      dd if=/dev/zero of="$SWAP_FILE" bs=1M count=$((SWAP_SIZE_GB * 1024)) status=none
      chmod 600 "$SWAP_FILE"
      mkswap "$SWAP_FILE" >/dev/null
      swapon "$SWAP_FILE"
    fi
  fi

  if ! grep -qE "^[[:space:]]*${SWAP_FILE}[[:space:]]" /etc/fstab; then
    printf '%s none swap sw 0 0\n' "$SWAP_FILE" >> /etc/fstab
    log "已写入 /etc/fstab"
  fi

  # 2G 内存机器尽量少用 swap，但保留足够缓冲；独立文件，不覆盖其他 sysctl 配置
  cat > /etc/sysctl.d/99-koishi-swap.conf <<'EOF'
# Managed by oni deploy
vm.swappiness = 10
EOF
  sysctl -q -p /etc/sysctl.d/99-koishi-swap.conf 2>/dev/null || sysctl -q -w vm.swappiness=10 || true

  swapon --show=NAME,SIZE --noheadings --bytes | awk '{printf "        swap: %s (%.1f GiB)\n", $1, $2/1073741824}'
}

setup_swap

# ---------------------------------------------------------------------------
# 3. 安装 Caddy（官方 apt 仓库优先；网络不可用时回退官方静态二进制）
# ---------------------------------------------------------------------------

# 国内服务器上 dl.cloudsmith.io 可能 TLS 被重置或 IPv6 不通：
# 先强制 IPv4 + 重试，失败后再按系统默认解析重试一次。
download_file() {
  local url="$1"
  local out="$2"
  local max_time="${3:-120}"
  rm -f "$out"
  if curl -4 -fsSL --retry 5 --retry-all-errors --retry-delay 2 \
      --connect-timeout 10 --max-time "$max_time" "$url" -o "$out" 2>/dev/null && [[ -s "$out" ]]; then
    return 0
  fi
  if curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 \
      --connect-timeout 10 --max-time "$max_time" "$url" -o "$out" 2>/dev/null && [[ -s "$out" ]]; then
    return 0
  fi
  rm -f "$out"
  return 1
}

install_caddy_apt() {
  local key_tmp list_tmp
  key_tmp="$(mktemp /tmp/caddy-gpg.XXXXXX)"
  list_tmp="$(mktemp /tmp/caddy-list.XXXXXX)"

  if ! download_file 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' "$key_tmp"; then
    warn "无法下载 Caddy 仓库 GPG key（Cloudsmith 连接失败）"
    rm -f "$key_tmp" "$list_tmp"
    return 1
  fi
  if ! gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg "$key_tmp"; then
    warn "Caddy 仓库 GPG key 解析失败"
    rm -f "$key_tmp" "$list_tmp"
    return 1
  fi
  chmod 644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg

  if ! download_file 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' "$list_tmp"; then
    warn "无法下载 Caddy 仓库源列表（Cloudsmith 连接失败）"
    rm -f "$key_tmp" "$list_tmp" /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    return 1
  fi
  install -m 644 "$list_tmp" /etc/apt/sources.list.d/caddy-stable.list
  rm -f "$key_tmp" "$list_tmp"

  if ! apt-get update -y || ! apt-get install -y caddy; then
    warn "从 Caddy apt 仓库安装失败，清理仓库配置后改用二进制安装"
    rm -f /etc/apt/sources.list.d/caddy-stable.list \
      /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    apt-get update -y >/dev/null 2>&1 || true
    return 1
  fi

  command -v caddy >/dev/null 2>&1
}

install_caddy_binary() {
  local arch url tmp_bin caddy_group
  case "$(uname -m)" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l) arch="armv7" ;;
    i386|i686) arch="386" ;;
    *) die "不支持的 CPU 架构：$(uname -m)，无法下载 Caddy 二进制" ;;
  esac

  url="${CADDY_BIN_URL:-https://caddyserver.com/api/download?os=linux&arch=${arch}}"
  log "下载 Caddy 官方静态二进制（linux-${arch}，约 40-50MB，小带宽需几分钟）..."
  log "下载地址：$url"
  tmp_bin="$(mktemp /tmp/caddy-bin.XXXXXX)"
  # 静态二进制约 40-50MB，1Mbps 小带宽机器给足 15 分钟
  if ! download_file "$url" "$tmp_bin" 900; then
    rm -f "$tmp_bin"
    die "Caddy 二进制下载失败。可设置 CADDY_BIN_URL 指向可访问的 caddy linux-${arch} 二进制地址后重跑"
  fi
  chmod +x "$tmp_bin"
  if ! "$tmp_bin" version >/dev/null 2>&1; then
    rm -f "$tmp_bin"
    die "下载到的文件不是可执行的 Caddy 二进制（可能被代理/镜像返回了错误页）"
  fi
  install -m 755 -o root -g root "$tmp_bin" /usr/bin/caddy
  rm -f "$tmp_bin"

  if ! id -u caddy >/dev/null 2>&1; then
    useradd --system --user-group \
      --home-dir /var/lib/caddy \
      --shell /usr/sbin/nologin \
      --create-home caddy
  fi
  caddy_group="$(id -gn caddy)"
  install -d -m 755 /etc/caddy /usr/share/caddy
  install -d -m 750 -o caddy -g "$caddy_group" /var/lib/caddy

  log "写入 systemd 服务：/etc/systemd/system/caddy.service"
  cat > /etc/systemd/system/caddy.service <<EOF
[Unit]
Description=Caddy
Documentation=https://caddyserver.com/docs/
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=simple
User=caddy
Group=${caddy_group}
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
}

install_caddy() {
  if command -v caddy >/dev/null 2>&1; then
    log "已检测到 Caddy：$(caddy version 2>/dev/null | head -n1 || echo 已安装)"
    return
  fi

  log "添加 Caddy 官方 apt 仓库并安装（IPv4 + 重试）"
  if install_caddy_apt; then
    log "Caddy 版本：$(caddy version 2>/dev/null | head -n1 || echo 未知)"
    return
  fi

  warn "Caddy apt 仓库不可用，回退为官方静态二进制 + systemd 服务"
  install_caddy_binary
  command -v caddy >/dev/null 2>&1 || die "Caddy 安装失败"
  log "Caddy 版本：$(caddy version 2>/dev/null | head -n1 || echo 未知)"
}

install_caddy

# ---------------------------------------------------------------------------
# 4. 创建 koishi 系统用户与项目目录
# ---------------------------------------------------------------------------

log "创建系统用户 $KOISHI_USER 与目录 $KOISHI_ROOT"
if ! id -u "$KOISHI_USER" >/dev/null 2>&1; then
  useradd --system --user-group \
    --home-dir "$KOISHI_HOME" \
    --shell /usr/sbin/nologin \
    --create-home "$KOISHI_USER"
fi
KOISHI_GROUP="$(id -gn "$KOISHI_USER")"
install -d -m 755 -o "$KOISHI_USER" -g "$KOISHI_GROUP" "$KOISHI_ROOT"
# 兼容重跑或此前手动以 root 创建过项目的情况
chown -R "$KOISHI_USER:$KOISHI_GROUP" "$KOISHI_ROOT"

run_koishi() {
  runuser -u "$KOISHI_USER" -- env \
    -u XDG_CONFIG_HOME -u XDG_CACHE_HOME -u XDG_DATA_HOME \
    HOME="$KOISHI_HOME" \
    PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    "$@"
}

run_koishi_yarn() {
  local dir="$1"
  shift
  # 模板项目内的 .yarnrc.yml 会通过 yarnPath 切到 Yarn 4：
  # 只使用 Yarn 4 支持的参数，并发通过环境变量控制，避免 Yarn 1 专用 CLI 参数报错。
  run_koishi env \
    NODE_OPTIONS="--max-old-space-size=${NODE_OLD_SPACE_MB}" \
    YARN_NETWORK_CONCURRENCY=4 \
    bash -c 'cd "$1" && shift && exec /usr/bin/yarn "$@"' _ "$dir" "$@"
}

# ---------------------------------------------------------------------------
# 5. 使用 yarn create koishi 非交互创建模板项目
# ---------------------------------------------------------------------------

create_project() {
  if [[ -f "$KOISHI_DIR/package.json" ]]; then
    log "已存在 Koishi 模板项目：$KOISHI_DIR，跳过创建"
    return
  fi

  # 目标目录存在但无 package.json：不直接清空，先改名备份
  if [[ -d "$KOISHI_DIR" && -n "$(ls -A "$KOISHI_DIR" 2>/dev/null || true)" ]]; then
    local backup="${KOISHI_DIR}.bak.$(date +%Y%m%d%H%M%S)"
    warn "$KOISHI_DIR 非空但不是 Koishi 项目，备份到 $backup"
    mv "$KOISHI_DIR" "$backup"
  fi

  log "运行 yarn create koishi $PROJECT_NAME --yes（非交互创建模板项目）"
  cat <<EOF
        说明：yarn create koishi 本身可能询问项目名/是否立即安装。
        本脚本显式传入项目名 "$PROJECT_NAME" 和 --yes，跳过所有交互与自动启动；
        若你的 create-koishi 版本过旧不支持 --yes，这一步会失败，请手动执行：
          cd $KOISHI_ROOT
          yarn create koishi $PROJECT_NAME
        然后在提示 "Install and start it now?" 时选择 No，最后重新运行本脚本。
EOF

  if ! run_koishi bash -c 'cd "$1" && exec /usr/bin/yarn create koishi "$2" --yes' \
      _ "$KOISHI_ROOT" "$PROJECT_NAME" </dev/null; then
    die "yarn create koishi 执行失败。请检查网络/registry，或按上面的提示手动创建后重跑本脚本"
  fi

  # 正常情况就是 koishi-app；若交互中项目名不同，自动探测包含 package.json 的子目录
  if [[ ! -f "$KOISHI_DIR/package.json" ]]; then
    local candidate
    for candidate in "$KOISHI_ROOT"/*/; do
      if [[ -f "${candidate}package.json" ]]; then
        KOISHI_DIR="${candidate%/}"
        warn "未找到 $PROJECT_NAME，改用检测到的项目目录：$KOISHI_DIR"
        break
      fi
    done
  fi

  [[ -f "$KOISHI_DIR/package.json" ]] || die "未找到包含 package.json 的 Koishi 项目目录（$KOISHI_ROOT）"
}

create_project

# ---------------------------------------------------------------------------
# 6. 在项目目录安装依赖与 oni-sync-bot 插件
# ---------------------------------------------------------------------------

log "安装模板依赖（目录：$KOISHI_DIR）"
run_koishi_yarn "$KOISHI_DIR" install

# 支持通过 PLUGIN_SPEC 指定本地 .tgz：先复制到项目目录并保留，
# 这样 package.json 里的相对路径依赖以后仍可安装。
# 注意 Yarn 4 的本地包语法是 `yarn add ./xxx.tgz`，不接受 Yarn 1 的 `file:` 前缀。
PLUGIN_ADD_SPEC="$PLUGIN_SPEC"
if [[ -f "$PLUGIN_SPEC" ]]; then
  PLUGIN_TARBALL_NAME=".oni-plugin-$(basename "$PLUGIN_SPEC")"
  PLUGIN_TARBALL="$KOISHI_DIR/$PLUGIN_TARBALL_NAME"
  install -m 644 -o "$KOISHI_USER" -g "$KOISHI_GROUP" "$PLUGIN_SPEC" "$PLUGIN_TARBALL"
  PLUGIN_ADD_SPEC="./${PLUGIN_TARBALL_NAME}"
  log "使用本地插件包：$PLUGIN_SPEC（已复制到 $PLUGIN_TARBALL）"
fi

log "安装插件：yarn add $PLUGIN_ADD_SPEC"
run_koishi_yarn "$KOISHI_DIR" add "$PLUGIN_ADD_SPEC"

if [[ ! -d "$KOISHI_DIR/node_modules/koishi-plugin-oni-sync-bot" ]]; then
  warn "node_modules 下未找到 koishi-plugin-oni-sync-bot，请检查 yarn add 输出"
fi

# 模板默认依赖 @koishijs/plugin-auth，这里做一次兜底
if ! node -e '
  const pkg = require(process.argv[1]);
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  process.exit(deps["@koishijs/plugin-auth"] ? 0 : 1);
' "$KOISHI_DIR/package.json"; then
  log "补充安装 @koishijs/plugin-auth"
  run_koishi_yarn "$KOISHI_DIR" add @koishijs/plugin-auth
fi

# ---------------------------------------------------------------------------
# 7. 启用控制台登录认证（/admin 面板要求 4 级权限，必须登录）
# ---------------------------------------------------------------------------

log "启用 Koishi 控制台认证并生成管理员账号"
ADMIN_PASSWORD="$(openssl rand -hex 12)"

AUTH_SCRIPT="$(mktemp /tmp/oni-enable-auth.XXXXXX.cjs)"
cat > "$AUTH_SCRIPT" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");

const [dir, newPassword, domain, credentialsFile] = process.argv.slice(2);
function loadYaml(root) {
  try {
    return require(require.resolve("js-yaml", { paths: [root] }));
  } catch {
    // js-yaml 是 yml-register 的依赖，极端情况下可能没被提升到顶层
    const entry = require.resolve("yml-register", { paths: [root] });
    return require(require.resolve("js-yaml", { paths: [path.dirname(entry)] }));
  }
}
const yaml = loadYaml(dir);
const configFile = path.join(dir, "koishi.yml");

const doc = yaml.load(fs.readFileSync(configFile, "utf8")) || {};
doc.plugins = doc.plugins || {};
const consoleGroup = doc.plugins["group:console"] || (doc.plugins["group:console"] = {});

const authKeys = Object.keys(consoleGroup).filter(
  (key) => key === "auth" || key === "~auth" || key.startsWith("auth:") || key.startsWith("~auth:"),
);
const enabledKey = authKeys.find(
  (key) => !key.startsWith("~") && consoleGroup[key] && typeof consoleGroup[key] === "object"
    && consoleGroup[key].admin && consoleGroup[key].admin.password,
);

let status = "created";
let username = "admin";
let password = newPassword;

if (enabledKey) {
  status = "kept";
  const admin = consoleGroup[enabledKey].admin || {};
  username = admin.username || "admin";
  password = admin.password || "";
} else {
  for (const key of authKeys) delete consoleGroup[key];
  consoleGroup.auth = {
    admin: { enabled: true, username, password },
  };
  // 无头服务器不需要自动打开浏览器
  for (const key of Object.keys(consoleGroup)) {
    if (key === "console" || key.startsWith("console:")) {
      const value = consoleGroup[key];
      if (value && typeof value === "object") value.open = false;
    }
  }
  // 固定 5140 端口，禁止 Koishi 在端口被占用时自动回退到 5141+，
  // 否则 Caddy 反代 5140 会指向错误的进程。
  const serverGroup = doc.plugins["group:server"];
  if (serverGroup && typeof serverGroup === "object") {
    for (const key of Object.keys(serverGroup)) {
      if ((key === "server" || key.startsWith("server:")) && serverGroup[key] && typeof serverGroup[key] === "object") {
        serverGroup[key].port = 5140;
        serverGroup[key].maxPort = 5140;
      }
    }
  }
  fs.writeFileSync(configFile, yaml.dump(doc, { lineWidth: -1, noRefs: true }), { mode: 0o600 });
}

const lines = [
  "# Koishi 控制台管理员账号（由部署脚本管理）",
  `URL: https://${domain}/`,
  `Username: ${username}`,
  password ? `Password: ${password}` : "Password: （沿用 koishi.yml 中已有配置，请查看 group:console.auth.admin.password）",
  "",
  `服务控制面板: https://${domain}/admin （需要登录且权限等级 >= 4；admin 账号默认 5 级）`,
  "修改密码: 登录控制台 -> 用户资料；或编辑 koishi.yml 中的 group:console.auth.admin.password",
  "",
];
fs.writeFileSync(credentialsFile, lines.join("\n"), { mode: 0o600 });
fs.chmodSync(credentialsFile, 0o600);

process.stdout.write(JSON.stringify({ status, username, password }));
NODE
chmod 600 "$AUTH_SCRIPT"

AUTH_JSON="$(node "$AUTH_SCRIPT" "$KOISHI_DIR" "$ADMIN_PASSWORD" "$DOMAIN" "$CREDENTIALS_FILE")"
rm -f "$AUTH_SCRIPT"
AUTH_SCRIPT=""

AUTH_STATUS="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).status)' "$AUTH_JSON")"
ADMIN_USER="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).username)' "$AUTH_JSON")"
ADMIN_PASSWORD="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).password)' "$AUTH_JSON")"

chown "$KOISHI_USER:$KOISHI_GROUP" "$KOISHI_DIR/koishi.yml"
chmod 600 "$KOISHI_DIR/koishi.yml"
if [[ -f "$KOISHI_DIR/.env" ]]; then
  chown "$KOISHI_USER:$KOISHI_GROUP" "$KOISHI_DIR/.env"
  chmod 600 "$KOISHI_DIR/.env"
fi
if [[ "$AUTH_STATUS" == "created" ]]; then
  log "已启用 auth 插件，管理员账号：$ADMIN_USER（密码见 $CREDENTIALS_FILE）"
else
  log "检测到已有的 auth 配置，保持不变"
fi

# 项目目录统一归属 koishi 用户
chown -R "$KOISHI_USER:$KOISHI_GROUP" "$KOISHI_ROOT"

# ---------------------------------------------------------------------------
# 8. systemd 服务：koishi + sudoers 白名单
# ---------------------------------------------------------------------------

log "写入 systemd 服务：/etc/systemd/system/${KOISHI_SERVICE}.service"
cat > "/etc/systemd/system/${KOISHI_SERVICE}.service" <<EOF
[Unit]
Description=Koishi (oniChat) - oni-sync-bot
Documentation=https://koishi.chat
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${KOISHI_USER}
Group=${KOISHI_GROUP}
WorkingDirectory=${KOISHI_DIR}
Environment=HOME=${KOISHI_HOME}
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=${NODE_OLD_SPACE_MB}
ExecStart=/usr/bin/yarn start
Restart=always
RestartSec=10
KillSignal=SIGINT
TimeoutStopSec=20
StandardOutput=journal
StandardError=journal
SyslogIdentifier=koishi

[Install]
WantedBy=multi-user.target
EOF

if [[ ! -x "$SYSTEMCTL_BIN" ]]; then
  SYSTEMCTL_PATH="$(command -v systemctl || true)"
  die "未找到 $SYSTEMCTL_BIN（实际：${SYSTEMCTL_PATH:-未找到}）。/admin 面板按 $SYSTEMCTL_BIN 生成 sudoers 白名单，请调整后重试"
fi

log "写入 sudoers 白名单：/etc/sudoers.d/koishi-ops"
{
  echo "# Managed by oni deploy"
  echo "# 仅允许 koishi 用户通过 /admin 面板管理 koishi.service 与 caddy.service"
  echo "Defaults:${KOISHI_USER} !requiretty"
  echo "${KOISHI_USER} ALL=(root) NOPASSWD: \\"
  for unit in "${KOISHI_SERVICE}.service" "${CADDY_SERVICE}.service"; do
    for action in start stop restart reload-or-restart; do
      echo "    ${SYSTEMCTL_BIN} --no-block ${action} ${unit}, \\"
    done
  done
  echo "    ${SYSTEMCTL_BIN} show ${KOISHI_SERVICE}.service, \\"
  echo "    ${SYSTEMCTL_BIN} show ${CADDY_SERVICE}.service"
} > /etc/sudoers.d/koishi-ops
chown root:root /etc/sudoers.d/koishi-ops
chmod 440 /etc/sudoers.d/koishi-ops
if ! visudo -cf /etc/sudoers.d/koishi-ops >/dev/null 2>&1; then
  rm -f /etc/sudoers.d/koishi-ops
  die "sudoers 白名单语法校验失败，已删除 /etc/sudoers.d/koishi-ops"
fi

# 验证白名单是否真的可用（参数必须与 sudoers 中完全一致）
if ! run_koishi sudo -n "$SYSTEMCTL_BIN" show "${CADDY_SERVICE}.service" >/dev/null 2>&1; then
  die "koishi 用户无法通过 sudo -n 查询 systemd 状态，请检查 /etc/sudoers.d/koishi-ops"
fi

# ---------------------------------------------------------------------------
# 9. 配置 Caddy 反向代理与自动 HTTPS
# ---------------------------------------------------------------------------

log "写入 /etc/caddy/Caddyfile（站点：$DOMAIN）"
install -d -m 755 /etc/caddy
CADDY_TMP="$(mktemp /tmp/oni-Caddyfile.XXXXXX)"
cat > "$CADDY_TMP" <<EOF
# Managed by oni-deploy
# 由 Caddy 自动申请并续期 HTTPS 证书（需要 $DOMAIN 的 A/AAAA 记录指向本机）
${DOMAIN} {
    encode zstd gzip
    reverse_proxy http://127.0.0.1:5140
}
EOF

caddy validate --config "$CADDY_TMP" --adapter caddyfile >/dev/null
if [[ -f /etc/caddy/Caddyfile ]] && ! grep -q 'Managed by oni-deploy' /etc/caddy/Caddyfile; then
  caddy_backup="/etc/caddy/Caddyfile.bak.$(date +%Y%m%d%H%M%S)"
  cp -a /etc/caddy/Caddyfile "$caddy_backup"
  warn "已有 Caddyfile 不是本脚本生成的，已备份到 $caddy_backup"
fi
install -m 644 -o root -g root "$CADDY_TMP" /etc/caddy/Caddyfile
rm -f "$CADDY_TMP"
CADDY_TMP=""

# ---------------------------------------------------------------------------
# 10. 安装快捷命令：koishi log / status / start / stop / restart / reload
# ---------------------------------------------------------------------------

log "安装快捷命令：/usr/local/bin/koishi"
cat > /usr/local/bin/koishi <<'WRAPPER'
#!/usr/bin/env bash
# Managed by oni deploy
set -u

KOISHI_UNIT="koishi.service"
CADDY_UNIT="caddy.service"

usage() {
  cat <<'EOF'
用法：
  koishi log [行数]                        跟踪 Koishi 日志（默认最近 100 行；Ctrl-C 或 Ctrl-Z 退出查看）
  koishi status [koishi|caddy|all]         查看服务状态（默认 all）
  koishi start|stop|restart [koishi|caddy|all]   管理服务（默认 koishi）
  koishi reload [koishi|caddy|all]         重载服务（Koishi 会回退为重启；默认 koishi）
EOF
}

units_for() {
  case "${1:-koishi}" in
    koishi) printf '%s\n' "$KOISHI_UNIT" ;;
    caddy) printf '%s\n' "$CADDY_UNIT" ;;
    all) printf '%s\n%s\n' "$KOISHI_UNIT" "$CADDY_UNIT" ;;
    *)
      echo "未知服务：$1（可选 koishi / caddy / all）" >&2
      return 1
      ;;
  esac
}

cmd_log() {
  local lines="${1:-100}"
  if [[ ! "$lines" =~ ^[0-9]+$ ]]; then
    echo "行数必须是数字：$lines" >&2
    return 2
  fi

  local pid
  journalctl -u "$KOISHI_UNIT" -f -n "$lines" --no-pager &
  pid=$!

  # Ctrl-C / Ctrl-Z 都退出查看。按 Ctrl-Z 时 journalctl 可能已被终端挂起，
  # 先发 TERM 再发 CONT 让它恢复并退出，避免留下 Stopped 的后台任务。
  trap 'kill "$pid" 2>/dev/null; kill -CONT "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; trap - INT TERM TSTP; exit 0' INT TERM TSTP
  wait "$pid" 2>/dev/null
  trap - INT TERM TSTP
}

cmd="${1:-}"
case "$cmd" in
  log)
    shift
    cmd_log "${1:-100}"
    ;;
  status)
    shift
    units="$(units_for "${1:-all}")" || exit 1
    while IFS= read -r unit; do
      systemctl status "$unit" --no-pager -l || true
    done <<< "$units"
    ;;
  start|stop|restart)
    shift
    units="$(units_for "${1:-koishi}")" || exit 1
    while IFS= read -r unit; do
      systemctl "$cmd" "$unit"
    done <<< "$units"
    ;;
  reload)
    shift
    units="$(units_for "${1:-koishi}")" || exit 1
    while IFS= read -r unit; do
      systemctl reload-or-restart "$unit"
    done <<< "$units"
    ;;
  ""|-h|--help|help)
    usage
    ;;
  *)
    echo "未知命令：$cmd" >&2
    usage >&2
    exit 2
    ;;
esac
WRAPPER
chmod 755 /usr/local/bin/koishi

# ---------------------------------------------------------------------------
# 11. 启用并启动服务
# ---------------------------------------------------------------------------

log "启用并启动 Koishi / Caddy"
systemctl daemon-reload

systemctl enable "${KOISHI_SERVICE}.service" >/dev/null
systemctl enable "${CADDY_SERVICE}.service" >/dev/null

systemctl restart "${KOISHI_SERVICE}.service"

log "等待 Koishi 监听 http://127.0.0.1:5140 ..."
KOISHI_READY=0
for _ in $(seq 1 45); do
  if ! systemctl is-active --quiet "${KOISHI_SERVICE}.service"; then
    break
  fi
  if curl -fsS --max-time 2 -o /dev/null http://127.0.0.1:5140/ 2>/dev/null; then
    KOISHI_READY=1
    break
  fi
  sleep 2
done

if [[ "$KOISHI_READY" -ne 1 ]]; then
  warn "Koishi 在 90 秒内未就绪，以下为最近日志："
  systemctl --no-pager --full status "${KOISHI_SERVICE}.service" || true
  journalctl -u "${KOISHI_SERVICE}.service" -n 80 --no-pager || true
  die "Koishi 启动失败或超时，请根据上面的日志排查后执行 systemctl restart koishi"
fi
log "Koishi 已就绪"

# Caddy 已运行时 reload（零中断）；未运行时 reload-or-restart 会直接启动
systemctl reload-or-restart "${CADDY_SERVICE}.service"

if ! systemctl is-active --quiet "${CADDY_SERVICE}.service"; then
  warn "Caddy 启动失败，以下为最近日志："
  systemctl --no-pager --full status "${CADDY_SERVICE}.service" || true
  journalctl -u "${CADDY_SERVICE}.service" -n 60 --no-pager || true
  die "Caddy 启动失败。常见原因：80/443 被占用，或域名解析尚未生效"
fi
log "Caddy 已启动（证书会在 DNS 生效后自动签发并续期）"

# ---------------------------------------------------------------------------
# 12. 输出部署结果
# ---------------------------------------------------------------------------

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q 'Status: active'; then
  warn "检测到 UFW 已启用。本脚本不会修改防火墙规则，请确认已放行 80/443/tcp（不要关闭 SSH）"
fi

PUBLIC_IP="$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || true)"
[[ -n "$PUBLIC_IP" ]] || PUBLIC_IP="<服务器公网 IP>"

cat <<EOF

====================================================================
 部署完成：Koishi + oni-sync-bot + Caddy（HTTPS）
====================================================================
域名：            $DOMAIN
项目目录：        $KOISHI_DIR
运行用户：        $KOISHI_USER
管理员账号：      $ADMIN_USER
管理员密码：      ${ADMIN_PASSWORD:-见 $CREDENTIALS_FILE}
凭据文件：        $CREDENTIALS_FILE（仅 root 可读）

接下来请按顺序操作：

1. 将 $DOMAIN 的 A 记录解析到服务器公网 IP：${PUBLIC_IP}
   （如使用云安全组 / 防火墙，请放行 TCP 80 和 443；不要关闭 SSH）

2. 浏览器访问：https://${DOMAIN}/
   使用上面的管理员账号登录 Koishi 控制台。

3. 进入「插件市场」→ 搜索 oni-sync-bot → 启用并配置插件。
   启用后，控制台侧边栏会出现「服务控制」页面：
     https://${DOMAIN}/admin
   该页面需要登录且权限等级 >= 4（内置 admin 账号为 5 级），
   可查看并启动 / 停止 / 重启 / 重载 koishi.service 与 caddy.service。

4. 查看 Koishi 日志（二选一）：
     koishi log                 # 快捷命令，默认最近 100 行；Ctrl-Z 或 Ctrl-C 退出查看
     koishi log 300             # 查看最近 300 行并继续跟踪
     journalctl -u koishi -f    # 原生命令

快捷命令（/usr/local/bin/koishi）：
   koishi log [行数]                      跟踪 Koishi 日志，Ctrl-Z / Ctrl-C 退出查看
   koishi status [koishi|caddy|all]       查看服务状态
   koishi start|stop|restart [服务]       启动 / 停止 / 重启（默认 koishi）
   koishi reload [服务]                   重载（Koishi 回退为重启，Caddy 热加载）

其他常用命令：
   systemctl status koishi caddy
   systemctl restart koishi
   systemctl reload caddy
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   koishi status                           # 查看服务状态与失败原因

注意：
- 在 /admin 面板停止 Koishi 或 Caddy 后，对应 Web 入口会随之断开，
  需要在服务器上执行 `systemctl start koishi` / `systemctl start caddy` 恢复。
- 2 核 2G 机器请勿再叠加其他常驻服务；Koishi 已限制 Node 老生代堆为
  ${NODE_OLD_SPACE_MB}MB，并配置了 ${SWAP_SIZE_GB}G Swap。
- 升级插件：cd $KOISHI_DIR && sudo -u $KOISHI_USER -H /usr/bin/yarn add koishi-plugin-oni-sync-bot
  然后 systemctl restart koishi
====================================================================
EOF
