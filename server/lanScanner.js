import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { promisify } from 'node:util';
import { getLocalIPv4Interfaces } from './network.js';

const execFileAsync = promisify(execFile);

const DEFAULT_SCAN_INTERVAL_MS = 12_000;
const HOSTNAME_CACHE_TTL_MS = 10 * 60 * 1000;
const DEVICE_STALE_TTL_MS = 45_000;
const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

const MDNS_SERVICES = [
  '_airplay._tcp.local',
  '_companion-link._tcp.local',
  '_googlecast._tcp.local',
  '_device-info._tcp.local',
  '_raop._tcp.local',
  '_http._tcp.local',
  '_ipp._tcp.local',
  '_smb._tcp.local',
];

// Lightweight curated OUI prefix map (first 3 octets uppercase) for device-type hints
const OUI_HINTS = {
  '00:1A:2B': { vendor: 'Network', type: 'router' },
  'B8:27:EB': { vendor: 'Raspberry Pi', type: 'other' },
  'DC:A6:32': { vendor: 'Raspberry Pi', type: 'other' },
  'E4:5F:01': { vendor: 'Raspberry Pi', type: 'other' },
  '28:CD:C1': { vendor: 'Raspberry Pi', type: 'other' },
  'D8:3A:DD': { vendor: 'Raspberry Pi', type: 'other' },
  '50:C7:BF': { vendor: 'TP-Link', type: 'router' },
  'C0:25:E9': { vendor: 'TP-Link', type: 'router' },
  '98:DA:C4': { vendor: 'TP-Link', type: 'router' },
  '20:4E:7F': { vendor: 'Netgear', type: 'router' },
  'A0:40:A0': { vendor: 'Netgear', type: 'router' },
  '78:8A:20': { vendor: 'Ubiquiti', type: 'router' },
  'F0:9F:C2': { vendor: 'Ubiquiti', type: 'router' },
  '18:E8:29': { vendor: 'Ubiquiti', type: 'router' },
  '04:18:D6': { vendor: 'Ubiquiti', type: 'router' },
  '30:B5:C2': { vendor: 'TP-Link', type: 'router' },
  '0C:80:63': { vendor: 'TP-Link', type: 'router' },
  'AC:9E:17': { vendor: 'ASUS', type: 'router' },
  '2C:56:DC': { vendor: 'ASUS', type: 'router' },
  'D8:31:34': { vendor: 'Roku', type: 'tv' },
  'B8:3E:59': { vendor: 'Roku', type: 'tv' },
  'CC:6D:A0': { vendor: 'Roku', type: 'tv' },
  'F4:F5:D8': { vendor: 'Google', type: 'tv' },
  '48:D6:D5': { vendor: 'Google', type: 'tv' },
  '54:60:09': { vendor: 'Google', type: 'tv' },
  '00:E0:4C': { vendor: 'Realtek', type: 'desktop' },
  'A4:50:46': { vendor: 'Xiaomi', type: 'phone' },
  '64:09:80': { vendor: 'Xiaomi', type: 'phone' },
  '28:6C:07': { vendor: 'Xiaomi', type: 'phone' },
  '34:CE:00': { vendor: 'Xiaomi', type: 'phone' },
  'C8:69:CD': { vendor: 'Apple', type: 'laptop' },
  'F0:18:98': { vendor: 'Apple', type: 'laptop' },
  '3C:22:FB': { vendor: 'Apple', type: 'laptop' },
  'A8:66:7F': { vendor: 'Apple', type: 'phone' },
  'DC:2B:2A': { vendor: 'Apple', type: 'phone' },
  '24:AB:81': { vendor: 'Apple', type: 'phone' },
  'FC:A6:67': { vendor: 'Amazon', type: 'tv' },
  '44:65:0D': { vendor: 'Amazon', type: 'tv' },
  '34:AF:2C': { vendor: 'Samsung', type: 'tv' },
  '50:85:69': { vendor: 'Samsung', type: 'phone' },
  'C4:73:1E': { vendor: 'Samsung', type: 'phone' },
  '00:1C:62': { vendor: 'LG', type: 'tv' },
  'A8:23:FE': { vendor: 'LG', type: 'tv' },
};

