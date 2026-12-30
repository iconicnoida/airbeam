import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { generateFunIdentity, parseUserAgent, normalizeClientIP } from './network.js';

const MAX_MESSAGE_BYTES = 256 * 1024; // 256 KB max signaling frame (files never traverse WS)
const HEARTBEAT_INTERVAL_MS = 15_000;

function sanitizeName(raw) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 28);
}

function sanitizeRoom(raw) {
  const cleaned = String(raw || 'local')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32);
  return cleaned || 'local';
}

const VALID_DEVICE_TYPES = new Set(['phone', 'tablet', 'laptop', 'desktop']);

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing socket
    }
  }
}

export function createSignalingServer({ streamRelay, lanScanner = null }) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
  });

  /** @type {Map<string, Map<string, object>>} room -> (peerId -> peerRecord) */
  const rooms = new Map();
  /** @type {Map<string, object>} transferId -> { senderId, receiverId, room } */
  const activeTransfers = new Map();
  let lastManualRescanAt = 0;

  function getRoom(roomName) {
    let room = rooms.get(roomName);
    if (!room) {
      room = new Map();
      rooms.set(roomName, room);
    }
    return room;
  }

  function serializePeer(peer) {
    return {
      id: peer.id,
      name: peer.name,
      color: peer.color,
      deviceType: peer.deviceType,
      os: peer.os,
      browser: peer.browser,
      label: peer.label,
      ip: peer.ip,
      status: 'ready',
      joinedAt: peer.joinedAt,
    };
  }

  function getFilteredLanDevices(roomName) {
    if (!lanScanner) return [];
    const room = rooms.get(roomName);
    const readyIps = new Set();
    if (room) {
      for (const p of room.values()) {
        if (p.ip) readyIps.add(p.ip);
      }
    }
    return lanScanner.getDevices().filter((d) => !readyIps.has(d.ip));
  }

  function broadcastToRoom(roomName, message, excludePeerId = null) {
    const room = rooms.get(roomName);
    if (!room) return;
    for (const [id, peer] of room) {
      if (id === excludePeerId) continue;
      safeSend(peer.ws, message);
    }
  }

  function broadcastLanUpdate({ status } = {}) {
    if (!lanScanner) return;
    const scanStatus = status || lanScanner.getStatus();
    for (const [roomName, room] of rooms) {
      const devices = getFilteredLanDevices(roomName);
      for (const peer of room.values()) {
        safeSend(peer.ws, {
          type: 'lan-devices',
          devices,
          scanStatus,
        });
      }
    }
  }

  function findPeerInRoom(roomName, peerId) {
    return rooms.get(roomName)?.get(peerId) || null;
  }

  function handleMessage(peer, msg) {
    const room = getRoom(peer.room);

    switch (msg.type) {
      case 'join': {
        const requestedName = sanitizeName(msg.name);
        if (requestedName) peer.name = requestedName;
        if (typeof msg.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(msg.color)) {
          peer.color = msg.color;
        }
        if (VALID_DEVICE_TYPES.has(msg.deviceType)) {
          peer.deviceType = msg.deviceType;
        }
        const existingPeers = [...room.values()]
          .filter((p) => p.id !== peer.id)
          .map(serializePeer);

        safeSend(peer.ws, {
          type: 'welcome',
          self: serializePeer(peer),
          room: peer.room,
          peers: existingPeers,
          lanDevices: getFilteredLanDevices(peer.room),
          scanStatus: lanScanner ? lanScanner.getStatus() : { scanning: false, lastScannedAt: 0, deviceCount: 0 },
        });

        broadcastToRoom(peer.room, {
          type: 'peer-joined',
          peer: serializePeer(peer),
        }, peer.id);
        broadcastLanUpdate();
        break;
      }

      case 'rename': {
        const nextName = sanitizeName(msg.name);
        if (nextName) peer.name = nextName;
        if (typeof msg.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(msg.color)) {
          peer.color = msg.color;
        }
        if (VALID_DEVICE_TYPES.has(msg.deviceType)) {
          peer.deviceType = msg.deviceType;
        }
        const updated = serializePeer(peer);
        safeSend(peer.ws, { type: 'self-updated', self: updated });
        broadcastToRoom(peer.room, { type: 'peer-updated', peer: updated }, peer.id);
        break;
      }

      case 'rtc-offer':
      case 'rtc-answer':
      case 'rtc-ice': {
        const target = findPeerInRoom(peer.room, msg.to);
        if (!target) return;
        safeSend(target.ws, {
          type: msg.type,
          from: peer.id,
          sdp: msg.sdp,
          candidate: msg.candidate,
          transferId: msg.transferId,
        });
        break;
      }

      case 'transfer-request': {
        const target = findPeerInRoom(peer.room, msg.to);
        if (!target) {
          safeSend(peer.ws, {
            type: 'transfer-error',
            transferId: msg.transferId,
            error: 'Peer is no longer connected.',
          });
          return;
        }
        const files = Array.isArray(msg.files)
          ? msg.files.slice(0, 200).map((f) => ({
              name: String(f?.name || 'file').slice(0, 255),
              size: Math.max(0, Number(f?.size) || 0),
              type: String(f?.type || 'application/octet-stream').slice(0, 128),
            }))
          : [];
        const totalSize = files.reduce((acc, f) => acc + f.size, 0);
        const transferId = typeof msg.transferId === 'string' && msg.transferId.length <= 64
          ? msg.transferId
          : crypto.randomUUID();

        activeTransfers.set(transferId, {
          senderId: peer.id,
          receiverId: target.id,
          room: peer.room,
          files,
        });

        safeSend(target.ws, {
          type: 'transfer-request',
          transferId,
          from: peer.id,
          fromName: peer.name,
          fromDeviceType: peer.deviceType,
          fromColor: peer.color,
          files,
          totalSize,
        });
        break;
      }

      case 'transfer-accept': {
        const transfer = activeTransfers.get(msg.transferId);
        if (!transfer || transfer.receiverId !== peer.id) return;
        const sender = findPeerInRoom(peer.room, transfer.senderId);
        if (!sender) {
          activeTransfers.delete(msg.transferId);
          safeSend(peer.ws, {
            type: 'transfer-error',
            transferId: msg.transferId,
            error: 'Sender disconnected before transfer started.',
          });
          return;
        }

        const streamToken = streamRelay.register({
          transferId: msg.transferId,
          senderId: sender.id,
          receiverId: peer.id,
          files: transfer.files,
        });

        const payload = {
          type: 'transfer-accept',
          transferId: msg.transferId,
          from: peer.id,
          to: sender.id,
          streamToken,
          preferredTransport: msg.preferredTransport === 'http' ? 'http' : 'webrtc',
        };
        safeSend(sender.ws, payload);
        safeSend(peer.ws, {
          type: 'transfer-stream-ready',
          transferId: msg.transferId,
          streamToken,
        });
        break;
      }

      case 'transfer-decline': {
        const transfer = activeTransfers.get(msg.transferId);
        if (!transfer || transfer.receiverId !== peer.id) return;
        const sender = findPeerInRoom(peer.room, transfer.senderId);
        activeTransfers.delete(msg.transferId);
        if (sender) {
          safeSend(sender.ws, {
            type: 'transfer-decline',
            transferId: msg.transferId,
            from: peer.id,
            fromName: peer.name,
          });
        }
        break;
      }

      case 'transfer-cancel': {
        const transfer = activeTransfers.get(msg.transferId);
        streamRelay.cancelSession(msg.transferId);
        if (transfer) {
          const otherId = transfer.senderId === peer.id ? transfer.receiverId : transfer.senderId;
          const other = findPeerInRoom(peer.room, otherId);
          if (other) {
            safeSend(other.ws, {
              type: 'transfer-cancel',
              transferId: msg.transferId,
              from: peer.id,
              fromName: peer.name,
            });
          }
          activeTransfers.delete(msg.transferId);
        } else if (msg.to) {
          const target = findPeerInRoom(peer.room, msg.to);
          if (target) {
            safeSend(target.ws, {
              type: 'transfer-cancel',
              transferId: msg.transferId,
              from: peer.id,
              fromName: peer.name,
            });
          }
        }
        break;
      }

      case 'transport-fallback': {
        const transfer = activeTransfers.get(msg.transferId);
        if (!transfer) return;
        if (peer.id !== transfer.senderId && peer.id !== transfer.receiverId) return;
        const otherId = transfer.senderId === peer.id ? transfer.receiverId : transfer.senderId;
        const other = findPeerInRoom(peer.room, otherId);
        if (other) {
          safeSend(other.ws, {
            type: 'transport-fallback',
            transferId: msg.transferId,
            from: peer.id,
            reason: String(msg.reason || 'webrtc-unavailable').slice(0, 80),
          });
        }
        break;
      }

      case 'transfer-complete':
      case 'transfer-error':
      case 'transfer-progress': {
        const transfer = activeTransfers.get(msg.transferId);
        const targetId = msg.to || (transfer ? (transfer.senderId === peer.id ? transfer.receiverId : transfer.senderId) : null);
        if (targetId) {
          const target = findPeerInRoom(peer.room, targetId);
          if (target) {
            safeSend(target.ws, {
              type: msg.type,
              transferId: msg.transferId,
              from: peer.id,
              error: msg.error ? String(msg.error).slice(0, 200) : undefined,
              bytes: msg.bytes,
              total: msg.total,
              speed: msg.speed,
              fileIndex: msg.fileIndex,
            });
          }
        }
        if (msg.type === 'transfer-complete' || msg.type === 'transfer-error') {
          activeTransfers.delete(msg.transferId);
        }
        break;
      }

      case 'text-share': {
        const target = findPeerInRoom(peer.room, msg.to);
        if (!target) {
          safeSend(peer.ws, {
            type: 'text-share-ack',
            id: msg.id,
            ok: false,
            error: 'Peer disconnected.',
          });
          return;
        }
        const text = typeof msg.text === 'string' ? msg.text.slice(0, 100_000) : '';
        if (!text.trim()) return;
        const id = typeof msg.id === 'string' ? msg.id.slice(0, 64) : crypto.randomUUID();
        safeSend(target.ws, {
          type: 'text-share',
          id,
          from: peer.id,
          fromName: peer.name,
          fromDeviceType: peer.deviceType,
          fromColor: peer.color,
          text,
          sentAt: Date.now(),
        });
        safeSend(peer.ws, {
          type: 'text-share-ack',
          id,
          to: target.id,
          ok: true,
        });
        break;
      }

      case 'rescan': {
        if (!lanScanner) break;
        const now = Date.now();
        if (now - lastManualRescanAt < 1500) {
          safeSend(peer.ws, {
            type: 'lan-devices',
            devices: getFilteredLanDevices(peer.room),
            scanStatus: lanScanner.getStatus(),
          });
          break;
        }
        lastManualRescanAt = now;
        lanScanner.scan({ manual: true }).catch(() => {});
        break;
      }

      case 'ping': {
        safeSend(peer.ws, { type: 'pong', ts: Date.now() });
        break;
      }

      default:
        break;
    }
  }

  function removePeer(peer) {
    const room = rooms.get(peer.room);
    if (!room) return;
    room.delete(peer.id);

    // Abort any in-flight transfers involving the disconnected peer
    for (const [transferId, transfer] of activeTransfers) {
      if (transfer.senderId === peer.id || transfer.receiverId === peer.id) {
        const otherId = transfer.senderId === peer.id ? transfer.receiverId : transfer.senderId;
        const other = room.get(otherId);
        if (other) {
          safeSend(other.ws, {
            type: 'transfer-error',
            transferId,
            error: `${peer.name} disconnected from Wi-Fi.`,
          });
        }
        streamRelay.cancelSession(transferId);
        activeTransfers.delete(transferId);
      }
    }

    if (room.size === 0) {
      rooms.delete(peer.room);
    } else {
      broadcastToRoom(peer.room, { type: 'peer-left', peerId: peer.id });
      broadcastLanUpdate();
    }
  }

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const roomName = sanitizeRoom(url.searchParams.get('room'));
    const room = getRoom(roomName);
    const usedNames = new Set([...room.values()].map((p) => p.name));
    const generated = generateFunIdentity(usedNames);
    const uaInfo = parseUserAgent(req.headers['user-agent'] || '');

    const requestedId = url.searchParams.get('peerId');
    const peerId = requestedId && /^[a-zA-Z0-9_-]{8,48}$/.test(requestedId) && !room.has(requestedId)
      ? requestedId
      : crypto.randomUUID();

    const peer = {
      id: peerId,
      room: roomName,
      ws,
      name: generated.name,
      color: generated.color,
      deviceType: uaInfo.deviceType,
      os: uaInfo.os,
      browser: uaInfo.browser,
      label: uaInfo.label,
      ip: normalizeClientIP(req.socket.remoteAddress || ''),
      joinedAt: Date.now(),
      isAlive: true,
    };

    room.set(peer.id, peer);

    ws.on('pong', () => {
      peer.isAlive = true;
    });

    ws.on('message', (data) => {
      peer.isAlive = true;
      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      handleMessage(peer, msg);
    });

    ws.on('close', () => {
      removePeer(peer);
    });

    ws.on('error', () => {
      removePeer(peer);
    });
  });

  // Heartbeat to evict silently dropped Wi-Fi clients
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const peer of room.values()) {
        if (!peer.isAlive) {
          try { peer.ws.terminate(); } catch {}
          removePeer(peer);
          continue;
        }
        peer.isAlive = false;
        try { peer.ws.ping(); } catch {}
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  function handleUpgrade(request, socket, head) {
    let pathname = '/';
    try {
      pathname = new URL(request.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  }

  function getPeerCount() {
    let total = 0;
    for (const room of rooms.values()) total += room.size;
    return total;
  }

  function getActiveTransferCount() {
    return activeTransfers.size;
  }

  function getReadyPeers(roomName = 'local') {
    const room = rooms.get(roomName);
    if (!room) return [];
    return [...room.values()].map(serializePeer);
  }

  function close() {
    clearInterval(heartbeat);
    wss.close();
  }

  return { handleUpgrade, getPeerCount, getActiveTransferCount, getReadyPeers, broadcastLanUpdate, close };
}
