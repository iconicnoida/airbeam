import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { getLocalIPv4Interfaces, getPrimaryLocalIP } from './network.js';
import { loadOrCreateTlsOptions, hasTlsCerts } from './tls.js';
import { LanStreamRelay } from './streamRelay.js';
import { LanNetworkScanner } from './lanScanner.js';
import { createSignalingServer } from './signaling.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const args = new Set(process.argv.slice(2));
const HTTPS_FLAG = args.has('--https') || process.env.HTTPS === '1';
const HTTPS_ONLY = args.has('--https-only') || process.env.HTTPS_ONLY === '1';
const HTTP_PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || (HTTPS_ONLY ? HTTP_PORT : 3443));
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');

// Basic security & PWA headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'interest-cohort=()');
  if (req.path === '/sw.js') {
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else if (req.path === '/manifest.json') {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
  }
  res.on('finish', () => {
    if (res.statusCode >= 400) {
      console.warn(`[AirBeam HTTP] ${res.statusCode} ${req.method} ${req.originalUrl}`);
    }
  });
  next();
});

const streamRelay = new LanStreamRelay();
let signaling;
const lanScanner = new LanNetworkScanner({
  intervalMs: 12_000,
  isTransferActive: () => (signaling ? signaling.getActiveTransferCount() > 0 : false),
  onUpdate: (payload) => signaling?.broadcastLanUpdate(payload),
});
signaling = createSignalingServer({ streamRelay, lanScanner });

let activeHttpsEnabled = false;
let tlsSource = null;

function buildConnectionInfo(req) {
  const interfaces = getLocalIPv4Interfaces();
  const primaryIp = interfaces[0]?.address || getPrimaryLocalIP();
  const reqProto = req.socket?.encrypted ? 'https' : 'http';
  const effectivePort = req.socket?.encrypted ? HTTPS_PORT : HTTP_PORT;

  const urls = interfaces.map((iface) => ({
    name: iface.name,
    ip: iface.address,
    http: HTTPS_ONLY ? null : `http://${iface.address}:${HTTP_PORT}`,
    https: activeHttpsEnabled ? `https://${iface.address}:${HTTPS_PORT}` : null,
    preferred: activeHttpsEnabled
      ? `https://${iface.address}:${HTTPS_PORT}`
      : `http://${iface.address}:${HTTP_PORT}`,
  }));

  const preferredUrl = activeHttpsEnabled
    ? `https://${primaryIp}:${HTTPS_PORT}`
    : `http://${primaryIp}:${HTTP_PORT}`;

  return {
    name: 'AirBeam',
    version: '1.0.0',
    ip: primaryIp,
    interfaces,
    httpPort: HTTPS_ONLY ? null : HTTP_PORT,
    httpsPort: activeHttpsEnabled ? HTTPS_PORT : null,
    httpsEnabled: activeHttpsEnabled,
    tlsSource,
    hasCerts: hasTlsCerts(),
    requestProtocol: reqProto,
    requestPort: effectivePort,
    preferredUrl,
    urls,
    activePeers: signaling.getPeerCount(),
  };
}

// API: Network discovery info & offline SVG QR code
app.get('/api/info', async (req, res) => {
  try {
    const info = buildConnectionInfo(req);
    const requestedUrl = typeof req.query.url === 'string' && isSafeLocalUrl(req.query.url, info)
      ? req.query.url
      : info.preferredUrl;
    const qrSvg = await QRCode.toString(requestedUrl, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0B0F19',
        light: '#FFFFFF',
      },
    });
    res.json({ ...info, qrUrl: requestedUrl, qrSvg });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate network info', detail: err.message });
  }
});