function isValidIPv4(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

export function isValidLanHostIp(ip, ownIps = new Set()) {
  if (!isValidIPv4(ip)) return false;
  if (ownIps.has(ip)) return false;
  if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip.startsWith('0.')) return false;
  const parts = ip.split('.').map(Number);
  if (parts[0] >= 224) return false; // multicast / reserved
  if (parts[3] === 0 || parts[3] === 255) return false; // network / broadcast
  return true;
}

function normalizeMac(raw = '') {
  const cleaned = String(raw).trim().replace(/-/g, ':').toUpperCase();
  if (!/^([0-9A-F]{1,2}:){5}[0-9A-F]{1,2}$/.test(cleaned)) return '';
  if (cleaned === 'FF:FF:FF:FF:FF:FF' || cleaned === '00:00:00:00:00:00') return '';
  return cleaned
    .split(':')
    .map((h) => h.padStart(2, '0'))
    .join(':');
}

function cleanHostname(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/\.+$/, '')
    .replace(/\.(local|lan|home\.arpa|home|localdomain)$/i, '')
    .replace(/^[0-9a-f]{12}@/i, '') // strip RAOP MAC prefix
    .replace(/\._[a-z0-9-]+\._(tcp|udp)$/i, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
}

export function classifyLanDevice({ ip, hostname = '', mac = '', services = new Set() }) {
  const h = String(hostname || '').toLowerCase();
  const ouiPrefix = mac ? mac.slice(0, 8) : '';
  const oui = OUI_HINTS[ouiPrefix] || null;
  let deviceType = 'other';

  if (/\b(iphone|pixel|galaxy|android|oneplus|redmi|xiaomi|poco|realme|oppo|vivo|phone|mobile)\b/.test(h)) {
    deviceType = 'phone';
  } else if (/\b(ipad|tab|tablet|kindle)\b/.test(h)) {
    deviceType = 'tablet';
  } else if (/\b(macbook|laptop|notebook|thinkpad|ideapad|surface|xps|zenbook|chromebook|elitebook|probook)\b/.test(h)) {
    deviceType = 'laptop';
  } else if (/\b(imac|mac-?mini|mac-?studio|mac-?pro|desktop|workstation|pc|tower|nuc)\b/.test(h)) {
    deviceType = 'desktop';
  } else if (/\b(tv|bravia|roku|fire-?tv|chromecast|apple-?tv|shield|webos|tizen|smarttv|samsung-?tv|lg-?tv|shieldtv)\b/.test(h)) {
    deviceType = 'tv';
  } else if (/\b(router|gateway|openwrt|fritz|unifi|eero|deco|orbi|mikrotik|netgear|asus|tp-?link|d-?link|linksys|modem|ap-|access-?point)\b/.test(h)) {
    deviceType = 'router';
  } else if (services.has('_googlecast._tcp.local') || services.has('_airplay._tcp.local')) {
    deviceType = services.has('_googlecast._tcp.local') ? 'tv' : 'other';
  } else if (oui?.type) {
    deviceType = oui.type;
  } else if (ip.endsWith('.1') || ip.endsWith('.254')) {
    deviceType = 'router';
  }

  const vendor = oui?.vendor || '';
  const prettyName = cleanHostname(hostname);
  const name = prettyName || (vendor ? `${vendor} • ${ip}` : deviceType === 'router' ? `Router • ${ip}` : `Device • ${ip}`);

  const typeLabelMap = {
    phone: 'Phone',
    tablet: 'Tablet',
    laptop: 'Laptop',
    desktop: 'Desktop',
    tv: 'TV / Display',
    router: 'Wi-Fi Router',
    other: 'Network Device',
  };
  const baseLabel = vendor && !name.startsWith(vendor) ? vendor : typeLabelMap[deviceType];
  const label = name.includes(ip) ? baseLabel : `${baseLabel} · ${ip}`;

  return { deviceType, name, label, vendor };
}

