import { deviceIcon, icons } from './icons.js';
import { escapeHtml } from './utils.js';

const RING_CIRCUMFERENCE = 245; // 2 * pi * 39

export class RadarView {
  constructor({
    stageEl,
    peersLayerEl,
    selfNodeEl,
    beamPathsEl,
    emptyEl,
    emptyTextEl,
    emptyCtaEl,
    onPeerClick,
    onPeerTextClick,
    onPeerFileDrop,
    onWifiDeviceClick,
    onWifiDeviceFileDrop,
  }) {
    this.stageEl = stageEl;
    this.peersLayerEl = peersLayerEl;
    this.selfNodeEl = selfNodeEl;
    this.beamPathsEl = beamPathsEl;
    this.emptyEl = emptyEl;
    this.emptyTextEl = emptyTextEl;
    this.emptyCtaEl = emptyCtaEl;
    this.onPeerClick = onPeerClick;
    this.onPeerTextClick = onPeerTextClick;
    this.onPeerFileDrop = onPeerFileDrop;
    this.onWifiDeviceClick = onWifiDeviceClick;
    this.onWifiDeviceFileDrop = onWifiDeviceFileDrop;

    /** @type {Map<string, object>} id -> { data, el, x, y, resetTimer } */
    this.peers = new Map();
    /** @type {Map<string, object>} peerId -> { direction: 'send'|'receive' } */
    this.activeBeams = new Map();
    this.filter = 'all';
    this.readyCount = 0;
    this.wifiCount = 0;
    this.isStaticMode = false;

    window.addEventListener('resize', () => {
      this.layout();
      this.renderBeams();
    });
  }

  setFilter(filter) {
    this.filter = filter === 'ready' ? 'ready' : 'all';
    this.applyFilterVisibility();
    this.layout();
    this.updateEmptyState();
  }

  setStaticMode(val) {
    this.isStaticMode = Boolean(val);
    this.updateEmptyState();
  }

  setDevices({ readyPeers = [], lanDevices = [] }) {
    this.readyCount = readyPeers.length;
    this.wifiCount = lanDevices.length;
    const merged = [...readyPeers, ...lanDevices];
    const incomingIds = new Set(merged.map((p) => p.id));

    for (const [id] of [...this.peers]) {
      if (!incomingIds.has(id)) this.removePeer(id);
    }
    for (const dev of merged) {
      if (this.peers.has(dev.id)) this.updatePeer(dev);
      else this.addPeer(dev);
    }
    this.applyFilterVisibility();
    this.layout();
    this.updateEmptyState();
  }

  // Backward-compatible alias
  setPeers(peerList) {
    this.setDevices({ readyPeers: peerList, lanDevices: [] });
  }

  applyFilterVisibility() {
    for (const entry of this.peers.values()) {
      const isWifiOnly = entry.data.status === 'on-wifi';
      const hidden = this.filter === 'ready' && isWifiOnly;
      entry.el.classList.toggle('hidden', hidden);
    }
  }

