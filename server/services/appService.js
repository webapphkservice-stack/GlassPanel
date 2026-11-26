const fs = require('fs');
const path = require('path');
const { run } = require('./commandRunner');
const official = require('./officialSources');
const jobService = require('./jobService');
const nginxService = require('./nginxService');
const sslService = require('./sslService');
const phpService = require('./phpService');
const firewallService = require('./firewallService');
const gethService = require('./gethService');

// 系统仓库/remi 无正式二进制包的版本 → 走源码编译（release → 具体版本号）
const SOURCE_BUILD = {
  // PHP 全部版本统一源码编译：remi 的并行包在 alinux4 上不可用
  // （php84/85 依赖 OpenSSL 3.2，本机只有 3.0.12；php81-83 依赖 EPEL 的 scl-utils），
  // 而源码编译装到 /usr/local/php/<版本> 天然支持多版本并存
  php: {
    '5.6': '5.6.40',
    '7.0': '7.0.33',
    '7.1': '7.1.33',
    '7.2': '7.2.34',
    '7.3': '7.3.33',
    '7.4': '7.4.33',
    '8.1': '8.1.34',
    '8.2': '8.2.34',
    '8.3': '8.3.35',
    '8.4': '8.4.26',
    '8.5': '8.5.11',
  },
  redis: { '8.0': '8.0.6' },
  ffmpeg: { '9.0.2': '9.0.2' },
  fail2ban: { '1.1.0': '1.1.0' },
};
// 需通过 pip 安装的版本（release → pip 版本约束）
const PIP_INSTALL = {
  supervisor: { '4.3': 'supervisor==4.3.0' },
};
// 源码编译 / pip 安装后的版本标记文件（供面板识别已安装版本与服务名）
const INSTALL_MARKERS = {
  php: '/opt/glass-panel/data/php-compiled-version',
  redis: '/opt/glass-panel/data/redis-compiled-version',
  supervisor: '/opt/glass-panel/data/supervisor-pip-version',
  ffmpeg: '/opt/glass-panel/data/ffmpeg-compiled-version',
  fail2ban: '/opt/glass-panel/data/fail2ban-compiled-version',
  '3x-ui': '/opt/glass-panel/data/3xui-version',
  gogs: '/opt/glass-panel/data/gogs-version',
  nodejs: '/opt/glass-panel/data/nodejs-version',
};
const PHP_COMPILE_MARKER = INSTALL_MARKERS.php;

// 系统更新时因依赖冲突被 --skip-broken / --nobest 跳过的包（格式：包名 候选版本）。
// 更新检查不再把它们计入可用更新，避免「点了更新仍有更新」的死循环；
// 上游发布新版本后版本号变化，会重新计入
const SYSTEM_UPDATE_SKIP_FILE = '/opt/glass-panel/data/system-update-skip';

// 用户选择「忽略本次更新」的记录（应用 key → 忽略的版本号）。
// 忽略后卡片隐藏该版本的升级提醒；上游发布更高版本号后会重新提醒
const IGNORED_UPDATES_FILE = '/opt/glass-panel/data/ignored-updates.json';

function readIgnoredUpdates() {
  try {
    return JSON.parse(fs.readFileSync(IGNORED_UPDATES_FILE, 'utf8')) || {};
  } catch (e) {
    return {};
  }
}

function writeIgnoredUpdates(map) {
  fs.mkdirSync(path.dirname(IGNORED_UPDATES_FILE), { recursive: true });
  fs.writeFileSync(IGNORED_UPDATES_FILE, JSON.stringify(map, null, 2), 'utf8');
}

function ignoreAppUpdate(key, version) {
  const map = readIgnoredUpdates();
  map[key] = String(version);
  writeIgnoredUpdates(map);
}

function resumeAppUpdate(key) {
  const map = readIgnoredUpdates();
  delete map[key];
  writeIgnoredUpdates(map);
}

// 命中忽略记录时隐藏升级提醒，并附带 ignoredVersion 供前端显示「已忽略」状态
function applyIgnoredUpdate(item, latestVersion) {
  if (item.updateAvailable && latestVersion && readIgnoredUpdates()[item.key] === String(latestVersion)) {
    item.updateAvailable = false;
    item.ignoredVersion = latestVersion;
  }
}

// 源码编译目标版本（如 php 8.5 → 8.5.12）：供更新检查与既定安全补丁基线对齐
function getSourceBuildVersion(key, release) {
  return (SOURCE_BUILD[key] || {})[release] || '';
}

function readMarker(key) {
  const p = INSTALL_MARKERS[key];
  if (!p || !fs.existsSync(p)) return '';
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch (e) {
    return '';
  }
}

// 应用首次安装时间（毫秒）：源码/pip 应用看版本标记文件的写入时间，
// 系统包看包管理器记录的安装时间；仅用于应用中心排序。
function markerInstallTime(key) {
  const p = INSTALL_MARKERS[key];
  if (!p) return 0;
  try {
    return fs.statSync(p).mtimeMs;
  } catch (e) {
    return 0;
  }
}

async function getPackageInstallTimes() {
  const times = new Map();
  const rpm = await run('rpm', ['-qa', '--qf', '%{NAME}\t%{INSTALLTIME}\n']);
  if (rpm.exitCode === 0) {
    for (const line of String(rpm.stdout || '').split('\n')) {
      const [name, ts] = line.split('\t');
      if (name && ts) times.set(name.trim(), Number(ts) * 1000);
    }
    return times;
  }
  // Debian/Ubuntu 的 dpkg 没有安装时间字段，用包清单文件的 mtime 近似
  for (const app of APPS) {
    for (const name of [app.package, app.officialPackage]) {
      if (!name || times.has(name)) continue;
      try {
        times.set(name, fs.statSync(`/var/lib/dpkg/info/${name}.list`).mtimeMs);
      } catch (e) {
        // 未安装
      }
    }
  }
  return times;
}

function withInstallTimes(apps, packageTimes) {
  for (const app of apps) {
    if (!app.installed || app.systemUpdate) continue;
    const meta = APPS.find((x) => x.key === app.key) || {};
    const candidates = [
      markerInstallTime(app.key),
      packageTimes.get(meta.package) || 0,
      packageTimes.get(meta.officialPackage) || 0,
    ].filter((t) => t > 0);
    app.installedAt = candidates.length ? Math.min(...candidates) : 0;
  }
}