/* ==================== ARP / Neighbor Table ==================== */
export async function readArpTable(ownIps = new Set()) {
  /** @type {Map<string, { ip: string, mac: string, source: string }>} */
  const found = new Map();

  // 1) Linux iproute2: `ip neigh show`
  try {
    const { stdout } = await execFileAsync('ip', ['neigh', 'show'], { timeout: 2000 });
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/\b(FAILED|INCOMPLETE)\b/i.test(trimmed)) continue;
      const parts = trimmed.split(/\s+/);
      const ip = parts[0];
      if (!isValidLanHostIp(ip, ownIps)) continue;
      const llIdx = parts.indexOf('lladdr');
      const mac = llIdx >= 0 ? normalizeMac(parts[llIdx + 1]) : '';
      if (mac || /\b(REACHABLE|STALE|DELAY|PROBE|PERMANENT)\b/i.test(trimmed)) {
        found.set(ip, { ip, mac, source: 'arp' });
      }
    }
  } catch {
    // Not Linux or `ip` unavailable/restricted
  }

  // 2) Cross-platform fallback: `arp -a` (macOS, Windows, Linux net-tools)
  try {
    const args = process.platform === 'win32' ? ['-a'] : ['-an'];
    const { stdout } = await execFileAsync('arp', args, { timeout: 2500 }).catch(async () =>
      execFileAsync('arp', ['-a'], { timeout: 2500 })
    );
    for (const line of stdout.split('\n')) {
      const ipMatch = line.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      if (!ipMatch) continue;
      const ip = ipMatch[1];
      if (!isValidLanHostIp(ip, ownIps)) continue;
      if (/incomplete/i.test(line)) continue;
      const macMatch = line.match(/([0-9a-fA-F]{1,2}[:-]){5}[0-9a-fA-F]{1,2}/);
      const mac = macMatch ? normalizeMac(macMatch[0]) : '';
      if (!found.has(ip) || (!found.get(ip).mac && mac)) {
        found.set(ip, { ip, mac, source: 'arp' });
      }
    }
  } catch {
    // `arp` unavailable or blocked by OS permissions
  }

  return found;
}

/* ==================== Lightweight Non-Blocking /24 Warmup ==================== */
async function udpWarmSubnet(prefix, ownIps) {
  let socket;
  try {
    socket = dgram.createSocket('udp4');
    socket.on('error', () => {});
  } catch {
    return;
  }

  const targets = [];
  for (let i = 1; i <= 254; i++) {
    const ip = `${prefix}.${i}`;
    if (isValidLanHostIp(ip, ownIps)) targets.push(ip);
  }

  const payload = Buffer.from([0]);
  const batchSize = 32;
  try {
    for (let i = 0; i < targets.length; i += batchSize) {
      const batch = targets.slice(i, i + batchSize);
      for (const ip of batch) {
        try {
          socket.send(payload, 9, ip, () => {});
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 12));
    }
  } finally {
    setTimeout(() => {
      try { socket.close(); } catch {}
    }, 150).unref?.();
  }
}

function tcpProbe(ip, port, timeoutMs = 190) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (reachable) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(reachable);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', (err) => {
      // ECONNREFUSED proves an active host replied with TCP RST on the LAN
      finish(err?.code === 'ECONNREFUSED');
    });
    try {
      sock.connect(port, ip);
    } catch {
      finish(false);
    }
  });
}

async function tcpSweepSubnet(prefix, ownIps, concurrency = 24) {
  const targets = [];
  for (let i = 1; i <= 254; i++) {
    const ip = `${prefix}.${i}`;
    if (isValidLanHostIp(ip, ownIps)) targets.push(ip);
  }

  const responsive = new Set();
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < targets.length) {
      const ip = targets[idx++];
      // Probe port 80 (HTTP/routers) and 62078 (iOS lockdownd) lightly
      const hit = (await tcpProbe(ip, 80, 180)) || (await tcpProbe(ip, 62078, 160));
      if (hit) responsive.add(ip);
    }
  });
  await Promise.all(workers);
  return responsive;
}

