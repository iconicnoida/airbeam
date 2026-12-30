import { DirectPeerSession } from './directPair.js';
import { deviceIcon, icons } from './icons.js';
import { RadarView } from './radar.js';
import { SignalingClient } from './signaling.js';
import {
  consumeSharedPayload,
  getOrCreateTabPeerId,
  isInstallDismissed,
  loadHistory,
  loadSavedIdentity,
  saveHistory,
  saveIdentity,
  setInstallDismissed,
} from './storage.js';
import { TransferEngine } from './transfer.js';
import { UIController } from './ui.js';
import {
  AVATAR_COLORS,
  formatBytes,
  formatEta,
  formatSpeed,
  isIosSafari,
  isStandalonePwa,
  randomFunName,
} from './utils.js';

const IS_STATIC_HOST =
  window.location.protocol === 'file:' ||
  /\.github\.io$/i.test(window.location.hostname) ||
  new URLSearchParams(window.location.search).get('mode') === 'direct';

const state = {
  self: { id: getOrCreateTabPeerId(), name: 'Setting up…', color: '#06B6D4', deviceType: 'phone' },
  peers: new Map(), // id -> ready peer
  lanDevices: new Map(), // id -> on-wifi device
  scanStatus: { scanning: false, lastScannedAt: 0 },
  radarFilter: 'all', // 'all' | 'ready'
  queuedFiles: [],
  pendingTargetPeerId: null,
  activeHudTransferId: null,
  activeIncomingModal: null,
  activeIncomingId: null,
  history: loadHistory(),
  localIp: null,
  networkInfo: null,
  staticMode: IS_STATIC_HOST,
  customServerUrl: '',
  deferredInstallPrompt: null,
};

// DOM References
const $ = (id) => document.getElementById(id);
const els = {
  btnInstall: $('btn-install'),
  installIcon: $('install-icon'),
  btnInstallDismiss: $('btn-install-dismiss'),
  networkCountsPill: $('network-counts-pill'),
  countsText: $('counts-text'),
  countsWifiDot: $('counts-wifi-dot'),
  btnRescan: $('btn-rescan'),
  btnStatus: $('btn-status'),
  statusDot: $('status-dot'),
  statusIp: $('status-ip'),
  btnDevice: $('btn-device'),
  selfPillDot: $('self-pill-dot'),
  selfPillName: $('self-pill-name'),
  btnShareText: $('btn-share-text'),
  btnHistory: $('btn-history'),
  historyIcon: $('history-icon'),
  historyBadge: $('history-badge'),
  btnQr: $('btn-qr'),
  btnEmptyQr: $('btn-empty-qr'),
  radarFilter: $('radar-filter'),
  filterAll: $('filter-all'),
  filterReady: $('filter-ready'),
  filterCountAll: $('filter-count-all'),
  filterCountReady: $('filter-count-ready'),
  radarStage: $('radar-stage'),
  beamPaths: $('beam-paths'),
  selfNode: $('self-node'),
  selfAvatarBtn: $('self-avatar-btn'),
  selfAvatarIcon: $('self-avatar-icon'),
  selfNodeName: $('self-node-name'),
  peersLayer: $('peers-layer'),
  radarEmpty: $('radar-empty'),
  radarEmptyText: $('radar-empty-text'),
  queueBar: $('queue-bar'),
  queueTitle: $('queue-title'),
  queueHint: $('queue-hint'),
  btnQueueSend: $('btn-queue-send'),
  btnQueueClear: $('btn-queue-clear'),
  dropZone: $('drop-zone'),
  dropZoneIcon: $('drop-zone-icon'),
  btnBrowse: $('btn-browse'),
  btnDockText: $('btn-dock-text'),
  fileInput: $('file-input'),
  dragOverlay: $('drag-overlay'),
  dragOverlayIcon: $('drag-overlay-icon'),
  drawerBackdrop: $('drawer-backdrop'),
  historyDrawer: $('history-drawer'),
  btnCloseHistory: $('btn-close-history'),
  btnClearHistory: $('btn-clear-history'),
  historyList: $('history-list'),
  modalRoot: $('modal-root'),
  toastStack: $('toast-stack'),
  transferHud: $('transfer-hud'),
  hudDirection: $('hud-direction'),
  hudTitle: $('hud-title'),
  hudTransport: $('hud-transport'),
  hudFill: $('hud-fill'),
  hudProgressText: $('hud-progress-text'),
  hudSpeedEta: $('hud-speed-eta'),
  btnHudCancel: $('btn-hud-cancel'),
};