app.get('/api/qr', async (req, res) => {
  try {
    const info = buildConnectionInfo(req);
    const target = typeof req.query.url === 'string' && isSafeLocalUrl(req.query.url, info)
      ? req.query.url
      : info.preferredUrl;
    const svg = await QRCode.toString(target, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#0B0F19',
        light: '#FFFFFF',
      },
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(svg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// API: Zero-disk Direct LAN HTTP Chunked Stream fallback
app.post('/api/stream/:transferId/:fileIndex', (req, res) => streamRelay.handleUpload(req, res));
app.get('/api/stream/:transferId/:fileIndex', (req, res) => streamRelay.handleDownload(req, res));
app.delete('/api/stream/:transferId', (req, res) => streamRelay.handleCancel(req, res));

// API: LAN network discovery list & manual rescan trigger
app.get('/api/devices', (req, res) => {
  const readyPeers = signaling.getReadyPeers(String(req.query.room || 'local'));
  const readyIps = new Set(readyPeers.map((p) => p.ip).filter(Boolean));
  const onWifiDevices = lanScanner.getDevices().filter((d) => !readyIps.has(d.ip));
  res.json({
    readyPeers,
    onWifiDevices,
    status: lanScanner.getStatus(),
  });
});

let lastManualScanAt = 0;
app.post('/api/scan', async (req, res) => {
  const now = Date.now();
  if (now - lastManualScanAt < 1500) {
    res.set('Retry-After', '2');
    return res.status(429).json({ error: 'Scan already requested, please wait a moment.' });
  }
  lastManualScanAt = now;
  try {
    const result = await lanScanner.scan({ manual: true });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    peers: signaling.getPeerCount(),
    wifiDevices: lanScanner.getDevices().length,
    uptime: Math.floor(process.uptime()),
  });
});

// Share Target server fallback (Service Worker intercepts POST /share-target when installed)
app.post('/share-target', (req, res) => {
  res.redirect(303, '/?shared-fallback=1');
});

// Serve static PWA shell
app.use(express.static(PUBLIC_DIR, {
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.woff2')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
}));

// SPA fallback for client routes
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

function isSafeLocalUrl(candidate, info) {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const allowedHosts = new Set([
      'localhost',
      '127.0.0.1',
      ...info.interfaces.map((i) => i.address),
    ]);
    return allowedHosts.has(parsed.hostname);
  } catch {
    return false;
  }
}

const servers = [];

async function printBanner() {
  const interfaces = getLocalIPv4Interfaces();
  const primaryIp = interfaces[0]?.address || '127.0.0.1';
  const connectUrl = activeHttpsEnabled
    ? `https://${primaryIp}:${HTTPS_PORT}`
    : `http://${primaryIp}:${HTTP_PORT}`;

  console.log('');
  console.log('  ╭──────────────────────────────────────────────────────╮');
  console.log('  │   AirBeam — Local Wi-Fi File Transfer PWA            │');
  console.log('  │   Zero cloud · Direct LAN P2P · Offline-ready        │');
  console.log('  ╰──────────────────────────────────────────────────────╯');
  console.log('');

  if (!HTTPS_ONLY) {
    console.log(`  Local (this machine):  http://localhost:${HTTP_PORT}`);
    for (const iface of interfaces) {
      console.log(`  LAN (${iface.name}):          http://${iface.address}:${HTTP_PORT}`);
    }
  }
  if (activeHttpsEnabled) {
    console.log(`  HTTPS (local):         https://localhost:${HTTPS_PORT}`);
    for (const iface of interfaces) {
      console.log(`  HTTPS LAN (${iface.name}):    https://${iface.address}:${HTTPS_PORT}`);
    }
    if (tlsSource === 'self-signed-auto') {
      console.log('  TLS note:              Auto self-signed cert active (use `npm run cert` with mkcert for zero browser warnings).');
    }
  } else {
    console.log('');
    console.log('  Tip: For PWA install & Share Sheet on phones over LAN, enable HTTPS:');
    console.log('       npm run cert && npm run start:https');
  }

  console.log('');
  try {
    const qrTerminal = await QRCode.toString(connectUrl, { type: 'terminal', small: true });
    console.log(`  Scan to open ${connectUrl} on your phone:`);
    console.log('');
    console.log(qrTerminal.split('\n').map((l) => '  ' + l).join('\n'));
  } catch {
    // Ignore terminal QR errors in non-TTY pipes
  }
}

async function start() {
  const shouldTryHttps = HTTPS_FLAG || HTTPS_ONLY || hasTlsCerts();
  let tlsOptions = null;

  if (shouldTryHttps) {
    tlsOptions = loadOrCreateTlsOptions({ autoGenerate: HTTPS_FLAG || HTTPS_ONLY });
    if (tlsOptions) {
      activeHttpsEnabled = true;
      tlsSource = tlsOptions.source;
    } else if (HTTPS_ONLY) {
      console.error('Error: --https-only requires valid TLS certificates or openssl installed.');
      process.exit(1);
    }
  }

  if (!HTTPS_ONLY) {
    const httpServer = http.createServer(app);
    httpServer.on('upgrade', (req, socket, head) => signaling.handleUpgrade(req, socket, head));
    await new Promise((resolve) => httpServer.listen(HTTP_PORT, HOST, resolve));
    servers.push(httpServer);
  }

  if (tlsOptions) {
    const httpsServer = https.createServer({ cert: tlsOptions.cert, key: tlsOptions.key }, app);
    httpsServer.on('upgrade', (req, socket, head) => signaling.handleUpgrade(req, socket, head));
    await new Promise((resolve) => httpsServer.listen(HTTPS_PORT, HOST, resolve));
    servers.push(httpsServer);
  }

  lanScanner.start();
  await printBanner();
}

function shutdown() {
  console.log('\n[AirBeam] Shutting down local server...');
  lanScanner.stop();
  signaling.close();
  streamRelay.close();
  let remaining = servers.length;
  if (remaining === 0) process.exit(0);
  for (const s of servers) {
    s.close(() => {
      remaining -= 1;
      if (remaining === 0) process.exit(0);
    });
  }
  setTimeout(() => process.exit(0), 3000).unref?.();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  console.error('[AirBeam] Failed to start server:', err);
  process.exit(1);
});