  addPeer(peer) {
    if (this.peers.has(peer.id)) {
      this.updatePeer(peer);
      return;
    }

    const isWifiOnly = peer.status === 'on-wifi';
    const node = document.createElement('div');
    node.className = `peer-node ${isWifiOnly ? 'peer-node--wifi' : 'peer-node--ready'}`;
    node.dataset.peerId = peer.id;
    node.dataset.status = isWifiOnly ? 'on-wifi' : 'ready';
    node.style.setProperty('--peer-color', isWifiOnly ? '#F59E0B' : (peer.color || '#06B6D4'));
    node.style.setProperty('--float-delay', `${-((Math.random() * 4).toFixed(2))}s`);

    node.innerHTML = `
      <div class="peer-node-float">
        <div class="peer-avatar-wrap" style="position:relative;">
          <button class="peer-avatar-btn" type="button" aria-label="${isWifiOnly ? `Open AirBeam link for ${escapeHtml(peer.name)}` : `Send files to ${escapeHtml(peer.name)}`}">
            ${isWifiOnly ? '' : `
              <svg class="peer-progress-ring" viewBox="0 0 84 84" aria-hidden="true">
                <circle class="peer-progress-track" cx="42" cy="42" r="39"></circle>
                <circle class="peer-progress-fill" cx="42" cy="42" r="39"></circle>
              </svg>
            `}
            <span class="peer-device-icon-slot">${deviceIcon(peer.deviceType)}</span>
            <span class="peer-status-dot" title="${isWifiOnly ? 'On Wi-Fi · AirBeam not open yet' : 'Ready for instant transfer'}"></span>
          </button>
          ${isWifiOnly ? '' : `
            <button class="peer-status-badge peer-status-badge--text" type="button" title="Send text snippet to ${escapeHtml(peer.name)}" aria-label="Send text snippet to ${escapeHtml(peer.name)}">
              ${icons.text()}
            </button>
          `}
        </div>
        <div class="peer-caption">
          <div class="peer-name">${escapeHtml(peer.name)}</div>
          <div class="peer-sub">${escapeHtml(peer.label || (isWifiOnly ? peer.ip : peer.deviceType))}</div>
          ${isWifiOnly ? '' : '<div class="peer-pct-pill hidden">0%</div>'}
        </div>
      </div>
    `;

    const iconSlot = node.querySelector('.peer-device-icon-slot svg');
    if (iconSlot) iconSlot.classList.add('peer-device-icon');

    const avatarBtn = node.querySelector('.peer-avatar-btn');
    const captionEl = node.querySelector('.peer-caption');
    const textBtn = node.querySelector('.peer-status-badge--text');

    const activateNode = () => {
      const current = this.peers.get(peer.id)?.data;
      if (!current) return;
      if (current.status === 'on-wifi') this.onWifiDeviceClick?.(current);
      else this.onPeerClick?.(current);
    };

    avatarBtn.addEventListener('click', activateNode);
    if (captionEl) {
      captionEl.style.cursor = 'pointer';
      captionEl.addEventListener('click', activateNode);
    }

    if (textBtn) {
      textBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.onPeerTextClick?.(this.peers.get(peer.id)?.data);
      });
    }

    // Direct drag-and-drop onto node
    let dragCounter = 0;
    node.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragCounter += 1;
      node.classList.add('is-drop-target');
    });
    node.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
    });
    node.addEventListener('dragleave', (e) => {
      e.stopPropagation();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) node.classList.remove('is-drop-target');
    });
    node.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragCounter = 0;
      node.classList.remove('is-drop-target');
      const data = this.peers.get(peer.id)?.data;
      if (data && e.dataTransfer?.files?.length) {
        if (data.status === 'on-wifi') this.onWifiDeviceFileDrop?.(data, e.dataTransfer.files);
        else this.onPeerFileDrop?.(data, e.dataTransfer.files);
      }
    });

    this.peersLayerEl.appendChild(node);
    this.peers.set(peer.id, { data: peer, el: node, x: 0, y: 0, resetTimer: null });
    this.applyFilterVisibility();
    this.layout();
    this.updateEmptyState();
  }

  updatePeer(peer) {
    const entry = this.peers.get(peer.id);
    if (!entry) return;
    entry.data = peer;
    const isWifiOnly = peer.status === 'on-wifi';
    entry.el.style.setProperty('--peer-color', isWifiOnly ? '#F59E0B' : (peer.color || '#06B6D4'));
    const nameEl = entry.el.querySelector('.peer-name');
    const subEl = entry.el.querySelector('.peer-sub');
    const iconSlot = entry.el.querySelector('.peer-device-icon-slot');
    if (nameEl) nameEl.textContent = peer.name;
    if (subEl) subEl.textContent = peer.label || (isWifiOnly ? peer.ip : peer.deviceType);
    if (iconSlot) {
      iconSlot.innerHTML = deviceIcon(peer.deviceType);
      const svg = iconSlot.querySelector('svg');
      if (svg) svg.classList.add('peer-device-icon');
    }
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    clearTimeout(entry.resetTimer);
    this.peers.delete(peerId);
    this.activeBeams.delete(peerId);
    entry.el.classList.add('is-leaving');
    setTimeout(() => entry.el.remove(), 360);
    this.layout();
    this.renderBeams();
    this.updateEmptyState();
  }

  updateEmptyState() {
    const visibleReady = this.readyCount;
    const visibleWifi = this.filter === 'ready' ? 0 : this.wifiCount;

    if (this.isStaticMode && visibleReady === 0) {
      this.emptyEl.classList.remove('hidden-soft');
      if (this.emptyTextEl) this.emptyTextEl.textContent = 'Direct P2P mode — pair two devices with a zero-server code.';
      if (this.emptyCtaEl) this.emptyCtaEl.textContent = 'Pair Device';
      return;
    }

    if (this.filter === 'ready' && visibleReady === 0) {
      this.emptyEl.classList.remove('hidden-soft');
      if (this.emptyTextEl) this.emptyTextEl.textContent = 'No AirBeam peers ready yet. Open the link on another device.';
      if (this.emptyCtaEl) this.emptyCtaEl.textContent = 'Show QR';
      return;
    }

    if (visibleReady === 0 && visibleWifi > 0) {
      this.emptyEl.classList.remove('hidden-soft');
      if (this.emptyTextEl) this.emptyTextEl.textContent = 'Tap any Wi-Fi device to show its QR link and open AirBeam.';
      if (this.emptyCtaEl) this.emptyCtaEl.textContent = 'Show QR';
      return;
    }

    if (visibleReady === 0 && visibleWifi === 0) {
      this.emptyEl.classList.remove('hidden-soft');
      if (this.emptyTextEl) this.emptyTextEl.textContent = 'Scanning local Wi-Fi… Open on another device to connect.';
      if (this.emptyCtaEl) this.emptyCtaEl.textContent = 'Show QR';
      return;
    }

    this.emptyEl.classList.add('hidden-soft');
  }

  layout() {
    const rect = this.stageEl.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight * 0.7;
    const isNarrow = w < 680;

    const visible = [...this.peers.values()].filter((e) => !e.el.classList.contains('hidden'));
    if (visible.length === 0) return;

    // Ready peers get priority on the inner ring; muted Wi-Fi-only devices orbit outer ring(s)
    const readyList = visible.filter((e) => e.data.status !== 'on-wifi');
    const wifiList = visible.filter((e) => e.data.status === 'on-wifi');

    const innerRx = Math.min(Math.max(122, w * (isNarrow ? 0.34 : 0.25)), isNarrow ? 132 : 205);
    const innerRy = Math.min(Math.max(118, h * (isNarrow ? 0.28 : 0.28)), isNarrow ? 128 : 168);
    const outerRx = Math.min(Math.max(innerRx + 74, w * (isNarrow ? 0.41 : 0.39)), w * 0.44);
    const outerRy = Math.min(Math.max(innerRy + 68, h * (isNarrow ? 0.36 : 0.36)), h * 0.39);
    const outer2Rx = Math.min(outerRx + 55, w * 0.45);
    const outer2Ry = Math.min(outerRy + 48, h * 0.41);

    const placeRing = (entries, rx, ry, startOffset = -Math.PI / 2, singleYAdjust = 0) => {
      const n = entries.length;
      if (n === 0) return;
      entries.forEach((entry, idx) => {
        let x;
        let y;
        if (n === 1) {
          const angle = isNarrow ? -Math.PI / 2 : -Math.PI / 4;
          x = Math.cos(angle) * rx;
          y = Math.sin(angle) * ry + singleYAdjust;
        } else if (n === 2) {
          const angles = isNarrow ? [-Math.PI / 2 + 0.08, Math.PI / 2 - 0.12] : [-Math.PI * 0.78, -Math.PI * 0.22];
          x = Math.cos(angles[idx]) * rx;
          y = Math.sin(angles[idx]) * ry;
        } else {
          const angle = startOffset + (idx * 2 * Math.PI) / n;
          x = Math.cos(angle) * rx;
          y = Math.sin(angle) * ry;
        }
        entry.x = Math.round(x);
        entry.y = Math.round(y);
        entry.el.style.setProperty('--px', `${entry.x}px`);
        entry.el.style.setProperty('--py', `${entry.y}px`);
      });
    };

    if (readyList.length > 0 && wifiList.length > 0) {
      placeRing(readyList, innerRx, innerRy, -Math.PI / 2, isNarrow ? -26 : -8);
      const firstOuterCap = isNarrow ? 7 : 10;
      placeRing(wifiList.slice(0, firstOuterCap), outerRx, outerRy, -Math.PI / 2 + Math.PI / Math.max(1, Math.min(wifiList.length, firstOuterCap)), isNarrow ? 16 : 0);
      if (wifiList.length > firstOuterCap) {
        placeRing(wifiList.slice(firstOuterCap), outer2Rx, outer2Ry, -Math.PI / 2 + 0.3);
      }
    } else if (readyList.length > 0) {
      const innerCap = isNarrow ? 5 : 6;
      placeRing(readyList.slice(0, innerCap), innerRx, innerRy, -Math.PI / 2, isNarrow ? -34 : -10);
      if (readyList.length > innerCap) placeRing(readyList.slice(innerCap), outerRx, outerRy, -Math.PI / 2 + 0.4);
    } else {
      const innerCap = isNarrow ? 6 : 8;
      placeRing(wifiList.slice(0, innerCap), innerRx + (isNarrow ? 6 : 42), innerRy + (isNarrow ? 10 : 18), -Math.PI / 2, isNarrow ? -24 : -8);
      if (wifiList.length > innerCap) placeRing(wifiList.slice(innerCap), outerRx, outerRy, -Math.PI / 2 + 0.35);
    }

    setTimeout(() => this.renderBeams(), 220);
    setTimeout(() => this.renderBeams(), 580);
  }

  setPeerTransferState(peerId, state, { percent = 0, direction = 'send' } = {}) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    clearTimeout(entry.resetTimer);

    const node = entry.el;
    const fill = node.querySelector('.peer-progress-fill');
    const pctEl = node.querySelector('.peer-pct-pill');
    const badge = node.querySelector('.peer-status-badge');

    node.classList.remove('is-pending', 'is-transferring', 'is-completed', 'is-error');

    if (state === 'pending') {
      node.classList.add('is-pending');
      pctEl.classList.remove('hidden');
      pctEl.textContent = 'Waiting…';
      pctEl.style.color = 'var(--amber)';
      this.activeBeams.delete(peerId);
    } else if (state === 'transferring') {
      node.classList.add('is-transferring');
      const clamped = Math.max(0, Math.min(100, percent));
      const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
      fill.style.strokeDasharray = String(RING_CIRCUMFERENCE);
      fill.style.strokeDashoffset = String(offset);
      pctEl.classList.remove('hidden');
      pctEl.textContent = `${Math.round(clamped)}%`;
      pctEl.style.color = 'var(--cyan-soft)';
      this.activeBeams.set(peerId, { direction });
    } else if (state === 'completed') {
      node.classList.add('is-completed');
      fill.style.strokeDasharray = String(RING_CIRCUMFERENCE);
      fill.style.strokeDashoffset = '0';
      pctEl.classList.remove('hidden');
      pctEl.textContent = 'Done';
      pctEl.style.color = 'var(--emerald)';
      if (badge) {
        badge.classList.add('peer-status-badge--done');
        badge.innerHTML = icons.check();
      }
      this.activeBeams.delete(peerId);

      entry.resetTimer = setTimeout(() => {
        this.setPeerTransferState(peerId, 'idle');
      }, 3200);
    } else if (state === 'error') {
      node.classList.add('is-error');
      pctEl.classList.remove('hidden');
      pctEl.textContent = 'Stopped';
      pctEl.style.color = 'var(--rose)';
      this.activeBeams.delete(peerId);

      entry.resetTimer = setTimeout(() => {
        this.setPeerTransferState(peerId, 'idle');
      }, 2800);
    } else {
      fill.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
      pctEl.classList.add('hidden');
      pctEl.style.color = '';
      if (badge) {
        badge.classList.remove('peer-status-badge--done');
        badge.innerHTML = icons.text();
      }
      this.activeBeams.delete(peerId);
    }

    this.renderBeams();
  }

  renderBeams() {
    this.beamPathsEl.innerHTML = '';
    if (this.activeBeams.size === 0) return;

    const stageRect = this.stageEl.getBoundingClientRect();
    const selfBtn = this.selfNodeEl.querySelector('.self-avatar');
    const selfRect = selfBtn ? selfBtn.getBoundingClientRect() : this.selfNodeEl.getBoundingClientRect();
    const sx = selfRect.left + selfRect.width / 2 - stageRect.left;
    const sy = selfRect.top + selfRect.height / 2 - stageRect.top;

    for (const [peerId, info] of this.activeBeams) {
      const entry = this.peers.get(peerId);
      if (!entry) continue;
      const peerBtn = entry.el.querySelector('.peer-avatar-btn');
      const pRect = peerBtn.getBoundingClientRect();
      const px = pRect.left + pRect.width / 2 - stageRect.left;
      const py = pRect.top + pRect.height / 2 - stageRect.top;

      // Orient path from sender -> receiver so animated particles travel the real direction
      const x1 = info.direction === 'send' ? sx : px;
      const y1 = info.direction === 'send' ? sy : py;
      const x2 = info.direction === 'send' ? px : sx;
      const y2 = info.direction === 'send' ? py : sy;

      // Gentle quadratic arc perpendicular to the straight line
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.hypot(dx, dy) || 1;
      const curve = Math.min(34, dist * 0.14);
      const cx = mx - (dy / dist) * curve;
      const cy = my + (dx / dist) * curve;

      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const pathId = `beam-p-${peerId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

      const ns = 'http://www.w3.org/2000/svg';
      const glowPath = document.createElementNS(ns, 'path');
      glowPath.setAttribute('d', d);
      glowPath.setAttribute('class', 'beam-path-bg');

      const corePath = document.createElementNS(ns, 'path');
      corePath.setAttribute('id', pathId);
      corePath.setAttribute('d', d);
      corePath.setAttribute('class', 'beam-path-core');

      this.beamPathsEl.appendChild(glowPath);
      this.beamPathsEl.appendChild(corePath);

      // Luminous traveling particles
      for (let i = 0; i < 3; i++) {
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('r', i === 0 ? '4.5' : '3');
        dot.setAttribute('fill', i % 2 === 0 ? '#22D3EE' : '#C4B5FD');
        dot.setAttribute('class', 'beam-particle');
        const anim = document.createElementNS(ns, 'animateMotion');
        anim.setAttribute('dur', '1.35s');
        anim.setAttribute('begin', `${(i * 0.45).toFixed(2)}s`);
        anim.setAttribute('repeatCount', 'indefinite');
        const mpath = document.createElementNS(ns, 'mpath');
        mpath.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', `#${pathId}`);
        mpath.setAttribute('href', `#${pathId}`);
        anim.appendChild(mpath);
        dot.appendChild(anim);
        this.beamPathsEl.appendChild(dot);
      }
    }
  }
}

function hasFiles(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}
