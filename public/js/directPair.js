/* Serverless Direct P2P WebRTC pairing (zero cloud, zero signaling server).
 * Works on static HTTPS hosts (like GitHub Pages on iPhone Safari) and single-file airbeam.html!
 * Exchanges compressed SDP offer/answer codes directly between two devices on the same Wi-Fi.
 */
import { sanitizeFilename } from './utils.js';

const DIRECT_CHUNK_SIZE = 64 * 1024;
const MAX_BUFFERED = 4 * 1024 * 1024;
const LOW_THRESHOLD = 512 * 1024;

/* ---- Pairing code codec -------------------------------------------------
 * AB2 (current): compact binary of only the essential SDP fields
 * (ice-ufrag/pwd, DTLS fingerprint as 32 raw bytes, setup, max-message-size,
 * candidates with binary addresses) + peer name/color/type. A typical iOS
 * offer is ~170 chars vs ~1000 for AB1, so the QR drops from ~105 modules
 * (unscannable off a phone screen) to ~45. SDP is rebuilt from a template.
 * AB1 (legacy): base64url JSON with full SDP. Still accepted on decode. */

const AB2_SETUP = ['actpass', 'active', 'passive'];
const AB2_DEVICE_TYPES = ['phone', 'tablet', 'laptop', 'desktop', 'tv', 'router', 'device'];
const AB2_CAND_TYPES = ['host', 'srflx', 'prflx', 'relay'];
const AB2_TCP_TYPES = ['', 'active', 'passive', 'so'];

function ab2B64UrlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function ab2B64UrlDecode(text) {
  const cleaned = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function ab2ParseIpv4(addr) {
  const parts = String(addr).split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    out.push(Number(part));
  }
  return out;
}

function ab2ParseIpv6(addr) {
  let text = String(addr).toLowerCase();
  if (text.includes('.')) { /* ipv4-mapped tail */
    const idx = text.lastIndexOf(':');
    const v4 = ab2ParseIpv4(text.slice(idx + 1));
    if (!v4) return null;
    text = text.slice(0, idx + 1) + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) => (side === '' ? [] : side.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parseSide(halves[0]);
  const tail = halves.length === 2 ? parseSide(halves[1]) : [];
  if (head.includes(NaN) || tail.includes(NaN)) return null;
  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail]
    : head;
  if (groups.length !== 8 || groups.some((g) => g < 0 || g > 0xffff)) return null;
  const out = [];
  for (const g of groups) out.push(g >> 8, g & 0xff);
  return out;
}

function ab2FormatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(':');
}

/* Parse one a=candidate line into a compact record, or null if unusable. */
function ab2ParseCandidate(line) {
  const m = line.match(/^a=candidate:\S+ (\d+) (udp|tcp) (\d+) (\S+) (\d+) typ (\w+)(.*)$/i);
  if (!m) return null;
  const [, component, proto, , addr, port, candType, rest] = m;
  if (component !== '1') return null; /* datachannel is component 1 only */
  const tcpType = (rest.match(/tcptype (\w+)/i) || [])[1]?.toLowerCase() || '';
  let addrKind; let addrBytes = null; let addrText = null;
  const uuid = addr.match(/^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/i);
  if (uuid) {
    addrKind = 1;
    const hex = uuid.slice(1).join('');
    addrBytes = [];
    for (let i = 0; i < 32; i += 2) addrBytes.push(parseInt(hex.slice(i, i + 2), 16));
  } else if (ab2ParseIpv4(addr)) {
    addrKind = 0; addrBytes = ab2ParseIpv4(addr);
  } else if (addr.includes(':') && ab2ParseIpv6(addr)) {
    addrKind = 2; addrBytes = ab2ParseIpv6(addr);
  } else if (/^[A-Za-z0-9.-]+$/.test(addr) && addr.length <= 63) {
    addrKind = 3; addrText = addr;
  } else return null;
  return {
    addrKind, addrBytes, addrText,
    proto: proto.toLowerCase(),
    port: Number(port),
    candType: AB2_CAND_TYPES.includes(candType.toLowerCase()) ? candType.toLowerCase() : 'host',
    tcpType: AB2_TCP_TYPES.includes(tcpType) ? tcpType : '',
    rawAddr: addr,
  };
}