// Mount Static Icons
els.installIcon.innerHTML = icons.install();
els.btnInstallDismiss.innerHTML = icons.close();
els.btnInstallDismiss.querySelector('svg').style.width = '12px';
els.btnInstallDismiss.querySelector('svg').style.height = '12px';
els.btnRescan.innerHTML = icons.rescan();
els.btnShareText.innerHTML = icons.text();
els.historyIcon.innerHTML = icons.history();
els.btnQr.innerHTML = icons.qr();
els.dropZoneIcon.innerHTML = icons.upload();
els.dragOverlayIcon.innerHTML = icons.upload();
els.btnCloseHistory.innerHTML = icons.close();

// Controllers
const ui = new UIController({
  modalRoot: els.modalRoot,
  toastStack: els.toastStack,
  historyDrawer: els.historyDrawer,
  drawerBackdrop: els.drawerBackdrop,
  historyList: els.historyList,
  historyBadge: els.historyBadge,
});

const signaling = new SignalingClient();

function sendToPeer(peer, files) {
  if (!peer) return;
  if (peer.isDirect) {
    directPeer.sendFiles(files).catch((err) => {
      radar.setPeerTransferState(peer.id, 'error');
      hideHud('direct');
      ui.toast({ title: 'Direct transfer failed', message: err?.message, type: 'error' });
    });
    return;
  }
  transferEngine.sendFiles(peer, files);
}

const directPeer = new DirectPeerSession({
  onConnected: (peer) => {
    state.peers.set(peer.id, peer);
    syncRadarAndCounts();
    updateQueueBar();
    els.statusDot.dataset.state = 'online';
    els.statusIp.textContent = 'Direct P2P';
    ui.toast({ title: `Paired with ${peer.name}`, message: 'Direct WebRTC channel ready!', type: 'success' });
  },
  onDisconnected: (peerId) => {
    const peer = state.peers.get(peerId);
    state.peers.delete(peerId);
    syncRadarAndCounts();
    updateQueueBar();
    if (peer) ui.toast({ title: `${peer.name} disconnected`, type: 'warning' });
  },
  onSendStart: (peer, info) => {
    state.activeHudTransferId = 'direct';
    els.transferHud.classList.remove('hidden');
    els.hudDirection.textContent = 'Sending';
    els.hudTitle.textContent = info.name;
    els.hudTransport.textContent = 'Direct P2P';
    radar.setPeerTransferState(peer.id, 'transferring', { percent: 0, direction: 'send' });
  },
  onReceiveStart: (peer, info) => {
    state.activeHudTransferId = 'direct';
    els.transferHud.classList.remove('hidden');
    els.hudDirection.textContent = 'Receiving';
    els.hudTitle.textContent = info.name;
    els.hudTransport.textContent = 'Direct P2P';
    radar.setPeerTransferState(peer.id, 'transferring', { percent: 0, direction: 'receive' });
  },
  onProgress: (peer, stats) => {
    if (!peer) return;
    radar.setPeerTransferState(peer.id, 'transferring', { percent: stats.percent, direction: stats.direction });
    els.hudDirection.textContent = stats.direction === 'send' ? 'Sending' : 'Receiving';
    els.hudTitle.textContent = stats.fileName;
    els.hudFill.style.width = `${stats.percent.toFixed(1)}%`;
    els.hudProgressText.textContent = `${Math.round(stats.percent)}% · ${formatBytes(stats.bytes)} / ${formatBytes(stats.total)}`;
    els.hudSpeedEta.textContent = `${formatSpeed(stats.speed)} · ETA ${formatEta(stats.eta)}`;
  },
  onComplete: (peer, info) => {
    if (peer) radar.setPeerTransferState(peer.id, 'completed');
    hideHud('direct');
    addHistory({
      kind: 'file',
      direction: info.direction,
      peerName: peer?.name || 'Direct Peer',
      title: info.title,
      size: info.size,
      avgSpeed: info.avgSpeed,
      transport: 'webrtc',
      status: 'completed',
    });
    ui.toast({
      title: info.direction === 'send' ? 'Sent directly!' : 'File received!',
      message: `${info.title} (${formatBytes(info.size)})`,
      type: 'success',
    });
  },
  onText: (msg) => {
    addHistory({
      kind: 'text',
      direction: 'receive',
      peerName: msg.fromName,
      title: 'Text snippet',
      text: msg.text,
      status: 'completed',
    });
    ui.openReceivedTextModal(msg);
  },
});

