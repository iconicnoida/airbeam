import { sanitizeFilename } from './utils.js';

const CHUNK_SIZE = 64 * 1024; // 64 KB SCTP-safe WebRTC chunk size
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB high-water mark
const BUFFERED_LOW_THRESHOLD = 512 * 1024; // 512 KB low-water mark
const WEBRTC_CONNECT_TIMEOUT_MS = 5500;
const SW_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024; // Stream directly via SW for >= 8 MB files

class SpeedTracker {
  constructor(totalBytes) {
    this.totalBytes = Math.max(0, totalBytes || 0);
    this.transferredBytes = 0;
    this.startedAt = performance.now();
    this.lastSampleAt = this.startedAt;
    this.lastSampleBytes = 0;
    this.emaBps = 0;
    this.lastEmitAt = 0;
  }

  update(totalTransferred, force = false) {
    const now = performance.now();
    this.transferredBytes = Math.min(totalTransferred, this.totalBytes || totalTransferred);
    const dt = (now - this.lastSampleAt) / 1000;
    if (dt >= 0.25) {
      const instBps = (this.transferredBytes - this.lastSampleBytes) / dt;
      this.emaBps = this.emaBps > 0 ? this.emaBps * 0.65 + instBps * 0.35 : instBps;
      this.lastSampleAt = now;
      this.lastSampleBytes = this.transferredBytes;
    }

    if (!force && now - this.lastEmitAt < 95) return null;
    this.lastEmitAt = now;

    const elapsedSec = Math.max(0.001, (now - this.startedAt) / 1000);
    const avgBps = this.transferredBytes / elapsedSec;
    const speed = this.emaBps > 0 ? this.emaBps : avgBps;
    const percent = this.totalBytes > 0 ? Math.min(100, (this.transferredBytes / this.totalBytes) * 100) : 100;
    const remaining = Math.max(0, this.totalBytes - this.transferredBytes);
    const eta = speed > 0 ? remaining / speed : 0;

    return {
      bytes: this.transferredBytes,
      total: this.totalBytes,
      percent,
      speed,
      avgSpeed: avgBps,
      eta,
    };
  }
}

/**
 * Memory-safe file sink supporting:
 * 1. File System Access API (direct to disk via FileSystemFileHandle)
 * 2. Service Worker ReadableStream download proxy (zero-spike multi-GB downloads)
 * 3. Blob anchor fallback (small files or when SW isn't controlling yet)
 */
