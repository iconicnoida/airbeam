import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';

const STREAM_IDLE_TTL_MS = 90_000;

/**
 * Zero-disk, token-authorized LAN HTTP chunked streaming relay.
 * Used transparently when direct WebRTC DataChannel UDP/ICE cannot connect
 * (e.g., strict mobile hotspot AP isolation or mDNS blocking).
 * Bytes are piped strictly in memory with backpressure—never saved to disk.
 */
export class LanStreamRelay {
  constructor() {
    /** @type {Map<string, object>} */
    this.sessions = new Map();
    this.cleanupTimer = setInterval(() => this.sweepExpired(), 30_000);
    this.cleanupTimer.unref?.();
  }

  register({ transferId, senderId, receiverId, files }) {
    const token = crypto.randomBytes(24).toString('base64url');
    const session = {
      transferId,
      token,
      senderId,
      receiverId,
      files: Array.isArray(files) ? files : [],
      streams: new Map(), // fileIndex -> { pass, senderDone, receiverAttached, bytes, total, name, mime, createdAt }
      lastActivity: Date.now(),
      canceled: false,
    };
    this.sessions.set(transferId, session);
    return token;
  }

  getAuthorizedSession(transferId, token) {
    const session = this.sessions.get(transferId);
    if (!session || session.canceled) return null;
    if (typeof token !== 'string' || token.length < 16) return null;
    const expected = Buffer.from(session.token);
    const actual = Buffer.from(token);
    if (expected.length !== actual.length) return null;
    if (!crypto.timingSafeEqual(expected, actual)) return null;
    session.lastActivity = Date.now();
    return session;
  }

  getOrCreateFilePipe(session, fileIndex) {
    let entry = session.streams.get(fileIndex);
    if (!entry) {
      const meta = session.files[fileIndex] || {};
      entry = {
        pass: new PassThrough({ highWaterMark: 256 * 1024 }),
        senderAttached: false,
        receiverAttached: false,
        senderDone: false,
        bytes: 0,
        total: Number(meta.size) || 0,
        name: meta.name || `file-${fileIndex}`,
        mime: meta.type || 'application/octet-stream',
        waiters: [],
        createdAt: Date.now(),
      };
      session.streams.set(fileIndex, entry);
    }
    return entry;
  }

  /**
   * Sender POST /api/stream/:transferId/:fileIndex?token=...
   */
  handleUpload(req, res) {
    const { transferId, fileIndex: rawIdx } = req.params;
    const token = req.query.token;
    const fileIndex = Number.parseInt(rawIdx, 10);

    const session = this.getAuthorizedSession(transferId, token);
    if (!session || !Number.isInteger(fileIndex) || fileIndex < 0) {
      res.status(403).json({ error: 'Invalid or expired stream token' });
      return;
    }

    const entry = this.getOrCreateFilePipe(session, fileIndex);
    if (entry.senderAttached) {
      res.status(409).json({ error: 'Stream already uploading' });
      return;
    }
    entry.senderAttached = true;
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength >= 0) {
      entry.total = contentLength;
    }

    // Wake any receiver already waiting for this file
    for (const resolve of entry.waiters.splice(0)) resolve();

    let aborted = false;
    const fail = (err) => {
      if (aborted) return;
      aborted = true;
      entry.pass.destroy(err || new Error('Sender disconnected'));
      if (!res.headersSent) {
        res.status(499).json({ error: 'Transfer canceled or aborted' });
      }
      this.cleanupFile(session, fileIndex);
    };

    req.on('aborted', () => fail(new Error('Sender aborted upload')));
    req.on('error', (err) => fail(err));

    req.on('data', (chunk) => {
      entry.bytes += chunk.length;
      session.lastActivity = Date.now();
    });

    req.on('end', () => {
      entry.senderDone = true;
      session.lastActivity = Date.now();
      if (!res.headersSent) {
        res.status(200).json({ ok: true, bytes: entry.bytes });
      }
    });

    req.pipe(entry.pass);
  }

  /**
   * Receiver GET /api/stream/:transferId/:fileIndex?token=...
   */
  handleDownload(req, res) {
    const { transferId, fileIndex: rawIdx } = req.params;
    const token = req.query.token;
    const fileIndex = Number.parseInt(rawIdx, 10);

    const session = this.getAuthorizedSession(transferId, token);
    if (!session || !Number.isInteger(fileIndex) || fileIndex < 0) {
      res.status(403).json({ error: 'Invalid or expired stream token' });
      return;
    }

    const entry = this.getOrCreateFilePipe(session, fileIndex);
    if (entry.receiverAttached) {
      res.status(409).json({ error: 'Stream already being downloaded' });
      return;
    }
    entry.receiverAttached = true;

    const sendHeadersAndPipe = () => {
      if (session.canceled || res.writableEnded || res.destroyed) return;
      const safeName = sanitizeFilename(entry.name);
      res.setHeader('Content-Type', entry.mime || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (entry.total > 0) {
        res.setHeader('Content-Length', String(entry.total));
      }

      entry.pass.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.destroy();
        this.cleanupFile(session, fileIndex);
      });

      entry.pass.on('end', () => {
        this.cleanupFile(session, fileIndex);
      });

      req.on('close', () => {
        if (!res.writableEnded) {
          entry.pass.destroy(new Error('Receiver disconnected'));
          this.cleanupFile(session, fileIndex);
        }
      });

      entry.pass.pipe(res);
    };

    if (entry.senderAttached || entry.senderDone) {
      sendHeadersAndPipe();
      return;
    }

    // Wait up to 20s for sender to begin POSTing
    const waitTimer = setTimeout(() => {
      if (!entry.senderAttached && !res.headersSent) {
        res.status(504).json({ error: 'Timed out waiting for sender stream' });
        this.cleanupFile(session, fileIndex);
      }
    }, 20_000);

    entry.waiters.push(() => {
      clearTimeout(waitTimer);
      sendHeadersAndPipe();
    });

    req.on('close', () => {
      clearTimeout(waitTimer);
    });
  }

  /**
   * DELETE /api/stream/:transferId?token=...
   */
  handleCancel(req, res) {
    const { transferId } = req.params;
    const token = req.query.token;
    const session = this.getAuthorizedSession(transferId, token);
    if (!session) {
      res.status(404).json({ ok: false });
      return;
    }
    this.cancelSession(transferId);
    res.json({ ok: true });
  }

  cancelSession(transferId) {
    const session = this.sessions.get(transferId);
    if (!session) return;
    session.canceled = true;
    for (const [, entry] of session.streams) {
      for (const resolve of entry.waiters.splice(0)) resolve();
      entry.pass.destroy(new Error('Transfer canceled'));
    }
    session.streams.clear();
    this.sessions.delete(transferId);
  }

  cleanupFile(session, fileIndex) {
    session.streams.delete(fileIndex);
    if (session.files.length > 0 && fileIndex >= session.files.length - 1 && session.streams.size === 0) {
      setTimeout(() => {
        const current = this.sessions.get(session.transferId);
        if (current && current.streams.size === 0) {
          this.sessions.delete(session.transferId);
        }
      }, 5000).unref?.();
    }
  }

  sweepExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (now - session.lastActivity > STREAM_IDLE_TTL_MS) {
        this.cancelSession(id);
      }
    }
  }

  close() {
    clearInterval(this.cleanupTimer);
    for (const id of [...this.sessions.keys()]) {
      this.cancelSession(id);
    }
  }
}

export function sanitizeFilename(name) {
  const base = String(name || 'file').replace(/[/\\]/g, '_').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return base || 'file';
}
