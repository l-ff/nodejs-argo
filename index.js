'use strict';

const express = require('express');
const axios = require('axios');
const AdmZip = require('adm-zip');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { spawn, execFile } = require('child_process');
const net = require('net');
const { createProxyMiddleware } = require('http-proxy-middleware');

// -----------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------
const CONFIG = Object.freeze({
  runtimeDir: path.resolve(process.env.FILE_PATH || '.npm'),
  subscriptionPath: (process.env.SUB_PATH || 'sub').replace(/^\/+|\/+$/g, '') || 'sub',
  domain: process.env.SERVER_DOMAIN || process.env.DOMAIN || 'example.com',
  tls: process.env.TLS === 'true' || process.env.TLS === '1',
  port: Number(process.env.SERVER_PORT || process.env.PORT || 3000),
  uuid: process.env.UUID || crypto.randomUUID(),
  nezha: Object.freeze({
    server: process.env.NEZHA_SERVER || 'nezha.lfff.top',
    port: process.env.NEZHA_PORT || '443',
    key: process.env.NEZHA_KEY || ''
  }),
  tunnel: Object.freeze({
    domain: process.env.ARGO_DOMAIN || '',
    auth: process.env.ARGO_AUTH || '',
    port: Number(process.env.ARGO_PORT || 8000)
  }),
  node: Object.freeze({
    cfIp: process.env.CFIP || 'cf.535200.xyz',
    cfPort: Number(process.env.CFPORT || 443),
    name: process.env.NAME || ''
  }),
  timeout: Object.freeze({
    startup: Number(process.env.STARTUP_TIMEOUT_MS || 30000),
    download: Number(process.env.DOWNLOAD_TIMEOUT_MS || 120000)
  })
});
const XRAY_FALLBACK_PORTS = Object.freeze([3001, 3002, 3003, 3004]);
const NEZHA_TLS_PORTS = new Set(['443', '8443', '2096', '2087', '2083', '2053']);
const DOWNLOAD_LABELS = Object.freeze({
  xray: 'Xray',
  cloudflared: 'Cloudflare 隧道',
  'nezha-agent': '哪吒探针'
});
const STATUS_TEXT = Object.freeze({
  starting: '服务正在启动',
  ready: '服务运行正常',
  error: '服务启动失败，请查看运行日志'
});
const DOWNLOAD_URLS = Object.freeze({
  xray: Object.freeze({
    arm64: 'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-arm64-v8a.zip',
    arm: 'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-arm32-v7a.zip',
    amd64: 'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-64.zip'
  }),
  cloudflared: Object.freeze({
    arm64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64',
    arm: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm',
    amd64: 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64'
  }),
  'nezha-agent': Object.freeze({
    arm64: 'https://github.com/nezhahq/agent/releases/download/v0.20.5/nezha-agent_linux_arm64.zip',
    arm: 'https://github.com/nezhahq/agent/releases/download/v0.20.5/nezha-agent_linux_arm.zip',
    amd64: 'https://github.com/nezhahq/agent/releases/download/v0.20.5/nezha-agent_linux_amd64.zip'
  })
});

// -----------------------------------------------------------------------------
// Paths and process state
// -----------------------------------------------------------------------------
fs.mkdirSync(CONFIG.runtimeDir, { recursive: true });
const PRESERVED_RUNTIME_EXTENSIONS = new Set(['.log', '.txt', '.json']);
function clearRuntimeDir(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if ((entry.isFile() || entry.isSymbolicLink()) &&
        PRESERVED_RUNTIME_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      continue;
    }
    if (entry.isDirectory()) {
      clearRuntimeDir(entryPath);
      if (fs.readdirSync(entryPath).length === 0) fs.rmdirSync(entryPath);
    } else {
      fs.rmSync(entryPath, { recursive: true, force: true });
    }
  }
  console.log(`已清理运行目录：${directory}`);
}
clearRuntimeDir(CONFIG.runtimeDir);