const radar = new RadarView({
  stageEl: els.radarStage,
  peersLayerEl: els.peersLayer,
  selfNodeEl: els.selfNode,
  beamPathsEl: els.beamPaths,
  emptyEl: els.radarEmpty,
  emptyTextEl: els.radarEmptyText,
  emptyCtaEl: els.btnEmptyQr,
  onPeerClick: (peer) => {
    if (!peer) return;
    if (state.queuedFiles.length > 0) {
      const files = [...state.queuedFiles];
      clearQueue();
      sendToPeer(peer, files);
    } else {
      state.pendingTargetPeerId = peer.id;
      els.fileInput.value = '';
      els.fileInput.click();
    }
  },
  onPeerTextClick: (peer) => {
    if (!peer) return;
    ui.openSendTextModal({
      peers: [...state.peers.values()],
      preselectedPeerId: peer.id,
      onSend: sendTextSnippet,
    });
  },
  onPeerFileDrop: (peer, fileList) => {
    clearDragOverlay();
    sendToPeer(peer, fileList);
  },
  onWifiDeviceClick: (device) => {
    ui.openWifiInviteModal(device, state.networkInfo, { queuedCount: state.queuedFiles.length });
  },
  onWifiDeviceFileDrop: (device, fileList) => {
    clearDragOverlay();
    queueFiles(fileList);
    ui.openWifiInviteModal(device, state.networkInfo, { queuedCount: state.queuedFiles.length });
  },
});

function syncRadarAndCounts() {
  const readyPeers = [...state.peers.values()];
  const readyIps = new Set(readyPeers.map((p) => p.ip).filter(Boolean));
  const lanDevices = [...state.lanDevices.values()].filter((d) => !readyIps.has(d.ip));

  const readyCount = readyPeers.length;
  const totalWifi = readyCount + lanDevices.length;

  els.countsText.textContent = `${totalWifi} ${totalWifi === 1 ? 'device' : 'devices'} on Wi-Fi · ${readyCount} ready`;
  els.filterCountAll.textContent = String(totalWifi);
  els.filterCountReady.textContent = String(readyCount);
  els.btnRescan.classList.toggle('is-scanning', Boolean(state.scanStatus.scanning));
  els.countsWifiDot.dataset.state = state.scanStatus.scanning ? 'connecting' : 'online';

  radar.setDevices({ readyPeers, lanDevices });
}