async function createFileSink({ name, size, mime, fileHandle = null }) {
  const safeName = sanitizeFilename(name);

  // Strategy 1: User-selected FileSystemFileHandle (Chromium desktop HTTPS/localhost)
  if (fileHandle && typeof fileHandle.createWritable === 'function') {
    const writable = await fileHandle.createWritable();
    return {
      mode: 'fs-access',
      async write(chunk) {
        await writable.write(chunk);
      },
      async close() {
        await writable.close();
      },
      async abort() {
        try { await writable.abort(); } catch {}
      },
    };
  }

  // Strategy 2: Service Worker streaming download proxy for large files
  const swController = navigator.serviceWorker?.controller;
  if (swController && size >= SW_STREAM_THRESHOLD_BYTES) {
    try {
      const streamId = `dl_${crypto.randomUUID().replace(/-/g, '')}`;
      const channel = new MessageChannel();
      const port = channel.port1;

      const readyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SW stream timeout')), 3000);
        port.onmessage = (e) => {
          if (e.data?.type === 'ready') {
            clearTimeout(timer);
            resolve();
          }
        };
      });

      swController.postMessage({
        type: 'REGISTER_DOWNLOAD_STREAM',
        streamId,
        filename: safeName,
        size,
        mime: mime || 'application/octet-stream',
      }, [channel.port2]);

      await readyPromise;

      let cancelled = false;
      const pullStarted = new Promise((resolve) => {
        port.onmessage = (e) => {
          if (e.data?.type === 'pull-start') resolve();
          else if (e.data?.type === 'cancelled') cancelled = true;
        };
      });

      // Trigger browser native download stream via hidden anchor
      const a = document.createElement('a');
      a.href = `/__airbeam_dl/${streamId}`;
      a.download = safeName;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 1500);

      await Promise.race([
        pullStarted,
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);

      return {
        mode: 'sw-stream',
        async write(chunk) {
          if (cancelled) throw new Error('Download canceled by user');
          const buf = chunk instanceof ArrayBuffer
            ? chunk
            : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
          port.postMessage({ type: 'chunk', chunk: buf }, [buf]);
        },
        async close() {
          port.postMessage({ type: 'end' });
        },
        async abort(reason) {
          try {
            port.postMessage({ type: 'abort', reason: reason || 'Transfer canceled' });
          } catch {}
        },
      };
    } catch (err) {
      console.warn('[AirBeam] SW stream fallback to Blob:', err.message);
    }
  }

  // Strategy 3: Blob download fallback
  const parts = [];
  return {
    mode: 'blob',
    async write(chunk) {
      parts.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
    },
    async close() {
      const blob = new Blob(parts, { type: mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = safeName;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      parts.length = 0;
    },
    async abort() {
      parts.length = 0;
    },
  };
}

function waitForBufferDrain(dc, signal) {
  if (dc.bufferedAmount <= MAX_BUFFERED_AMOUNT) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLow = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('DataChannel closed')); };
    const onAbort = () => { cleanup(); reject(new Error('Transfer canceled')); };
    dc.addEventListener('bufferedamountlow', onLow, { once: true });
    dc.addEventListener('close', onClose, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class TransferEngine {
  /**
   * @param {import('./signaling.js').SignalingClient} signaling
   * @param {object} callbacks
   */
  constructor(signaling, callbacks) {
    this.signaling = signaling;
    this.cb = callbacks;
    /** @type {Map<string, object>} transferId -> session state */
    this.sessions = new Map();
    /** @type {Map<string, RTCIceCandidateInit[]>} */
    this.pendingIce = new Map();

    this.bindSignaling();
  }

  bindSignaling() {
    this.signaling.on('transfer-request', (msg) => {
      this.cb.onIncomingRequest?.(msg);
    });

    this.signaling.on('transfer-accept', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.role !== 'sender') return;
      session.streamToken = msg.streamToken;
      this.startSenderTransfer(session);
    });

    this.signaling.on('transfer-stream-ready', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.role !== 'receiver') return;
      session.streamToken = msg.streamToken;
      if (session.awaitingFallback) {
        this.startReceiverHttpFallback(session);
      }
    });

    this.signaling.on('transfer-decline', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session) return;
      this.teardownSession(session);
      this.cb.onTransferDeclined?.(session, msg.fromName);
    });

    this.signaling.on('transfer-cancel', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session) return;
      this.abortSession(session, `${msg.fromName || 'Peer'} canceled the transfer.`, false);
    });

    this.signaling.on('transfer-error', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session) return;
      this.abortSession(session, msg.error || 'Transfer failed.', false);
    });

    this.signaling.on('transport-fallback', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.finished || session.canceled) return;
      if (session.role === 'receiver' && session.transport !== 'http') {
        this.closePeerConnection(session);
        session.transport = 'http';
        this.cb.onTransportChanged?.(session, 'http');
        if (session.streamToken) {
          this.startReceiverHttpFallback(session);
        } else {
          session.awaitingFallback = true;
        }
      }
    });

    this.signaling.on('rtc-offer', async (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.role !== 'receiver' || session.transport === 'http') return;
      await this.handleRtcOffer(session, msg.sdp, msg.from);
    });

    this.signaling.on('rtc-answer', async (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.role !== 'sender' || !session.pc) return;
      try {
        await session.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        await this.flushPendingIce(session);
      } catch (err) {
        this.fallbackSenderToHttp(session, 'answer-error');
      }
    });

    this.signaling.on('rtc-ice', async (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || !msg.candidate) return;
      if (session.pc && session.pc.remoteDescription) {
        try {
          await session.pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
        } catch {}
      } else {
        if (!this.pendingIce.has(session.transferId)) {
          this.pendingIce.set(session.transferId, []);
        }
        this.pendingIce.get(session.transferId).push(msg.candidate);
      }
    });

    // Receive coarse progress pings from sender if receiver is only tracking via WS
    this.signaling.on('transfer-progress', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.finished || session.canceled) return;
      if (session.role === 'receiver' && !session.tracker && msg.total > 0) {
        const pct = Math.min(100, (msg.bytes / msg.total) * 100);
        this.cb.onProgress?.(session, {
          bytes: msg.bytes,
          total: msg.total,
          percent: pct,
          speed: msg.speed || 0,
          eta: msg.speed > 0 ? Math.max(0, msg.total - msg.bytes) / msg.speed : 0,
          fileIndex: msg.fileIndex || 0,
        });
      }
    });

    this.signaling.on('transfer-complete', (msg) => {
      const session = this.sessions.get(msg.transferId);
      if (!session || session.finished || session.canceled) return;
      // Sender waits for receiver ack if not already finished
      if (session.role === 'sender') {
        this.completeSession(session);
      }
    });
  }

  /**
   * Initiates a file transfer request to a discovered peer.
   */
  sendFiles(peer, fileList) {
    const files = Array.from(fileList || []).filter((f) => f && typeof f.size === 'number');
    if (files.length === 0) return null;

    const transferId = `tx_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const metas = files.map((f) => ({
      name: sanitizeFilename(f.name),
      size: f.size,
      type: f.type || 'application/octet-stream',
    }));
    const totalSize = metas.reduce((sum, m) => sum + m.size, 0);

    const session = {
      transferId,
      role: 'sender',
      peerId: peer.id,
      peerName: peer.name,
      files,
      metas,
      totalSize,
      transport: 'webrtc',
      status: 'pending',
      pc: null,
      dc: null,
      xhr: null,
      streamToken: null,
      abortController: new AbortController(),
      tracker: null,
      connectTimer: null,
      finished: false,
      canceled: false,
      startedAt: Date.now(),
    };

    this.sessions.set(transferId, session);
    this.cb.onSessionStart?.(session);

    const sent = this.signaling.send({
      type: 'transfer-request',
      transferId,
      to: peer.id,
      files: metas,
    });

    if (!sent) {
      this.abortSession(session, 'Not connected to local signaling server.', false);
      return null;
    }

    return session;
  }

  /**
   * Accepts an incoming transfer offer from another peer.
   */
  acceptIncoming(request, { fileHandle = null } = {}) {
    const metas = Array.isArray(request.files) ? request.files : [];
    const totalSize = metas.reduce((sum, f) => sum + (Number(f.size) || 0), 0);

    const session = {
      transferId: request.transferId,
      role: 'receiver',
      peerId: request.from,
      peerName: request.fromName,
      files: [],
      metas,
      totalSize,
      fileHandle,
      transport: 'webrtc',
      status: 'connecting',
      pc: null,
      dc: null,
      sink: null,
      streamToken: null,
      awaitingFallback: false,
      abortController: new AbortController(),
      tracker: new SpeedTracker(totalSize),
      bytesReceivedPriorFiles: 0,
      currentFileIndex: 0,
      currentFileBytes: 0,
      finished: false,
      canceled: false,
      startedAt: Date.now(),
    };

    this.sessions.set(request.transferId, session);
    this.cb.onSessionStart?.(session);

    this.signaling.send({
      type: 'transfer-accept',
      transferId: request.transferId,
      to: request.from,
      preferredTransport: 'webrtc',
    });

    return session;
  }

  declineIncoming(request) {
    this.signaling.send({
      type: 'transfer-decline',
      transferId: request.transferId,
      to: request.from,
    });
  }

  cancelTransfer(transferId) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    this.abortSession(session, 'Transfer canceled.', true);
  }

  async flushPendingIce(session) {
    const list = this.pendingIce.get(session.transferId);
    if (!list || !session.pc) return;
    this.pendingIce.delete(session.transferId);
    for (const candidate of list) {
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {}
    }
  }

  async startSenderTransfer(session) {
    if (session.canceled || session.finished) return;
    session.status = 'connecting';
    this.cb.onStateChange?.(session);

    if (typeof RTCPeerConnection === 'undefined') {
      this.fallbackSenderToHttp(session, 'no-webrtc');
      return;
    }

    try {
      // Strictly local-LAN ICE config: ZERO external STUN/TURN servers
      const pc = new RTCPeerConnection({ iceServers: [] });
      session.pc = pc;

      const dc = pc.createDataChannel('airbeam', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;
      session.dc = dc;

      session.connectTimer = setTimeout(() => {
        if (session.dc?.readyState !== 'open' && !session.canceled && !session.finished) {
          this.fallbackSenderToHttp(session, 'webrtc-timeout');
        }
      }, WEBRTC_CONNECT_TIMEOUT_MS);

      pc.onicecandidate = (e) => {
        if (e.candidate && !session.canceled && session.transport === 'webrtc') {
          this.signaling.send({
            type: 'rtc-ice',
            transferId: session.transferId,
            to: session.peerId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && !session.canceled && !session.finished && session.transport === 'webrtc') {
          this.fallbackSenderToHttp(session, 'ice-failed');
        }
      };

      dc.onopen = () => {
        if (session.transport !== 'webrtc' || session.canceled || session.finished) return;
        clearTimeout(session.connectTimer);
        session.status = 'transferring';
        this.cb.onStateChange?.(session);
        this.pumpSenderDataChannel(session);
      };

      dc.onerror = () => {
        if (session.transport === 'webrtc' && !session.canceled && !session.finished && session.tracker === null) {
          this.fallbackSenderToHttp(session, 'dc-error');
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.signaling.send({
        type: 'rtc-offer',
        transferId: session.transferId,
        to: session.peerId,
        sdp: pc.localDescription.toJSON(),
      });
    } catch {
      this.fallbackSenderToHttp(session, 'webrtc-init-error');
    }
  }

  async handleRtcOffer(session, sdp, fromId) {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      session.pc = pc;

      pc.onicecandidate = (e) => {
        if (e.candidate && !session.canceled && session.transport === 'webrtc') {
          this.signaling.send({
            type: 'rtc-ice',
            transferId: session.transferId,
            to: fromId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      pc.ondatachannel = (event) => {
        if (session.transport !== 'webrtc' || session.canceled) return;
        const dc = event.channel;
        dc.binaryType = 'arraybuffer';
        session.dc = dc;
        session.status = 'transferring';
        this.cb.onStateChange?.(session);
        this.attachReceiverDataChannel(session, dc);
      };

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      await this.flushPendingIce(session);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      this.signaling.send({
        type: 'rtc-answer',
        transferId: session.transferId,
        to: fromId,
        sdp: pc.localDescription.toJSON(),
      });
    } catch {
      // Wait for sender fallback trigger
    }
  }

  async pumpSenderDataChannel(session) {
    const dc = session.dc;
    const signal = session.abortController.signal;
    session.tracker = new SpeedTracker(session.totalSize);
    let sentTotal = 0;

    try {
      for (let i = 0; i < session.files.length; i++) {
        if (signal.aborted) throw new Error('Transfer canceled');
        const file = session.files[i];
        const meta = session.metas[i];

        dc.send(JSON.stringify({
          kind: 'file-start',
          index: i,
          name: meta.name,
          size: meta.size,
          mime: meta.type,
        }));

        let offset = 0;
        while (offset < file.size) {
          if (signal.aborted) throw new Error('Transfer canceled');
          if (dc.readyState !== 'open') throw new Error('Connection dropped');

          await waitForBufferDrain(dc, signal);
          const slice = file.slice(offset, offset + CHUNK_SIZE);
          const buf = await slice.arrayBuffer();
          dc.send(buf);
          offset += buf.byteLength;
          sentTotal += buf.byteLength;

          const stats = session.tracker.update(sentTotal, offset >= file.size);
          if (stats) {
            this.cb.onProgress?.(session, { ...stats, fileIndex: i, fileName: meta.name });
          }
        }

        dc.send(JSON.stringify({ kind: 'file-end', index: i }));
        const endStats = session.tracker.update(sentTotal, true);
        if (endStats) {
          this.cb.onProgress?.(session, { ...endStats, fileIndex: i, fileName: meta.name });
        }
      }

      dc.send(JSON.stringify({ kind: 'batch-done' }));
      this.signaling.send({
        type: 'transfer-complete',
        transferId: session.transferId,
        to: session.peerId,
      });
      this.completeSession(session);
    } catch (err) {
      if (!session.canceled && !session.finished) {
        this.abortSession(session, err?.message || 'Send failed.', true);
      }
    }
  }

  attachReceiverDataChannel(session, dc) {
    let writeChain = Promise.resolve();
    let totalFilesExpected = session.metas.length;

    const enqueue = (fn) => {
      writeChain = writeChain.then(fn).catch((err) => {
        if (!session.canceled && !session.finished) {
          this.abortSession(session, err?.message || 'Save failed.', true);
        }
      });
    };

    dc.onmessage = (event) => {
      if (session.canceled || session.finished) return;
      const data = event.data;

      if (typeof data === 'string') {
        let ctrl;
        try { ctrl = JSON.parse(data); } catch { return; }

        if (ctrl.kind === 'file-start') {
          enqueue(async () => {
            session.currentFileIndex = ctrl.index || 0;
            session.currentFileBytes = 0;
            session.currentFileName = ctrl.name;
            const handle = totalFilesExpected === 1 ? session.fileHandle : null;
            session.sink = await createFileSink({
              name: ctrl.name,
              size: ctrl.size,
              mime: ctrl.mime,
              fileHandle: handle,
            });
          });
        } else if (ctrl.kind === 'file-end') {
          enqueue(async () => {
            if (session.sink) {
              await session.sink.close();
              session.sink = null;
            }
            const meta = session.metas[ctrl.index];
            session.bytesReceivedPriorFiles += Number(meta?.size || session.currentFileBytes);
            session.currentFileBytes = 0;
          });
        } else if (ctrl.kind === 'batch-done') {
          enqueue(async () => {
            const finalStats = session.tracker.update(session.totalSize, true);
            if (finalStats) {
              this.cb.onProgress?.(session, { ...finalStats, fileIndex: totalFilesExpected - 1 });
            }
            this.signaling.send({
              type: 'transfer-complete',
              transferId: session.transferId,
              to: session.peerId,
            });
            this.completeSession(session);
          });
        } else if (ctrl.kind === 'abort') {
          this.abortSession(session, ctrl.reason || 'Sender canceled.', false);
        }
      } else {
        const buf = data instanceof ArrayBuffer ? data : null;
        if (!buf) return;
        enqueue(async () => {
          if (!session.sink) return;
          await session.sink.write(buf);
          session.currentFileBytes += buf.byteLength;
          const totalSoFar = session.bytesReceivedPriorFiles + session.currentFileBytes;
          const stats = session.tracker.update(totalSoFar, false);
          if (stats) {
            this.cb.onProgress?.(session, {
              ...stats,
              fileIndex: session.currentFileIndex,
              fileName: session.currentFileName || session.metas[session.currentFileIndex]?.name,
            });
          }
        });
      }
    };

    dc.onclose = () => {
      if (!session.finished && !session.canceled && session.transport === 'webrtc') {
        // Give pending async writes a beat to finalize batch-done
        setTimeout(() => {
          if (!session.finished && !session.canceled && session.transport === 'webrtc') {
            this.abortSession(session, 'Connection closed before transfer finished.', false);
          }
        }, 400);
      }
    };
  }

  /* ============== Direct LAN HTTP Chunked Stream Fallback ============== */
  fallbackSenderToHttp(session, reason) {
    if (session.transport === 'http' || session.canceled || session.finished) return;
    clearTimeout(session.connectTimer);
    this.closePeerConnection(session);
    session.transport = 'http';
    this.cb.onTransportChanged?.(session, 'http');

    this.signaling.send({
      type: 'transport-fallback',
      transferId: session.transferId,
      reason,
    });

    if (!session.streamToken) {
      this.abortSession(session, 'Local stream token unavailable.', true);
      return;
    }

    this.pumpSenderHttp(session);
  }

  async pumpSenderHttp(session) {
    session.status = 'transferring';
    this.cb.onStateChange?.(session);
    session.tracker = new SpeedTracker(session.totalSize);
    let sentPrior = 0;

    try {
      for (let i = 0; i < session.files.length; i++) {
        if (session.canceled) throw new Error('Transfer canceled');
        const file = session.files[i];
        const meta = session.metas[i];
        const url = `/api/stream/${encodeURIComponent(session.transferId)}/${i}?token=${encodeURIComponent(session.streamToken)}`;

        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          session.xhr = xhr;
          xhr.open('POST', url, true);
          xhr.setRequestHeader('Content-Type', meta.type || 'application/octet-stream');

          xhr.upload.onprogress = (ev) => {
            if (!ev.lengthComputable || session.canceled) return;
            const stats = session.tracker.update(sentPrior + ev.loaded, ev.loaded >= ev.total);
            if (stats) {
              this.cb.onProgress?.(session, { ...stats, fileIndex: i, fileName: meta.name });
            }
          };

          xhr.onload = () => {
            session.xhr = null;
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(new Error(`LAN stream failed (HTTP ${xhr.status})`));
          };
          xhr.onerror = () => {
            session.xhr = null;
            reject(new Error('Wi-Fi connection dropped during upload.'));
          };
          xhr.onabort = () => {
            session.xhr = null;
            reject(new Error('Transfer canceled'));
          };

          xhr.send(file);
        });

        sentPrior += file.size;
        const endStats = session.tracker.update(sentPrior, true);
        if (endStats) {
          this.cb.onProgress?.(session, { ...endStats, fileIndex: i, fileName: meta.name });
        }
      }

      this.signaling.send({
        type: 'transfer-complete',
        transferId: session.transferId,
        to: session.peerId,
      });
      this.completeSession(session);
    } catch (err) {
      if (!session.canceled && !session.finished) {
        this.abortSession(session, err?.message || 'LAN stream failed.', true);
      }
    }
  }

  async startReceiverHttpFallback(session) {
    if (session.canceled || session.finished) return;
    session.status = 'transferring';
    this.cb.onStateChange?.(session);
    session.tracker = new SpeedTracker(session.totalSize);
    let receivedPrior = 0;

    try {
      for (let i = 0; i < session.metas.length; i++) {
        if (session.canceled) throw new Error('Transfer canceled');
        const meta = session.metas[i];
        const url = `/api/stream/${encodeURIComponent(session.transferId)}/${i}?token=${encodeURIComponent(session.streamToken)}`;

        const resp = await fetch(url, { signal: session.abortController.signal });
        if (!resp.ok) throw new Error(`LAN stream failed (HTTP ${resp.status})`);

        const handle = session.metas.length === 1 ? session.fileHandle : null;
        const sink = await createFileSink({
          name: meta.name,
          size: meta.size,
          mime: meta.type,
          fileHandle: handle,
        });
        session.sink = sink;

        let fileBytes = 0;
        if (resp.body && typeof resp.body.getReader === 'function') {
          const reader = resp.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (session.canceled) throw new Error('Transfer canceled');
            await sink.write(value);
            fileBytes += value.byteLength;
            const stats = session.tracker.update(receivedPrior + fileBytes, false);
            if (stats) {
              this.cb.onProgress?.(session, { ...stats, fileIndex: i, fileName: meta.name });
            }
          }
        } else {
          const buf = await resp.arrayBuffer();
          await sink.write(buf);
          fileBytes += buf.byteLength;
        }

        await sink.close();
        session.sink = null;
        receivedPrior += fileBytes;
        const endStats = session.tracker.update(receivedPrior, true);
        if (endStats) {
          this.cb.onProgress?.(session, { ...endStats, fileIndex: i, fileName: meta.name });
        }
      }

      this.signaling.send({
        type: 'transfer-complete',
        transferId: session.transferId,
        to: session.peerId,
      });
      this.completeSession(session);
    } catch (err) {
      if (session.sink) {
        await session.sink.abort(err?.message);
        session.sink = null;
      }
      if (!session.canceled && !session.finished) {
        this.abortSession(session, err?.message || 'LAN download failed.', true);
      }
    }
  }

  closePeerConnection(session) {
    try { session.dc?.close(); } catch {}
    try { session.pc?.close(); } catch {}
    session.dc = null;
    session.pc = null;
  }

  teardownSession(session) {
    clearTimeout(session.connectTimer);
    this.closePeerConnection(session);
    if (session.xhr) {
      try { session.xhr.abort(); } catch {}
      session.xhr = null;
    }
    this.pendingIce.delete(session.transferId);
    this.sessions.delete(session.transferId);
  }

  completeSession(session) {
    if (session.finished || session.canceled) return;
    session.finished = true;
    session.status = 'completed';
    const elapsedSec = Math.max(0.05, (Date.now() - session.startedAt) / 1000);
    const avgSpeed = session.totalSize / elapsedSec;
    this.teardownSession(session);
    this.cb.onComplete?.(session, { avgSpeed, elapsedSec });
  }

  abortSession(session, reason, notifyPeer) {
    if (session.finished || session.canceled) return;
    session.canceled = true;
    session.status = 'error';
    try { session.abortController.abort(); } catch {}
    if (session.sink) {
      session.sink.abort(reason).catch(() => {});
      session.sink = null;
    }
    if (notifyPeer) {
      if (session.dc?.readyState === 'open') {
        try { session.dc.send(JSON.stringify({ kind: 'abort', reason })); } catch {}
      }
      this.signaling.send({
        type: 'transfer-cancel',
        transferId: session.transferId,
        to: session.peerId,
      });
      if (session.streamToken) {
        fetch(`/api/stream/${encodeURIComponent(session.transferId)}?token=${encodeURIComponent(session.streamToken)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
    }
    this.teardownSession(session);
    this.cb.onError?.(session, reason);
  }

  abortAllForDisconnect() {
    for (const session of [...this.sessions.values()]) {
      if (!session.finished && !session.canceled) {
        this.abortSession(session, 'Local Wi-Fi signaling disconnected.', false);
      }
    }
  }
}