/* ==================== Minimal Pure-Node mDNS Discovery ==================== */
function encodeDnsName(name) {
  const parts = [];
  for (const label of name.split('.')) {
    if (!label) continue;
    const buf = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([buf.length]), buf);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function buildMdnsQuery(serviceNames) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // transaction id
  header.writeUInt16BE(0, 2); // flags: standard query
  header.writeUInt16BE(serviceNames.length, 4); // questions
  const questions = serviceNames.map((name) => {
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(12, 0); // PTR
    tail.writeUInt16BE(0x8001, 2); // QU bit + IN class
    return Buffer.concat([encodeDnsName(name), tail]);
  });
  return Buffer.concat([header, ...questions]);
}

function readDnsName(buf, offset, depth = 0) {
  if (depth > 12 || offset >= buf.length) return { name: '', nextOffset: offset };
  const labels = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;

  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) nextOffset = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) nextOffset = pos + 2;
      const target = readDnsName(buf, ptr, depth + 1);
      if (target.name) labels.push(target.name);
      jumped = true;
      break;
    }
    if (pos + 1 + len > buf.length) break;
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
    if (!jumped) nextOffset = pos;
  }

  return { name: labels.join('.'), nextOffset };
}

function parseMdnsResponse(buf) {
  if (buf.length < 12) return { hosts: new Map(), ptrs: new Map(), srvs: new Map() };
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);
  let pos = 12;

  for (let i = 0; i < qdCount; i++) {
    const q = readDnsName(buf, pos);
    pos = q.nextOffset + 4;
    if (pos > buf.length) return { hosts: new Map(), ptrs: new Map(), srvs: new Map() };
  }

  const totalRr = anCount + nsCount + arCount;
  const hosts = new Map(); // host -> ip
  const ptrs = new Map(); // service -> instance[]
  const srvs = new Map(); // instance -> host

  for (let i = 0; i < totalRr; i++) {
    if (pos >= buf.length) break;
    const rr = readDnsName(buf, pos);
    pos = rr.nextOffset;
    if (pos + 10 > buf.length) break;
    const type = buf.readUInt16BE(pos);
    const rdLen = buf.readUInt16BE(pos + 8);
    const rdataStart = pos + 10;
    pos = rdataStart + rdLen;
    if (pos > buf.length) break;

    if (type === 1 && rdLen === 4) {
      const ip = `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`;
      hosts.set(rr.name.toLowerCase(), ip);
    } else if (type === 12) {
      const ptr = readDnsName(buf, rdataStart).name;
      if (ptr) {
        const key = rr.name.toLowerCase();
        if (!ptrs.has(key)) ptrs.set(key, []);
        ptrs.get(key).push(ptr);
      }
    } else if (type === 33 && rdLen > 6) {
      const target = readDnsName(buf, rdataStart + 6).name;
      if (target) srvs.set(rr.name.toLowerCase(), target.toLowerCase());
    }
  }

  return { hosts, ptrs, srvs };
}

async function queryMdns(timeoutMs = 1000) {
  /** @type {Map<string, { hostname: string, services: Set<string> }>} */
  const result = new Map();

  await new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { socket?.close(); } catch {}
      resolve();
    };

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      finish();
      return;
    }

    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    socket.on('message', (msg, rinfo) => {
      const ip = rinfo.address;
      if (!isValidIPv4(ip)) return;
      try {
        const parsed = parseMdnsResponse(msg);
        for (const [host, aIp] of parsed.hosts) {
          if (!result.has(aIp)) result.set(aIp, { hostname: '', services: new Set() });
          const rec = result.get(aIp);
          if (!rec.hostname && host) rec.hostname = cleanHostname(host);
        }
        for (const [svc, instances] of parsed.ptrs) {
          for (const inst of instances) {
            const targetHost = parsed.srvs.get(inst.toLowerCase());
            const mappedIp = (targetHost && parsed.hosts.get(targetHost)) || ip;
            if (!result.has(mappedIp)) result.set(mappedIp, { hostname: '', services: new Set() });
            const rec = result.get(mappedIp);
            rec.services.add(svc);
            const friendly = cleanHostname(inst);
            if (friendly && (!rec.hostname || rec.hostname.length < friendly.length)) {
              rec.hostname = friendly;
            }
          }
        }
      } catch {}
    });

    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(255);
        const query = buildMdnsQuery(MDNS_SERVICES);
        socket.send(query, MDNS_PORT, MDNS_ADDR, () => {});
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });

  return result;
}