const transferEngine = new TransferEngine(signaling, {
  onIncomingRequest: (req) => {
    state.activeIncomingId = req.transferId;
    state.activeIncomingModal = ui.openIncomingModal(req, {
      onAccept: ({ fileHandle }) => {
        state.activeIncomingModal = null;
        state.activeIncomingId = null;
        transferEngine.acceptIncoming(req, { fileHandle });
      },
      onDecline: () => {
        state.activeIncomingModal = null;
        state.activeIncomingId = null;
        transferEngine.declineIncoming(req);
        addHistory({
          kind: 'file',
          direction: 'receive',
          peerName: req.fromName,
          title: summarizeFiles(req.files),
          size: req.totalSize,
          status: 'declined',
        });
      },
    });
  },

  onSessionStart: (session) => {
    state.activeHudTransferId = session.transferId;
    radar.setPeerTransferState(session.peerId, session.role === 'sender' ? 'pending' : 'transferring', {
      percent: 0,
      direction: session.role === 'sender' ? 'send' : 'receive',
    });
    showHud(session);
  },

  onStateChange: (session) => {
    if (session.status === 'transferring') {
      radar.setPeerTransferState(session.peerId, 'transferring', {
        percent: 0,
        direction: session.role === 'sender' ? 'send' : 'receive',
      });
    }
    if (state.activeHudTransferId === session.transferId) {
      els.hudDirection.textContent = session.role === 'sender'
        ? (session.status === 'pending' ? 'Waiting' : 'Sending')
        : 'Receiving';
      els.hudTransport.textContent = session.transport === 'http' ? 'LAN Stream' : 'P2P WebRTC';
    }
  },

  onTransportChanged: (session, mode) => {
    if (state.activeHudTransferId === session.transferId) {
      els.hudTransport.textContent = mode === 'http' ? 'LAN Stream' : 'P2P WebRTC';
    }
    if (mode === 'http') {
      ui.toast({
        title: 'Switched to direct LAN stream',
        message: 'Peer-to-peer UDP blocked on Wi-Fi; streaming zero-disk over local IP.',
        type: 'info',
        duration: 3200,
      });
    }
  },

  onProgress: (session, stats) => {
    radar.setPeerTransferState(session.peerId, 'transferring', {
      percent: stats.percent,
      direction: session.role === 'sender' ? 'send' : 'receive',
    });
    if (state.activeHudTransferId === session.transferId) {
      els.hudDirection.textContent = session.role === 'sender' ? 'Sending' : 'Receiving';
      els.hudTitle.textContent = stats.fileName || summarizeFiles(session.metas);
      els.hudFill.style.width = `${stats.percent.toFixed(1)}%`;
      els.hudProgressText.textContent = `${Math.round(stats.percent)}% · ${formatBytes(stats.bytes)} / ${formatBytes(stats.total)}`;
      els.hudSpeedEta.textContent = `${formatSpeed(stats.speed)} · ETA ${formatEta(stats.eta)}`;
    }
  },

  onComplete: (session, { avgSpeed }) => {
    radar.setPeerTransferState(session.peerId, 'completed');
    hideHud(session.transferId);
    const title = summarizeFiles(session.metas);
    addHistory({
      kind: 'file',
      direction: session.role === 'sender' ? 'send' : 'receive',
      peerName: session.peerName,
      title,
      size: session.totalSize,
      avgSpeed,
      transport: session.transport,
      status: 'completed',
    });
    ui.toast({
      title: session.role === 'sender' ? 'Transfer complete!' : 'File received!',
      message: `${title} (${formatBytes(session.totalSize)}) · ${formatSpeed(avgSpeed)}`,
      type: 'success',
    });
  },

  onTransferDeclined: (session, fromName) => {
    radar.setPeerTransferState(session.peerId, 'error');
    hideHud(session.transferId);
    addHistory({
      kind: 'file',
      direction: 'send',
      peerName: fromName || session.peerName,
      title: summarizeFiles(session.metas),
      size: session.totalSize,
      status: 'declined',
    });
    ui.toast({
      title: `Declined by ${fromName || session.peerName}`,
      message: summarizeFiles(session.metas),
      type: 'error',
    });
  },

  onError: (session, reason) => {
    radar.setPeerTransferState(session.peerId, 'error');
    hideHud(session.transferId);
    addHistory({
      kind: 'file',
      direction: session.role === 'sender' ? 'send' : 'receive',
      peerName: session.peerName,
      title: summarizeFiles(session.metas),
      size: session.totalSize,
      status: 'error',
      error: reason,
    });
    ui.toast({
      title: 'Transfer stopped',
      message: reason,
      type: 'error',
    });
  },
});

function summarizeFiles(metas) {
  if (!metas || metas.length === 0) return 'File';
  if (metas.length === 1) return metas[0].name;
  return `${metas[0].name} + ${metas.length - 1} more`;
}

function showHud(session) {
  els.transferHud.classList.remove('hidden');
  els.hudDirection.textContent = session.role === 'sender' ? 'Waiting' : 'Receiving';
  els.hudTitle.textContent = summarizeFiles(session.metas);
  els.hudTransport.textContent = session.transport === 'http' ? 'LAN Stream' : 'P2P WebRTC';
  els.hudFill.style.width = '0%';
  els.hudProgressText.textContent = `0% · 0 B / ${formatBytes(session.totalSize)}`;
  els.hudSpeedEta.textContent = '0.0 MB/s · ETA —';
}

function hideHud(transferId) {
  if (state.activeHudTransferId === transferId) {
    state.activeHudTransferId = null;
    setTimeout(() => {
      if (!state.activeHudTransferId) els.transferHud.classList.add('hidden');
    }, 650);
  }
}

function addHistory(entry) {
  state.history.unshift({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    ...entry,
  });
  if (state.history.length > 50) state.history.length = 50;
  saveHistory(state.history);
  ui.renderHistory(state.history);
}

function renderSelf() {
  els.selfPillName.textContent = state.self.name;
  els.selfNodeName.textContent = state.self.name;
  els.selfPillDot.style.background = state.self.color || '#06B6D4';
  els.selfPillDot.innerHTML = deviceIcon(state.self.deviceType);
  els.selfAvatarIcon.innerHTML = deviceIcon(state.self.deviceType);
  els.selfAvatarBtn.style.background = `linear-gradient(145deg, ${state.self.color || '#06B6D4'}44, rgba(139, 92, 246, 0.25))`;
}

