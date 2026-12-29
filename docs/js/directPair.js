/* Serverless Direct P2P WebRTC pairing (zero cloud, zero signaling server).
 * Works on static HTTPS hosts (like GitHub Pages on iPhone Safari) and single-file airbeam.html!
 * Exchanges compressed SDP offer/answer codes directly between two devices on the same Wi-Fi.
 */
import { sanitizeFilename } from './utils.js';

const DIRECT_CHUNK_SIZE = 64 * 1024;
const MAX_BUFFERED = 4 * 1024 * 1024;
const LOW_THRESHOLD = 512 * 1024;

function encodeSignal(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'AB1:' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeSignal(code) {
  const cleaned = String(code || '').trim().replace(/^AB1:/, '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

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
      throw new Error('Invalid pairing code. Copy the full code starting with AB1:');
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
      throw new Error('Invalid reply code. Copy the full code starting with AB1:');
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