// 版本号按段数值比较（8.5.11 > 8.5.9）
function compareVersions(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

// ---- 3x-ui 专用：GitHub Release 版本获取 ----
let xuiReleasesCache = null;
let xuiReleasesCacheAt = 0;
const XUI_CACHE_TTL = 5 * 60 * 1000;

async function fetch3xuiReleases() {
  const now = Date.now();
  if (xuiReleasesCache && now - xuiReleasesCacheAt < XUI_CACHE_TTL) {
    return xuiReleasesCache;
  }
  const result = await run('curl', [
    '-fsSL', '-A', 'glass-panel',
    'https://api.github.com/repos/MHSanaei/3x-ui/releases?per_page=20',
  ], { timeout: 60000 });
  if (result.exitCode !== 0) {
    throw new Error('无法获取 3x-ui 发行版本：' + (result.stderr || result.stdout || '网络错误'));
  }
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch (e) {
    throw new Error('解析 3x-ui 发行版本失败');
  }
  const versions = (Array.isArray(data) ? data.map((r) => r.tag_name).filter(Boolean) : []);
  xuiReleasesCache = versions;
  xuiReleasesCacheAt = now;
  return versions;
}

async function fetch3xuiLatest() {
  const releases = await fetch3xuiReleases();
  return releases[0] || '';
}

function readXuiPort() {
  try {
    const env = fs.readFileSync('/etc/x-ui/install-result.env', 'utf8');
    const m = env.match(/^XUI_PANEL_PORT=(\S+)/m);
    if (m) return m[1].trim();
  } catch (e) {
    // ignore
  }
  try {
    const p = fs.readFileSync('/opt/glass-panel/data/3xui-port', 'utf8').trim();
    if (p) return p;
  } catch (e) {
    // ignore
  }
  return '2255';
}

// 自动反代成功后写入的网关信息，供「打开面板」按钮生成本机真实访问地址
const GATEWAY_FILE = '/opt/glass-panel/data/3xui-gateway.json';

function read3xuiGateway() {
  try {
    return JSON.parse(fs.readFileSync(GATEWAY_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

function write3xuiGateway(info) {
  try {
    fs.mkdirSync(path.dirname(GATEWAY_FILE), { recursive: true });
    fs.writeFileSync(GATEWAY_FILE, JSON.stringify(info, null, 2), 'utf8');
  } catch (e) {
    // 写入失败不影响安装结果
  }
}

// 安装脚本在 /etc/x-ui/install-result.env 记录的官方访问地址（host:port）
function readXuiAccessHost() {
  try {
    const env = fs.readFileSync('/etc/x-ui/install-result.env', 'utf8');
    const m = env.match(/^XUI_ACCESS_URL=https?:\/\/([^/\s]+)/m);
    if (m) return m[1];
  } catch (e) {
    // ignore
  }
  return '';
}

// 安装脚本记录的隐藏路径（新装会被清空，历史安装可能残留）
function readXuiBasePath() {
  try {
    const env = fs.readFileSync('/etc/x-ui/install-result.env', 'utf8');
    const m = env.match(/^XUI_WEB_BASE_PATH=(\S+)/m);
    if (m) return m[1].trim();
  } catch (e) {
    // ignore
  }
  return '';
}

function build3xuiInstallScript(version, port) {
  return `#!/usr/bin/env bash
set -e
PORT="${port}"
mkdir -p /tmp/3xui-install
cd /tmp/3xui-install
rm -f install.sh
curl -fsSL -A "glass-panel" -o install.sh "https://raw.githubusercontent.com/MHSanaei/3x-ui/main/install.sh"
chmod +x install.sh
echo "=== 安装 3x-ui ${version}（端口 \${PORT}）==="
XUI_NONINTERACTIVE=1 XUI_PANEL_PORT="\${PORT}" bash install.sh "${version}"
# 安装脚本可能已存在安装，显式再设置一次端口确保一致
if [ -x /usr/local/x-ui/x-ui ]; then
  /usr/local/x-ui/x-ui setting -port "\${PORT}" >/dev/null 2>&1 || true
  # 非交互安装会随机生成隐藏路径，按面板反代约定收敛为根路径（https://域名 直接打开）
  /usr/local/x-ui/x-ui setting -webBasePath "/" >/dev/null 2>&1 || true
  systemctl restart x-ui || echo "[提示] x-ui 服务重启失败"
fi
mkdir -p /opt/glass-panel/data
echo "${version}" > "/opt/glass-panel/data/3xui-version"
echo "${port}" > "/opt/glass-panel/data/3xui-port"
echo "=== 3x-ui 安装完成 ==="
if [ -f /etc/x-ui/install-result.env ]; then
  echo "[面板] 访问信息："
  sed 's/^/  /' /etc/x-ui/install-result.env || true
fi
`;
}

function xuiUninstallLines() {
  return [
    'echo "=== 卸载 3x-ui ==="',
    'systemctl stop x-ui 2>/dev/null || true',
    'systemctl disable x-ui 2>/dev/null || true',
    'rm -f /etc/systemd/system/x-ui.service',
    'rm -rf /usr/local/x-ui /etc/x-ui /var/log/x-ui.log',
    'rm -f /opt/glass-panel/data/3xui-version /opt/glass-panel/data/3xui-port /opt/glass-panel/data/3xui-gateway.json',
    'systemctl daemon-reload',
    'echo "=== 3x-ui 卸载完成 ==="',
  ];
}

// ---- Gogs（自托管 Git 服务）----
const GOGS_DIR = '/usr/local/gogs';
const GOGS_DATA_DIR = '/var/lib/gogs';
const GOGS_PORT_FILE = '/opt/glass-panel/data/gogs-port';
const GOGS_HOST_FILE = '/opt/glass-panel/data/gogs-host';
const GOGS_DEFAULT_PORT = '3000';

let gogsReleasesCache = null;
let gogsReleasesCacheAt = 0;
const GOGS_CACHE_TTL = 5 * 60 * 1000;

// GitHub Release 只保留正式版本（v0.14.3），排除 rc / dev / latest-commit-build
async function fetchGogsReleases() {
  const now = Date.now();
  if (gogsReleasesCache && now - gogsReleasesCacheAt < GOGS_CACHE_TTL) {
    return gogsReleasesCache;
  }
  const result = await run('curl', [
    '-fsSL', '-A', 'glass-panel',
    'https://api.github.com/repos/gogs/gogs/releases?per_page=30',
  ], { timeout: 60000 });
  if (result.exitCode !== 0) {
    throw new Error('无法获取 Gogs 发行版本：' + (result.stderr || result.stdout || '网络错误'));
  }
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch (e) {
    throw new Error('解析 Gogs 发行版本失败');
  }
  const versions = (Array.isArray(data) ? data : [])
    .map((r) => String(r.tag_name || ''))
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  gogsReleasesCache = versions;
  gogsReleasesCacheAt = now;
  return versions;
}

async function fetchGogsLatest() {
  return (await fetchGogsReleases())[0] || '';
}

// 发行包的命名规则随版本变化（0.13 为 gogs_0.13.4_…，0.14 为 gogs_v0.14.3_…），
// 直接从 Release 资产里挑选当前架构的 tar.gz，避免按规则拼出 404 地址
async function fetchGogsDownloadUrl(tag, arch) {
  const result = await run('curl', [
    '-fsSL', '-A', 'glass-panel',
    `https://api.github.com/repos/gogs/gogs/releases/tags/${tag}`,
  ], { timeout: 60000 });
  if (result.exitCode === 0) {
    try {
      const assets = (JSON.parse(result.stdout).assets || [])
        .map((a) => String(a.browser_download_url || ''))
        .filter(Boolean);
      const hit = assets.find((url) => url.endsWith(`_linux_${arch}.tar.gz`));
      if (hit) return hit;
    } catch (e) {
      // 解析失败则退回官方下载站地址
    }
  }
  const version = String(tag).replace(/^v/, '');
  return `https://dl.gogs.io/${version}/gogs_${version}_linux_${arch}.tar.gz`;
}

async function detectGoArch() {
  const result = await run('uname', ['-m']);
  const arch = (result.stdout || '').trim();
  if (arch === 'x86_64' || arch === 'amd64') return 'amd64';
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64';
  return '386';
}

// ---- Node.js 托管运行时 ----
// 面板自身运行在 /usr/local/bin/node 上（better-sqlite3 为当前 ABI 编译），
// 因此 Node.js 应用独立安装到 /usr/local/nodejs/<版本>，不改动系统 node，
// 避免面板重启后加载不了原生模块。
const NODEJS_ROOT = '/usr/local/nodejs';
// 官方分发站 + 国内镜像，下载脚本按顺序回退
const NODEJS_MIRRORS = ['https://nodejs.org/dist', 'https://mirrors.aliyun.com/nodejs-release'];
let nodeReleasesCache = null;
let nodeReleasesCacheAt = 0;
const NODEJS_CACHE_TTL = 10 * 60 * 1000;

// 只提供 LTS 版本：每个主版本取最新补丁，最多保留 5 个主版本
async function fetchNodeReleases() {
  const now = Date.now();
  if (nodeReleasesCache && now - nodeReleasesCacheAt < NODEJS_CACHE_TTL) return nodeReleasesCache;
  let raw = '';
  for (const mirror of NODEJS_MIRRORS) {
    const result = await run('curl', [
      '-fsSL', '-A', 'glass-panel', '--connect-timeout', '10', `${mirror}/index.json`,
    ], { timeout: 60000 });
    if (result.exitCode === 0 && result.stdout) {
      raw = result.stdout;
      break;
    }
  }
  if (!raw) throw new Error('无法获取 Node.js 版本列表（服务器网络不可用）');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error('解析 Node.js 版本列表失败');
  }
  const byMajor = new Map();
  for (const item of Array.isArray(data) ? data : []) {
    if (!item.lts) continue;
    const version = String(item.version || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) continue;
    const major = version.split('.')[0];
    if (!byMajor.has(major)) byMajor.set(major, version);
  }
  nodeReleasesCache = [...byMajor.entries()]
    .sort((a, b) => Number(b[0]) - Number(a[0]))
    .slice(0, 5)
    .map(([major, version]) => ({ major: Number(major), version }));
  nodeReleasesCacheAt = now;
  return nodeReleasesCache;
}

// 安装/更新共用：下载官方预编译包 → 解压到 /usr/local/nodejs/v<版本> → 切换 current 软链
function buildNodeInstallScript(version) {
  return `#!/usr/bin/env bash
set -e
VERSION="${version}"
ROOT="${NODEJS_ROOT}"
DEST="$ROOT/v$VERSION"
MARKER="${INSTALL_MARKERS.nodejs}"
WORK="/tmp/nodejs-install-$$"
case "$(uname -m)" in
  x86_64|amd64) ARCH="linux-x64" ;;
  aarch64|arm64) ARCH="linux-arm64" ;;
  *) echo "[面板] 不支持的 CPU 架构：$(uname -m)"; exit 1 ;;
esac
TARBALL="node-v$VERSION-$ARCH.tar.xz"
echo "=== 安装 Node.js $VERSION（$ARCH）==="
mkdir -p "$ROOT" "$WORK"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
OK=0
for BASE in ${NODEJS_MIRRORS.join(' ')}; do
  echo "[面板] 下载 $BASE/v$VERSION/$TARBALL"
  if curl -fL --retry 2 --connect-timeout 15 -o "$TARBALL" "$BASE/v$VERSION/$TARBALL"; then OK=1; break; fi
  echo "[面板] 该源下载失败，尝试下一个源"
done
if [ "$OK" != "1" ]; then echo "[面板] Node.js 安装包下载失败，请检查服务器网络"; exit 1; fi
echo "[面板] 解压到 $DEST"
rm -rf "$DEST"
mkdir -p "$DEST"
tar -xJf "$TARBALL" -C "$DEST" --strip-components=1
ln -sfn "$DEST" "$ROOT/current"
# npm / npx 的 shebang 是 /usr/bin/env node，必须先把新版本放进 PATH
export PATH="$DEST/bin:$PATH"
node -v
npm -v
# 校验通过后再写版本标记，避免下载/解压中断时留下「已安装」假状态
mkdir -p "$(dirname "$MARKER")"
echo "$VERSION" > "$MARKER"
echo "[面板] 安装完成：$DEST"
echo "[面板] 稳定入口：$ROOT/current/bin/node（系统 /usr/local/bin/node 未被改动）"
echo "=== Node.js $VERSION 安装完成 ==="
`;
}

function readGogsPort() {
  try {
    const p = fs.readFileSync(GOGS_PORT_FILE, 'utf8').trim();
    if (p) return p;
  } catch (e) {
    // ignore
  }
  return GOGS_DEFAULT_PORT;
}

// 安装脚本写入的对外访问 IP，用于「打开面板」按钮（hostname -I 在容器环境可能只有内网地址）
function readGogsHost() {
  try {
    return fs.readFileSync(GOGS_HOST_FILE, 'utf8').trim();
  } catch (e) {
    return '';
  }
}

// Gogs 为单一 Go 二进制 + SQLite，安装与更新共用同一脚本：
// 替换程序本体、保留 custom/conf 与 /var/lib/gogs 数据，更新时管理员与仓库不受影响
function buildGogsInstallScript(tag, port, downloadUrl) {
  const version = String(tag).replace(/^v/, '');
  return `#!/usr/bin/env bash
set -e
VERSION="${version}"
PORT="${port}"
DOWNLOAD_URL="${downloadUrl}"
echo "=== 安装 Gogs \${VERSION}（端口 \${PORT}）==="
# git 是 Gogs 操作仓库的必需组件
if ! command -v git >/dev/null 2>&1; then
  if command -v dnf >/dev/null 2>&1; then dnf -y install git >/dev/null; else yum -y install git >/dev/null; fi
fi
# 运行用户：仓库与 SSH 公钥都由该用户持有
if ! id -u git >/dev/null 2>&1; then
  useradd -r -m -d /home/git -s /bin/bash git
fi
mkdir -p "${GOGS_DIR}" "${GOGS_DATA_DIR}/repositories" "${GOGS_DATA_DIR}/data" \
  "${GOGS_DATA_DIR}/attachments" "${GOGS_DATA_DIR}/avatars" "${GOGS_DATA_DIR}/log" /home/git/.ssh

# clone 地址使用服务器公网 IP，优先外部回显地址，失败再取出口 IP
HOST="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
[ -n "\$HOST" ] || HOST="$(ip route get 1.1.1.1 2>/dev/null | awk '{print \$7}' | head -1)"
[ -n "\$HOST" ] || HOST="$(hostname -I 2>/dev/null | awk '{print \$1}')"
[ -n "\$HOST" ] || HOST="127.0.0.1"

# 端口被其它进程占用时自动顺延（例如宿主机已有容器占用 3000）；
# 更新时端口由正在运行的 Gogs 自己占用，此时不做切换
port_busy() { ss -lntH 2>/dev/null | awk '{print \$4}' | grep -qE "[:.]\${1}\$"; }
if port_busy "\${PORT}" && ! systemctl is-active --quiet gogs; then
  echo "[面板] 端口 \${PORT} 已被占用，自动选择空闲端口"
  for cand in \$(seq 3001 3050); do
    if ! port_busy "\$cand"; then PORT="\$cand"; break; fi
  done
  echo "[面板] 使用端口 \${PORT}"
fi

WORK="$(mktemp -d)"
trap 'rm -rf "\$WORK"' EXIT
# 安装包缓存：Gogs 体积约 40MB，国际链路较慢时支持断点续传，重试无需从头下载
CACHE_DIR="/var/cache/glass-panel"
CACHE_FILE="\$CACHE_DIR/\$(basename "\$DOWNLOAD_URL")"
mkdir -p "\$CACHE_DIR"
if [ -s "\$CACHE_FILE" ]; then
  echo "[面板] 使用已缓存的安装包：\$CACHE_FILE"
else
  echo "[面板] 下载 Gogs \${VERSION}：\${DOWNLOAD_URL}"
  if ! curl -fSL -C - -A "glass-panel" -o "\$CACHE_FILE.part" "\$DOWNLOAD_URL"; then
    echo "[面板] 下载 Gogs \${VERSION} 失败：请确认该版本已发布且服务器可访问 GitHub"
    exit 1
  fi
  mv -f "\$CACHE_FILE.part" "\$CACHE_FILE"
fi
tar xzf "\$CACHE_FILE" -C "\$WORK"
SRC="\$WORK/gogs"
[ -d "\$SRC" ] || SRC="\$WORK"
# 保留已有 custom 配置：只复制程序文件，不覆盖 app.ini
if [ -d "\$SRC/custom" ]; then
  cp -rf "\$SRC/custom/." "${GOGS_DIR}/custom/" 2>/dev/null || true
fi
for item in gogs templates public scripts languages conf; do
  if [ -e "\$SRC/\$item" ]; then
    rm -rf "${GOGS_DIR}/\$item"
    cp -rf "\$SRC/\$item" "${GOGS_DIR}/"
  fi
done
chmod +x "${GOGS_DIR}/gogs"

# 首次安装生成配置；INSTALL_LOCK=false 保留一次网页初始化，用于创建管理员账号
# 同时保留 0.13 与 0.14 的配置键（ROOT_URL/EXTERNAL_URL、DB_TYPE/TYPE），便于从版本列表任选版本安装
mkdir -p "${GOGS_DIR}/custom/conf"
if [ ! -f "${GOGS_DIR}/custom/conf/app.ini" ]; then
  SECRET_KEY="$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32)"
  cat > "${GOGS_DIR}/custom/conf/app.ini" <<EOS
APP_NAME = Gogs
BRAND_NAME = Gogs
RUN_USER = git
RUN_MODE = prod

[server]
PROTOCOL = http
DOMAIN = \$HOST
ROOT_URL = http://\$HOST:\${PORT}/
EXTERNAL_URL = http://\$HOST:\${PORT}/
HTTP_ADDR = 0.0.0.0
HTTP_PORT = \${PORT}
APP_DATA_PATH = ${GOGS_DATA_DIR}/data
OFFLINE_MODE = true
START_SSH_SERVER = true
SSH_DOMAIN = \$HOST
SSH_PORT = 3022
SSH_LISTEN_PORT = 3022
SSH_ROOT_PATH = /home/git/.ssh

[database]
DB_TYPE = sqlite3
TYPE = sqlite3
PATH = ${GOGS_DATA_DIR}/gogs.db

[repository]
ROOT = ${GOGS_DATA_DIR}/repositories

[picture]
AVATAR_UPLOAD_PATH = ${GOGS_DATA_DIR}/avatars
DISABLE_GRAVATAR = true

[attachment]
PATH = ${GOGS_DATA_DIR}/attachments

[log]
ROOT_PATH = ${GOGS_DATA_DIR}/log
MODE = file
LEVEL = Info

[session]
PROVIDER = file
PROVIDER_CONFIG = ${GOGS_DATA_DIR}/data/sessions

[security]
INSTALL_LOCK = false
SECRET_KEY = \$SECRET_KEY
EOS
else
  # 已存在配置时只同步端口与访问地址，避免更新覆盖用户的其它设置
  sed -i "s/^HTTP_PORT = .*/HTTP_PORT = \${PORT}/" "${GOGS_DIR}/custom/conf/app.ini"
  sed -i "s|^ROOT_URL = .*|ROOT_URL = http://\$HOST:\${PORT}/|" "${GOGS_DIR}/custom/conf/app.ini"
  sed -i "s|^EXTERNAL_URL = .*|EXTERNAL_URL = http://\$HOST:\${PORT}/|" "${GOGS_DIR}/custom/conf/app.ini"
fi

chown -R git:git "${GOGS_DIR}" "${GOGS_DATA_DIR}" /home/git/.ssh

cat > /etc/systemd/system/gogs.service <<EOS
[Unit]
Description=Gogs Git Service
After=network.target

[Service]
Type=simple
User=git
Group=git
WorkingDirectory=${GOGS_DIR}
ExecStart=${GOGS_DIR}/gogs web
Restart=always
RestartSec=3
Environment=USER=git
Environment=HOME=/home/git
Environment=GOGS_WORK_DIR=${GOGS_DIR}

[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable gogs >/dev/null 2>&1 || true
systemctl restart gogs
# Gogs 首次启动要初始化目录，给最多 10 秒的启动窗口，避免误判为失败
STATUS=""
for _ in \$(seq 1 10); do
  STATUS="\$(systemctl is-active gogs 2>/dev/null || true)"
  [ "\$STATUS" = "active" ] && break
  sleep 1
done
echo "[面板] Gogs 服务状态：\${STATUS}"
if [ "\$STATUS" != "active" ]; then
  echo "[面板] Gogs 启动失败，最近日志："
  journalctl -u gogs -n 40 --no-pager 2>/dev/null || true
  # 关闭 Restart=always 的循环重试，避免持续占用 CPU
  systemctl stop gogs 2>/dev/null || true
  exit 1
fi

mkdir -p /opt/glass-panel/data
echo "\${VERSION}" > /opt/glass-panel/data/gogs-version
echo "\${PORT}" > "${GOGS_PORT_FILE}"
echo "\$HOST" > "${GOGS_HOST_FILE}"
echo "=== Gogs 安装完成：http://\${HOST}:\${PORT}/ ==="
echo "[面板] 首次访问将进入安装向导，请按页面提示创建管理员账号（数据库等选项已预填）"
`;
}

// 安装成功后放行端口：宿主机 iptables 默认 DROP 时，未放行的端口公网无法访问。
// 更新时端口通常已存在，先查规则避免重复添加
async function ensureFirewallPort(port) {
  if (!port) return;
  try {
    const { rules } = await firewallService.listRules();
    if ((rules || []).some((r) => String(r.port) === String(port))) return;
    await firewallService.addRule({ port: String(port), protocol: 'tcp' });
  } catch (e) {
    // 防火墙放行失败不影响服务本身
  }
}

function gogsUninstallLines() {
  return [
    'echo "=== 卸载 Gogs ==="',
    'systemctl stop gogs 2>/dev/null || true',
    'systemctl disable gogs 2>/dev/null || true',
    'rm -f /etc/systemd/system/gogs.service',
    'systemctl daemon-reload',
    'echo "[面板] 删除程序目录 /usr/local/gogs"',
    'rm -rf /usr/local/gogs',
    'echo "[面板] 删除数据目录 /var/lib/gogs（仓库、附件、SQLite 数据库）"',
    'rm -rf /var/lib/gogs',
    'echo "[面板] 删除版本与访问信息标记"',
    'rm -f /opt/glass-panel/data/gogs-version /opt/glass-panel/data/gogs-port /opt/glass-panel/data/gogs-host',
    'echo "[面板] 删除安装包缓存"',
    'rm -f /var/cache/glass-panel/gogs_*.tar.gz /var/cache/glass-panel/gogs_*.tar.gz.part',
    'echo "=== Gogs 卸载完成（git 系统用户与 /home/git 保留，避免影响其它 Git 用途）==="',
  ];
}

// ---- 3x-ui 面板集成缓存 ----
const XUI_CACHE_DIR = '/opt/glass-panel/packages/3x-ui';
// 面板集成提供最近 N 个版本（离线安装候选与一键同步范围）
const XUI_INTEGRATED_COUNT = 5;

function getCached3xuiVersions() {
  try {
    if (!fs.existsSync(XUI_CACHE_DIR)) return [];
    return fs.readdirSync(XUI_CACHE_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      // 只统计完整缓存（含二进制包），与 is3xuiCached 判定保持一致，避免残留半成品目录被误认为已缓存
      .filter((name) => is3xuiCached(name))
      .sort((a, b) => compareVersions(b.replace(/^v/, ''), a.replace(/^v/, '')));
  } catch (e) {
    return [];
  }
}

function is3xuiCached(version) {
  const dir = path.join(XUI_CACHE_DIR, version);
  try {
    if (!fs.existsSync(dir)) return false;
    const files = fs.readdirSync(dir);
    return files.some((f) => f.endsWith('.tar.gz'));
  } catch (e) {
    return false;
  }
}

async function sync3xuiPackage(version) {
  const tag = version;
  const dir = path.join(XUI_CACHE_DIR, tag);
  // 清理历史同步中断留下的半成品目录，避免判定与实际内容不一致
  if (fs.existsSync(dir) && !is3xuiCached(tag)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { recursive: true });

  // 下载官方 install.sh
  const installShResult = await run('curl', [
    '-fsSL', '-A', 'glass-panel',
    '-o', path.join(dir, 'install.sh'),
    `https://raw.githubusercontent.com/MHSanaei/3x-ui/${tag}/install.sh`,
  ], { timeout: 60000 });
  if (installShResult.exitCode !== 0) {
    throw new Error('下载 install.sh 失败：' + (installShResult.stderr || '网络错误'));
  }

  // 检测架构并下载二进制包
  const archResult = await run('uname', ['-m']);
  const arch = (archResult.stdout || '').trim();
  const archMap = { x86_64: 'amd64', aarch64: 'arm64', armv7l: 'armv7' };
  const goarch = archMap[arch] || 'amd64';

  const binUrl = `https://github.com/MHSanaei/3x-ui/releases/download/${tag}/x-ui-linux-${goarch}.tar.gz`;
  const binResult = await run('curl', [
    '-fsSL', '-A', 'glass-panel',
    '-o', path.join(dir, `x-ui-linux-${goarch}.tar.gz`),
    binUrl,
  ], { timeout: 120000 });
  if (binResult.exitCode !== 0) {
    throw new Error(`下载 3x-ui ${tag} (${goarch}) 二进制包失败`);
  }

  return { version: tag, arch: goarch };
}

// 一键同步最近 N 个版本到面板缓存：已缓存的跳过，失败的记录原因，不因单个失败中断其余版本
async function sync3xuiLatest(count = XUI_INTEGRATED_COUNT) {
  const releases = await fetch3xuiReleases();
  const targets = releases.slice(0, count);
  const synced = [];
  const failed = [];
  for (const tag of targets) {
    if (is3xuiCached(tag)) {
      synced.push(tag);
      continue;
    }
    try {
      await sync3xuiPackage(tag);
      synced.push(tag);
    } catch (e) {
      failed.push({ version: tag, error: e.message });
    }
  }
  return { targets, synced, failed };
}

// 依赖安装辅助：优先系统源，回退到 EPEL / 官方源
function buildDepInstallStep() {
  return `
# === 依赖安装：优先系统源，无则尝试 EPEL ===
install_dep() {
  local dep="$1"
  if command -v dnf >/dev/null 2>&1; then
    if dnf list --installed "$dep" >/dev/null 2>&1; then
      echo "[面板] $dep 已安装"
      return 0
    fi
    if dnf install -y "$dep" 2>/dev/null; then
      echo "[面板] 从系统源安装 $dep 成功"
      return 0
    fi
    echo "[面板] 系统源无 $dep，尝试 EPEL..."
    dnf install -y epel-release 2>/dev/null || true
    if dnf --disablerepo=* --enablerepo=epel install -y "$dep" 2>/dev/null; then
      echo "[面板] 从 EPEL 安装 $dep 成功"
      return 0
    fi
    echo "[面板] $dep 安装失败（非关键依赖，继续）"
    return 1
  elif command -v apt-get >/dev/null 2>&1; then
    if dpkg -l "$dep" >/dev/null 2>&1; then
      echo "[面板] $dep 已安装"
      return 0
    fi
    apt-get update -qq 2>/dev/null || true
    if apt-get install -y "$dep" 2>/dev/null; then
      echo "[面板] 安装 $dep 成功"
      return 0
    fi
    echo "[面板] $dep 安装失败（非关键依赖，继续）"
    return 1
  fi
}

for dep in curl tar; do
  install_dep "$dep"
done
`;
}

// 面板集成安装脚本：使用本地缓存的包（不依赖 GitHub）
function build3xuiLocalInstallScript(version, port) {
  return `#!/usr/bin/env bash
set -e
PORT="${port}"
CACHE_DIR="${XUI_CACHE_DIR}/${version}"

# 检测架构
ARCH=$(uname -m)
case "$ARCH" in
  x86_64)  GOARCH="amd64" ;;
  aarch64) GOARCH="arm64" ;;
  armv7l)  GOARCH="armv7" ;;
  *)       echo "[面板] 不支持的架构: $ARCH"; exit 1 ;;
esac

echo "=== 安装 3x-ui ${version}（面板集成 / 端口 \${PORT} / 架构 \${GOARCH}）==="

# 检查缓存
if [ ! -f "$CACHE_DIR/x-ui-linux-$GOARCH.tar.gz" ]; then
  echo "[面板] 错误：未找到缓存的安装包（$CACHE_DIR/x-ui-linux-$GOARCH.tar.gz）"
  echo "[面板] 请先在面板中点击「同步缓存」下载该版本的安装包"
  exit 1
fi

${buildDepInstallStep()}

# 停止旧服务
systemctl stop x-ui 2>/dev/null || true

# 创建目录
mkdir -p /usr/local/x-ui /etc/x-ui

# 解压安装
cd /tmp
rm -rf /tmp/x-ui-local-install
mkdir -p /tmp/x-ui-local-install
cd /tmp/x-ui-local-install
tar xzf "$CACHE_DIR/x-ui-linux-$GOARCH.tar.gz"

# 移动文件
if [ -d x-ui ]; then
  cp -f x-ui/x-ui /usr/local/x-ui/ 2>/dev/null || true
  cp -f x-ui/bin/* /usr/local/x-ui/bin/ 2>/dev/null || true
  cp -f x-ui/xray-bin/* /usr/local/x-ui/bin/ 2>/dev/null || true
elif [ -f x-ui ]; then
  cp -f x-ui /usr/local/x-ui/
fi
chmod +x /usr/local/x-ui/x-ui 2>/dev/null || true
chmod +x /usr/local/x-ui/bin/* 2>/dev/null || true

# 写入 systemd 服务
cat > /etc/systemd/system/x-ui.service << 'SERVICEEOF'
[Unit]
Description=x-ui service
After=network.target

[Service]
Type=simple
User=root
ExecStart=/usr/local/x-ui/x-ui
Restart=on-failure

[Install]
WantedBy=multi-user.target
SERVICEEOF

systemctl daemon-reload
systemctl enable x-ui

# 设置端口
if [ -x /usr/local/x-ui/x-ui ]; then
  /usr/local/x-ui/x-ui setting -port "\${PORT}" >/dev/null 2>&1 || true
  # 非交互安装会随机生成隐藏路径，按面板反代约定收敛为根路径（https://域名 直接打开）
  /usr/local/x-ui/x-ui setting -webBasePath "/" >/dev/null 2>&1 || true
fi

# 启动服务
systemctl start x-ui || echo "[提示] x-ui 服务启动失败"

# 写入面板标记
mkdir -p /opt/glass-panel/data
echo "${version}" > "/opt/glass-panel/data/3xui-version"
echo "${port}" > "/opt/glass-panel/data/3xui-port"

echo "=== 3x-ui ${version} 安装完成（面板集成）==="
if [ -f /etc/x-ui/install-result.env ]; then
  echo "[面板] 访问信息："
  sed 's/^/  /' /etc/x-ui/install-result.env || true
fi

# 清理
rm -rf /tmp/x-ui-local-install
`;
}

// 由具体版本号反推 release 键（8.5.10 → 8.5；ffmpeg / fail2ban 的版本号即 release）
function releaseOf(key, version) {
  if (key === 'ffmpeg' || key === 'fail2ban') return version;
  return version.split('.').slice(0, 2).join('.');
}

// 当前 release 配置的最新可用版本（源码编译 / pip），无配置返回空
function latestTargetVersion(key, installed) {
  const release = releaseOf(key, installed);
  const source = (SOURCE_BUILD[key] || {})[release];
  if (source) return source;
  const pip = (PIP_INSTALL[key] || {})[release];
  if (pip) return pip.split('==')[1] || '';
  // 已装版本不在面板管理的版本线内（如系统里手动安装的 ffmpeg 6.1）：
  // 回退到面板提供的最新版本，卡片显示「可升级」，更新即跨版本升级
  const builds = SOURCE_BUILD[key] ? Object.values(SOURCE_BUILD[key]) : [];
  if (builds.length) return builds.sort(compareVersions).pop();
  return '';
}

// 源码编译安装结果对应的 systemd 服务名（php → php-fpm-8.5，redis → redis-8.0）
function compiledServiceName(key, version) {
  const major = version.replace(/\.\d+$/, '');
  if (key === 'php') return `php-fpm-${major}`;
  if (key === 'redis') return `redis-${major}`;
  if (key === 'fail2ban') return 'fail2ban';
  return '';
}

// 生成 PHP 源码编译安装脚本（写盘后由 bash 执行）
function buildPhpCompileScript(release, version, options = {}) {
  const { keepOldPatch = false, startService = true, writeMarker = true } = options;
  const prefix = `/usr/local/php/${version}`;
  const major = version.replace(/\.\d+$/, ''); // 8.5.10 → 8.5，系统服务名按大版本
  const serviceUnit = `php-fpm-${major}`;
  const workDir = `/opt/phpbuild/php-${version}`;
  const markDir = path.dirname(PHP_COMPILE_MARKER);
  // PHP 旧版本编译差异（OpenSSL 3 / 新 ICU / gcc 12 环境下）：
  // - 5.6：openssl 扩展只支持 OpenSSL 1.x → 不带 openssl（https 走 curl）；
  //   mysql 扩展仍在（旧应用依赖，走 mysqlnd）；intl 与新 ICU 不兼容 → 跳过
  // - 7.0~7.4：同 5.6 不带 openssl/intl（实测 7.4.33 的 openssl 扩展对
  //   OpenSSL 3.0 编译报 const 错误，7.4 的 openssl 需求走 curl 扩展）；
  //   GD 用旧语法（--with-gd，8.0 才移除），zip 用内置库
  // - 8.x：完整配置（OpenSSL 3 / 新 ICU 均兼容）
  // - gcc 10+ 默认 -fno-common，PHP < 8.0 源码会报 multiple definition，需 -fcommon
  const isLegacy56 = major === '5.6';
  const isLegacy7 = /^7\.[0-4]$/.test(major);
  const needFcommon = isLegacy56 || isLegacy7 || major === '7.4';
  const configureFlags = isLegacy56
    ? [
        '--enable-fpm --with-fpm-user=nobody --with-fpm-group=nobody',
        '--enable-mbstring --enable-bcmath --enable-opcache',
        '--with-mysql --with-mysqli --with-pdo-mysql --with-pdo-sqlite',
        '--with-gd --with-jpeg-dir --with-png-dir --with-freetype-dir',
        '--with-curl --with-zlib --with-bz2 --enable-sockets --enable-pcntl --enable-zip',
      ].join(' \\\n    ')
    : isLegacy7
      ? [
          '--enable-fpm --with-fpm-user=nobody --with-fpm-group=nobody',
          '--enable-mbstring --enable-bcmath --enable-opcache',
          '--with-mysqli --with-pdo-mysql --with-pdo-sqlite',
          '--with-gd --with-jpeg-dir --with-png-dir --with-freetype-dir',
          '--with-curl --with-zlib --with-bz2 --enable-sockets --enable-pcntl --enable-zip',
        ].join(' \\\n    ')
      : [
          '--enable-fpm --with-fpm-user=nobody --with-fpm-group=nobody',
          '--enable-mbstring --enable-bcmath --enable-opcache',
          '--with-pdo-mysql --with-mysqli --with-pdo-sqlite',
          '--with-curl --with-openssl --with-zlib --with-bz2',
          '--enable-sockets --enable-pcntl --enable-intl',
        ].join(' \\\n    ');
  // 升级时保留旧补丁目录：新版本编译失败或迁移失败可随时回滚
  const oldPatchCleanup = keepOldPatch ? '' : `# 同一大版本只保留一个补丁版本（/usr/local/php 下多出来的旧补丁目录会让面板把
# 8.4.26 与 8.4.27 当成两个版本列出，而服务的 unit 名又相同，必须清理）
for d in /usr/local/php/${major}.*; do
  [ -d "$d" ] || continue
  [ "$d" = "${prefix}" ] && continue
  echo "[面板] 移除同大版本旧编译目录 $d"
  rm -rf "$d"
done

`;
  // 升级脚本由调用方在配置迁移完成后再启动服务，避免新目录未迁移配置就对外提供服务
  const startLines = startService ? `# 启动服务（失败仅提示，不影响安装结果，便于面板上手动排查）
"\${PREFIX}/sbin/php-fpm" -t || echo "[提示] php-fpm 配置校验失败"
systemctl restart ${serviceUnit} || echo "[提示] ${serviceUnit} 启动失败，请检查 \${PREFIX}/var/log/php-fpm.log"
systemctl is-active ${serviceUnit} || true
` : '';
  // 版本标记由调用方在升级成功后写入，避免升级中途失败导致升级基线提前变化
  const markerLines = writeMarker ? `mkdir -p "${markDir}"
# 标记文件记录「已安装的最高版本」，装低版本时不能被覆盖，否则升级检测会退回到低版本
PREV_MARK="$(cat "${PHP_COMPILE_MARKER}" 2>/dev/null || true)"
NEW_MARK="$(printf '%s\\n%s\\n' "$PREV_MARK" "${version}" | sed '/^$/d' | sort -V | tail -1)"
echo "$NEW_MARK" > "${PHP_COMPILE_MARKER}"

` : '';
  return `#!/usr/bin/env bash
set -e
PHP_VERSION="${version}"
PREFIX="${prefix}"
WORK="${workDir}"
# 编译失败时清掉构建目录：残留的 Makefile 会让下次重试跳过 configure，
# 以旧参数（可能已随版本调整）继续编译，必然再次失败
trap 'echo "[面板] 编译失败，清理构建目录以便重试"; rm -rf "$WORK"' ERR
mkdir -p "\${WORK}"
cd "\${WORK}"
${buildMemGuardLines().join('\n')}
# 编译全程（含 dnf 装依赖）受内存护栏保护；退出时释放临时 swap
trap 'cleanup_build_swap' EXIT

${oldPatchCleanup}if [ ! -f "php-\${PHP_VERSION}.tar.gz" ]; then
  if ! curl -fSL -o "php-\${PHP_VERSION}.tar.gz" "https://www.php.net/distributions/php-\${PHP_VERSION}.tar.gz"; then
    rm -f "php-\${PHP_VERSION}.tar.gz"
    echo "[面板] 下载 PHP \${PHP_VERSION} 源码失败：该版本可能尚未在 php.net 发布，请确认版本号后重试"
    exit 1
  fi
fi

# 编译与 remi 模块无关；已启用的 php:remi-8.5 缺少 platform:el9 会导致 dnf 失败，先复位
dnf module reset php -y >/dev/null 2>&1 || true
dnf module disable php -y >/dev/null 2>&1 || true

# 构建依赖（幂等）
dnf -y install dnf-plugins-core >/dev/null 2>&1
dnf -y groupinstall "Development Tools" "Development Libraries" >/dev/null 2>&1 || true
# RHEL9 系（AlmaLinux/Rocky/Alibaba Cloud Linux 4）的 oniguruma-devel 位于默认禁用的 CRB 仓库
dnf config-manager --set-enabled crb >/dev/null 2>&1 || true
dnf -y install gcc gcc-c++ make autoconf pkgconfig libxml2-devel openssl-devel oniguruma-devel bzip2-devel libcurl-devel libicu-devel sqlite-devel zlib-devel readline-devel file libtool lksctp-tools-devel libpng-devel libjpeg-turbo-devel freetype-devel >/dev/null

tar xzf "php-\${PHP_VERSION}.tar.gz"
cd "php-\${PHP_VERSION}"

if [ ! -f Makefile ]; then
${needFcommon ? 'export CFLAGS="-O2 -fcommon"' : ''}

  ./configure \\
    --prefix="\${PREFIX}" \\
    --with-config-file-path="\${PREFIX}/etc" \\
    --with-config-file-scan-dir="\${PREFIX}/etc/conf.d" \\
    ${configureFlags}
fi

if [ ! -f "\${PREFIX}/bin/php" ]; then
  make -j"\$JOBS"
  make install
fi

mkdir -p "\${PREFIX}/etc/conf.d"
if [ ! -f "\${PREFIX}/etc/php.ini" ]; then
  cp php.ini-production "\${PREFIX}/etc/php.ini"
fi

# php-fpm 配置：自带的 php-fpm.conf.default 中 include 是被注释的相对路径，
# 直接复制会导致 fpm 找不到 pool 与日志路径而启动失败，这里生成确定性的绝对路径配置
phpFpmConf="\${PREFIX}/etc/php-fpm.conf"
phpFpmD="\${PREFIX}/etc/php-fpm.d"
mkdir -p "\${phpFpmD}" "\${PREFIX}/var/log" "\${PREFIX}/var/run"
if [ ! -f "\${phpFpmConf}" ]; then
  cat > "\${phpFpmConf}" <<EOS
[global]
error_log = ${prefix}/var/log/php-fpm.log
pid = ${prefix}/var/run/php-fpm.pid
daemonize = no
include = ${prefix}/etc/php-fpm.d/*.conf
EOS
fi
# 兼容旧版本已复制的默认配置：补齐 include 与 error_log
grep -q "^include" "\${phpFpmConf}" || echo "include = \${phpFpmD}/*.conf" >> "\${phpFpmConf}"
grep -q "^error_log" "\${phpFpmConf}" || echo "error_log = \${PREFIX}/var/log/php-fpm.log" >> "\${phpFpmConf}"
# 多版本并存必须各占独立端口：先收集所有已安装版本的 listen，再取 9000-9099 中最小空闲端口。
# 重装/升级时沿用本版本已有的端口，避免改动正在提供服务的端口。
PHP_USED=""
for f in /usr/local/php/*/etc/php-fpm.d/www.conf /etc/opt/remi/php*/php-fpm.d/www.conf /etc/php-fpm.d/www.conf; do
  [ -f "$f" ] || continue
  p=$(sed -n "s/^listen = 127\\.0\\.0\\.1:\\([0-9]\\{1,\\}\\)$/\\1/p" "$f" | head -1)
  if [ -n "$p" ]; then PHP_USED="$PHP_USED $p"; fi
done
PORT=""
if [ -f "\${phpFpmD}/www.conf" ]; then
  PORT=$(sed -n "s/^listen = 127\\.0\\.0\\.1:\\([0-9]\\{1,\\}\\)$/\\1/p" "\${phpFpmD}/www.conf" | head -1)
fi
if [ -z "$PORT" ]; then
  for cand in $(seq 9000 9099); do
    case " $PHP_USED " in *" $cand "*) continue ;; esac
    if ! ss -H -lnt 2>/dev/null | awk '{print $4}' | grep -q ":$cand$"; then PORT=$cand; break; fi
  done
fi
if [ -z "$PORT" ]; then
  PORT=9000
  echo "[提示] 9000-9099 无空闲端口，PHP ${version} 暂用 9000，请手动调整监听"
fi
echo "[面板] PHP ${version} 监听 127.0.0.1:\${PORT}"
if [ ! -f "\${phpFpmD}/www.conf" ]; then
  cat > "\${phpFpmD}/www.conf" <<EOS
[www]
user = nobody
group = nobody
listen = 127.0.0.1:\${PORT}
listen.allowed_clients = 127.0.0.1
pm = dynamic
pm.max_children = 20
pm.start_servers = 2
pm.min_spare_servers = 1
pm.max_spare_servers = 5
pm.max_requests = 500
EOS
fi
sed -i "s#^listen = .*#listen = 127.0.0.1:\${PORT}#" "\${phpFpmD}/www.conf" 2>/dev/null || true

# systemd 服务
cat > /etc/systemd/system/${serviceUnit}.service <<'EOS'
[Unit]
Description=PHP-FPM ${version}
After=network.target
[Service]
Type=simple
ExecStart=${prefix}/sbin/php-fpm --nodaemonize --fpm-config=${prefix}/etc/php-fpm.conf
ExecReload=/bin/kill -USR2 $MAINPID
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable ${serviceUnit} >/dev/null 2>&1 || true

${markerLines}echo "=== BUILD OK: PHP \${PHP_VERSION} → \${PREFIX} ==="
"\${PREFIX}/bin/php" -v

${startLines}`;
}

// PHP 补丁升级：新版本先编译到独立目录，配置迁移并启动成功后才删除旧版本；
// 编译或启动失败时保留旧目录、恢复原 service unit，避免升级过程中站点长时间不可用
function buildPhpUpdateScript(from, to) {
  const release = from.replace(/\.\d+$/, '');
  const oldPrefix = `/usr/local/php/${from}`;
  const newPrefix = `/usr/local/php/${to}`;
  const serviceUnit = `php-fpm-${release}`;
  const unitPath = `/etc/systemd/system/${serviceUnit}.service`;
  const backupUnit = `/tmp/${serviceUnit}.service.panel-backup`;
  const compile = buildPhpCompileScript(release, to, {
    keepOldPatch: true,
    startService: false,
    writeMarker: false,
  }).replace(/^#!\/usr\/bin\/env bash\n/, '').replace(/^trap .*ERR\n/m, '');

  return `#!/usr/bin/env bash
set -e
FROM="${from}"
TO="${to}"
OLD_PREFIX="${oldPrefix}"
NEW_PREFIX="${newPrefix}"
SERVICE="${serviceUnit}"
UNIT_PATH="${unitPath}"
BACKUP_UNIT="${backupUnit}"
SERVICE_WAS_ACTIVE=0
SERVICE_STOPPED=0
# 新版本沿用的监听端口，配置迁移后回填，用于启停时的端口就绪判断
PORT=""
if systemctl is-active --quiet "$SERVICE"; then SERVICE_WAS_ACTIVE=1; fi
if [ -f "$UNIT_PATH" ]; then cp -f "$UNIT_PATH" "$BACKUP_UNIT"; fi

echo "=== 更新 PHP \${FROM} → \${TO} ==="
echo "[面板] 新版本将安装到 \${NEW_PREFIX}，旧版本在更新完成前保持可用"

# 上次失败可能留下半成品目录（缺少完整安装结果），本次先清理以保证全量编译，
# 否则 make install 会因 bin/php 已存在而被跳过，带着残缺的二进制继续升级
if [ -d "$NEW_PREFIX" ] && ! systemctl cat "$SERVICE" 2>/dev/null | grep -q "ExecStart=$NEW_PREFIX"; then
  echo "[面板] 清理上次残留的新版本目录 $NEW_PREFIX"
  rm -rf "$NEW_PREFIX"
fi

# 历史上的手工启动进程不受 systemd 托管，systemctl stop 对它无效，会一直占用
# fpm 端口导致新版本 bind 失败；这里按端口兜底，等待释放并在必要时结束旧 master
wait_port_free() {
  local port="$1" i=0
  [ -n "$port" ] || return 0
  while ss -H -lnt 2>/dev/null | awk '{print $4}' | grep -q ":$port$"; do
    i=$((i + 1))
    [ "$i" -ge 30 ] && return 1
    sleep 0.5
  done
  return 0
}

free_port() {
  local port="$1" pid pids=""
  [ -n "$port" ] || return 0
  wait_port_free "$port" && return 0
  pids=$(ss -H -lntp 2>/dev/null | awk -v p=":$port" '$4 ~ p"$" {print}' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u || true)
  for pid in $pids; do
    if ps -o args= -p "$pid" 2>/dev/null | grep -q '^php-fpm'; then
      echo "[面板] 结束占用端口 \${port} 的 php-fpm 进程 \$pid（未由 systemd 托管）"
      kill -TERM "$pid" 2>/dev/null || true
    else
      echo "[面板] 端口 \${port} 被非 php-fpm 进程占用：$(ps -o args= -p "$pid" 2>/dev/null || echo "$pid")"
      return 1
    fi
  done
  wait_port_free "$port" && return 0
  for pid in $pids; do
    ps -o args= -p "$pid" 2>/dev/null | grep -q '^php-fpm' && kill -KILL "$pid" 2>/dev/null || true
  done
  wait_port_free "$port" || { echo "[面板] 端口 \${port} 无法释放"; return 1; }
}

# 启动后需等待 unit 真正 active 且端口已监听，避免刚 fork 就误判成功
wait_service_ready() {
  local port="$1" i=0
  while [ "$i" -lt 20 ]; do
    if systemctl is-active --quiet "$SERVICE"; then
      if [ -z "$port" ] || ss -H -lnt 2>/dev/null | awk '{print $4}' | grep -q ":$port$"; then
        return 0
      fi
    fi
    sleep 0.5
    i=$((i + 1))
  done
  return 1
}

rollback() {
  echo "[面板] 更新失败，正在回滚到 PHP ${from}"
  if [ "$SERVICE_STOPPED" = 1 ]; then
    systemctl stop "$SERVICE" 2>/dev/null || true
  fi
  free_port "$PORT" || true
  # 未启用成功的新版本目录会让面板把它当成已安装版本（与旧版共用 unit 名），回滚时清理
  if [ "$NEW_PREFIX" != "$OLD_PREFIX" ] && [ -d "$NEW_PREFIX" ]; then
    if ps -eo args= 2>/dev/null | grep -qF "$NEW_PREFIX/sbin/php-fpm"; then
      echo "[面板] 新版本目录仍被进程使用，保留 $NEW_PREFIX"
    else
      echo "[面板] 清理未启用的新版本目录 $NEW_PREFIX"
      rm -rf "$NEW_PREFIX"
    fi
  fi
  # 编译阶段失败时 service unit 尚未改写，运行中的旧版本无需重启
  if [ -f "$BACKUP_UNIT" ] && cmp -s "$BACKUP_UNIT" "$UNIT_PATH"; then
    echo "[面板] service 配置未变化，PHP ${from} 保持运行"
    return 0
  fi
  if [ -f "$BACKUP_UNIT" ]; then
    cp -f "$BACKUP_UNIT" "$UNIT_PATH"
    systemctl daemon-reload
  fi
  if [ "$SERVICE_WAS_ACTIVE" = 1 ]; then
    systemctl reset-failed "$SERVICE" 2>/dev/null || true
    systemctl start "$SERVICE" 2>/dev/null || true
    wait_service_ready "$PORT" || echo "[面板] 旧版本未能恢复监听，请检查 \${OLD_PREFIX}/var/log/php-fpm.log"
  fi
  echo "[面板] 当前服务状态：$(systemctl is-active "$SERVICE" 2>/dev/null || true)"
  echo "[面板] 旧版本 \${OLD_PREFIX} 已保留，站点配置无需修改"
}

trap 'echo "[面板] 升级中断，清理构建目录"; if [ -n "$WORK" ]; then rm -rf "$WORK"; fi; rollback' ERR

${compile}

if [ ! -d "$OLD_PREFIX" ]; then
  echo "[面板] 旧版本目录不存在：$OLD_PREFIX"
  rollback
  exit 1
fi

echo "[面板] 迁移 php.ini、conf.d 与 php-fpm 配置（沿用原监听端口）"
if [ -f "$OLD_PREFIX/etc/php.ini" ]; then
  # 用户可能把 extension_dir 等写成绝对路径，一并指向新目录
  sed "s#${oldPrefix}#${newPrefix}#g" "$OLD_PREFIX/etc/php.ini" > "$NEW_PREFIX/etc/php.ini"
fi
mkdir -p "$NEW_PREFIX/etc/conf.d" "$NEW_PREFIX/etc/php-fpm.d"
if [ -d "$OLD_PREFIX/etc/conf.d" ]; then cp -rf "$OLD_PREFIX/etc/conf.d/." "$NEW_PREFIX/etc/conf.d/"; fi
if [ -d "$OLD_PREFIX/etc/php-fpm.d" ]; then cp -rf "$OLD_PREFIX/etc/php-fpm.d/." "$NEW_PREFIX/etc/php-fpm.d/"; fi
if [ -f "$OLD_PREFIX/etc/php-fpm.conf" ]; then
  sed "s#${oldPrefix}#${newPrefix}#g" "$OLD_PREFIX/etc/php-fpm.conf" > "$NEW_PREFIX/etc/php-fpm.conf"
fi
# 同一小版本内扩展 ABI 兼容，迁移已编译的 .so，避免升级后扩展丢失
if [ -d "$OLD_PREFIX/lib/php/extensions" ]; then
  mkdir -p "$NEW_PREFIX/lib/php/extensions"
  cp -a "$OLD_PREFIX/lib/php/extensions/." "$NEW_PREFIX/lib/php/extensions/"
fi

echo "[面板] 校验新版本 php-fpm 配置"
if ! "$NEW_PREFIX/sbin/php-fpm" -t; then
  echo "[面板] 新版本配置校验失败"
  rollback
  exit 1
fi

# 迁移后的 www.conf 即为实际监听端口，后续停止/启动都以它为准
PORT=$(sed -n "s/^listen *= *127\\.0\\.0\\.1:\\([0-9]\\{1,\\}\\)$/\\1/p" "$NEW_PREFIX/etc/php-fpm.d/www.conf" 2>/dev/null | head -1)
if [ -n "$PORT" ]; then
  echo "[面板] 新版本将沿用监听端口 127.0.0.1:\${PORT}"
else
  echo "[面板] 未能识别 www.conf 的 listen 端口，跳过端口就绪检查"
fi

echo "[面板] 停止旧服务并启动新版本"
SERVICE_STOPPED=1
systemctl stop "$SERVICE" 2>/dev/null || true
# systemctl stop 对历史上手工启动的 fpm master 无效，必须确认端口已释放再启动新版本
if ! free_port "$PORT"; then
  rollback
  exit 1
fi
# 解除可能残留的启动频率限制，避免 unit 锁定为 failed 后无法启动
systemctl reset-failed "$SERVICE" 2>/dev/null || true
if ! systemctl start "$SERVICE"; then
  rollback
  exit 1
fi
if wait_service_ready "$PORT"; then
  echo "[面板] PHP \${TO} 已启动，服务运行正常"
  # 新版本沿用旧 www.conf 的监听端口，站点 fastcgi_pass 无需修改
  echo "[面板] 清理旧版本目录 \${OLD_PREFIX}"
  rm -rf "$OLD_PREFIX"
  rm -rf "/opt/phpbuild/php-${from}"
  mkdir -p "${path.dirname(PHP_COMPILE_MARKER)}"
  PREV_MARK="$(cat "${PHP_COMPILE_MARKER}" 2>/dev/null || true)"
  NEW_MARK="$(printf '%s\\n%s\\n' "$PREV_MARK" "${to}" | sed '/^$/d' | sort -V | tail -1)"
  echo "$NEW_MARK" > "${PHP_COMPILE_MARKER}"
  rm -f "$BACKUP_UNIT"
  echo "=== 更新完成：PHP \${FROM} → \${TO} ==="
  "$NEW_PREFIX/bin/php" -v
else
  echo "[面板] 新版本启动失败，请查看日志：$NEW_PREFIX/var/log/php-fpm.log"
  rollback
  exit 1
fi
`;
}

// 启动 PHP 版本更新任务：由 PHP 管理页按版本发起，站点保持原有 fastcgi_pass 不变
async function startPhpUpdate(from, to) {
  const fromVersion = String(from || '').trim();
  const toVersion = String(to || '').trim();
  if (!fromVersion || !toVersion) throw new Error('缺少 PHP 版本参数');
  if (fromVersion.replace(/\.\d+$/, '') !== toVersion.replace(/\.\d+$/, '')) {
    throw new Error('仅支持同一大版本内的补丁更新');
  }
  const key = `php-update-${fromVersion}`;
  if (jobService.isRunning(key)) throw new Error(`PHP ${fromVersion} 正在更新中，请等待当前任务完成`);
  // 应用中心的 PHP 更新任务同样会改写 /usr/local/php，必须避免并发编译
  if (jobService.isRunning('php')) throw new Error('PHP 更新任务正在进行中，请等待当前任务完成');
  return jobService.start({
    key,
    label: `更新 PHP ${fromVersion} → ${toVersion}`,
    script: buildPhpUpdateScript(fromVersion, toVersion),
    onDone: async (code) => {
      if (code === 0) phpService.refreshCompileMarker();
    },
  });
}

// ---- 任务脚本构建 ----
// 所有安装/更新/卸载都转成 bash 脚本交给 jobService 后台执行，输出实时落盘供前端展示终端

// MySQL 数据目录降级自愈：面板卸载不会删除 /var/lib/mysql，若此前装过更高版本（如 8.4）
// 再由系统源装回低版本（如 8.0.46），mysqld 会报 "Invalid MySQL server downgrade" 启动失败，
// 面板就显示「已安装但服务 inactive」。此处检测到该情况时备份旧数据目录并重建。
function mysqlDowngradeHealLines() {
  return [
    '',
    'if [ "$(systemctl is-active mysqld 2>/dev/null)" != "active" ]; then',
    '  ERRLOG=$(ls -t /var/lib/mysql/*.err /var/log/mysqld.log 2>/dev/null | head -1)',
    '  if [ -n "$ERRLOG" ] && grep -q "Invalid MySQL server downgrade" "$ERRLOG"; then',
    '    TS=$(date +%Y%m%d%H%M%S)',
    '    echo "[面板] 数据目录由更高版本 MySQL 初始化，不支持降级："',
    '    grep -o "Cannot downgrade from [0-9]* to [0-9]*" "$ERRLOG" | head -1 || true',
    '    echo "[面板] 备份旧数据目录 → /var/lib/mysql.bak.$TS"',
    '    mv /var/lib/mysql "/var/lib/mysql.bak.$TS"',
    '    mkdir -p /var/lib/mysql',
    '    chown mysql:mysql /var/lib/mysql',
    '    chmod 750 /var/lib/mysql',
    '    if systemctl start mysqld >/dev/null 2>&1; then',
    '      echo "[面板] 数据目录已重建，服务 mysqld 已启动"',
    '    else',
    '      echo "[面板] 服务 mysqld 仍启动失败，请查看 /var/lib/mysql/*.err"',
    '    fi',
    '  fi',
    'fi',
  ];
}

// MySQL root 凭据初始化：官方包（RPM/DEB）安装后 root@localhost 会带一个随机临时密码
// 且处于过期状态，而面板一律以「免密 root」执行 SQL（mysqlService），不初始化就会让
// 建库/删库/授权全部 Access denied——表现为勾选「同时创建 MySQL 数据库」却静默失败。
// 这里在服务启动后自检：仍不免密时用初始临时密码把 root 切到 auth_socket
// （面板以 root 身份调用 mysql，走 unix socket 即可免密），失败仅提示、不中断安装任务。
function mysqlRootInitLines() {
  return [
    '',
    'if ! mysql -N -B -e "SELECT 1" >/dev/null 2>&1; then',
    '  TMPPW=$(grep -h "temporary password" /var/log/mysqld.log 2>/dev/null | tail -1 | sed "s/.*: //")',
    '  if [ -n "$TMPPW" ]; then',
    '    echo "[面板] 初始化 MySQL root 访问权限（临时密码 → auth_socket）..."',
    '    NEWPW="Gp$(openssl rand -hex 8)Aa1!"',
    '    mysql --connect-expired-password -u root -p"$TMPPW" -e "ALTER USER \'root\'@\'localhost\' IDENTIFIED BY \'$NEWPW\';" >/dev/null 2>&1 || true',
    '    mysql -u root -p"$NEWPW" -e "INSTALL PLUGIN auth_socket SONAME \'auth_socket.so\'; ALTER USER \'root\'@\'localhost\' IDENTIFIED WITH auth_socket;" >/dev/null 2>&1 || true',
    '  fi',
    '  if mysql -N -B -e "SELECT 1" >/dev/null 2>&1; then',
    '    echo "[面板] MySQL root 已可免密访问，数据库功能就绪"',
    '  else',
    '    echo "[提示] MySQL root 仍不可免密访问，请先执行 mysql_secure_installation，否则面板无法创建数据库"',
    '  fi',
    'fi',
  ];
}

// PHP 并行版本默认都监听 9000，会互相抢占；安装时给每个版本分配独立监听端口。
// 9001 已被源码编译的 PHP 8.5 占用，故并行包从 9002 起分配。
// 重装/升级时沿用池里已有的自定义端口，避免改动正在提供服务的端口。
function phpPoolPortLines(release) {
  const key = String(release).replace('.', '');
  return [
    '',
    `PHP_POOL="/etc/opt/remi/php${key}/php-fpm.d/www.conf"`,
    'if [ -f "$PHP_POOL" ]; then',
    '  CUR=$(sed -n "s/^listen = 127\\.0\\.0\\.1:\\([0-9]\\{1,\\}\\)$/\\1/p" "$PHP_POOL" | head -1)',
    '  if [ -z "$CUR" ] || [ "$CUR" -lt 9002 ] || [ "$CUR" -gt 9099 ]; then',
    '    PORT=""',
    '    for p in $(seq 9002 9099); do',
    '      if ! ss -H -lnt 2>/dev/null | awk \'{print $4}\' | grep -q ":$p$"; then PORT=$p; break; fi',
    '    done',
    '    if [ -n "$PORT" ]; then',
    '      sed -i "s#^listen = .*#listen = 127.0.0.1:$PORT#" "$PHP_POOL"',
    `      echo "[面板] PHP ${release} 独立监听：127.0.0.1:$PORT"`,
    '    else',
    '      echo "[提示] 9002-9099 无空闲端口，请手动修改 $PHP_POOL 的 listen"',
    '    fi',
    '  else',
    `    echo "[面板] PHP ${release} 沿用已有监听：127.0.0.1:$CUR"`,
    '  fi',
    'fi',
  ];
}

// 启用并启动服务的脚本片段（失败仅提示，不中断任务）
function enableServiceLines(service, key) {
  if (!service) return [];
  const lines = [
    `if systemctl enable --now ${service} >/dev/null 2>&1; then`,
    `  echo "[提示] 服务 ${service} 已启动"`,
    'else',
    `  echo "[提示] 服务 ${service} 启动失败，可在对应页面手动启动"`,
    'fi',
  ];
  if (key === 'mysql') {
    lines.push(...mysqlDowngradeHealLines());
    lines.push(...mysqlRootInitLines());
  }
  return lines;
}

// 包管理器安装脚本（dnf/yum/apt）
function buildPackageInstallScript(installLine, service, key) {
  return `#!/usr/bin/env bash
set -e
${installLine}
${enableServiceLines(service, key).join('\n')}
`;
}

// 软件源（第三方官方源）安装脚本。
// 安装前先用 tsflags=test 做依赖预检：依赖不满足时按「系统源优先」策略回退到系统发行版源安装；
// 系统源也没有该包时才中止。例：nginx 官方 el9 包要求 libssl.so.3(OPENSSL_3.2.0/3.5.0)，
// 而 alinux4 全仓库只有 openssl 3.0.12，官方包必然装不上，此时回退系统源的 nginx。
function buildOfficialSourceInstallScript({ precheckLine, installLine, fallbackLine, fallbackPkg, disable, service, key, preStartLines = [] }) {
  const disableOpt = disable ? `--disablerepo=${disable} ` : '';
  return `#!/usr/bin/env bash
set -e

echo "=== 安装前依赖预检（软件源）==="
PRECHECK_LOG=/tmp/panel-dep-precheck.log
if ${precheckLine} >"$PRECHECK_LOG" 2>&1; then
  echo "[面板] 依赖预检通过，从软件源安装"
  ${installLine}
else
  echo "[面板] 软件源依赖不满足："
  grep -E 'nothing provides|conflicts between|Problem:' "$PRECHECK_LOG" | head -5 || true
  if dnf -q ${disableOpt}list ${fallbackPkg} 2>/dev/null | grep -q "^${fallbackPkg}\\."; then
    echo "[面板] 系统源存在该软件包，按系统源优先策略回退安装"
    ${fallbackLine}
  else
    echo "[面板] 系统源也没有该软件包，安装中止"
    rm -f "$PRECHECK_LOG"
    exit 1
  fi
fi
rm -f "$PRECHECK_LOG"

${(preStartLines || []).join('\n')}
${enableServiceLines(service, key).join('\n')}
`;
}

// 生成 Fail2ban 源码安装脚本。
// 不走 EPEL9 RPM：其 fail2ban-server 依赖 python(abi)=3.9（el9 系统 python），
// alinux4 只有 python3.11，依赖预检必然失败；且 RPM 会把包装进
// /usr/lib/python3.9/site-packages，python3.11 无法 import。
// 三个必须显式处理的点（均为本机实测结论）：
// 1) banaction 必须写 iptables-multiport —— EPEL/发行版默认走 firewallcmd-*，而本机
//    firewalld inactive，会导致 jail 看似正常但一条封禁规则都下不去（静默失效）；
// 2) backend 显式用 polling + /var/log/secure —— 无需 python3-systemd（rsyslog 已在运行）；
// 3) mode 不能用 aggressive —— 本机跨境链路丢包会产生 "Connection closed by <HOST> [preauth]"，
//    aggressive 会匹配该行，把面板自己的出口 IP 封掉。
function buildFail2banCompileScript(version) {
  const serviceUnit = 'fail2ban';
  const workDir = `/opt/fail2banbuild/fail2ban-${version}`;
  const marker = INSTALL_MARKERS.fail2ban;
  return `#!/usr/bin/env bash
set -e
F2B_VERSION="${version}"
WORK="${workDir}"
mkdir -p "\${WORK}"
cd "\${WORK}"

if [ ! -f "src.tar.gz" ]; then
  curl -fSL -o src.tar.gz "https://codeload.github.com/fail2ban/fail2ban/tar.gz/refs/tags/\${F2B_VERSION}" \\
    || curl -fSL -o src.tar.gz "https://github.com/fail2ban/fail2ban/archive/refs/tags/\${F2B_VERSION}.tar.gz"
fi
rm -rf "fail2ban-\${F2B_VERSION}"
tar xzf src.tar.gz
cd "fail2ban-\${F2B_VERSION}"

echo "=== 安装 Fail2ban \${F2B_VERSION} 到 /usr/local（\$(python3 -V 2>&1)）==="
# 必须显式 --install-lib：默认的 /usr/local/lib/pythonX.Y/site-packages 不在 alinux4
# 自带 python 的 sys.path 上，装进去会 import fail2ban 失败
PYLIB=\$(python3 -c 'import sysconfig;print(sysconfig.get_paths()["purelib"])')
echo "[面板] python 第三方包目录：\${PYLIB}"
python3 setup.py install --prefix=/usr/local --install-lib="\${PYLIB}" >/dev/null
# 上游 setup.py 会把生成的服务单元写到 bin 目录，本脚本自带单元，清掉避免混淆
rm -f /usr/local/bin/fail2ban.service /usr/local/bin/fail2ban-openrc.init

mkdir -p /etc/fail2ban /var/lib/fail2ban /run/fail2ban

echo "=== 写入 /etc/fail2ban/jail.local ==="
cat > /etc/fail2ban/jail.local <<'EOS'
[DEFAULT]
# 回环与阿里云 Workbench 内网段放行，作为误封后的兜底通道
ignoreip = 127.0.0.1/8 ::1 100.64.0.0/10
# 本机 firewalld 未运行，必须显式走 iptables，否则封禁静默失效
banaction = iptables-multiport
bantime = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled = true
# 22 与 2222 并行监听，默认只覆盖 22，必须显式补齐
port = 22,2222
filter = sshd
# 显式 polling + /var/log/secure：不依赖 python3-systemd
backend = polling
logpath = /var/log/secure
# 不能用 aggressive：链路丢包会误判并封禁自己
mode = normal
EOS

# 把最近若干次成功登录 SSH 的来源 IP 加入白名单（取最近 5 个不同 IP），确保运维自己能连通
OPIPS=\$(grep ' Accepted ' /var/log/secure 2>/dev/null | tail -300 | sed -n 's/.* from \\([0-9a-fA-F.:]*\\) port.*/\\1/p' | tac | awk '!seen[\$0]++' | head -5 | tr '\\n' ' ')
if [ -n "\$OPIPS" ]; then
  sed -i "s#^ignoreip = .*#& \$OPIPS#" /etc/fail2ban/jail.local
  echo "[面板] 最近成功登录来源 IP 已加入 ignoreip 白名单：\$OPIPS"
fi

echo "=== 注册 systemd 服务 ==="
cat > /etc/systemd/system/${serviceUnit}.service <<'EOS'
[Unit]
Description=Fail2ban Service (panel build)
After=network.target

[Service]
Type=simple
Environment="PYTHONNOUSERSITE=1"
ExecStartPre=/bin/mkdir -p /run/fail2ban
ExecStart=/usr/local/bin/fail2ban-server -c /etc/fail2ban -xf start
ExecStop=/usr/local/bin/fail2ban-client -c /etc/fail2ban stop
ExecReload=/usr/local/bin/fail2ban-client -c /etc/fail2ban reload
PIDFile=/run/fail2ban/fail2ban.pid
Restart=on-failure
RestartPreventExitStatus=0 255

[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable ${serviceUnit} >/dev/null 2>&1 || true

mkdir -p "$(dirname "${marker}")"
echo "${version}" > "${marker}"

echo "=== 启动 Fail2ban 并复验 ==="
systemctl restart ${serviceUnit} || echo "[提示] fail2ban 启动失败，请查看 journalctl -u fail2ban"
sleep 3
systemctl is-active ${serviceUnit} || true
/usr/local/bin/fail2ban-client -c /etc/fail2ban --version || true
/usr/local/bin/fail2ban-client -c /etc/fail2ban status sshd || echo "[提示] sshd jail 暂未生效，请查看 journalctl -u fail2ban"
echo "[面板] sshd jail 白名单："
/usr/local/bin/fail2ban-client -c /etc/fail2ban get sshd ignoreip || true
echo "[面板] 当前 iptables 中的 f2b 规则："
iptables -S 2>/dev/null | grep -i f2b || echo "[面板] 暂无（需有攻击触发封禁后才生成）"
echo "=== INSTALL OK: Fail2ban \${F2B_VERSION} ==="
`;
}

// fail2ban 卸载专用：先停服务再清理 iptables 封禁链。
// 卸载不会自动删除 f2b-* 链及其 DROP 规则，残留规则可能把本机 IP 永久拒之门外。
function fail2banUninstallLines() {
  return [
    'echo "=== 停止 fail2ban 并清理 iptables 封禁规则 ==="',
    'systemctl stop fail2ban 2>/dev/null || true',
    'systemctl disable fail2ban 2>/dev/null || true',
    'for ch in $(iptables -S 2>/dev/null | sed -n "s/^-N \\(f2b-.*\\)$/\\1/p"); do',
    '  echo "[面板] 清理 iptables 链 $ch"',
    '  iptables -F "$ch" 2>/dev/null || true',
    '  iptables -X "$ch" 2>/dev/null || true',
    'done',
    'for ch in $(iptables -S INPUT 2>/dev/null | sed -n "s/^-A INPUT -j \\(f2b-.*\\)$/\\1/p"); do',
    '  echo "[面板] 移除 INPUT 跳转规则 → $ch"',
    '  iptables -D INPUT -j "$ch" 2>/dev/null || true',
    'done',
    'iptables -S 2>/dev/null | grep -i f2b || echo "[面板] 已无 f2b 残留规则"',
    'echo "=== 清理面板托管的 fail2ban 配置与状态 ==="',
    'for f in /opt/glass-panel/data/fail2ban-sites.json /opt/glass-panel/data/fail2ban-services.json \\',
    '         /opt/glass-panel/data/fail2ban-whitelist.json /opt/glass-panel/data/fail2ban-blacklist.json \\',
    '         /opt/glass-panel/data/fail2ban-blacklist.log \\',
    '         /etc/fail2ban/filter.d/panel-blacklist.conf /etc/fail2ban/filter.d/panel-nginx-404.conf; do',
    '  if [ -e "$f" ]; then',
    '    echo "[面板] 删除 $f"',
    '    rm -f "$f"',
    '  fi',
    'done',
  ];
}

// 源码编译 / pip 安装 / Node.js 预编译包对应的具体版本号（用于安装成功后写标记文件），其它返回空
function markerVersionFor(key, version) {
  const m = /^官方:(.+)$/.exec(String(version || ''));
  if (!m) return '';
  const release = m[1];
  if (key === 'nodejs') return /^\d+\.\d+\.\d+$/.test(release) ? release : '';
  if ((SOURCE_BUILD[key] || {})[release]) return SOURCE_BUILD[key][release];
  const pip = (PIP_INSTALL[key] || {})[release];
  if (pip) return pip.split('==')[1] || '';
  return '';
}

// 包管理器安装的软件：dnf remove 只删包内文件，不会删运行时产生的目录（数据/配置/日志/缓存）。
// 这些残留会在重装时引发问题（典型：MySQL 旧数据目录导致降级失败、服务启动不了），故卸载时一并清理。
const UNINSTALL_DIRS = {
  nginx: ['/etc/nginx', '/var/log/nginx', '/var/cache/nginx', '/var/lib/nginx', '/var/www'],
  mysql: [
    '/var/lib/mysql',
    '/var/lib/mysql.bak.*',
    '/var/lib/mysql-files',
    '/var/log/mysqld.log',
    '/var/run/mysqld',
    '/etc/my.cnf',
    '/etc/my.cnf.d',
  ],
  redis: ['/etc/redis', '/etc/redis.conf', '/var/lib/redis', '/var/log/redis', '/var/run/redis'],
  supervisor: [
    '/etc/supervisord.conf',
    '/etc/supervisord.d',
    '/var/lib/supervisor',
    '/var/log/supervisor',
    '/var/run/supervisor',
  ],
  php: [],
  ffmpeg: [],
  fail2ban: ['/etc/fail2ban', '/var/lib/fail2ban', '/var/log/fail2ban.log', '/run/fail2ban'],
};

// 卸载时清理应用运行时目录（数据/配置/日志/缓存）
function runtimeCleanupLines(key) {
  const dirs = UNINSTALL_DIRS[key] || [];
  if (!dirs.length) return [];
  return [
    'echo "=== 清理运行时目录（数据/配置/日志/缓存）==="',
    ...dirs.map((d) => `echo "[面板] 删除 ${d}"`),
    `rm -rf ${dirs.join(' ')} 2>/dev/null || true`,
    'echo "[面板] 运行时目录清理完成"',
  ];
}

// 源码编译 / pip 安装产物的清理脚本片段（含停止服务、删除目录与标记）
function compiledCleanupLines(key) {
  const marker = readMarker(key);
  if (!marker) return [];
  const linkHelper = [
    'clean_link() {',
    '  dir="$1"; shift',
    '  for b in "$@"; do',
    '    if [ -L "$dir/$b" ] && [ ! -e "$dir/$b" ]; then rm -f "$dir/$b"; fi',
    '  done',
    '}',
  ];
  const unit = compiledServiceName(key, marker);
  const bodies = {
    php: [
      'echo "[面板] 停止并移除所有源码编译的 PHP-FPM 服务"',
      "for u in $(systemctl list-unit-files 'php-fpm-*.service' --no-legend 2>/dev/null | awk '{print $1}'); do",
      '  systemctl stop "$u" 2>/dev/null || true',
      '  systemctl disable "$u" 2>/dev/null || true',
      '  rm -f "/etc/systemd/system/$u"',
      '  rm -rf "/etc/systemd/system/$u.d"',
      'done',
      'systemctl daemon-reload',
      'echo "[面板] 删除编译目录 /usr/local/php"',
      'rm -rf /usr/local/php',
      'echo "[面板] 删除编译工作目录 /opt/phpbuild"',
      'rm -rf /opt/phpbuild',
    ],
    redis: [
      `echo "[面板] 停止并移除服务 ${unit}"`,
      `systemctl stop ${unit} 2>/dev/null || true`,
      `systemctl disable ${unit} 2>/dev/null || true`,
      `rm -f /etc/systemd/system/${unit}.service`,
      `rm -rf /etc/systemd/system/${unit}.service.d`,
      'systemctl daemon-reload',
      `echo "[面板] 删除编译目录与配置/数据目录"`,
      `rm -rf /usr/local/redis/${marker} /etc/redis-${marker} /var/lib/redis-${marker} /var/log/redis-${marker}`,
      `echo "[面板] 删除编译工作目录 /opt/redisbuild/redis-${marker}"`,
      `rm -rf /opt/redisbuild/redis-${marker}`,
      'echo "[面板] 清理软链接"',
      'clean_link /usr/bin redis-cli redis-server redis-sentinel',
    ],
    supervisor: [
      'echo "[面板] 停止并移除服务 supervisord"',
      'systemctl stop supervisord 2>/dev/null || true',
      'systemctl disable supervisord 2>/dev/null || true',
      'rm -f /etc/systemd/system/supervisord.service',
      'systemctl daemon-reload',
      'echo "[面板] 卸载 pip 包 supervisor"',
      'pip3 uninstall -y supervisor >/dev/null 2>&1 || true',
      'rm -f /etc/supervisord.conf /etc/systemd/system/supervisord.service.d',
      'echo "[面板] 清理软链接"',
      'clean_link /usr/bin supervisord supervisorctl',
    ],
    ffmpeg: [
      'echo "[面板] 删除编译目录 /usr/local/ffmpeg"',
      'rm -rf /usr/local/ffmpeg',
      'echo "[面板] 删除编译工作目录 /opt/ffmpegbuild"',
      'rm -rf /opt/ffmpegbuild',
      'echo "[面板] 清理软链接"',
      'clean_link /usr/local/bin ffmpeg ffprobe',
    ],
    fail2ban: [
      `echo "[面板] 停止并移除服务 ${unit}"`,
      `systemctl stop ${unit} 2>/dev/null || true`,
      `systemctl disable ${unit} 2>/dev/null || true`,
      `rm -f /etc/systemd/system/${unit}.service`,
      'systemctl daemon-reload',
      'echo "[面板] 卸载 python 安装包与命令"',
      // python 包装在系统 purelib（--install-lib 指定），/usr/local 是历史写法，两处都清
      'rm -rf /usr/local/lib/python3.*/site-packages/fail2ban* /usr/lib/python3.*/site-packages/fail2ban* 2>/dev/null || true',
      'rm -f /usr/local/bin/fail2ban-client /usr/local/bin/fail2ban-server /usr/local/bin/fail2ban-regex 2>/dev/null || true',
      `echo "[面板] 删除编译工作目录 /opt/fail2banbuild/fail2ban-${marker}"`,
      `rm -rf /opt/fail2banbuild/fail2ban-${marker}`,
      'echo "[面板] 清理软链接"',
      'clean_link /usr/local/bin fail2ban-client fail2ban-server fail2ban-regex',
    ],
  };
  const body = bodies[key];
  if (!body) return [];
  const lines = [
    `echo "=== 清理源码编译产物（版本 ${marker}）==="`,
    ...body,
    `echo "[面板] 删除版本标记文件"`,
    `rm -f ${INSTALL_MARKERS[key]}`,
  ];
  // php 无需处理软链接，其余工具用 clean_link 清理失效链接
  return key === 'php' ? lines : [...linkHelper, ...lines];
}

// 更新后处理：迁移配置/数据 → 重启服务 → 清理旧版本目录
function buildPostUpdateScript(key, from, to) {
  const lines = ['', 'echo "=== 迁移配置并重启服务 ==="'];
  if (key === 'php') {
    lines.push(`[ -f "/usr/local/php/${from}/etc/php.ini" ] && cp -f "/usr/local/php/${from}/etc/php.ini" "/usr/local/php/${to}/etc/php.ini" || true`);
    lines.push(`[ -d "/usr/local/php/${from}/etc/php-fpm.d" ] && cp -rf "/usr/local/php/${from}/etc/php-fpm.d/." "/usr/local/php/${to}/etc/php-fpm.d/" || true`);
  }
  if (key === 'redis') {
    lines.push(`[ -d "/var/lib/redis-${from}" ] && cp -a "/var/lib/redis-${from}/." "/var/lib/redis-${to}/" || true`);
  }
  const service = key === 'supervisor' ? 'supervisord' : compiledServiceName(key, to);
  if (service) lines.push(`systemctl restart ${service} || echo "[警告] 服务 ${service} 重启失败"`);
  const oldBin = {
    php: `/usr/local/php/${from}`,
    redis: `/usr/local/redis/${from}`,
    ffmpeg: `/usr/local/ffmpeg/${from}`,
  }[key];
  if (oldBin) lines.push(`rm -rf ${oldBin}`);
  return lines.join('\n');
}

// 根据所选版本生成对应的安装脚本与任务名
async function buildInstallScript(key, version, config = {}) {
  const app = APPS.find((a) => a.key === key);
  if (!app) throw new Error('未知应用');

  // 3x-ui：支持两种安装源（GitHub 官方 / 面板集成缓存）
  if (key === '3x-ui') {
    let tag = version;
    if (!tag || tag === 'latest') tag = await fetch3xuiLatest();
    if (!tag) throw new Error('无法获取 3x-ui 最新版本');
    const port = String(config.port || readXuiPort() || '2255');
    const source = String(config.source || 'github');

    if (source === 'panel') {
      // 面板集成安装：使用本地缓存，不依赖 GitHub 网络
      if (!is3xuiCached(tag)) {
        throw new Error(`版本 ${tag} 尚未缓存到面板，请在安装弹窗中点击「同步缓存」，或使用「一键同步最近五个版本」下载后重试`);
      }
      return { script: build3xuiLocalInstallScript(tag, port), label: `安装 3x-ui ${tag}（面板集成）` };
    }
    // GitHub 官方安装
    return { script: build3xuiInstallScript(tag, port), label: `安装 3x-ui ${tag}` };
  }

  // Gogs：GitHub Release 二进制包，安装与更新共用同一脚本（保留配置与仓库数据）
  if (key === 'gogs') {
    let tag = version;
    if (!tag || tag === 'latest') tag = await fetchGogsLatest();
    if (!tag) throw new Error('无法获取 Gogs 最新版本');
    const port = String(config.port || readGogsPort() || GOGS_DEFAULT_PORT);
    const downloadUrl = await fetchGogsDownloadUrl(tag, await detectGoArch());
    return { script: buildGogsInstallScript(tag, port, downloadUrl), label: `安装 Gogs ${String(tag).replace(/^v/, '')}` };
  }

  // Node.js：官方预编译包，版本形如 官方:24.11.0
  if (key === 'nodejs') {
    const selected = /^官方:(.+)$/.exec(String(version || ''));
    let target = selected ? selected[1] : '';
    if (!target || target === 'latest') {
      const releases = await fetchNodeReleases();
      if (!releases.length) throw new Error('无法获取 Node.js 版本列表');
      target = releases[0].version;
    }
    if (!/^\d+\.\d+\.\d+$/.test(target)) throw new Error('Node.js 版本号格式不正确');
    return { script: buildNodeInstallScript(target), label: `安装 Node.js ${target}` };
  }

  const pkg = detectPkgManager();
  const officialSelected = /^官方:(.+)$/.exec(String(version || ''));

  // PHP 必须指定具体版本：走系统源的 php-fpm 是单版本包，
  // 装第二个版本会顶掉已有版本，无法实现多版本并存
  if (key === 'php' && !officialSelected) {
    throw new Error('PHP 请选择具体版本（官方:8.1 ~ 官方:8.5），不支持安装单版本的 php-fpm 包');
  }

  if (officialSelected && app.hasOfficial) {
    const release = officialSelected[1];
    if (pkg !== 'dnf' && pkg !== 'yum') throw new Error('官方源当前仅支持 RHEL/dnf 系系统');
    // 无二进制包的版本优先走源码编译 / pip 安装（不触碰 dnf 仓库与模块流）
    if ((SOURCE_BUILD[key] || {})[release]) {
      if (key === 'php') return { script: buildPhpCompileScript(release, SOURCE_BUILD.php[release]), label: `编译安装 PHP ${SOURCE_BUILD.php[release]}` };
      if (key === 'redis') return { script: buildRedisCompileScript(SOURCE_BUILD.redis[release]), label: `编译安装 Redis ${SOURCE_BUILD.redis[release]}` };
      if (key === 'ffmpeg') return { script: buildFfmpegCompileScript(SOURCE_BUILD.ffmpeg[release]), label: `编译安装 FFmpeg ${SOURCE_BUILD.ffmpeg[release]}` };
      if (key === 'fail2ban') return { script: buildFail2banCompileScript(SOURCE_BUILD.fail2ban[release]), label: `编译安装 Fail2ban ${SOURCE_BUILD.fail2ban[release]}` };
    }
    if ((PIP_INSTALL[key] || {})[release]) {
      return { script: buildSupervisorInstallScript(PIP_INSTALL.supervisor[release]), label: `pip 安装 Supervisor ${PIP_INSTALL.supervisor[release]}` };
    }
    const configure = { nginx: official.configureNginx, mysql: official.configureMysql, php: official.configurePhp };
    const cfg = await configure[key](release);
    // PHP 走 remi 并行包（php84-php-fpm）而非固定的 php-fpm，
    // 才能让多个版本各自安装到 /opt/remi/phpXY 并独立启动
    const binName = key === 'php' ? official.phpParallelPackage(release) : (app.officialPackage || app.package);
    const phpService = key === 'php' ? `php${String(release).replace('.', '')}-fpm` : app.service;
    const cmd = pkg === 'dnf' ? 'dnf' : 'yum';
    const srcOpts = key === 'php'
      ? (cfg.dnfArgs || []).join(' ')
      : `--setopt=${cfg.repo}.priority=1 --enablerepo=${cfg.repo}`;
    const installLine = key === 'php'
      ? `${cmd} ${srcOpts} install -y ${binName}`
      : `${cmd} install -y ${srcOpts} ${binName}`;
    // 依赖预检：与真实安装同源同包，仅做事务测试不落盘
    const precheckLine = key === 'php'
      ? `${cmd} ${srcOpts} -y --setopt=tsflags=test install ${binName}`
      : `${cmd} install -y --setopt=tsflags=test ${srcOpts} ${binName}`;
    // 预检失败时回退到系统发行版源（排除面板托管的官方源）。
    // PHP 必须回退到同名的并行包：回退到 php-fpm 会变成单版本安装，
    // 直接顶掉已安装的其它 PHP 版本，与多版本共存的目标相悖。
    const repos = official.officialRepoIds(key);
    const disable = key === 'php' ? official.allOfficialRepoIds().join(',') : repos.join(',');
    const fallbackPkg = key === 'php' ? binName : app.package;
    const fallbackLine = `${cmd} install -y ${disable ? `--disablerepo=${disable} ` : ''}${fallbackPkg}`;
    return {
      script: buildOfficialSourceInstallScript({
        precheckLine,
        installLine,
        fallbackLine,
        fallbackPkg,
        disable,
        service: phpService,
        key,
        preStartLines: key === 'php' ? phpPoolPortLines(release) : [],
      }),
      label: `安装 ${app.name} ${release}`,
    };
  }

  // 系统仓库版本
  const target = version && version !== 'latest' && version !== 'auto'
    ? (pkg === 'apt' ? `${app.package}=${version}` : `${app.package}-${version}`)
    : app.package;
  if (pkg === 'dnf' || pkg === 'yum') {
    // 显式禁用面板托管的官方源：否则系统包会与官方包混装（如 alinux 的 mysql-server
    // 依赖 mysql → 被解析到 mysql-community-client，与 mysql-server 同带
    // /usr/bin/mysql_migrate_keyring，导致 transaction test 冲突失败）
    const repos = official.officialRepoIds(key);
    const disable = repos.length ? `--disablerepo=${repos.join(',')} ` : '';
    return { script: buildPackageInstallScript(`${pkg} install -y ${disable}${target}`, app.service, key), label: `安装 ${app.name}` };
  }
  if (pkg === 'apt') {
    return { script: buildPackageInstallScript(`apt-get update && apt-get install -y ${target}`, app.service, key), label: `安装 ${app.name}` };
  }
  throw new Error('未检测到支持的包管理器');
}

function writeMarker(key, version) {
  const p = INSTALL_MARKERS[key];
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${version}\n`, 'utf8');
}

// 生成 Redis 源码编译安装脚本（官方仓库无 el9 的 redis 二进制包）
function buildRedisCompileScript(version) {
  const prefix = `/usr/local/redis/${version}`;
  const serviceUnit = compiledServiceName('redis', version);
  const confDir = `/etc/redis-${version}`;
  const dataDir = `/var/lib/redis-${version}`;
  const logDir = `/var/log/redis-${version}`;
  const port = 6380; // 与系统源 redis(6379) 并存
  return `#!/usr/bin/env bash
set -e
VERSION="${version}"
PREFIX="${prefix}"
WORK="/opt/redisbuild"
mkdir -p "\${WORK}"
cd "\${WORK}"
${buildMemGuardLines().join('\n')}
trap 'cleanup_build_swap' EXIT
if [ ! -f "redis-\${VERSION}.tar.gz" ]; then
  curl -fSL -o "redis-\${VERSION}.tar.gz" "https://download.redis.io/releases/redis-\${VERSION}.tar.gz"
fi
dnf -y install gcc gcc-c++ make >/dev/null
tar xzf "redis-\${VERSION}.tar.gz"
cd "redis-\${VERSION}"
if [ ! -f "\${PREFIX}/bin/redis-server" ]; then
  make -j"\$JOBS" MALLOC=libc
  make PREFIX="\${PREFIX}" install
fi

mkdir -p "${confDir}" "${dataDir}" "${logDir}"
if [ ! -f "${confDir}/redis.conf" ]; then
  cp redis.conf "${confDir}/redis.conf"
fi
sed -i "s#^port .*#port ${port}#" "${confDir}/redis.conf"
sed -i "s#^dir .*#dir ${dataDir}#" "${confDir}/redis.conf"
sed -i "s#^logfile .*#logfile ${logDir}/redis.log#" "${confDir}/redis.conf"
sed -i "s#^daemonize .*#daemonize no#" "${confDir}/redis.conf"
sed -i "s#^bind .*#bind 127.0.0.1#" "${confDir}/redis.conf" || true

cat > /etc/systemd/system/${serviceUnit}.service <<EOS
[Unit]
Description=Redis ${version}
After=network.target

[Service]
Type=simple
ExecStart=${prefix}/bin/redis-server ${confDir}/redis.conf
ExecStop=${prefix}/bin/redis-cli -p ${port} shutdown nosave
Restart=always
LimitNOFILE=10032

[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable ${serviceUnit} >/dev/null 2>&1 || true

# 面板统一按 /usr/bin 调用 redis-cli / redis-server，系统源未安装时才补链接
[ -e /usr/bin/redis-cli ] || ln -sf "${prefix}/bin/redis-cli" /usr/bin/redis-cli
[ -e /usr/bin/redis-server ] || ln -sf "${prefix}/bin/redis-server" /usr/bin/redis-server
[ -e /usr/bin/redis-sentinel ] || ln -sf "${prefix}/bin/redis-sentinel" /usr/bin/redis-sentinel

echo "${version}" > "${INSTALL_MARKERS.redis}"
echo "=== BUILD OK: Redis \${VERSION} → \${PREFIX} (端口 ${port}) ==="
"\${PREFIX}/bin/redis-server" --version
`;
}

// 生成 FFmpeg 源码编译安装脚本（官方只提供源码包）
// 编译任务内存护栏：小内存机器常驻服务占满内存时，gcc 会被 OOM killer 杀掉
// （"Killed signal terminated program cc1"）。编译前检测可用内存（含 swap），
// 不足 2.5G 时自动临时扩 4G swap，并把 make 并发压到按内存估算的安全值。
// 返回的行包含 JOBS 变量、cleanup_build_swap 函数；配合脚本内的
// trap 'cleanup_build_swap' EXIT 使用，编译结束或中断时自动释放临时 swap
function buildMemGuardLines() {
  return [
    'AVAIL_TOTAL_MB=$(free -m | awk \'/^Mem:/{a=$7}/^Swap:/{s=$4}END{print a+s}\')',
    'JOBS=$(( AVAIL_TOTAL_MB / 900 ))',
    '[ "$JOBS" -lt 1 ] && JOBS=1',
    'NCPU=$(nproc 2>/dev/null || echo 1)',
    '[ "$JOBS" -gt "$NCPU" ] && JOBS=$NCPU',
    'BUILD_SWAP=""',
    'if [ "$AVAIL_TOTAL_MB" -lt 2500 ]; then',
    '  for f in /opt/glass-panel-swapbuild /tmp/glass-panel-swapbuild; do',
    '    [ -d "${f%/*}" ] || continue',
    '    # 上次编译中断留下的临时 swap 直接接管，结束时统一释放',
    '    if swapon --show=NAME --noheadings 2>/dev/null | grep -qxF "$f"; then BUILD_SWAP="$f"; break; fi',
    '    echo "[面板] 可用内存不足（${AVAIL_TOTAL_MB}MB），临时增加 4G swap 用于编译"',
    '    if ! fallocate -l 4G "$f" 2>/dev/null; then dd if=/dev/zero of="$f" bs=1M count=4096 status=none; fi',
    '    if chmod 600 "$f" && mkswap "$f" >/dev/null 2>&1 && swapon "$f" 2>/dev/null; then',
    '      BUILD_SWAP="$f"',
    '      AVAIL_TOTAL_MB=$(free -m | awk \'/^Mem:/{a=$7}/^Swap:/{s=$4}END{print a+s}\')',
    '      JOBS=$(( AVAIL_TOTAL_MB / 900 ))',
    '      [ "$JOBS" -lt 1 ] && JOBS=1',
    '      [ "$JOBS" -gt "$NCPU" ] && JOBS=$NCPU',
    '      break',
    '    fi',
    '    rm -f "$f"',
    '  done',
    'fi',
    'echo "[面板] 编译并发：make -j$JOBS（可用内存 ${AVAIL_TOTAL_MB}MB / ${NCPU} 核）"',
    'cleanup_build_swap() {',
    '  if [ -n "$BUILD_SWAP" ]; then',
    '    if swapoff "$BUILD_SWAP" 2>/dev/null; then rm -f "$BUILD_SWAP"; echo "[面板] 临时 swap 已释放"; fi',
    '  fi',
    '}',
  ];
}

function buildFfmpegCompileScript(version) {
  const prefix = `/usr/local/ffmpeg/${version}`;
  return `#!/usr/bin/env bash
set -e
VERSION="${version}"
PREFIX="${prefix}"
WORK="/opt/ffmpegbuild"
mkdir -p "\${WORK}"
cd "\${WORK}"
${buildMemGuardLines().join('\n')}
trap 'cleanup_build_swap' EXIT
if [ ! -f "ffmpeg-\${VERSION}.tar.xz" ]; then
  curl -fSL -o "ffmpeg-\${VERSION}.tar.xz" "https://ffmpeg.org/releases/ffmpeg-\${VERSION}.tar.xz"
fi
dnf -y install gcc gcc-c++ make nasm yasm pkgconfig xz tar >/dev/null
# 有 x264/x265 则启用 H.264/H.265 编码，装不上就按基础版编译
EXTRA=""
dnf -y install x264-devel libx265-devel >/dev/null 2>&1 && EXTRA="--enable-gpl --enable-libx264 --enable-libx265" || EXTRA=""
# 每次全新解压：上次编译中断可能残留混合的 .o 文件
rm -rf "ffmpeg-\${VERSION}"
tar xf "ffmpeg-\${VERSION}.tar.xz"
cd "ffmpeg-\${VERSION}"
if [ ! -f "\${PREFIX}/bin/ffmpeg" ]; then
  ./configure --prefix="\${PREFIX}" --disable-doc \${EXTRA}
  make -j"\$JOBS"
  make install
fi
ln -sf "\${PREFIX}/bin/ffmpeg" /usr/local/bin/ffmpeg
ln -sf "\${PREFIX}/bin/ffprobe" /usr/local/bin/ffprobe

echo "${version}" > "${INSTALL_MARKERS.ffmpeg}"
echo "=== BUILD OK: FFmpeg \${VERSION} → \${PREFIX} ==="
"\${PREFIX}/bin/ffmpeg" -version | head -1
`;
}

// 生成 Supervisor pip 安装脚本（系统仓库最高 4.2，4.3 需 pip）
function buildSupervisorInstallScript(pipSpec) {
  const version = pipSpec.split('==')[1] || pipSpec;
  return `#!/usr/bin/env bash
set -e
dnf -y install python3-pip >/dev/null 2>&1 || true
pip3 install --upgrade --no-cache-dir "${pipSpec}"

mkdir -p /etc/supervisord.d /var/log/supervisor /var/run/supervisor
if [ ! -f /etc/supervisord.conf ]; then
cat > /etc/supervisord.conf <<'EOS'
[unix_http_server]
file=/var/run/supervisor/supervisor.sock

[supervisord]
logfile=/var/log/supervisor/supervisord.log
pidfile=/var/run/supervisor/supervisord.pid
nodaemon=false

[supervisorctl]
serverurl=unix:///var/run/supervisor/supervisor.sock

[rpcinterface:supervisor]
supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface

[include]
files = /etc/supervisord.d/*.ini
EOS
fi

SUPERVISORD="\$(command -v supervisord || echo /usr/local/bin/supervisord)"
SUPERVISORCTL="\$(command -v supervisorctl || echo /usr/local/bin/supervisorctl)"
# 面板按 /usr/bin 路径调用，缺失时补链接
[ -e /usr/bin/supervisord ] || ln -sf "\$SUPERVISORD" /usr/bin/supervisord
[ -e /usr/bin/supervisorctl ] || ln -sf "\$SUPERVISORCTL" /usr/bin/supervisorctl

cat > /etc/systemd/system/supervisord.service <<EOS
[Unit]
Description=Supervisor process control system
After=network.target

[Service]
Type=forking
ExecStart=\$SUPERVISORD -c /etc/supervisord.conf
ExecStop=\$SUPERVISORCTL -c /etc/supervisord.conf shutdown
ExecReload=\$SUPERVISORCTL -c /etc/supervisord.conf reload
Restart=always

[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable supervisord >/dev/null 2>&1 || true

echo "${version}" > "${INSTALL_MARKERS.supervisor}"
echo "=== INSTALL OK: Supervisor \${VERSION} (pip) ==="
"\$SUPERVISORCTL" version
`;
}

// 核心软件定义：包名 + 对应 systemd 服务 + 管理端页面路径
// versions: 允许选择的安装版本候选（latest 表示跟随仓库默认）
const APPS = [
  {
    key: 'nginx',
    name: 'Nginx',
    desc: '高性能 Web 服务器 / 反向代理',
    package: 'nginx',
    officialPackage: 'nginx',
    hasOfficial: true,
    service: 'nginx',
    versionCmd: { nginx: ['-v'] },
    page: '/nginx',
    icon: 'Globe',
  },
  {
    key: 'php',
    name: 'PHP-FPM',
    desc: '动态脚本语言运行时',
    package: 'php-fpm',
    officialPackage: 'php-fpm',
    hasOfficial: true,
    service: 'php-fpm',
    versionCmd: { phpFpm: ['-v'] },
    page: '/php',
    icon: 'Server',
  },
  {
    key: 'mysql',
    name: 'MySQL',
    desc: '关系型数据库',
    package: 'mysql-server',
    officialPackage: 'mysql-community-server',
    hasOfficial: true,
    service: 'mysqld',
    versionCmd: { mysql: ['--version'] },
    page: '/mysql',
    icon: 'Database',
  },
  {
    key: 'redis',
    name: 'Redis',
    desc: '内存键值存储 / 缓存',
    package: 'redis',
    officialPackage: 'redis',
    hasOfficial: true,
    service: 'redis',
    versionCmd: { redisCli: ['--version'] },
    page: '/redis',
    icon: 'Cpu',
  },
  {
    key: 'supervisor',
    name: 'Supervisor',
    desc: '进程守护管理器',
    package: 'supervisor',
    officialPackage: 'supervisor',
    hasOfficial: true,
    service: 'supervisord',
    versionCmd: { supervisorctl: ['version'] },
    page: '/supervisor',
    icon: 'Activity',
  },
  {
    key: 'nodejs',
    name: 'Node.js',
    desc: 'JavaScript 运行时（独立安装，支持多版本）',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: null,
    versionCmd: null,
    page: '/nodejs',
    icon: 'Box',
  },
  {
    key: 'geth',
    name: 'Geth',
    desc: '以太坊执行层节点（私有链 RPC 服务）',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: 'geth',
    versionCmd: null,
    page: '/geth',
    icon: 'Box',
  },
  {
    key: 'ffmpeg',
    name: 'FFmpeg',
    desc: '音视频转码处理工具',
    package: 'ffmpeg',
    officialPackage: 'ffmpeg',
    hasOfficial: true,
    service: null,
    // 命令行工具无常驻服务，以二进制可执行性作为状态依据
    binaryCheck: 'ffmpeg',
    versionCmd: { ffmpeg: ['-version'] },
    page: null,
    icon: 'Film',
  },
  {
    key: 'fail2ban',
    name: 'Fail2ban',
    desc: 'SSH 防爆破，自动封禁恶意 IP',
    package: 'fail2ban',
    officialPackage: 'fail2ban',
    hasOfficial: true,
    service: 'fail2ban',
    versionCmd: { fail2banClient: ['--version'] },
    page: '/fail2ban',
    icon: 'Shield',
  },
  {
    key: 'docker',
    name: 'Docker',
    desc: '容器运行时',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: 'docker',
    versionCmd: null,
    page: null,
    icon: 'Box',
  },
  {
    key: 'gogs',
    name: 'Gogs',
    desc: '轻量级自托管 Git 服务',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: 'gogs',
    versionCmd: null,
    page: null,
    icon: 'GitBranch',
  },
  {
    key: '3x-ui',
    name: '3x-ui',
    desc: 'Xray 代理面板，支持多协议多用户管理',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: 'x-ui',
    versionCmd: null,
    page: null,
    icon: 'Box',
  },
  {
    key: 'system',
    name: '系统更新',
    desc: 'alinux4 系统软件包更新',
    package: null,
    officialPackage: null,
    hasOfficial: false,
    service: null,
    page: null,
    icon: 'RefreshCw',
    // 特殊应用：不对应具体软件包，只检查并安装系统发行版（alinux4）更新
    systemUpdate: true,
  },
];

// 系统发行版名（如 Alibaba Cloud Linux 4）
function osVersion() {
  try {
    const os = fs.readFileSync('/etc/os-release', 'utf8');
    return (os.match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || '';
  } catch (err) {
    return '';
  }
}

// 读取系统更新跳过清单：包名 → 上次更新时无法升级的候选版本
function readSystemUpdateSkip() {
  try {
    const out = {};
    for (const line of fs.readFileSync(SYSTEM_UPDATE_SKIP_FILE, 'utf8').split('\n')) {
      const [name, ver] = line.trim().split(/\s+/);
      if (name && ver) out[name] = ver;
    }
    return out;
  } catch (e) {
    return {};
  }
}

// 查询系统可用更新（dnf check-update：0=无更新，100=有更新，其他=失败）
async function checkSystemUpdates() {
  const pm = detectPkgManager();
  if (pm !== 'dnf' && pm !== 'yum') return { count: -1, packages: [] };
  const result = await run(pm, ['-q', 'check-update'], { timeout: 120000 });
  // 内核已升级未重启时 check-update 会输出 "Security: ..." 提示行（是重启提醒，
  // 不是可用更新）；因依赖冲突被跳过的包命中跳过清单时同样不计入
  const skip = readSystemUpdateSkip();
  const packages = (result.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('Obsoleting') && !l.startsWith('Security:'))
    .map((l) => l.split(/\s+/))
    .filter((c) => c.length >= 3 && skip[c[0]] !== c[1])
    .map((c) => c[0]);
  if (result.exitCode === 100) return { count: packages.length, packages };
  if (result.exitCode === 0) return { count: 0, packages: [] };
  return { count: -1, packages: [] };
}

function detectPkgManager() {
  if (fs.existsSync('/usr/bin/dnf')) return 'dnf';
  if (fs.existsSync('/usr/bin/yum')) return 'yum';
  if (fs.existsSync('/usr/bin/apt-get')) return 'apt';
  return 'unknown';
}

// 以系统包管理器安装记录判定软件是否真实安装（避免客户端二进制误判为 server 已装）
// 支持传入多个候选包名（如系统源包名 + 官方源包名），任一已装即视为已安装
async function isPackageInstalled(packageNames) {
  const names = Array.isArray(packageNames) ? packageNames : [packageNames];
  const pm = detectPkgManager();
  if (pm === 'unknown') return false;
  for (const name of names) {
    if (!name) continue;
    if (pm === 'dnf' || pm === 'yum') {
      // 用 rpm 本地查询，避免 dnf 并发锁/缓存导致的间歇性失败
      const result = await run('rpm', ['-q', name], { timeout: 60000 });
      if (result.exitCode === 0 && !/not installed/.test((result.stdout || result.stderr || '').trim())) return true;
    } else {
      // deb：dpkg -s 输出含 "Status: install ok installed"
      const result = await run('dpkg', ['-s', name], { timeout: 60000 });
      if (/^Status:\s+install ok installed/m.test(result.stdout)) return true;
    }
  }
  return false;
}

function parseRpmVersions(stdout) {
  const lines = stdout.split('\n');
  const map = {};
  for (const line of lines) {
    const m = line.match(/^(\S+)\s+(\S+)\s+(\S+)/);
    if (m) map[m[1].trim()] = map[m[1].trim()] || [];
  }
  return map;
}

// 查询某个包在仓库中的可用版本（按真实仓库数据）
async function listAppVersions(key) {
  const app = APPS.find((a) => a.key === key);
  if (!app) throw new Error('未知应用');
  // 系统更新不对应具体软件包，无版本可选
  if (app.systemUpdate) return { versionCmdBin: null, pkgVersionSyntax: 'dash', versions: [] };
  // 3x-ui：从 GitHub Release 拉取可选版本，同时标记哪些已缓存
  if (key === '3x-ui') {
    const releases = await fetch3xuiReleases();
    const cached = getCached3xuiVersions();
    // 面板仅集成最近 N 个版本；已缓存但不在最近的版本仍保留，保证离线可装
    const recent = releases.slice(0, XUI_INTEGRATED_COUNT);
    const versions = [...recent, ...cached.filter((v) => !recent.includes(v))];
    return {
      versionCmdBin: null,
      pkgVersionSyntax: 'dash',
      versions: versions.length ? versions : [],
      cached,
    };
  }
  // Gogs：从 GitHub Release 拉取可选版本
  if (key === 'gogs') {
    return {
      versionCmdBin: null,
      pkgVersionSyntax: 'dash',
      versions: await fetchGogsReleases(),
    };
  }
  // Node.js：官方 LTS 版本（每个主版本取最新补丁）
  if (key === 'nodejs') {
    const releases = await fetchNodeReleases();
    return {
      versionCmdBin: null,
      pkgVersionSyntax: 'dash',
      versions: releases.map((r) => `官方:${r.version}`),
    };
  }
  const pkg = detectPkgManager();
  let versions = [];
  let result;
  if (pkg === 'dnf' || pkg === 'yum') {
    const cmd = pkg === 'dnf' ? 'dnf' : 'yum';
    result = await run(cmd, ['--showduplicates', 'list', 'available', app.package], { timeout: 60000 });
    const perPkg = parseRpmVersions(result.stdout);
    // 从每个相同包名中提取版本号（第二列）
    versions = (result.stdout || '')
      .split('\n')
      .map((l) => { const m = l.match(/^(\S+)\s+([0-9][^\s]*)/); return m ? m[2].trim() : null; })
      .filter(Boolean);
    versions = [...new Set(versions)];
  } else if (pkg === 'apt') {
    result = await run('aptCache', ['madison', app.package], { timeout: 60000 });
    versions = (result.stdout || '')
      .split('\n')
      .map((l) => { const m = l.match(/^\S+\|\s*([^\s]+)/); return m ? m[1].trim() : null; })
      .filter(Boolean);
  }
  // 保证始终包含跟随默认的选项
  const officialVersions = app.hasOfficial ? official.getOfficialVersions(app.key) : [];
  // 安装弹窗默认选中第一项：PHP 倒序让最新版本排在最前。
  // PHP 只暴露官方并行包版本，系统源的 php-fpm 是单版本包，不能用于多版本安装
  const orderedOfficial = key === 'php' ? [...officialVersions].reverse() : officialVersions;
  const merged = key === 'php'
    ? orderedOfficial.map((v) => `官方:${v}`)
    : [...versions, ...orderedOfficial.map((v) => `官方:${v}`)];
  return { versionCmdBin: null, pkgVersionSyntax: pkg === 'apt' ? 'equals' : 'dash', versions: [...new Set(merged)] };
}

async function getServiceStatus(service) {
  const result = await run('systemctl', ['is-active', service]);
  return result.exitCode === 0 ? result.stdout.trim() : 'inactive';
}

// 无 systemd 服务的命令行工具（如 ffmpeg）：以二进制可执行性作为运行状态
async function getBinaryStatus(cmd) {
  const result = await run(cmd, ['-version']);
  return result.exitCode === 0 ? 'running' : 'inactive';
}

async function getInstalledVersion(key) {
  const app = APPS.find((a) => a.key === key);
  if (!app) return '';
  // 源码编译 / pip 安装的版本优先读取标记文件（如 PHP 8.5.10、Redis 8.0.6）
  const marked = readMarker(app.key);
  if (marked) return marked;
  if (!app.versionCmd) return '';
  const [cmd, args] = Object.entries(app.versionCmd)[0];
  const result = await run(cmd, args);
  // 仅在命令真正成功（exitCode 0）时才读取版本，避免把错误提示误当版本
  if (result.exitCode !== 0) return '';
  const text = (result.stdout || result.stderr).trim();
  const first = text.split('\n')[0] || '';
  // 各软件版本输出格式不同，提取纯版本号
  const patterns = {
    php: /PHP\s+([\d.]+)/,
    nginx: /nginx\/([\d.]+)/,
    mysql: /Ver\s+([\d.]+)/,
    redis: /([\d]+\.[\d]+\.[\d]+)/,
    supervisor: /([\d]+\.[\d]+\.[\d]+)/,
    ffmpeg: /ffmpeg version ([\d.]+)/,
    fail2ban: /Fail2[Bb]an v([\d.]+)/,
  };
  const m = (patterns[app.key] || /([\d]+\.[\d]+\.[\d]+)/).exec(text);
  if (m) return m[1];
  return first;
}

async function listApps() {
  const pkg = detectPkgManager();
  const apps = [];
  for (const app of APPS) {
    // 3x-ui 已下架：不在应用中心显示安装卡片（已装服务器的卸载入口走系统服务管理）
    if (app.key === '3x-ui') continue;
    // 系统更新卡片：只统计可用更新数量，不涉及服务与包安装状态
    if (app.systemUpdate) {
      const info = await checkSystemUpdates();
      apps.push({
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: '',
        page: null,
        icon: app.icon,
        hasService: false,
        systemUpdate: true,
        installed: true,
        version: osVersion(),
        status: info.count > 0 ? `${info.count} 个可用更新` : '已是最新',
        updateCount: info.count,
        updateAvailable: info.count > 0,
        latestVersion: '',
        jobRunning: jobService.isRunning(app.key),
      });
      continue;
    }
    // Docker：仅展示系统已安装的 Docker，不提供面板内安装/卸载入口
    if (app.key === 'docker') {
      const ver = await run('docker', ['--version']);
      if (ver.exitCode !== 0) continue;
      const version = (ver.stdout || '').match(/(\d+\.\d+\.\d+)/)?.[1] || '';
      apps.push({
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: '',
        page: null,
        icon: app.icon,
        hasService: true,
        installed: true,
        version,
        status: await getServiceStatus(app.service),
        updateAvailable: false,
        latestVersion: '',
        jobRunning: false,
        canManage: false,
      });
      continue;
    }
    // Gogs：GitHub Release 管理的独立 systemd 服务
    if (app.key === 'gogs') {
      const marker = readMarker(app.key);
      // 以版本标记为准：安装中途失败（如端口占用）不会留下「已安装但不可用」的假状态
      const installed = !!marker;
      const status = installed ? await getServiceStatus(app.service) : 'inactive';
      let latestVersion = '';
      let updateAvailable = false;
      if (marker) {
        try {
          latestVersion = (await fetchGogsLatest()).replace(/^v/, '');
          updateAvailable = !!latestVersion && compareVersions(latestVersion, marker) > 0;
        } catch (e) {
          // 网络异常时不影响卡片展示
        }
      }
      const host = readGogsHost();
      const port = readGogsPort();
      apps.push({
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: app.package,
        page: app.page,
        icon: app.icon,
        hasService: true,
        installed,
        version: marker || '',
        status,
        updateAvailable,
        latestVersion: updateAvailable ? latestVersion : '',
        jobRunning: jobService.isRunning(app.key),
        port: installed ? port : undefined,
        openUrl: installed && host ? `http://${host}:${port}/` : '',
      });
      continue;
    }
    // 3x-ui：基于 GitHub Release 管理，使用独立 systemd 服务 x-ui
    if (app.key === '3x-ui') {
      const marker = readMarker(app.key);
      const status = await getServiceStatus(app.service);
      let updateAvailable = false;
      let latestVersion = '';
      if (marker) {
        try {
          latestVersion = await fetch3xuiLatest();
          updateAvailable = !!latestVersion && compareVersions(latestVersion.replace(/^v/, ''), marker.replace(/^v/, '')) > 0;
        } catch (e) {
          // 忽略网络错误
        }
      }
      const installed = !!marker || fs.existsSync('/usr/local/x-ui/x-ui');
      const xuiPort = readXuiPort();
      const gateway = read3xuiGateway();
      const accessHost = readXuiAccessHost();
      // 有反代网关用网关域名；否则用安装脚本记录的真实 IP:端口（不用面板域名拼接）
      const rawBase = gateway && gateway.basePath ? String(gateway.basePath).replace(/^\/+|\/+$/g, '') : '';
      const basePath = rawBase ? `/${rawBase}` : '';
      const openUrl = gateway && gateway.domain
        ? `${gateway.scheme || 'https'}://${gateway.domain}${basePath}/`
        : (installed && accessHost ? `http://${accessHost}/` : '');
      const item = {
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: app.package,
        page: app.page,
        icon: app.icon,
        hasService: true,
        installed,
        version: marker || '',
        status,
        updateAvailable,
        latestVersion: updateAvailable ? latestVersion : '',
        jobRunning: jobService.isRunning(app.key),
        port: installed ? xuiPort : undefined,
        openUrl,
      };
      applyIgnoredUpdate(item, latestVersion);
      apps.push(item);
      continue;
    }

    // Node.js：面板托管的官方预编译运行时，无 systemd 服务
    if (app.key === 'nodejs') {
      const marker = readMarker(app.key);
      let latestVersion = '';
      let updateAvailable = false;
      if (marker) {
        try {
          const major = marker.split('.')[0];
          const hit = (await fetchNodeReleases()).find((r) => String(r.major) === major);
          latestVersion = hit ? hit.version : '';
          updateAvailable = !!latestVersion && compareVersions(latestVersion, marker) > 0;
        } catch (e) {
          // 网络异常时不影响卡片展示
        }
      }
      const item = {
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: '',
        page: app.page,
        icon: app.icon,
        hasService: false,
        installed: !!marker,
        version: marker || '',
        status: 'inactive',
        updateAvailable,
        latestVersion: updateAvailable ? latestVersion : '',
        jobRunning: jobService.isRunning(app.key),
        runtimePath: marker ? `${NODEJS_ROOT}/current/bin/node` : '',
      };
      applyIgnoredUpdate(item, latestVersion);
      apps.push(item);
      continue;
    }

    // Geth：系统已安装的以太坊节点，由 systemd 托管，面板仅提供状态与管理页
    if (app.key === 'geth') {
      const info = await gethService.getSummary();
      if (!info.installed) continue;
      apps.push({
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: '',
        page: app.page,
        icon: app.icon,
        hasService: true,
        installed: true,
        version: info.version || '',
        status: info.status || 'inactive',
        updateAvailable: false,
        latestVersion: '',
        jobRunning: false,
        canManage: false,
      });
      continue;
    }

    // PHP：支持多版本并存（源码编译 + remi 并行包），
    // 以实际安装的所有版本为准，而不是单一标记文件，
    // 否则装了第二个版本后卡片仍只显示第一个版本，也无法再进入安装。
    if (app.key === 'php') {
      const versions = await phpService.listVersions();
      const marker = readMarker(app.key);
      const target = marker ? latestTargetVersion(app.key, marker) : '';
      const updateAvailable = !!target && compareVersions(target, marker) > 0;
      const installed = versions.length > 0;
      const running = versions.some((v) => v.status === 'active');
      const item = {
        key: app.key,
        name: app.name,
        desc: app.desc,
        package: app.package,
        page: app.page,
        icon: app.icon,
        hasService: true,
        installed,
        version: versions.map((v) => v.version).join(' / '),
        status: running ? 'active' : 'inactive',
        updateAvailable,
        latestVersion: updateAvailable ? target : '',
        jobRunning: jobService.isRunning(app.key),
        multiVersion: true,
      };
      applyIgnoredUpdate(item, target);
      apps.push(item);
      continue;
    }

    // 源码编译安装的软件走独立 systemd 服务（php → php-fpm-8.5，redis → redis-8.0）
    let marker = readMarker(app.key);
    const service = (marker && compiledServiceName(app.key, marker)) || app.service;
    const statusSource = service
      ? getServiceStatus(service)
      : app.binaryCheck
        ? getBinaryStatus(app.binaryCheck)
        : Promise.resolve('inactive');
    const [status, version, pkgInstalled] = await Promise.all([
      statusSource,
      getInstalledVersion(app.key),
      isPackageInstalled([app.package, app.officialPackage]),
    ]);
    // 系统中存在可运行的二进制但没有安装标记（手动安装/卸载中断的残留）：
    // 补写标记让「更新 / 卸载」入口可用，卡片状态与实际一致（当前仅 ffmpeg）
    if (!marker && version && /^\d+(\.\d+)+$/.test(version) && app.binaryCheck) {
      writeMarker(app.key, version);
      marker = version;
    }
    // 源码编译 / pip 安装的软件没有 rpm 记录，以版本标记文件为准
    const installed = !!marker || pkgInstalled;
    // 源码编译/pip 安装且配置了更高版本 → 面板内可更新
    const target = marker ? latestTargetVersion(app.key, marker) : '';
    const updateAvailable = !!target && compareVersions(target, marker) > 0;
    const item = {
      key: app.key,
      name: app.name,
      desc: app.desc,
      package: app.package,
      page: app.page,
      icon: app.icon,
      hasService: !!(service || app.binaryCheck),
      installed,
      version: version || '',
      status,
      updateAvailable,
      latestVersion: updateAvailable ? target : '',
      // 后台任务状态（页面刷新后可据此恢复「安装中」与终端入口）
      jobRunning: jobService.isRunning(app.key),
    };
    applyIgnoredUpdate(item, target);
    apps.push(item);
  }
  withInstallTimes(apps, await getPackageInstallTimes());
  return { pkg, apps };
}

// ---- 对外任务接口：安装 / 更新 / 卸载均后台执行，前端轮询 /apps/job/:key 查看终端输出 ----

// 安装
async function startInstall(key, version = '', config = {}) {
  const app = APPS.find((a) => a.key === key);
  if (!app) throw new Error('未知应用');
  if (app.systemUpdate) throw new Error('系统更新无需安装，请直接点击更新');
  if (key === 'docker') throw new Error('Docker 由系统维护，面板仅展示运行状态');
  if (key === 'geth') throw new Error('Geth 由系统维护，面板仅提供状态查看与服务控制');
  if (jobService.isRunning(key)) throw new Error(`${app.name} 正在执行任务中，请等待当前任务完成`);
  // 3x-ui：可选自动反代 + SSL 签发，域名格式提前校验，避免安装完成才发现配置错误
  const domain = key === '3x-ui' ? String(config.domain || '').trim() : '';
  const wantSsl = key === '3x-ui' && config.ssl !== false && config.ssl !== 'false';
  if (domain && !/^[a-zA-Z0-9][\w\-.]*[a-zA-Z0-9]$/.test(domain)) {
    throw new Error('域名格式不正确，请输入如 xui.example.com');
  }
  const port = String(config.port || 2255).trim() || '2255';
  // Node.js 选 latest 时先解析成具体版本，安装成功后据此写版本标记
  let effectiveVersion = version;
  if (key === 'nodejs' && (!version || version === 'latest')) {
    const releases = await fetchNodeReleases();
    if (!releases.length) throw new Error('无法获取 Node.js 版本列表');
    effectiveVersion = `官方:${releases[0].version}`;
  }
  const { script, label } = await buildInstallScript(key, effectiveVersion, config);
  // 源码编译 / pip 安装成功后写入版本标记，供面板识别已安装版本与服务名
  const markerVersion = markerVersionFor(key, effectiveVersion);
  return jobService.start({
    key,
    label,
    script,
    onDone: async (code) => {
      if (code === 0 && markerVersion) {
        // PHP 多版本并存时标记只保留最高版本，避免装低版本后覆盖掉升级基线；
        // Node.js 是单运行时（current 指向最后一次安装），标记需跟随安装版本
        const prev = readMarker(key);
        if (key === 'nodejs' || !prev || compareVersions(markerVersion, prev) >= 0) writeMarker(key, markerVersion);
      }
      // 3x-ui 安装成功后：按配置自动创建 nginx 反代站点并签发 SSL
      if (code === 0 && key === '3x-ui' && domain) {
        await setupXuiGateway(key, port, domain, wantSsl);
      }
      // Gogs 安装/更新成功后：放行实际使用的 HTTP 与内置 SSH 端口
      if (code === 0 && key === 'gogs') {
        await ensureFirewallPort(readGogsPort());
        await ensureFirewallPort('3022');
      }
    },
  });
}

// 3x-ui 安装成功后：自动创建 nginx 反代站点（域名 -> 127.0.0.1:面板端口）并可选签发 SSL
async function setupXuiGateway(jobKey, rawPort, domain, wantSsl) {
  const port = String(rawPort || '').trim() || '2255';
  const siteName = 'xui-panel';
  const log = (text) => jobService.appendLogTo(jobKey, `\n[面板] ${text}\n`);
  // 面板已有该域名证书则直接复用，避免重复签发
  let certPath = '';
  let keyPath = '';
  if (wantSsl) {
    try {
      const certs = await sslService.listCertificates();
      const existing = certs.find((c) => c.domain === domain);
      if (existing) {
        certPath = existing.certPath;
        keyPath = existing.keyPath;
      }
    } catch (err) {
      // 枚举已有证书失败不阻塞安装，回退为 certbot 新签流程
    }
  }
  try {
    const result = await nginxService.createSite({
      name: siteName,
      serverName: domain,
      listen: '80',
      root: '',
      proxyPass: `http://127.0.0.1:${port}`,
      runDir: '',
      rewrite: 'none',
      type: 'html',
      ssl: wantSsl,
      email: '',
      createDb: false,
      certPath,
      keyPath,
    });
    // 复用或有新签成功才对外提供 https；签发失败时站点仍是纯 http，避免日志误导
    const sslOk = !!wantSsl && !!(result.ssl && result.ssl.success);
    const scheme = sslOk ? 'https' : 'http';
    const basePath = readXuiBasePath().replace(/^\/+|\/+$/g, '');
    const baseSuffix = basePath ? `/${basePath}/` : '/';
    write3xuiGateway({ domain, port: String(port), scheme, basePath });
    log(`自动反代已配置：${scheme}://${domain} -> http://127.0.0.1:${port}（站点 ${siteName}）`);
    log(`「打开面板」地址：${scheme}://${domain}${baseSuffix}`);
    if (wantSsl) {
      if (result.ssl && result.ssl.success) {
        log(result.ssl.reused
          ? `已直接复用面板现有证书：${domain}（nginx 443 + 80 跳转生效，无需重新签发）`
          : `SSL 证书签发成功：${domain}（certbot 已配置 80->443 强制跳转）`);
      } else if (result.ssl) {
        log('SSL 证书签发失败，请前往「网站 / SSL 证书」手动处理');
      } else {
        log('未找到可用于签发证书的域名，站点暂以 http 提供服务');
      }
    }
  } catch (err) {
    if (err && /站点配置已存在/.test(err.message)) {
      log(`nginx 站点 ${siteName} 已存在，跳过自动反代配置（如需修改请前往「网站」管理）`);
      return;
    }
    // 域名被本站其他站点占用时 nginx 会命中先加载的 server 块，反代会静默失效，
    // 明确提示用户去处理冲突站点，而不是给出一个「已配置」的假成功
    if (err && /域名冲突/.test(err.message)) {
      log(`自动反代未配置：${err.message}`);
      log('3x-ui 面板仍可通过服务器 IP 直接访问（应用中心「打开面板」按钮）');
      return;
    }
    throw err;
  }
}

// 更新（仅源码编译 / pip 安装的软件）
async function startUpdate(key) {
  const app = APPS.find((a) => a.key === key);
  if (!app) throw new Error('未知应用');
  if (jobService.isRunning(key)) throw new Error(`${app.name} 正在执行任务中，请等待当前任务完成`);
  // 系统更新：直接刷新元数据并升级系统所有软件包（非源码编译 / pip 安装）
  if (app.systemUpdate) {
    const pm = detectPkgManager();
    if (pm !== 'dnf' && pm !== 'yum') throw new Error('系统更新仅支持 dnf / yum 系发行版');
    const script = `#!/usr/bin/env bash
set -e
echo "=== 系统更新（${osVersion()}）==="
# 先拿到包管理器真实退出码，再执行 daemon-reload 收尾，最后以真实退出码结束。
# --skip-broken：第三方源（如 EPEL）与系统源存在个别包的依赖冲突时
# （alinux3 上 ImageMagick-libs 要求 LibRaw 0.19、系统源已升 0.21），
# 跳过冲突包继续更新其余软件包，避免单个冲突导致整个事务失败
UPDATE_RC=0
${pm} -y --refresh --skip-broken update || UPDATE_RC=$?
if [ "$UPDATE_RC" -ne 0 ]; then
  # EPEL 与系统源存在「最佳候选」类冲突时（alinux3 上 ImageMagick-libs 依赖
  # libraw_r.so.19，而系统源已把 LibRaw 升到 0.21），--skip-broken 不生效，
  # 需用 --nobest 允许冲突包本次暂不升级，其余软件包照常更新
  echo "[面板] 存在依赖冲突（--skip-broken 未解决），改用 --nobest 允许冲突包暂不升级"
  UPDATE_RC=0
  ${pm} -y --refresh --nobest update || UPDATE_RC=$?
fi
echo "=== 系统更新结束（${pm} 退出码 \${UPDATE_RC}）==="
# 升级 systemd / dbus / rpm 时，事务内 rpm scriptlet 常报
# "Reload daemon failed: Transport endpoint is not connected"（daemon 正被替换，时序性报错）。
# 这里在事务之外补一次 daemon-reload 让其收敛；失败通常是升级后 daemon 短暂不可用，重试一次。
if ! systemctl daemon-reload 2>/dev/null; then
  echo "[面板] daemon-reload 失败，2 秒后重试（systemd/dbus 升级后短暂不可用属正常现象）"
  sleep 2
  systemctl daemon-reload 2>/dev/null && echo "[面板] daemon-reload 重试成功" || echo "[面板] daemon-reload 仍失败，建议重启服务器"
else
  echo "[面板] systemd 配置已重新加载"
fi
LATEST_KERNEL=$(rpm -q kernel --qf '%{VERSION}-%{RELEASE}.%{ARCH}\\n' 2>/dev/null | sort -V | tail -1)
RUNNING_KERNEL=$(uname -r)
if [ -n "$LATEST_KERNEL" ] && [ "$LATEST_KERNEL" != "$RUNNING_KERNEL" ]; then
  echo "[面板] 已安装新内核 $LATEST_KERNEL，当前运行 $RUNNING_KERNEL，需重启服务器后生效"
fi
# 更新成功后，把 check-update 仍列出的包记录为跳过清单（依赖冲突暂无法升级，
# 下次检查不再计入可用更新；上游发布新版本后版本号变化会重新计入）
if [ "$UPDATE_RC" -eq 0 ]; then
  SKIP_TMP="/opt/glass-panel/data/.system-update-skip.tmp"
  mkdir -p /opt/glass-panel/data
  ${pm} -q check-update 2>/dev/null | awk 'NF && $1 != "Obsoleting" && $1 != "Security:" && NF >= 3 { print $1 " " $2 }' > "$SKIP_TMP" || true
  if [ -s "$SKIP_TMP" ]; then
    mv "$SKIP_TMP" ${SYSTEM_UPDATE_SKIP_FILE}
    echo "[面板] 以下包因依赖冲突本次暂无法升级，已从可用更新计数中排除（上游发新版后会重新提醒）："
    sed 's/^/    /' ${SYSTEM_UPDATE_SKIP_FILE}
  else
    rm -f "$SKIP_TMP" ${SYSTEM_UPDATE_SKIP_FILE}
    echo "[面板] 无残留未升级包"
  fi
fi
if [ "$UPDATE_RC" -ne 0 ]; then
  echo "[面板] ${pm} 返回非 0 退出码 $UPDATE_RC，请核对上方输出"
fi
exit "$UPDATE_RC"
`;
    return jobService.start({ key: app.key, label: '系统更新', script });
  }
  // Gogs：跟随 GitHub Release 更新，保留端口、配置与仓库数据
  if (key === 'gogs') {
    const installed = readMarker(key);
    if (!installed) throw new Error('Gogs 尚未安装');
    const latest = await fetchGogsLatest();
    if (!latest) throw new Error('无法获取 Gogs 最新版本');
    const target = latest.replace(/^v/, '');
    if (compareVersions(target, installed) <= 0) throw new Error(`Gogs 已是最新版本（${installed}）`);
    const downloadUrl = await fetchGogsDownloadUrl(latest, await detectGoArch());
    return jobService.start({
      key,
      label: `更新 Gogs 至 ${target}`,
      script: buildGogsInstallScript(latest, readGogsPort(), downloadUrl),
      onDone: async (code) => {
        if (code === 0) {
          await ensureFirewallPort(readGogsPort());
          await ensureFirewallPort('3022');
        }
      },
    });
  }
  // 3x-ui：跟随 GitHub Release 更新，保留当前端口
  if (key === '3x-ui') {
    const installed = readMarker(key);
    if (!installed) throw new Error('3x-ui 尚未安装');
    const target = await fetch3xuiLatest();
    if (!target) throw new Error('无法获取 3x-ui 最新版本');
    if (compareVersions(target.replace(/^v/, ''), installed.replace(/^v/, '')) <= 0) {
      throw new Error(`3x-ui 已是最新版本（${installed}）`);
    }
    const port = readXuiPort();
    return jobService.start({
      key,
      label: `更新 3x-ui 至 ${target}`,
      script: build3xuiInstallScript(target, port),
    });
  }
  // Node.js：在当前主版本内升级到最新补丁
  if (key === 'nodejs') {
    const installed = readMarker(key);
    if (!installed) throw new Error('Node.js 尚未安装');
    const major = installed.split('.')[0];
    const hit = (await fetchNodeReleases()).find((r) => String(r.major) === major);
    if (!hit) throw new Error(`未找到 Node.js ${major}.x 的最新版本`);
    if (compareVersions(hit.version, installed) <= 0) throw new Error(`Node.js 已是最新版本（${installed}）`);
    return jobService.start({
      key,
      label: `更新 Node.js 至 ${hit.version}`,
      script: buildNodeInstallScript(hit.version),
      onDone: async (code) => {
        if (code === 0) writeMarker(key, hit.version);
      },
    });
  }
  const installed = readMarker(key);
  if (!installed) {
    throw new Error(`${app.name} 不是源码编译 / pip 安装的，请通过安装功能或系统仓库更新`);
  }
  const target = latestTargetVersion(key, installed);
  if (!target) throw new Error(`${app.name} ${releaseOf(key, installed)} 尚未配置可更新版本`);
  if (compareVersions(target, installed) <= 0) throw new Error(`${app.name} 已是最新版本（${installed}）`);

  const release = releaseOf(key, installed);
  // PHP 更新走「新版本独立编译 + 配置迁移 + 成功后删除旧版本」的安全路径，
  // 避免编译失败时旧版本已被清理导致站点不可用
  if (key === 'php') {
    if (jobService.listRunning().some((j) => j.key.startsWith('php-update-'))) {
      throw new Error('PHP 版本更新任务正在进行中，请等待当前任务完成');
    }
    return jobService.start({
      key,
      label: `更新 ${app.name} 至 ${target}`,
      script: buildPhpUpdateScript(installed, target),
      onDone: async (code) => {
        if (code === 0) phpService.refreshCompileMarker();
      },
    });
  }
  let script;
  if (key === 'redis') script = buildRedisCompileScript(target);
  else if (key === 'ffmpeg') script = buildFfmpegCompileScript(target);
  else script = buildSupervisorInstallScript((PIP_INSTALL.supervisor || {})[release] || `supervisor==${target}`);
  script += buildPostUpdateScript(key, installed, target);

  return jobService.start({
    key,
    label: `更新 ${app.name} 至 ${target}`,
    script,
    onDone: async (code) => {
      if (code === 0) writeMarker(key, target);
    },
  });
}

// 卸载（含源码编译 / pip 安装产物的清理）
async function startUninstall(key) {
  const app = APPS.find((a) => a.key === key);
  if (!app) throw new Error('未知应用');
  if (app.systemUpdate) throw new Error('系统更新不支持卸载');
  if (key === 'geth') throw new Error('Geth 由系统维护，面板不提供卸载');
  if (jobService.isRunning(key)) throw new Error(`${app.name} 正在执行任务中，请等待当前任务完成`);
  // Gogs：二进制 + SQLite，卸载时清理程序、数据目录与标记
  if (key === 'gogs') {
    return jobService.start({
      key,
      label: `卸载 ${app.name}`,
      script: `#!/usr/bin/env bash\n${gogsUninstallLines().join('\n')}\n`,
    });
  }
  // 3x-ui：使用官方卸载清理逻辑
  if (key === '3x-ui') {
    return jobService.start({
      key,
      label: `卸载 ${app.name}`,
      script: xuiUninstallLines().join('\n') + '\n',
    });
  }
  // Node.js：只删除面板托管的运行时，系统 /usr/local/bin/node 保持不动
  if (key === 'nodejs') {
    const script = `#!/usr/bin/env bash
echo "=== 卸载 Node.js（面板托管的运行时）==="
rm -rf ${NODEJS_ROOT}
rm -f ${INSTALL_MARKERS.nodejs}
echo "[面板] 已删除 ${NODEJS_ROOT} 与版本标记"
echo "[面板] 系统 /usr/local/bin/node 未受影响"
echo "=== 卸载完成：Node.js ==="
`;
    return jobService.start({ key, label: `卸载 ${app.name}`, script });
  }
  const pkg = detectPkgManager();
  // 系统源包名与官方源包名都尝试卸载（如 mysql-server / mysql-community-server）
  const names = [...new Set([app.package, app.officialPackage].filter(Boolean))];
  const lines = ['#!/usr/bin/env bash'];
  // fail2ban 需先停服务并清理 iptables 封禁链：卸载后 f2b-* 链与 DROP 规则会残留
  if (key === 'fail2ban') lines.push(...fail2banUninstallLines());
  // PHP 可能同时装了多个并行版本（php81-php-fpm … php85-php-fpm），
  // 包名不固定，按模式一次性全部卸载
  if (key === 'php' && (pkg === 'dnf' || pkg === 'yum')) {
    lines.push('PHP_PKGS=$(rpm -qa "php*-php-fpm" 2>/dev/null || true)');
    lines.push('if [ -n "$PHP_PKGS" ]; then');
    lines.push('  echo "[面板] 卸载所有 PHP-FPM 版本包："');
    lines.push('  echo "$PHP_PKGS" | sed "s/^/  /"');
    lines.push(`  ${pkg} remove -y $PHP_PKGS || true`);
    lines.push('fi');
  }
  if (pkg === 'dnf' || pkg === 'yum') {
    // 先探测包是否由包管理器安装：源码编译 / pip 安装的应用没有对应 RPM，
    // 直接 dnf remove 会打印 "No match for argument" 等噪音，掩盖真正的清理过程
    for (const name of names) {
      lines.push(`if rpm -q ${name} >/dev/null 2>&1; then`);
      lines.push(`  echo "[面板] 从系统包管理器卸载 ${name}"`);
      lines.push(`  ${pkg} remove -y ${name} || true`);
      lines.push('else');
      lines.push(`  echo "[面板] 系统包管理器未安装 ${name}，跳过"`);
      lines.push('fi');
    }
  } else if (pkg === 'apt') {
    for (const name of names) {
      lines.push(`if dpkg -s ${name} >/dev/null 2>&1; then`);
      lines.push(`  echo "[面板] 从系统包管理器卸载 ${name}"`);
      lines.push(`  apt-get remove -y ${name} || true`);
      lines.push('else');
      lines.push(`  echo "[面板] 系统包管理器未安装 ${name}，跳过"`);
      lines.push('fi');
    }
  } else {
    throw new Error('未检测到支持的包管理器');
  }
  lines.push(...runtimeCleanupLines(key));
  lines.push(...compiledCleanupLines(key));
  lines.push(`echo "=== 卸载完成：${app.name} ==="`);
  return jobService.start({ key, label: `卸载 ${app.name}`, script: `${lines.join('\n')}\n` });
}

function getJob(key) {
  return jobService.snapshot(key);
}

function getRunningJobs() {
  return jobService.listRunning();
}

module.exports = {
  listApps,
  listAppVersions,
  startInstall,
  startUpdate,
  startPhpUpdate,
  getSourceBuildVersion,
  startUninstall,
  ignoreAppUpdate,
  resumeAppUpdate,
  getJob,
  getRunningJobs,
  sync3xuiPackage,
  sync3xuiLatest,
  fetch3xuiLatest,
  getCached3xuiVersions,
  is3xuiCached,
  INSTALL_MARKERS,
};