function updateQueueBar() {
  const count = state.queuedFiles.length;
  if (count === 0) {
    els.queueBar.classList.add('hidden');
    return;
  }
  const totalSize = state.queuedFiles.reduce((s, f) => s + f.size, 0);
  els.queueBar.classList.remove('hidden');
  els.queueTitle.textContent = count === 1
    ? `${state.queuedFiles[0].name} (${formatBytes(totalSize)})`
    : `${count} files queued (${formatBytes(totalSize)})`;

  const onlinePeers = [...state.peers.values()];
  if (onlinePeers.length === 1) {
    els.queueHint.textContent = `Ready to beam to ${onlinePeers[0].name}`;
    els.btnQueueSend.textContent = `Send to ${onlinePeers[0].name}`;
    els.btnQueueSend.classList.remove('hidden');
  } else if (onlinePeers.length > 1) {
    els.queueHint.textContent = 'Tap any device on the radar to send';
    els.btnQueueSend.classList.add('hidden');
  } else {
    els.queueHint.textContent = 'Waiting for another device on local Wi-Fi…';
    els.btnQueueSend.classList.add('hidden');
  }
}

function queueFiles(fileList) {
  const arr = Array.from(fileList || []).filter(Boolean);
  if (arr.length === 0) return;

  if (state.pendingTargetPeerId) {
    const target = state.peers.get(state.pendingTargetPeerId);
    state.pendingTargetPeerId = null;
    if (target) {
      sendToPeer(target, arr);
      return;
    }
  }

  state.queuedFiles = [...state.queuedFiles, ...arr];
  updateQueueBar();
  ui.toast({
    title: `${arr.length} ${arr.length === 1 ? 'file' : 'files'} ready`,
    message: state.peers.size > 0
      ? 'Tap a device on the radar to start beaming.'
      : 'Open AirBeam on another device on the same Wi-Fi.',
    type: 'info',
    duration: 2800,
  });
}

function clearQueue() {
  state.queuedFiles = [];
  updateQueueBar();
}

function sendTextSnippet(peer, text) {
  if (peer.isDirect) {
    const ok = directPeer.sendText(text);
    if (!ok) {
      ui.toast({ title: 'Peer disconnected', message: 'Re-pair via Direct P2P first.', type: 'error' });
      return;
    }
    addHistory({ kind: 'text', direction: 'send', peerName: peer.name, title: 'Text snippet', text, status: 'completed' });
    ui.toast({ title: `Sent snippet to ${peer.name}`, message: text.length > 60 ? `${text.slice(0, 57)}…` : text, type: 'success' });
    return;
  }
  const id = `txt_${crypto.randomUUID().slice(0, 12)}`;
  const ok = signaling.send({ type: 'text-share', id, to: peer.id, text });
  if (!ok) {
    ui.toast({ title: 'Disconnected', message: 'Reconnect to local Wi-Fi first.', type: 'error' });
    return;
  }
  addHistory({
    kind: 'text',
    direction: 'send',
    peerName: peer.name,
    title: 'Text snippet',
    text,
    status: 'completed',
  });
  ui.toast({
    title: `Sent snippet to ${peer.name}`,
    message: text.length > 60 ? `${text.slice(0, 57)}…` : text,
    type: 'success',
  });
}

// Signaling Events
signaling.on('status', (status) => {
  els.statusDot.dataset.state = status;
  if (status === 'online') {
    els.statusIp.textContent = state.localIp ? `${state.localIp}` : 'LAN Ready';
  } else if (status === 'connecting') {
    els.statusIp.textContent = 'Reconnecting…';
    transferEngine.abortAllForDisconnect();
    if (state.activeIncomingModal) {
      state.activeIncomingModal.closeIfOpen();
      state.activeIncomingModal = null;
    }
  } else {
    els.statusIp.textContent = 'Offline';
  }
});

signaling.on('welcome', (msg) => {
  state.self = msg.self;
  renderSelf();
  state.peers.clear();
  for (const p of msg.peers || []) state.peers.set(p.id, { ...p, status: 'ready' });
  state.lanDevices.clear();
  for (const d of msg.lanDevices || []) state.lanDevices.set(d.id, { ...d, status: 'on-wifi' });
  if (msg.scanStatus) state.scanStatus = msg.scanStatus;
  syncRadarAndCounts();
  updateQueueBar();
});

signaling.on('lan-devices', (msg) => {
  state.lanDevices.clear();
  for (const d of msg.devices || []) state.lanDevices.set(d.id, { ...d, status: 'on-wifi' });
  if (msg.scanStatus) state.scanStatus = msg.scanStatus;
  syncRadarAndCounts();
});

signaling.on('self-updated', (msg) => {
  state.self = msg.self;
  renderSelf();
});