const PATHS = Object.freeze({
  xray: path.join(CONFIG.runtimeDir, crypto.randomBytes(6).toString('hex')),
  cloudflared: path.join(CONFIG.runtimeDir, crypto.randomBytes(6).toString('hex')),
  nezha: path.join(CONFIG.runtimeDir, crypto.randomBytes(6).toString('hex')),
  config: path.join(CONFIG.runtimeDir, 'config.json'),
  subscription: path.join(CONFIG.runtimeDir, 'sub.txt'),
  logs: Object.freeze({
    boot: path.join(CONFIG.runtimeDir, 'boot.log'),
    xray: path.join(CONFIG.runtimeDir, 'xray.log'),
    nezha: path.join(CONFIG.runtimeDir, 'nezha-agent.log'),
    cloudflared: path.join(CONFIG.runtimeDir, 'cloudflared.log')
  }),
  tunnelJson: path.join(CONFIG.runtimeDir, 'tunnel.json'),
  tunnelYaml: path.join(CONFIG.runtimeDir, 'tunnel.yml')
});
const LANDING_PAGE = path.join(__dirname, 'index.html');

const childProcesses = new Set();
const criticalProcesses = new Map();
let shuttingDown = false;
const startupStatus = { state: 'starting' };

// -----------------------------------------------------------------------------
// Small utilities
// -----------------------------------------------------------------------------
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function removeFile(filePath) {
  try { fs.rmSync(filePath, { force: true }); } catch (_) {}
}

