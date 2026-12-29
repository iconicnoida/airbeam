import { getOrCreateTabPeerId, loadSavedIdentity } from './storage.js';

export class SignalingClient {
  constructor(options = {}) {
    this.peerId = getOrCreateTabPeerId();
    this.ws = null;
    this.serverUrl = options.serverUrl || null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.closedIntentionally = false;
    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();
    const params = new URLSearchParams(window.location.search);
    this.room = params.get('room') || 'local';
  }

  setServerUrl(url) {
    this.serverUrl = url || null;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.listeners.get(event)?.delete(fn);
  }

  emit(event, data) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try { fn(data); } catch (err) { console.error('[AirBeam] listener error:', err); }
    }
  }

  connect() {
    this.closedIntentionally = false;
    clearTimeout(this.reconnectTimer);
    this.emit('status', 'connecting');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = new URLSearchParams({
      peerId: this.peerId,
      room: this.room,
    });
    const base = this.serverUrl
      ? this.serverUrl.replace(/\/+$/, '').replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
      : `${proto}//${window.location.host}/ws`;
    const url = base.endsWith('/ws') ? `${base}?${qs.toString()}` : `${base}/ws?${qs.toString()}`;

    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempts = 0;
      this.emit('status', 'online');

      const saved = loadSavedIdentity();
      this.send({
        type: 'join',
        name: saved?.name || undefined,
        color: saved?.color || undefined,
        deviceType: saved?.deviceType || undefined,
      });

      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: 'ping' });
        }
      }, 20_000);
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      this.emit(msg.type, msg);
    });

    ws.addEventListener('close', () => {
      clearInterval(this.pingTimer);
      if (this.closedIntentionally) {
        this.emit('status', 'offline');
        return;
      }
      this.emit('status', 'connecting');
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect
    });
  }

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(8000, 1000 * Math.pow(1.6, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.emit('reconnecting', { delayMs: Math.round(delay) });
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  send(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  disconnect() {
    this.closedIntentionally = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    try { this.ws?.close(); } catch {}
  }
}