signaling.on('peer-joined', (msg) => {
  state.peers.set(msg.peer.id, { ...msg.peer, status: 'ready' });
  syncRadarAndCounts();
  updateQueueBar();
  ui.toast({
    title: `${msg.peer.name} joined`,
    message: msg.peer.label || 'Nearby on Wi-Fi',
    type: 'success',
    duration: 2400,
  });
});

signaling.on('peer-updated', (msg) => {
  state.peers.set(msg.peer.id, { ...msg.peer, status: 'ready' });
  syncRadarAndCounts();
  updateQueueBar();
});

signaling.on('peer-left', (msg) => {
  const peer = state.peers.get(msg.peerId);
  state.peers.delete(msg.peerId);
  syncRadarAndCounts();
  updateQueueBar();
  if (peer) {
    ui.toast({ title: `${peer.name} left`, type: 'warning', duration: 2200 });
  }
});

signaling.on('text-share', (msg) => {
  addHistory({
    kind: 'text',
    direction: 'receive',
    peerName: msg.fromName,
    title: 'Text snippet',
    text: msg.text,
    status: 'completed',
  });
  ui.openReceivedTextModal(msg);
  ui.toast({
    title: `Text from ${msg.fromName}`,
    message: msg.text.length > 60 ? `${msg.text.slice(0, 57)}…` : msg.text,
    type: 'info',
  });
});

// UI Interactions
function openDirectPair(autoOffer = false) {
  ui.openDirectPairModal({
    isConnected: directPeer.isConnected,
    peerName: directPeer.peer?.name || '',
    serverUrl: state.customServerUrl,
    autoOffer: autoOffer && !directPeer.isConnected,
    onCreateOffer: () => directPeer.createOffer(state.self),
    onAcceptOffer: (code) => directPeer.acceptOfferAndCreateAnswer(code, state.self),
    onApplyAnswer: (code) => directPeer.applyAnswer(code),
    onDisconnect: () => directPeer.close(),
    onResetPairing: () => directPeer.close(),
    onConnectServer: (url) => {
      if (!url) return;
      state.customServerUrl = url;
      state.staticMode = false;
      signaling.setServerUrl(url);
      signaling.connect();
      ui.toast({ title: 'Connecting to LAN server…', message: url, type: 'info' });
    },
  });
}

function openConnectAction() {
  if (state.staticMode) openDirectPair();
  else ui.openQrModal(state.peers.size, state.networkInfo);
}

const openDeviceEditor = () => {
  ui.openDeviceModal(state.self, {
    onSave: (next) => {
      state.self = { ...state.self, ...next };
      saveIdentity(next);
      renderSelf();
      if (!state.staticMode) signaling.send({ type: 'rename', ...next });
      ui.toast({ title: 'Identity updated', message: next.name, type: 'success', duration: 2000 });
    },
  });
};

els.btnDevice.addEventListener('click', openDeviceEditor);
els.selfAvatarBtn.addEventListener('click', openDeviceEditor);
els.btnQr.addEventListener('click', openConnectAction);
els.btnEmptyQr.addEventListener('click', openConnectAction);
els.btnStatus.addEventListener('click', openConnectAction);

const setRadarFilter = (next) => {
  state.radarFilter = next === 'ready' ? 'ready' : 'all';
  els.filterAll.classList.toggle('is-active', state.radarFilter === 'all');
  els.filterReady.classList.toggle('is-active', state.radarFilter === 'ready');
  els.filterAll.setAttribute('aria-selected', String(state.radarFilter === 'all'));
  els.filterReady.setAttribute('aria-selected', String(state.radarFilter === 'ready'));
  radar.setFilter(state.radarFilter);
};
els.filterAll.addEventListener('click', () => setRadarFilter('all'));
els.filterReady.addEventListener('click', () => setRadarFilter('ready'));

els.btnRescan.addEventListener('click', async () => {
  if (state.staticMode) {
    /* Direct P2P Refresh: reset pairing and show a fresh QR code.
     * (Wi-Fi device discovery needs the local server; browsers cannot scan Wi-Fi.) */
    if (directPeer.isConnected) {
      openDirectPair();
      return;
    }
    directPeer.close();
    els.btnRescan.classList.add('is-scanning');
    setTimeout(() => els.btnRescan.classList.remove('is-scanning'), 900);
    ui.toast({ title: 'Pairing refreshed', message: 'Fresh QR code ready — other device taps Scan QR.', type: 'info', duration: 2200 });
    openDirectPair(true);
    return;
  }
  state.scanStatus.scanning = true;
  els.btnRescan.classList.add('is-scanning');
  els.countsWifiDot.dataset.state = 'connecting';
  const sent = signaling.send({ type: 'rescan' });
  if (!sent) {
    try {
      const resp = await fetch('/api/scan', { method: 'POST' });
      if (resp.ok) {
        const data = await resp.json();
        state.lanDevices.clear();
        for (const d of data.devices || []) state.lanDevices.set(d.id, { ...d, status: 'on-wifi' });
        if (data.status) state.scanStatus = data.status;
      }
    } catch {}
    state.scanStatus.scanning = false;
    syncRadarAndCounts();
  } else {
    ui.toast({ title: 'Scanning local Wi-Fi…', type: 'info', duration: 1800 });
  }
});