/* ==================== LanNetworkScanner Class ==================== */
export class LanNetworkScanner {
  constructor({ intervalMs = DEFAULT_SCAN_INTERVAL_MS, isTransferActive = () => false, onUpdate = () => {} } = {}) {
    this.intervalMs = intervalMs;
    this.isTransferActive = isTransferActive;
    this.onUpdate = onUpdate;

    /** @type {Map<string, object>} ip -> cached LAN device */
    this.devices = new Map();
    /** @type {Map<string, { name: string, expiresAt: number }>} */
    this.hostnameCache = new Map();
    /** @type {Map<string, { hostname: string, services: Set<string> }>} */
    this.mdnsCache = new Map();

    this.scanning = false;
    this.lastScannedAt = 0;
    this.lastError = null;
    this.inFlight = null;
    this.timer = null;
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    // Initial light scan shortly after server boot
    setTimeout(() => {
      if (!this.stopped) this.scan({ manual: false }).catch(() => {});
    }, 600).unref?.();

    this.timer = setInterval(() => {
      if (!this.stopped) this.scan({ manual: false }).catch(() => {});
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
  }

  getDevices() {
    return [...this.devices.values()].sort((a, b) => {
      if (a.deviceType === 'router' && b.deviceType !== 'router') return 1;
      if (b.deviceType === 'router' && a.deviceType !== 'router') return -1;
      return a.ip.localeCompare(b.ip, undefined, { numeric: true });
    });
  }

  getStatus() {
    return {
      scanning: this.scanning,
      lastScannedAt: this.lastScannedAt,
      deviceCount: this.devices.size,
      error: this.lastError,
    };
  }

  async resolveHostname(ip) {
    const cached = this.hostnameCache.get(ip);
    if (cached && cached.expiresAt > Date.now()) return cached.name;

    let resolved = '';
    try {
      const names = await Promise.race([
        dns.promises.reverse(ip),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 450)),
      ]);
      if (Array.isArray(names) && names[0]) {
        resolved = cleanHostname(names[0]);
      }
    } catch {
      // No PTR record or DNS unavailable
    }

    this.hostnameCache.set(ip, {
      name: resolved,
      expiresAt: Date.now() + HOSTNAME_CACHE_TTL_MS,
    });
    return resolved;
  }