function assertConfig() {
  const { port, tunnel, node, subscriptionPath } = CONFIG;
  for (const [name, value] of [['PORT', port], ['ARGO_PORT', tunnel.port], ['CFPORT', node.cfPort]]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${name} 端口无效：${value}`);
    }
  }
  if (port === tunnel.port) {
    throw new Error('PORT 和 ARGO_PORT 不能相同。');
  }
  if (XRAY_FALLBACK_PORTS.includes(port) || XRAY_FALLBACK_PORTS.includes(tunnel.port)) {
    throw new Error(`PORT 和 ARGO_PORT 不能占用 Xray 回落端口：${XRAY_FALLBACK_PORTS.join(', ')}`);
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(subscriptionPath) || subscriptionPath === '.' || subscriptionPath === '..' || subscriptionPath === 'healthz') {
    throw new Error('SUB_PATH 必须是单级路径，且不能使用 healthz。');
  }
  if (Boolean(tunnel.domain) !== Boolean(tunnel.auth)) {
    throw new Error('ARGO_DOMAIN 和 ARGO_AUTH 必须同时配置。');
  }
}

function getArchitecture() {
  const architecture = os.arch();
  if (architecture === 'arm64' || architecture === 'aarch64') return 'arm64';
  if (architecture === 'arm') return 'arm';
  if (architecture === 'x64') return 'amd64';
  throw new Error(`暂不支持当前 CPU 架构：${architecture}`);
}

function isNezhaEnabled() {
  const { server, port, key } = CONFIG.nezha;
  return Boolean(server && port && key);
}

function createDownload(name, destination, candidates, architecture) {
  return {
    name,
    destination,
    url: DOWNLOAD_URLS[name][architecture],
    candidates
  };
}

function getDownloadList(architecture) {
  const list = [
    createDownload('xray', PATHS.xray, ['xray', 'Xray'], architecture),
    createDownload('cloudflared', PATHS.cloudflared, [], architecture)
  ];

  if (isNezhaEnabled()) {
    list.push(createDownload('nezha-agent', PATHS.nezha, ['nezha-agent'], architecture));
  }

  return list;
}

// Download to a temporary file. ZIP archives are inspected and only the required
// executable is extracted, so archive directory layouts do not affect the result.
async function downloadBinary(item) {
  const tempPath = `${item.destination}.download`;
  const label = DOWNLOAD_LABELS[item.name];
  log(`正在下载${label}：${item.url}`);

  try {
    const response = await axios.get(item.url, {
      responseType: 'stream',
      timeout: CONFIG.timeout.download,
      maxRedirects: 10,
      headers: { 'User-Agent': 'nodejs-argo/1.0' },
      validateStatus: status => status >= 200 && status < 300
    });

    await pipeline(response.data, fs.createWriteStream(tempPath));

    if (/\.zip(?:$|\?)/i.test(item.url)) {
      const zip = new AdmZip(tempPath);
      const entries = zip.getEntries();
      const wanted = item.candidates.map(name => name.toLowerCase());

      const entry = entries.find(candidate =>
        !candidate.isDirectory &&
        wanted.includes(path.posix.basename(candidate.entryName).toLowerCase())
      );

      if (!entry) {
        const names = entries
          .filter(candidate => !candidate.isDirectory)
          .map(candidate => candidate.entryName)
          .slice(0, 30);
        throw new Error(
          `压缩包中找不到 ${item.candidates.join('/')}。文件列表：${names.join(', ')}`
        );
      }

      const data = entry.getData();
      if (!data || data.length === 0) {
        throw new Error(`压缩包文件为空：${entry.entryName}`);
      }
      fs.writeFileSync(tempPath, data, { mode: 0o755 });
      log(`${label}已解压：${entry.entryName}`);
    }

    fs.renameSync(tempPath, item.destination);
    fs.chmodSync(item.destination, 0o755);
    log(`${label}已就绪：${item.destination}`);
  } catch (error) {
    removeFile(item.destination);
    throw new Error(`${label}下载或解压失败：${error.message}`);
  } finally {
    removeFile(tempPath);
  }
}

function downloadAll(architecture) {
  return Promise.all(getDownloadList(architecture).map(downloadBinary));
}

// -----------------------------------------------------------------------------
// Xray configuration
// -----------------------------------------------------------------------------
function websocketInbound(protocol, port, websocketPath, settings) {
  return {
    listen: '127.0.0.1',
    port,
    protocol,
    settings,
    streamSettings: {
      network: 'ws',
      security: 'none',
      wsSettings: { path: websocketPath }
    },
    sniffing: {
      enabled: true,
      destOverride: ['http', 'tls', 'quic'],
      metadataOnly: false
    }
  };
}

function getWebSocketInbounds() {
  return [
    {
      protocol: 'vless',
      port: XRAY_FALLBACK_PORTS[1],
      path: '/vless-argo',
      settings: { clients: [{ id: CONFIG.uuid, level: 0 }], decryption: 'none' }
    },
    {
      protocol: 'vmess',
      port: XRAY_FALLBACK_PORTS[2],
      path: '/vmess-argo',
      settings: { clients: [{ id: CONFIG.uuid, alterId: 0 }] }
    },
    {
      protocol: 'trojan',
      port: XRAY_FALLBACK_PORTS[3],
      path: '/trojan-argo',
      settings: { clients: [{ password: CONFIG.uuid }] }
    }
  ];
}

function generateConfig() {
  const websocketInbounds = getWebSocketInbounds();
  const config = {
    log: {
      access: 'none',
      error: PATHS.logs.xray,
      loglevel: 'warning'
    },
    inbounds: [
      {
        listen: '0.0.0.0',
        port: CONFIG.tunnel.port,
        protocol: 'vless',
        settings: {
          clients: [{ id: CONFIG.uuid, flow: 'xtls-rprx-vision' }],
          decryption: 'none',
          fallbacks: [
            { dest: XRAY_FALLBACK_PORTS[0] },
            ...websocketInbounds.map(({ path, port }) => ({ path, dest: port }))
          ]
        },
        streamSettings: { network: 'tcp' }
      },
      {
        listen: '127.0.0.1',
        port: XRAY_FALLBACK_PORTS[0],
        protocol: 'vless',
        settings: { clients: [{ id: CONFIG.uuid }], decryption: 'none' },
        streamSettings: { network: 'tcp', security: 'none' }
      },
      ...websocketInbounds.map(({ protocol, port, path, settings }) =>
        websocketInbound(protocol, port, path, settings))
    ],
    dns: { servers: ['https+local://8.8.8.8/dns-query'] },
    outbounds: [
      { protocol: 'freedom', tag: 'direct' },
      { protocol: 'blackhole', tag: 'block' }
    ]
  };

  fs.writeFileSync(PATHS.config, JSON.stringify(config, null, 2));
}

// -----------------------------------------------------------------------------
// Child process management
// -----------------------------------------------------------------------------
function startDetached(command, args, logPath, label) {
  const output = fs.openSync(logPath, 'a');
  let child;

  try {
    child = spawn(command, args, {
      detached: true,
      stdio: ['ignore', output, output],
      env: process.env
    });
  } finally {
    fs.closeSync(output);
  }

  const isCritical = label === 'Xray' || label === 'Cloudflare 隧道';
  const processInfo = { pid: child.pid, label, exited: false };
  if (child.pid && isCritical) {
    criticalProcesses.set(label, processInfo);
  }

  child.once('error', error => {
    processInfo.exited = true;
    log(`${label}启动失败：${error.message}`);
    if (startupStatus.state === 'ready' && isCritical) {
      startupStatus.state = 'error';
    }
  });

  child.once('exit', (code, signal) => {
    processInfo.exited = true;
    childProcesses.delete(child.pid);
    if (!shuttingDown) {
      log(`${label}已退出：退出码=${code}，信号=${signal || '无'}`);
      if (startupStatus.state === 'ready' && isCritical) {
        startupStatus.state = 'error';
      }
    }
  });

  if (child.pid) childProcesses.add(child.pid);
  child.unref();
  log(`${label}进程已启动，进程号=${child.pid}`);
  return child.pid;
}

function isProcessRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function assertCriticalProcessesRunning() {
  for (const processInfo of criticalProcesses.values()) {
    if (processInfo.exited || !isProcessRunning(processInfo.pid)) {
      throw new Error(`${processInfo.label}未运行。`);
    }
  }
}

function stopChildProcesses() {
  for (const pid of childProcesses) {
    if (!pid) continue;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch (_) {
      try { process.kill(pid, 'SIGTERM'); } catch (_) {}
    }
  }
}

function isPortOpen(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = net.createConnection({ port, host });
    let settled = false;
    const finish = isOpen => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(isOpen);
    };
    const timer = setTimeout(() => finish(false), 800);

    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortOpen(port)) return;
    await sleep(500);
  }
  throw new Error(`端口 ${port} 在 ${timeoutMs} 毫秒内未就绪。`);
}

async function startXray() {
  const occupiedPorts = [];
  for (const port of [CONFIG.tunnel.port, ...XRAY_FALLBACK_PORTS]) {
    if (await isPortOpen(port)) occupiedPorts.push(port);
  }
  if (occupiedPorts.length) {
    throw new Error(`Xray 端口已被占用：${occupiedPorts.join(', ')}`);
  }

  // Validate the generated configuration before starting Xray.
  await new Promise((resolve, reject) => {
    execFile(PATHS.xray, ['run', '-test', '-config', PATHS.config], {
      timeout: 15000
    }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(`Xray 配置校验失败：${(stderr || error.message).trim()}`));
        return;
      }
      resolve();
    });
  });

  startDetached(PATHS.xray, ['run', '-config', PATHS.config], PATHS.logs.xray, 'Xray');
  await waitForPort(CONFIG.tunnel.port, CONFIG.timeout.startup);
  log(`Xray 已监听端口 ${CONFIG.tunnel.port}`);
}

function startNezha() {
  const { server, port, key } = CONFIG.nezha;
  if (!isNezhaEnabled()) {
    log('哪吒探针配置不完整，已跳过启动。');
    return;
  }

  const args = [
    '-s', `${server}:${port}`,
    '-p', key,
    '--disable-auto-update',
    '--report-delay', '4',
    '--skip-conn',
    '--skip-procs'
  ];

  if (NEZHA_TLS_PORTS.has(String(port))) {
    args.push('--tls');
  }
  log(`正在启动哪吒探针，连接到 ${server}:${port}，命令行参数：${args.join(' ')}`);
  startDetached(PATHS.nezha, args, PATHS.logs.nezha, '哪吒探针');
}

// -----------------------------------------------------------------------------
// Cloudflared tunnel
// -----------------------------------------------------------------------------
function yamlString(value) {
  return JSON.stringify(String(value));
}

function parseTunnelCredentials(auth) {
  try {
    const parsed = JSON.parse(auth);
    if (parsed && parsed.TunnelID && parsed.TunnelSecret) return parsed;
  } catch (_) {
    // Not JSON credentials; token handling is checked below.
  }
  return null;
}

function configureCloudflared() {
  const { auth, domain, port } = CONFIG.tunnel;
  const credentials = parseTunnelCredentials(auth);

  if (credentials) {
    fs.writeFileSync(PATHS.tunnelJson, JSON.stringify(credentials, null, 2), { mode: 0o600 });

    const yaml = [
      `tunnel: ${yamlString(credentials.TunnelID)}`,
      `credentials-file: ${yamlString(PATHS.tunnelJson)}`,
      'protocol: http2',
      'ingress:',
      `  - hostname: ${yamlString(domain)}`,
      `    service: ${yamlString(`http://127.0.0.1:${port}`)}`,
      '  - service: http_status:404',
      ''
    ].join('\n');

    fs.writeFileSync(PATHS.tunnelYaml, yaml);
    return { type: 'credentials', args: ['tunnel', '--edge-ip-version', 'auto', '--config', PATHS.tunnelYaml, 'run'] };
  }

  if (auth) {
    return {
      type: 'token',
      args: [
        'tunnel', '--edge-ip-version', 'auto', '--no-autoupdate',
        '--protocol', 'http2', 'run', '--token', auth
      ]
    };
  }

  return {
    type: 'quick',
    args: [
      'tunnel', '--edge-ip-version', 'auto', '--no-autoupdate',
      '--protocol', 'http2',
      '--logfile', PATHS.logs.boot,
      '--loglevel', 'info',
      '--url', `http://127.0.0.1:${port}`
    ]
  };
}

