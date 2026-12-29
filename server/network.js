import os from 'node:os';

const VIRTUAL_IFACE_RE = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|zt|tailscale|podman|cni|flannel|awdl|llw|utun)/i;

/**
 * Returns true if IPv4 address belongs to an RFC1918 private LAN block.
 */
function isPrivateIPv4(ip) {
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
}

/**
 * Ranks detected IPv4 interfaces so the host's primary Wi-Fi/Ethernet LAN IP comes first.
 */
export function getLocalIPv4Interfaces() {
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' && addr.family !== 4) continue;
      if (addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // link-local APIPA

      let score = 0;
      const isVirtual = VIRTUAL_IFACE_RE.test(name);
      if (!isVirtual) score += 100;
      if (/^(wlan|wi-?fi|en0|eth|enp|ens|wlp)/i.test(name)) score += 30;
      if (addr.address.startsWith('192.168.')) score += 40;
      else if (addr.address.startsWith('10.')) score += 30;
      else if (isPrivateIPv4(addr.address)) score += 20;

      candidates.push({
        name,
        address: addr.address,
        isVirtual,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));

  // Deduplicate by address
  const seen = new Set();
  const unique = [];
  for (const c of candidates) {
    if (seen.has(c.address)) continue;
    seen.add(c.address);
    unique.push({ name: c.name, address: c.address, isVirtual: c.isVirtual });
  }
  return unique;
}

export function getPrimaryLocalIP() {
  const list = getLocalIPv4Interfaces();
  return list.length > 0 ? list[0].address : '127.0.0.1';
}

const ADJECTIVES = [
  'Cyan', 'Solar', 'Indigo', 'Amber', 'Coral', 'Mint',
  'Cobalt', 'Lunar', 'Velvet', 'Swift', 'Frost', 'Crimson',
  'Silver', 'Jade', 'Azure', 'Ember', 'Nova', 'Breeze',
  'Quartz', 'Prism', 'Sage', 'Neon', 'Cloud', 'Spark',
];

const ANIMALS = [
  'Fox', 'Lynx', 'Otter', 'Finch', 'Panda', 'Falcon',
  'Wolf', 'Koala', 'Crane', 'Hawk', 'Robin', 'Badger',
  'Tiger', 'Heron', 'Marten', 'Whale', 'Seal', 'Raven',
  'Geese', 'Bison', 'Orca', 'Puma', 'Wren', 'Gecko',
];

const ACCENTS = [
  '#06B6D4', // cyan
  '#8B5CF6', // violet
  '#3B82F6', // blue
  '#10B981', // emerald
  '#F59E0B', // amber
  '#F43F5E', // rose
  '#14B8A6', // teal
  '#6366F1', // indigo
];

export function generateFunIdentity(usedNames = new Set()) {
  for (let i = 0; i < 40; i++) {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const animal = ANIMALS[Math.floor(Math.random() * ANIMALS.length)];
    const name = `${adj} ${animal}`;
    if (!usedNames.has(name)) {
      return {
        name,
        color: ACCENTS[Math.floor(Math.random() * ACCENTS.length)],
      };
    }
  }
  const suffix = Math.floor(10 + Math.random() * 89);
  return {
    name: `${ADJECTIVES[0]} ${ANIMALS[0]} ${suffix}`,
    color: ACCENTS[0],
  };
}

/**
 * Classifies device type and short OS/browser hint from User-Agent header.
 */
export function parseUserAgent(ua = '') {
  const s = ua.toLowerCase();
  let deviceType = 'desktop';
  let os = 'Unknown OS';
  let browser = 'Browser';

  if (/ipad|tablet|(android(?!.*mobile))/.test(s)) {
    deviceType = 'tablet';
  } else if (/iphone|ipod|android.*mobile|windows phone|mobile/.test(s)) {
    deviceType = 'phone';
  } else if (/macintosh|mac os x|windows nt|cros|x11|linux/.test(s)) {
    deviceType = /macintosh|cros/.test(s) ? 'laptop' : 'desktop';
  }

  if (/iphone|ipod/.test(s)) os = 'iOS';
  else if (/ipad/.test(s)) os = 'iPadOS';
  else if (/android/.test(s)) os = 'Android';
  else if (/mac os x/.test(s)) os = 'macOS';
  else if (/windows/.test(s)) os = 'Windows';
  else if (/cros/.test(s)) os = 'ChromeOS';
  else if (/linux/.test(s)) os = 'Linux';

  if (/edg\//.test(s)) browser = 'Edge';
  else if (/opr\/|opera/.test(s)) browser = 'Opera';
  else if (/firefox|fxios/.test(s)) browser = 'Firefox';
  else if (/chrome|crios/.test(s)) browser = 'Chrome';
  else if (/safari/.test(s)) browser = 'Safari';

  return { deviceType, os, browser, label: `${os} · ${browser}` };
}

export function normalizeClientIP(remoteAddress = '') {
  if (remoteAddress.startsWith('::ffff:')) {
    return remoteAddress.slice(7);
  }
  return remoteAddress;
}