  async scan({ manual = false } = {}) {
    if (this.inFlight) return this.inFlight;

    this.inFlight = this._runScan({ manual }).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async _runScan({ manual }) {
    this.scanning = true;
    this.lastError = null;
    this.onUpdate({ devices: this.getDevices(), status: this.getStatus() });

    try {
      const interfaces = getLocalIPv4Interfaces();
      const ownIps = new Set(interfaces.map((i) => i.address));
      const primary = interfaces.find((i) => !i.isVirtual) || interfaces[0];
      const subnetPrefix = primary ? primary.address.split('.').slice(0, 3).join('.') : null;
      const transferBusy = this.isTransferActive();

      // Skip heavy active subnet probing while a file transfer is actively running
      const shouldSweep = subnetPrefix && (manual || !transferBusy);
      const tcpHits = new Set();

      if (shouldSweep) {
        const tasks = [udpWarmSubnet(subnetPrefix, ownIps)];
        if (manual || !this.devices.size) {
          tasks.push(
            queryMdns(950).then((map) => {
              for (const [ip, data] of map) {
                if (isValidLanHostIp(ip, ownIps)) this.mdnsCache.set(ip, data);
              }
            }).catch(() => {})
          );
          tasks.push(
            tcpSweepSubnet(subnetPrefix, ownIps, manual ? 28 : 18).then((hits) => {
              for (const h of hits) tcpHits.add(h);
            }).catch(() => {})
          );
        } else {
          // Periodic lightweight mDNS refresh + quick re-check of previously TCP-found hosts
          tasks.push(
            queryMdns(700).then((map) => {
              for (const [ip, data] of map) {
                if (isValidLanHostIp(ip, ownIps)) this.mdnsCache.set(ip, data);
              }
            }).catch(() => {})
          );
          const knownTcpIps = [...this.devices.values()]
            .filter((d) => d.source === 'tcp' && isValidLanHostIp(d.ip, ownIps))
            .map((d) => d.ip);
          if (knownTcpIps.length > 0) {
            tasks.push(
              Promise.all(knownTcpIps.map(async (ip) => {
                const alive = (await tcpProbe(ip, 80, 180)) || (await tcpProbe(ip, 62078, 160));
                if (alive) tcpHits.add(ip);
              })).catch(() => {})
            );
          }
        }
        await Promise.allSettled(tasks);
        // Short settle so kernel finishes recording ARP replies
        await new Promise((r) => setTimeout(r, 180));
      }

      const arpEntries = await readArpTable(ownIps);
      const discoveredIps = new Map(); // ip -> { mac, source }

      for (const [ip, rec] of arpEntries) {
        discoveredIps.set(ip, { mac: rec.mac, source: 'arp' });
      }
      for (const ip of tcpHits) {
        if (!discoveredIps.has(ip) && isValidLanHostIp(ip, ownIps)) {
          discoveredIps.set(ip, { mac: '', source: 'tcp' });
        }
      }
      for (const ip of this.mdnsCache.keys()) {
        if (!discoveredIps.has(ip) && isValidLanHostIp(ip, ownIps)) {
          discoveredIps.set(ip, { mac: '', source: 'mdns' });
        }
      }

      const now = Date.now();
      const hostnameQueue = [...discoveredIps.keys()].slice(0, 48);
      const dnsNames = new Map();
      await Promise.allSettled(
        hostnameQueue.map(async (ip) => {
          const mdnsName = this.mdnsCache.get(ip)?.hostname || '';
          if (mdnsName) {
            dnsNames.set(ip, mdnsName);
            return;
          }
          const rev = await this.resolveHostname(ip);
          if (rev) dnsNames.set(ip, rev);
        })
      );

      for (const [ip, meta] of discoveredIps) {
        if (!isValidLanHostIp(ip, ownIps)) continue;
        const mdnsInfo = this.mdnsCache.get(ip);
        const hostname = mdnsInfo?.hostname || dnsNames.get(ip) || '';
        const services = mdnsInfo?.services || new Set();
        const classified = classifyLanDevice({ ip, hostname, mac: meta.mac, services });

        this.devices.set(ip, {
          id: `wifi_${ip.replace(/\./g, '_')}`,
          ip,
          name: classified.name,
          hostname: cleanHostname(hostname) || '',
          label: classified.label,
          deviceType: classified.deviceType,
          vendor: classified.vendor,
          status: 'on-wifi',
          source: meta.source,
          lastSeenAt: now,
        });
      }

      // Prune stale devices that disappeared from ARP/mDNS/TCP
      for (const [ip, dev] of this.devices) {
        if (ownIps.has(ip) || now - dev.lastSeenAt > DEVICE_STALE_TTL_MS) {
          this.devices.delete(ip);
        }
      }

      this.lastScannedAt = now;
    } catch (err) {
      this.lastError = err?.message || 'Scan failed';
    } finally {
      this.scanning = false;
      this.onUpdate({ devices: this.getDevices(), status: this.getStatus() });
    }

    return { devices: this.getDevices(), status: this.getStatus() };
  }
}