export function encodeDirectSignal(obj) {
  try {
    return ab2EncodeSignal(obj);
  } catch {
    /* Fall back to legacy full-SDP code if anything is non-standard. */
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    return 'AB1:' + ab2B64UrlEncode(bytes);
  }
}

function ab2EncodeSignal(obj) {
  const sdp = String(obj.sdp || '');
  const grab = (re) => (sdp.match(re) || [])[1];
  const ufrag = grab(/a=ice-ufrag:(\S+)/);
  const pwd = grab(/a=ice-pwd:(\S+)/);
  const fpHex = grab(/a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/);
  const setup = (grab(/a=setup:(\w+)/) || (obj.k === 'offer' ? 'actpass' : 'active')).toLowerCase();
  const maxMsg = Number(grab(/a=max-message-size:(\d+)/) || 0);
  if (!ufrag || !pwd || !fpHex || ufrag.length > 32 || pwd.length > 64) throw new Error('non-standard sdp');
  const fpBytes = fpHex.split(':').map((h) => parseInt(h, 16));
  if (fpBytes.length !== 32 || fpBytes.some((b) => Number.isNaN(b))) throw new Error('bad fingerprint');

  let candidates = sdp.split(/\r?\n/).filter((l) => l.startsWith('a=candidate:'))
    .map(ab2ParseCandidate).filter(Boolean);
  /* Same-Wi-Fi only: UDP host candidates are what connect. Drop TCP dupes
   * when UDP exists, dedupe, prefer IPv4/mDNS, cap count to keep QR small. */
  if (candidates.some((c) => c.proto === 'udp')) candidates = candidates.filter((c) => c.proto === 'udp');
  const seen = new Set();
  candidates = candidates.filter((c) => {
    const key = `${c.rawAddr}:${c.port}:${c.proto}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const rank = (c) => (c.addrKind === 0 ? 0 : c.addrKind === 1 ? 1 : c.addrKind === 2 ? 3 : 2);
  candidates.sort((a, b) => rank(a) - rank(b));
  candidates = candidates.slice(0, 6);
  if (!candidates.length) throw new Error('no candidates');

  const out = [];
  const pushStr = (s) => { const b = new TextEncoder().encode(s); out.push(b.length, ...b); };
  out.push(0x20 | (obj.k === 'answer' ? 1 : 0) | (Math.max(0, AB2_SETUP.indexOf(setup)) << 2));
  pushStr(ufrag);
  pushStr(pwd);
  out.push(...fpBytes);
  let v = maxMsg;
  do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v);
  const peer = obj.p || {};
  pushStr(String(peer.name || 'Direct Peer').slice(0, 24));
  const color = String(peer.color || '').match(/^#([0-9a-f]{6})$/i);
  const colorNum = color ? parseInt(color[1], 16) : 0x8b5cf6;
  out.push((colorNum >> 16) & 0xff, (colorNum >> 8) & 0xff, colorNum & 0xff);
  out.push(Math.max(0, AB2_DEVICE_TYPES.indexOf(peer.deviceType)));
  out.push(candidates.length);
  for (const c of candidates) {
    out.push(
      c.addrKind
      | (c.proto === 'tcp' ? 4 : 0)
      | (AB2_CAND_TYPES.indexOf(c.candType) << 3)
      | (AB2_TCP_TYPES.indexOf(c.tcpType) << 5),
    );
    if (c.addrKind === 3) pushStr(c.addrText);
    else out.push(...c.addrBytes);
    out.push((c.port >> 8) & 0xff, c.port & 0xff);
  }
  return 'AB2:' + ab2B64UrlEncode(new Uint8Array(out));
}

function ab2DecodeSignal(bytes) {
  let pos = 0;
  const take = (n) => { const s = bytes.slice(pos, pos + n); if (s.length !== n) throw new Error('truncated'); pos += n; return s; };
  const takeStr = () => new TextDecoder().decode(take(take(1)[0]));
  const header = take(1)[0];
  const kind = (header & 1) ? 'answer' : 'offer';
  const setup = AB2_SETUP[(header >> 2) & 3] || 'actpass';
  const ufrag = takeStr();
  const pwd = takeStr();
  const fp = [...take(32)].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':');
  let maxMsg = 0; let shift = 0; let byte;
  do { byte = take(1)[0]; maxMsg += (byte & 0x7f) * (2 ** shift); shift += 7; } while (byte & 0x80);
  const name = takeStr();
  const colorBytes = take(3);
  const color = '#' + [...colorBytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const deviceType = AB2_DEVICE_TYPES[take(1)[0]] || 'phone';
  const candCount = take(1)[0];
  const candLines = [];
  for (let i = 0; i < candCount; i++) {
    const flags = take(1)[0];
    const addrKind = flags & 3;
    const proto = (flags & 4) ? 'tcp' : 'udp';
    const candType = AB2_CAND_TYPES[(flags >> 3) & 3];
    const tcpType = AB2_TCP_TYPES[(flags >> 5) & 3];
    let addr;
    if (addrKind === 0) addr = [...take(4)].join('.');
    else if (addrKind === 1) {
      const hex = [...take(16)].map((b) => b.toString(16).padStart(2, '0')).join('');
      addr = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.local`;
    } else if (addrKind === 2) addr = ab2FormatIpv6(take(16));
    else addr = takeStr();
    const portBytes = take(2);
    const port = (portBytes[0] << 8) | portBytes[1];
    const typePref = { host: 126, prflx: 110, srflx: 100, relay: 0 }[candType];
    const priority = (typePref * 16777216) + ((65535 - i * 256) * 256) + 255;
    candLines.push(
      `a=candidate:${i + 1} 1 ${proto} ${priority} ${addr} ${port} typ ${candType}`
      + (proto === 'tcp' && tcpType ? ` tcptype ${tcpType}` : '')
      + ' generation 0 network-cost 999',
    );
  }
  const sdp = [
    'v=0',
    `o=- ${Date.now()} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...candLines,
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    ...(maxMsg ? [`a=max-message-size:${maxMsg}`] : []),
    '',
  ].join('\r\n');
  return {
    k: kind,
    t: kind,
    sdp,
    p: { id: `ab2_${ufrag}`, name, color, deviceType },
  };
}

export function decodeDirectSignal(code) {
  const text = String(code || '').trim();
  if (text.startsWith('AB2:')) return ab2DecodeSignal(ab2B64UrlDecode(text.slice(4)));
  const cleaned = text.replace(/^AB1:/, '');
  return JSON.parse(new TextDecoder().decode(ab2B64UrlDecode(cleaned)));
}

const encodeSignal = encodeDirectSignal;
const decodeSignal = decodeDirectSignal;

function waitForIceComplete(pc, timeoutMs = 4500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }, timeoutMs);
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function waitForDirectDrain(dc) {
  if (dc.bufferedAmount <= MAX_BUFFERED) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onLow = () => { dc.removeEventListener('close', onClose); resolve(); };
    const onClose = () => { dc.removeEventListener('bufferedamountlow', onLow); reject(new Error('Channel closed')); };
    dc.addEventListener('bufferedamountlow', onLow, { once: true });
    dc.addEventListener('close', onClose, { once: true });
  });
}

export class DirectPeerSession {
  constructor(callbacks) {
    this.cb = callbacks;
    this.pc = null;
    this.dc = null;
    this.peer = null;
    this.receiving = null;
    this.sendingFiles = null;
  }

  get isConnected() {
    return this.dc?.readyState === 'open';
  }

  close() {
    try { this.dc?.close(); } catch {}
    try { this.pc?.close(); } catch {}
    this.dc = null;
    this.pc = null;
    this.receiving = null;
    if (this.peer) {
      const id = this.peer.id;
      this.peer = null;
      this.cb.onDisconnected?.(id);
    }
  }

  async createOffer(selfInfo) {
    this.close();
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    const dc = pc.createDataChannel('airbeam-direct', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_THRESHOLD;
    this.attachChannel(dc, selfInfo);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceComplete(pc);

    return encodeSignal({
      k: 'offer',
      sdp: pc.localDescription.sdp,
      t: pc.localDescription.type,
      p: {
        id: selfInfo.id || 'direct_host',
        name: selfInfo.name,
        color: selfInfo.color,
        deviceType: selfInfo.deviceType,
      },
    });
  }

  async acceptOfferAndCreateAnswer(offerCode, selfInfo) {
    const parsed = decodeSignal(offerCode);
    if (!parsed || parsed.k !== 'offer' || !parsed.sdp) {
      throw new Error('Invalid pairing code. Copy the full code starting with AB2:');
    }
    this.close();
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.peer = {
      id: `direct_${parsed.p?.id || 'peer'}`,
      name: parsed.p?.name || 'Direct Peer',
      color: parsed.p?.color || '#8B5CF6',
      deviceType: parsed.p?.deviceType || 'phone',
      label: 'Direct P2P',
      isDirect: true,
    };

    pc.ondatachannel = (ev) => {
      ev.channel.binaryType = 'arraybuffer';
      ev.channel.bufferedAmountLowThreshold = LOW_THRESHOLD;
      this.attachChannel(ev.channel, selfInfo);
    };

    await pc.setRemoteDescription(new RTCSessionDescription({ type: parsed.t || 'offer', sdp: parsed.sdp }));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceComplete(pc);

    return encodeSignal({
      k: 'answer',
      sdp: pc.localDescription.sdp,
      t: pc.localDescription.type,
      p: {
        id: selfInfo.id || 'direct_guest',
        name: selfInfo.name,
        color: selfInfo.color,
        deviceType: selfInfo.deviceType,
      },
    });
  }

  async applyAnswer(answerCode) {
    if (!this.pc) throw new Error('Create a pairing code first.');
    const parsed = decodeSignal(answerCode);
    if (!parsed || parsed.k !== 'answer' || !parsed.sdp) {
      throw new Error('Invalid reply code. Copy the full code starting with AB2:');
    }
    this.peer = {
      id: `direct_${parsed.p?.id || 'peer'}`,
      name: parsed.p?.name || 'Direct Peer',
      color: parsed.p?.color || '#8B5CF6',
      deviceType: parsed.p?.deviceType || 'phone',
      label: 'Direct P2P',
      isDirect: true,
    };
    await this.pc.setRemoteDescription(new RTCSessionDescription({ type: parsed.t || 'answer', sdp: parsed.sdp }));
  }

  attachChannel(dc, selfInfo) {
    this.dc = dc;

    dc.onopen = () => {
      dc.send(JSON.stringify({
        kind: 'hello',
        peer: {
          id: selfInfo.id || 'direct_peer',
          name: selfInfo.name,
          color: selfInfo.color,
          deviceType: selfInfo.deviceType,
        },
      }));
      if (this.peer) this.cb.onConnected?.(this.peer);
    };

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        this.handleControl(msg);
      } else if (event.data instanceof ArrayBuffer && this.receiving) {
        const rx = this.receiving;
        rx.chunks.push(event.data);
        rx.bytes += event.data.byteLength;
        const pct = rx.total > 0 ? Math.min(100, (rx.bytes / rx.total) * 100) : 100;
        const elapsed = Math.max(0.05, (performance.now() - rx.startedAt) / 1000);
        const speed = rx.bytes / elapsed;
        this.cb.onProgress?.(this.peer, {
          direction: 'receive',
          fileName: rx.name,
          bytes: rx.bytes,
          total: rx.total,
          percent: pct,
          speed,
          eta: speed > 0 ? Math.max(0, rx.total - rx.bytes) / speed : 0,
        });
      }
    };

    dc.onclose = () => {
      if (this.peer) {
        const id = this.peer.id;
        this.peer = null;
        this.cb.onDisconnected?.(id);
      }
    };
  }

  handleControl(msg) {
    if (msg.kind === 'hello' && msg.peer) {
      this.peer = {
        id: `direct_${msg.peer.id || 'peer'}`,
        name: msg.peer.name || 'Direct Peer',
        color: msg.peer.color || '#06B6D4',
        deviceType: msg.peer.deviceType || 'phone',
        label: 'Direct P2P',
        isDirect: true,
      };
      this.cb.onConnected?.(this.peer);
    } else if (msg.kind === 'text-share') {
      this.cb.onText?.({
        id: msg.id,
        from: this.peer?.id || 'direct',
        fromName: this.peer?.name || 'Direct Peer',
        fromDeviceType: this.peer?.deviceType || 'phone',
        fromColor: this.peer?.color || '#06B6D4',
        text: msg.text,
        sentAt: Date.now(),
      });
    } else if (msg.kind === 'file-start') {
      this.receiving = {
        name: sanitizeFilename(msg.name),
        total: Number(msg.size) || 0,
        mime: msg.mime || 'application/octet-stream',
        chunks: [],
        bytes: 0,
        startedAt: performance.now(),
      };
      this.cb.onReceiveStart?.(this.peer, this.receiving);
    } else if (msg.kind === 'file-end' && this.receiving) {
      const rx = this.receiving;
      this.receiving = null;
      const blob = new Blob(rx.chunks, { type: rx.mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = rx.name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const elapsed = Math.max(0.05, (performance.now() - rx.startedAt) / 1000);
      this.cb.onComplete?.(this.peer, {
        direction: 'receive',
        title: rx.name,
        size: rx.bytes,
        avgSpeed: rx.bytes / elapsed,
      });
    }
  }

  sendText(text) {
    if (!this.isConnected) return false;
    this.dc.send(JSON.stringify({ kind: 'text-share', id: `txt_${Date.now()}`, text }));
    return true;
  }

  async sendFiles(fileList) {
    if (!this.isConnected) throw new Error('Direct peer is not connected.');
    const files = Array.from(fileList || []).filter(Boolean);
    for (const file of files) {
      const name = sanitizeFilename(file.name);
      const startedAt = performance.now();
      this.dc.send(JSON.stringify({
        kind: 'file-start',
        name,
        size: file.size,
        mime: file.type || 'application/octet-stream',
      }));
      this.cb.onSendStart?.(this.peer, { name, total: file.size });

      let offset = 0;
      while (offset < file.size) {
        await waitForDirectDrain(this.dc);
        const buf = await file.slice(offset, offset + DIRECT_CHUNK_SIZE).arrayBuffer();
        this.dc.send(buf);
        offset += buf.byteLength;
        const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const speed = offset / elapsed;
        this.cb.onProgress?.(this.peer, {
          direction: 'send',
          fileName: name,
          bytes: offset,
          total: file.size,
          percent: file.size > 0 ? Math.min(100, (offset / file.size) * 100) : 100,
          speed,
          eta: speed > 0 ? Math.max(0, file.size - offset) / speed : 0,
        });
      }

      this.dc.send(JSON.stringify({ kind: 'file-end' }));
      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      this.cb.onComplete?.(this.peer, {
        direction: 'send',
        title: name,
        size: file.size,
        avgSpeed: file.size / elapsed,
      });
    }
  }
}