const openTextComposer = () => {
  ui.openSendTextModal({
    peers: [...state.peers.values()],
    onSend: sendTextSnippet,
  });
};
els.btnShareText.addEventListener('click', openTextComposer);
els.btnDockText.addEventListener('click', openTextComposer);

els.btnHistory.addEventListener('click', () => ui.toggleHistory());
els.btnCloseHistory.addEventListener('click', () => ui.toggleHistory(false));
els.drawerBackdrop.addEventListener('click', () => ui.toggleHistory(false));
els.btnClearHistory.addEventListener('click', () => {
  state.history = [];
  saveHistory([]);
  ui.renderHistory([]);
  ui.toast({ title: 'History cleared', type: 'info', duration: 1800 });
});

els.btnBrowse.addEventListener('click', () => {
  state.pendingTargetPeerId = null;
  els.fileInput.value = '';
  els.fileInput.click();
});

els.fileInput.addEventListener('change', (e) => {
  if (e.target.files?.length) queueFiles(e.target.files);
});

els.btnQueueClear.addEventListener('click', clearQueue);
els.btnQueueSend.addEventListener('click', () => {
  const firstPeer = [...state.peers.values()][0];
  if (firstPeer && state.queuedFiles.length > 0) {
    const files = [...state.queuedFiles];
    clearQueue();
    sendToPeer(firstPeer, files);
  }
});

els.btnHudCancel.addEventListener('click', () => {
  if (state.activeHudTransferId === 'direct') {
    directPeer.close();
    hideHud('direct');
  } else if (state.activeHudTransferId) {
    transferEngine.cancelTransfer(state.activeHudTransferId);
  }
});

// Keyboard Escape closes drawer / modal
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (ui.activeModalKey && ui.activeModalKey !== 'incoming') {
      ui.closeModal();
    } else if (els.historyDrawer.classList.contains('is-open')) {
      ui.toggleHistory(false);
    }
  }
});

// Full-Viewport Drag-and-Drop Overlay
let globalDragDepth = 0;
const hasDragFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

function clearDragOverlay() {
  globalDragDepth = 0;
  els.dragOverlay.classList.remove('is-active');
}

window.addEventListener('dragenter', (e) => {
  if (!hasDragFiles(e)) return;
  e.preventDefault();
  globalDragDepth += 1;
  els.dragOverlay.classList.add('is-active');
});

window.addEventListener('dragover', (e) => {
  if (!hasDragFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (e) => {
  if (!hasDragFiles(e)) return;
  globalDragDepth = Math.max(0, globalDragDepth - 1);
  if (globalDragDepth === 0) {
    els.dragOverlay.classList.remove('is-active');
  }
});

window.addEventListener('drop', (e) => {
  if (!hasDragFiles(e)) return;
  e.preventDefault();
  clearDragOverlay();
  if (e.dataTransfer?.files?.length) {
    queueFiles(e.dataTransfer.files);
  }
});

/* ============== PWA Install Prompt & iOS Hint ============== */
function updateInstallVisibility() {
  if (isStandalonePwa() || isInstallDismissed()) {
    els.btnInstall.classList.add('hidden');
    return;
  }
  if (state.deferredInstallPrompt || isIosSafari()) {
    els.btnInstall.classList.remove('hidden');
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  updateInstallVisibility();
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  els.btnInstall.classList.add('hidden');
  ui.toast({ title: 'AirBeam installed!', message: 'Launch anytime from your home screen or dock.', type: 'success' });
});

els.btnInstall.addEventListener('click', async (e) => {
  if (e.target.closest('#btn-install-dismiss')) return;
  if (state.deferredInstallPrompt) {
    state.deferredInstallPrompt.prompt();
    const choice = await state.deferredInstallPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      els.btnInstall.classList.add('hidden');
    }
    state.deferredInstallPrompt = null;
  } else if (isIosSafari()) {
    ui.openIosInstallModal();
  }
});

els.btnInstallDismiss.addEventListener('click', (e) => {
  e.stopPropagation();
  setInstallDismissed(true);
  els.btnInstall.classList.add('hidden');
});
els.btnInstallDismiss.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    e.stopPropagation();
    setInstallDismissed(true);
    els.btnInstall.classList.add('hidden');
  }
});