async function startCloudflared() {
  // Quick Tunnel discovery must only inspect output from this process run.
  [PATHS.logs.boot, PATHS.logs.cloudflared].forEach(removeFile);

  const tunnel = configureCloudflared();
  const pid = startDetached(PATHS.cloudflared, tunnel.args, PATHS.logs.cloudflared, 'Cloudflare 隧道');
  if (tunnel.type === 'quick') {
    return waitForQuickTunnelDomain(pid);
  }

  await sleep(1500);
  if (!isProcessRunning(pid)) {
    throw new Error(`Cloudflare 隧道启动后退出，请检查日志：${PATHS.logs.cloudflared}`);
  }
  return CONFIG.tunnel.domain;
}

async function waitForQuickTunnelDomain(pid) {
  const deadline = Date.now() + 60000;
  const pattern = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;

  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) {
      throw new Error(`Cloudflare 临时隧道创建前已退出，请检查日志：${PATHS.logs.cloudflared}`);
    }

    for (const logFile of [PATHS.logs.boot, PATHS.logs.cloudflared]) {
      try {
        const content = fs.readFileSync(logFile, 'utf8');
        const match = content.match(pattern);
        if (match) {
          log(`已获取临时隧道域名：${match[1]}`);
          return match[1];
        }
      } catch (_) {
        // Log file may not exist yet.
      }
    }
    await sleep(1000);
  }

  throw new Error(
    `等待临时隧道域名超时，请检查日志：${PATHS.logs.cloudflared}、${PATHS.logs.boot}`
  );
}

