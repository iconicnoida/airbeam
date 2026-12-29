import { deviceIcon, icons } from './icons.js';
import { escapeHtml } from './utils.js';

const RING_CIRCUMFERENCE = 245; // 2 * pi * 39

export class RadarView {
  constructor({ stageEl, peersLayerEl, selfNodeEl, beamPathsEl, emptyEl, onPeerClick, onPeerTextClick, onPeerFileDrop }) {
    this.stageEl = stageEl;
    this.peersLayerEl = peersLayerEl;
    this.selfNodeEl = selfNodeEl;
    this.beamPathsEl = beamPathsEl;
    this.emptyEl = emptyEl;
    this.onPeerClick = onPeerClick;
    this.onPeerTextClick = onPeerTextClick;
    this.onPeerFileDrop = onPeerFileDrop;

    /** @type {Map<string, object>} peerId -> { data, el, x, y, status } */
    this.peers = new Map();
    /** @type {Map<string, object>} peerId -> { direction: 'send'|'receive', active: true } */
    this.activeBeams = new Map();

    window.addEventListener('resize', () => {
      this.layout();
      this.renderBeams();
    });
  }

  setPeers(peerList) {
    const incomingIds = new Set(peerList.map((p) => p.id));
    for (const [id] of [...this.peers]) {
      if (!incomingIds.has(id)) this.removePeer(id);
    }
    for (const peer of peerList) {
      if (this.peers.has(peer.id)) this.updatePeer(peer);
      else this.addPeer(peer);
    }
    this.layout();
    this.updateEmptyState();
  }

  addPeer(peer) {
    if (this.peers.has(peer.id)) {
      this.updatePeer(peer);
      return;
    }

    const node = document.createElement('div');
    node.className = 'peer-node';
    node.dataset.peerId = peer.id;
    node.style.setProperty('--peer-color', peer.color || '#06B6D4');
    node.style.setProperty('--float-delay', `${-((Math.random() * 4).toFixed(2))}s`);

    node.innerHTML = `
      <div class="peer-node-float">
        <div class="peer-avatar-wrap" style="position:relative;">
          <button class="peer-avatar-btn" type="button" aria-label="Send files to ${escapeHtml(peer.name)}">
            <svg class="peer-progress-ring" viewBox="0 0 84 84" aria-hidden="true">
              <circle class="peer-progress-track" cx="42" cy="42" r="39"></circle>
              <circle class="peer-progress-fill" cx="42" cy="42" r="39"></circle>
            </svg>
            <span class="peer-device-icon-slot">${deviceIcon(peer.deviceType)}</span>
          </button>
          <button class="peer-status-badge peer-status-badge--text" type="button" title="Send text snippet to ${escapeHtml(peer.name)}" aria-label="Send text snippet to ${escapeHtml(peer.name)}">
            ${icons.text()}
          </button>
        </div>
        <div class="peer-caption">
          <div class="peer-name">${escapeHtml(peer.name)}</div>
          <div class="peer-sub">${escapeHtml(peer.label || peer.deviceType)}</div>
          <div class="peer-pct-pill hidden">0%</div>
        </div>
      </div>
    `;

    // Wrap svg icon with expected class
    const iconSlot = node.querySelector('.peer-device-icon-slot svg');
    if (iconSlot) iconSlot.classList.add('peer-device-icon');

    const avatarBtn = node.querySelector('.peer-avatar-btn');
    const textBtn = node.querySelector('.peer-status-badge--text');

    avatarBtn.addEventListener('click', () => this.onPeerClick?.(this.peers.get(peer.id)?.data));
    textBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.onPeerTextClick?.(this.peers.get(peer.id)?.data);
    });

    // Direct drag-and-drop onto peer node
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
        this.onPeerFileDrop?.(data, e.dataTransfer.files);
      }
    });

    this.peersLayerEl.appendChild(node);
    this.peers.set(peer.id, { data: peer, el: node, x: 0, y: 0, resetTimer: null });
    this.layout();
    this.updateEmptyState();
  }

  updatePeer(peer) {
    const entry = this.peers.get(peer.id);
    if (!entry) return;
    entry.data = peer;
    entry.el.style.setProperty('--peer-color', peer.color || '#06B6D4');
    const nameEl = entry.el.querySelector('.peer-name');
    const subEl = entry.el.querySelector('.peer-sub');
    const iconSlot = entry.el.querySelector('.peer-device-icon-slot');
    if (nameEl) nameEl.textContent = peer.name;
    if (subEl) subEl.textContent = peer.label || peer.deviceType;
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
    if (this.peers.size > 0) this.emptyEl.classList.add('hidden-soft');
    else this.emptyEl.classList.remove('hidden-soft');
  }

  layout() {
    const rect = this.stageEl.getBoundingClientRect();
    const w = rect.width || window.innerWidth;
    const h = rect.height || window.innerHeight * 0.7;
    const isNarrow = w < 680;
    const list = [...this.peers.values()];
    const count = list.length;
    if (count === 0) return;

    const maxRx = Math.max(118, w * (isNarrow ? 0.36 : 0.34));
    const maxRy = Math.max(112, h * (isNarrow ? 0.31 : 0.32));
    const innerRx = Math.min(maxRx, isNarrow ? 132 : 195);
    const innerRy = Math.min(maxRy, isNarrow ? 128 : 165);
    const outerRx = Math.min(maxRx * 1.28, w * 0.43);
    const outerRy = Math.min(maxRy * 1.22, h * 0.38);

    const innerCap = isNarrow ? 5 : 6;

    list.forEach((entry, idx) => {
      let x = 0;
      let y = 0;

      if (count === 1) {
        // Place cleanly upper-right or above on mobile for classic AirDrop composition
        const angle = isNarrow ? -Math.PI / 2 : -Math.PI / 4;
        x = Math.cos(angle) * innerRx;
        y = Math.sin(angle) * innerRy - (isNarrow ? 34 : 10);
      } else if (count === 2) {
        const angles = isNarrow ? [-Math.PI / 2, Math.PI / 2 - 0.1] : [-Math.PI * 0.78, -Math.PI * 0.22];
        const a = angles[idx];
        x = Math.cos(a) * innerRx;
        y = Math.sin(a) * innerRy - (isNarrow ? 10 : 8);
      } else {
        const inInner = idx < innerCap;
        const ringCount = inInner ? Math.min(count, innerCap) : count - innerCap;
        const ringIdx = inInner ? idx : idx - innerCap;
        const rx = inInner ? innerRx : outerRx;
        const ry = inInner ? innerRy : outerRy;
        const startAngle = inInner ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / ringCount;
        const angle = startAngle + (ringIdx * 2 * Math.PI) / ringCount;
        x = Math.cos(angle) * rx;
        y = Math.sin(angle) * ry;
      }

      entry.x = Math.round(x);
      entry.y = Math.round(y);
      entry.el.style.setProperty('--px', `${entry.x}px`);
      entry.el.style.setProperty('--py', `${entry.y}px`);
    });

    // Keep SVG beam endpoints aligned during spring transitions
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