/* ============== Service Worker Registration ============== */
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!window.isSecureContext || window.location.protocol === 'file:') {
    return;
  }
  try {
    const swUrl = state.staticMode ? './sw.js' : '/sw.js';
    const scope = state.staticMode ? './' : '/';
    const reg = await navigator.serviceWorker.register(swUrl, { scope, updateViaCache: 'none' });
    reg.update().catch(() => {});
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          worker.postMessage({ type: 'SKIP_WAITING' });
        }
      });
    });
  } catch (err) {
    console.warn('[AirBeam] SW registration skipped:', err?.message);
  }
}

/* ============== Startup: Network Info, Share Target, Shortcuts ============== */
async function fetchLocalIpInfo() {
  if (state.staticMode) return;
  try {
    const resp = await fetch('/api/info', { cache: 'no-store' });
    if (!resp.ok) return;
    const info = await resp.json();
    state.networkInfo = info;
    state.localIp = info.ip;
    if (els.statusDot.dataset.state === 'online') {
      els.statusIp.textContent = info.ip;
    }
  } catch {
    // Ignore when offline (cached shell still boots!)
  }
}

async function handleLaunchParams() {
  const params = new URLSearchParams(window.location.search);
  const cleanUrl = window.location.pathname || '/';

  if (params.get('shared') === '1') {
    const payload = await consumeSharedPayload();
    if (payload) {
      if (payload.files?.length > 0) {
        const files = payload.files.map((f) => new File([f.blob], f.name, { type: f.type }));
        queueFiles(files);
        ui.toast({
          title: 'Shared files ready',
          message: 'Tap a device on the radar to beam them.',
          type: 'info',
        });
      }
      const sharedText = [payload.title, payload.text, payload.url].filter(Boolean).join('\n');
      if (sharedText && !payload.files?.length) {
        setTimeout(() => {
          ui.openSendTextModal({
            peers: [...state.peers.values()],
            initialText: sharedText,
            onSend: sendTextSnippet,
          });
        }, 450);
      }
    }
    if (window.location.protocol !== 'file:') history.replaceState({}, '', cleanUrl);
    return;
  }

  const action = params.get('action');
  if (action === 'qr') {
    openConnectAction();
    if (window.location.protocol !== 'file:') history.replaceState({}, '', cleanUrl);
  } else if (action === 'text') {
    setTimeout(openTextComposer, 350);
    if (window.location.protocol !== 'file:') history.replaceState({}, '', cleanUrl);
  } else if (action === 'send') {
    if (window.location.protocol !== 'file:') history.replaceState({}, '', cleanUrl);
  }
}

function initStaticMode() {
  const saved = loadSavedIdentity();
  const isPhone = /iphone|ipod|android.*mobile/i.test(navigator.userAgent);
  const isTablet = /ipad|tablet/i.test(navigator.userAgent);
  state.self = {
    id: getOrCreateTabPeerId(),
    name: saved?.name || randomFunName(),
    color: saved?.color || AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
    deviceType: saved?.deviceType || (isTablet ? 'tablet' : isPhone ? 'phone' : 'laptop'),
  };
  saveIdentity(state.self);
  renderSelf();
  els.statusDot.dataset.state = 'online';
  els.statusIp.textContent = 'Direct P2P';
  els.networkCountsPill.classList.add('hidden');
  /* Keep a clearly labelled Refresh button in Direct P2P mode: it resets
   * pairing and regenerates the QR code. */
  els.btnRescan.classList.remove('hidden');
  els.btnRescan.classList.add('has-label');
  els.btnRescan.title = 'Refresh pairing — generate a fresh QR code';
  els.btnRescan.setAttribute('aria-label', 'Refresh pairing and generate a fresh QR code');
  els.btnRescan.innerHTML = `${icons.rescan()}<span class="rescan-label">Refresh</span>`;
  els.radarFilter.classList.add('hidden');
  radar.setStaticMode(true);
}

// Boot
ui.renderHistory(state.history);
updateInstallVisibility();
registerServiceWorker();
if (state.staticMode) {
  initStaticMode();
} else {
  renderSelf();
  syncRadarAndCounts();
  fetchLocalIpInfo();
  signaling.connect();
}
handleLaunchParams();