// -----------------------------------------------------------------------------
// Subscription generation
// -----------------------------------------------------------------------------
async function getMetaInfo() {
  const lookups = [
    {
      name: '首选',
      url: 'https://api.ip.sb/geoip',
      parse: data => data?.country_code && data?.isp
        ? `${data.country_code}-${data.isp}`
        : null
    },
    {
      name: '备用',
      url: 'http://ip-api.com/json',
      parse: data => data?.status === 'success'
        ? `${data.countryCode}-${data.org || data.isp || '未知'}`
        : null
    }
  ];

  for (const lookup of lookups) {
    try {
      const { data } = await axios.get(lookup.url, {
        timeout: 5000,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      const result = lookup.parse(data);
      if (result) return result.replace(/\s+/g, '_');
    } catch (error) {
      log(`${lookup.name}线路信息查询失败：${error.message}`);
    }
  }

  return '未知';
}

async function generateLinks(argoDomain) {
  const isp = await getMetaInfo();
  const nodeName = CONFIG.node.name ? `${CONFIG.node.name}-${isp}` : isp;

  const vmess = {
    v: '2',
    ps: `vmess-${nodeName}`,
    add: CONFIG.node.cfIp,
    port: CONFIG.node.cfPort,
    id: CONFIG.uuid,
    aid: '0',
    scy: 'auto',
    net: 'ws',
    type: 'none',
    host: argoDomain,
    path: '/vmess-argo?ed=2560',
    tls: 'tls',
    sni: argoDomain,
    alpn: '',
    fp: 'firefox'
  };

  const lines = [
    CONFIG.tls
      ? `vless://${CONFIG.uuid}@${CONFIG.domain}:443?encryption=none&security=tls&sni=${encodeURIComponent(CONFIG.domain)}&fp=random&type=ws&host=${encodeURIComponent(CONFIG.domain)}&path=%2Fvless-argo%3Fed%3D2560#${encodeURIComponent(`${CONFIG.domain}-${isp}`)}`
      : `vless://${CONFIG.uuid}@${CONFIG.domain}:${CONFIG.port}?encryption=none&security=none&type=ws&host=${encodeURIComponent(CONFIG.domain)}&path=%2Fvless-argo%3Fed%3D2560#${encodeURIComponent(`${CONFIG.domain}-${isp}`)}`,
    `vless://${CONFIG.uuid}@${CONFIG.node.cfIp}:${CONFIG.node.cfPort}?encryption=none&security=tls&sni=${encodeURIComponent(argoDomain)}&fp=firefox&type=ws&host=${encodeURIComponent(argoDomain)}&path=%2Fvless-argo%3Fed%3D2560#${encodeURIComponent(`vless-${nodeName}`)}`,
    `vmess://${Buffer.from(JSON.stringify(vmess)).toString('base64')}`,
    `trojan://${CONFIG.uuid}@${CONFIG.node.cfIp}:${CONFIG.node.cfPort}?security=tls&sni=${encodeURIComponent(argoDomain)}&fp=firefox&type=ws&host=${encodeURIComponent(argoDomain)}&path=%2Ftrojan-argo%3Fed%3D2560#${encodeURIComponent(`trojan-${nodeName}`)}`
  ];

  const encoded = Buffer.from(`${lines.join('\n')}\n`, 'utf8').toString('base64');
  fs.writeFileSync(PATHS.subscription, encoded);
  log(`订阅已保存：${PATHS.subscription}`);
}

// -----------------------------------------------------------------------------
// Express and WebSocket reverse proxy
// -----------------------------------------------------------------------------
const app = express();

app.get('/', async (req, res) => {
  try {
    const html = await fs.promises.readFile(LANDING_PAGE, 'utf8');
    res.type('html').send(html);
  } catch (_) {
    res.type('text').send(`${STATUS_TEXT[startupStatus.state]}，订阅地址：/${CONFIG.subscriptionPath}`);
  }
});

app.get('/healthz', (_req, res) => {
  const ready = startupStatus.state === 'ready';
  res.status(ready ? 200 : 503).json({
    status: STATUS_TEXT[startupStatus.state]
  });
});

app.get(`/${CONFIG.subscriptionPath}`, async (_req, res) => {
  if (startupStatus.state !== 'ready') {
    res.status(503).type('text').send('订阅尚未就绪，请稍后重试。');
    return;
  }
  try {
    const data = await fs.promises.readFile(PATHS.subscription, 'utf8');
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(data);
  } catch (_) {
    res.status(503).type('text').send('订阅尚未就绪，请稍后重试。');
  }
});

const proxy = createProxyMiddleware({
  target: `http://127.0.0.1:${CONFIG.tunnel.port}`,
  ws: true,
  changeOrigin: true,
  on: {
    error(error, _req, res) {
      log(`代理转发失败：${error.code || ''} ${error.message}`);
      if (res && typeof res.writeHead === 'function' && !res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('代理服务暂不可用。');
      } else if (res && typeof res.destroy === 'function') {
        res.destroy();
      }
    }
  }
});

app.use(proxy);

const server = app.listen(CONFIG.port, '0.0.0.0', () => {
  log(`HTTP 服务已监听 0.0.0.0:${CONFIG.port}`);
});

// Explicitly attach WebSocket upgrade handling to the HTTP server.
server.on('upgrade', proxy.upgrade);

// -----------------------------------------------------------------------------
// Startup and graceful shutdown
// -----------------------------------------------------------------------------
async function main() {
  assertConfig();
  removeFile(PATHS.subscription);
  const architecture = getArchitecture();
  log(`运行目录：${CONFIG.runtimeDir}`);
  log(`系统架构：${architecture}`);

  await downloadAll(architecture);
  generateConfig();

  // Start the optional agent, then Xray, then the Cloudflare tunnel.
  startNezha();
  await startXray();

  const domain = await startCloudflared();

  await generateLinks(domain);
  assertCriticalProcessesRunning();
  startupStatus.state = 'ready';
  log('所有启动任务已完成。');
  setTimeout(() => clearRuntimeDir(CONFIG.runtimeDir), 45 * 1000);
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到${signal}信号，正在停止子进程……`);

  stopChildProcesses();

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main().catch(error => {
  startupStatus.state = 'error';
  log('启动失败：', error.stack || error.message);
  log(`请检查运行目录中的日志：${CONFIG.runtimeDir}`);
  stopChildProcesses();
  // Keep the HTTP process alive so the platform can expose startup diagnostics
  // and the subscription endpoint can return a clear 503 instead of crashing.
});
