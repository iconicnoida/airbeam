import { deviceIcon, icons } from './icons.js';
import { renderPairQrCanvas, pairCodeKind, extractPairCode, PairQrScanner } from './qrPair.js';
import {
  AVATAR_COLORS,
  copyToClipboard,
  escapeHtml,
  formatBytes,
  formatSpeed,
  formatTime,
  isLikelyUrl,
  randomFunName,
} from './utils.js';

export class UIController {
  constructor({ modalRoot, toastStack, historyDrawer, drawerBackdrop, historyList, historyBadge }) {
    this.modalRoot = modalRoot;
    this.toastStack = toastStack;
    this.historyDrawer = historyDrawer;
    this.drawerBackdrop = drawerBackdrop;
    this.historyList = historyList;
    this.historyBadge = historyBadge;
    this.activeModalKey = null;
  }

  /* ============== Toasts ============== */
  toast({ title, message = '', type = 'info', duration = 3800 }) {
    const el = document.createElement('div');
    el.className = `toast toast--${type}`;
    el.setAttribute('role', type === 'error' ? 'alert' : 'status');
    el.innerHTML = `
      <span class="toast__dot"></span>
      <div class="toast__body">
        <div class="toast__title">${escapeHtml(title)}</div>
        ${message ? `<div class="toast__msg">${escapeHtml(message)}</div>` : ''}
      </div>
    `;
    this.toastStack.appendChild(el);

    const dismiss = () => {
      if (el.classList.contains('is-exiting')) return;
      el.classList.add('is-exiting');
      setTimeout(() => el.remove(), 220);
    };

    el.addEventListener('click', dismiss);
    if (duration > 0) setTimeout(dismiss, duration);
    return dismiss;
  }

  /* ============== History Drawer ============== */
  toggleHistory(open) {
    const next = typeof open === 'boolean' ? open : !this.historyDrawer.classList.contains('is-open');
    this.historyDrawer.classList.toggle('is-open', next);
    this.drawerBackdrop.classList.toggle('is-open', next);
    this.historyDrawer.setAttribute('aria-hidden', String(!next));
  }

  renderHistory(items) {
    const count = items.length;
    if (count > 0) {
      this.historyBadge.textContent = count > 99 ? '99+' : String(count);
      this.historyBadge.classList.remove('hidden');
    } else {
      this.historyBadge.classList.add('hidden');
    }

    if (count === 0) {
      this.historyList.innerHTML = `<div class="history-empty">No transfers yet. Drop a file or send a text snippet to get started.</div>`;
      return;
    }

    this.historyList.innerHTML = '';
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'history-item';
      const chipCls = item.status === 'completed'
        ? 'status-chip--done'
        : item.status === 'pending'
          ? 'status-chip--pending'
          : 'status-chip--error';
      const chipText = item.status === 'completed'
        ? (item.direction === 'send' ? 'Sent' : 'Received')
        : item.status === 'declined'
          ? 'Declined'
          : 'Failed';

      const metaParts = [
        `${item.direction === 'send' ? 'To' : 'From'} ${item.peerName}`,
        formatTime(item.timestamp),
      ];
      if (item.kind === 'file') {
        metaParts.push(formatBytes(item.size));
        if (item.avgSpeed > 0 && item.status === 'completed') metaParts.push(formatSpeed(item.avgSpeed));
        if (item.transport) metaParts.push(item.transport === 'http' ? 'LAN Stream' : 'P2P');
      }

      card.innerHTML = `
        <div class="history-item__top">
          <div class="history-item__name">${escapeHtml(item.title)}</div>
          <span class="status-chip ${chipCls}">${chipText}</span>
        </div>
        <div class="history-item__meta">${escapeHtml(metaParts.join(' · '))}</div>
        ${item.kind === 'text' && item.text ? `
          <div class="history-snippet selectable-text">${escapeHtml(item.text)}</div>
          <div style="display:flex;gap:6px;margin-top:2px;">
            <button class="btn btn--glass btn--sm js-copy-snip" type="button">${icons.copy()} Copy</button>
            ${isLikelyUrl(item.text) ? `<a class="btn btn--glass btn--sm" href="${escapeHtml(item.text.trim())}" target="_blank" rel="noopener noreferrer">Open Link</a>` : ''}
          </div>
        ` : ''}
        ${item.error ? `<div style="font-size:0.72rem;color:#FDA4AF;">${escapeHtml(item.error)}</div>` : ''}
      `;

      const copyBtn = card.querySelector('.js-copy-snip');
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          const ok = await copyToClipboard(item.text);
          this.toast({
            title: ok ? 'Copied to clipboard' : 'Copy failed',
            type: ok ? 'success' : 'error',
            duration: 2000,
          });
        });
      }

      this.historyList.appendChild(card);
    }
  }

  /* ============== Modal Core ============== */
  closeModal() {
    this.activePairScanner?.stop();
    this.activePairScanner = null;
    this.modalRoot.innerHTML = '';
    this.activeModalKey = null;
  }

  openModal(key, html, { dismissOnBackdrop = true, onClose } = {}) {
    this.closeModal();
    this.activeModalKey = key;

    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `<div class="modal-card" role="dialog" aria-modal="true">${html}</div>`;

    const close = () => {
      if (this.activeModalKey === key) this.closeModal();
      onClose?.();
    };

    if (dismissOnBackdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close();
      });
    }

    backdrop.querySelectorAll('.js-modal-close').forEach((btn) => btn.addEventListener('click', close));
    this.modalRoot.appendChild(backdrop);
    return { backdrop, close };
  }

  /* ============== QR Code & Network Modal ============== */
  async openQrModal(peerCount = 0, cachedInfo = null) {
    const { backdrop } = this.openModal('qr', `
      <div class="modal__header">
        <div>
          <h2 class="modal__title">Connect Another Device</h2>
          <div class="modal__subtitle">Scan with a phone or tablet on the same Wi-Fi</div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body">
        <div id="qr-container" class="qr-box">
          <span style="color:#64748B;font-size:0.8rem;">Generating QR…</span>
        </div>
        <div id="qr-iface-wrap" class="hidden">
          <label class="field-label" for="qr-iface-select">Network Interface</label>
          <select id="qr-iface-select" class="iface-select"></select>
        </div>
        <div class="url-copy-row">
          <code id="qr-url-text">Loading local IP…</code>
          <button id="btn-qr-copy" class="btn btn--primary btn--sm" type="button">Copy</button>
        </div>
        <div id="qr-https-note" class="info-note"></div>
      </div>
      <div class="modal__footer modal__footer--split">
        <span style="font-size:0.78rem;color:var(--text-secondary);">${peerCount} nearby ${peerCount === 1 ? 'device' : 'devices'} connected</span>
        <button class="btn btn--glass btn--sm js-modal-close" type="button">Done</button>
      </div>
    `);

    const renderInfo = (info) => {
      const qrBox = backdrop.querySelector('#qr-container');
      const urlCode = backdrop.querySelector('#qr-url-text');
      const copyBtn = backdrop.querySelector('#btn-qr-copy');
      const ifaceWrap = backdrop.querySelector('#qr-iface-wrap');
      const ifaceSelect = backdrop.querySelector('#qr-iface-select');
      const httpsNote = backdrop.querySelector('#qr-https-note');
      if (!qrBox) return;

      qrBox.innerHTML = info.qrSvg || '';
      urlCode.textContent = info.qrUrl || info.preferredUrl;

      copyBtn.onclick = async () => {
        const ok = await copyToClipboard(urlCode.textContent);
        copyBtn.textContent = ok ? 'Copied!' : 'Copy';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1800);
      };

      const options = [];
      for (const u of info.urls || []) {
        if (u.https) options.push({ label: `${u.name} · HTTPS (${u.ip})`, value: u.https });
        if (u.http) options.push({ label: `${u.name} · HTTP (${u.ip})`, value: u.http });
      }
      if (options.length > 1) {
        ifaceWrap.classList.remove('hidden');
        ifaceSelect.innerHTML = options
          .map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === (info.qrUrl || info.preferredUrl) ? 'selected' : ''}>${escapeHtml(o.label)}</option>`)
          .join('');
        ifaceSelect.onchange = async () => {
          const picked = ifaceSelect.value;
          urlCode.textContent = picked;
          const svgResp = await fetch(`/api/qr?url=${encodeURIComponent(picked)}`);
          if (svgResp.ok) qrBox.innerHTML = await svgResp.text();
        };
      }

      if (info.httpsEnabled) {
        httpsNote.className = 'info-note info-note--ok';
        httpsNote.innerHTML = info.tlsSource === 'self-signed-auto'
          ? 'HTTPS active (self-signed cert). Accept the one-time browser prompt on phones, or run <code>npm run cert</code> with <code>mkcert</code> for warning-free PWA install.'
          : 'HTTPS active with local certificate — full PWA install &amp; mobile Share Sheet are enabled over Wi-Fi.';
      } else {
        httpsNote.className = 'info-note';
        httpsNote.innerHTML = 'Serving plain HTTP over LAN. File transfer works right now, and for mobile PWA install / Share Sheet run <code>npm run cert &amp;&amp; npm run start:https</code>.';
      }
    };

    if (cachedInfo) renderInfo(cachedInfo);

    try {
      const resp = await fetch('/api/info', { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }
      renderInfo(await resp.json());
    } catch (err) {
      if (cachedInfo) return;
      const qrBox = backdrop.querySelector('#qr-container');
      const urlCode = backdrop.querySelector('#qr-url-text');
      const httpsNote = backdrop.querySelector('#qr-https-note');
      if (urlCode) urlCode.textContent = window.location.href;
      const copyBtn = backdrop.querySelector('#btn-qr-copy');
      if (copyBtn) {
        copyBtn.onclick = async () => {
          const ok = await copyToClipboard(window.location.href);
          copyBtn.textContent = ok ? 'Copied!' : 'Copy';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1800);
        };
      }
      if (qrBox) {
        qrBox.innerHTML = `<div style="color:#0B0F19;font-size:0.78rem;padding:14px;text-align:center;line-height:1.45;"><strong>Static PWA Mode</strong><br><br>Open this link on your other device &amp; use <strong>Pair Device</strong> for direct zero-server transfer.</div>`;
      }
      if (httpsNote) {
        httpsNote.className = 'info-note info-note--ok';
        httpsNote.innerHTML = 'Running as a standalone static HTML/PWA (no Node server needed). Tap <strong>Pair Device</strong> to link two devices directly via WebRTC, or run <code>npm start</code> on a computer for automatic Wi-Fi radar discovery.';
      }
    }
  }

  /* ============== Wi-Fi Device Invite Popover / Modal ============== */
  async openWifiInviteModal(device, cachedInfo = null, { queuedCount = 0 } = {}) {
    const { backdrop } = this.openModal('wifi-invite', `
      <div class="modal__header">
        <div style="display:flex;align-items:center;gap:11px;min-width:0;">
          <div class="device-dot" style="width:40px;height:40px;background:rgba(245,158,11,0.18);border:1px solid rgba(245,158,11,0.45);color:#FCD34D;">${deviceIcon(device.deviceType)}</div>
          <div style="min-width:0;">
            <h2 class="modal__title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(device.name)}</h2>
            <div class="modal__subtitle">${escapeHtml(device.label || device.ip)}</div>
          </div>
        </div>
        <span class="status-chip status-chip--pending">On Wi-Fi</span>
      </div>
      <div class="modal__body">
        ${queuedCount > 0 ? `<div class="info-note">${queuedCount} ${queuedCount === 1 ? 'file is' : 'files are'} queued. Open AirBeam on <strong>${escapeHtml(device.name)}</strong> to send immediately.</div>` : ''}
        <div id="inv-qr-box" class="qr-box" style="width:196px;height:196px;">
          <span style="color:#64748B;font-size:0.78rem;">Loading QR…</span>
        </div>
        <div class="url-copy-row">
          <code id="inv-url-text">Loading link…</code>
          <button id="btn-inv-copy" class="btn btn--primary btn--sm" type="button">Copy</button>
        </div>
        <div class="modal__subtitle" style="text-align:center;line-height:1.45;">
          AirBeam isn't open on this device yet. Scan the QR code or open the link above on <strong>${escapeHtml(device.name)}</strong> — it will light up cyan as <strong>Ready</strong> for instant P2P transfer.
        </div>
      </div>
      <div class="modal__footer">
        <button class="btn btn--glass btn--sm js-modal-close" type="button">Close</button>
      </div>
    `);

    const applyInfo = (info) => {
      const box = backdrop.querySelector('#inv-qr-box');
      const codeEl = backdrop.querySelector('#inv-url-text');
      const copyBtn = backdrop.querySelector('#btn-inv-copy');
      if (!box) return;
      box.innerHTML = info.qrSvg || '';
      const url = info.qrUrl || info.preferredUrl;
      codeEl.textContent = url;
      copyBtn.onclick = async () => {
        const ok = await copyToClipboard(url);
        copyBtn.textContent = ok ? 'Copied!' : 'Copy';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1600);
      };
    };

    if (cachedInfo) applyInfo(cachedInfo);
    try {
      const resp = await fetch('/api/info', { cache: 'no-store' });
      if (resp.ok) applyInfo(await resp.json());
    } catch {
      if (!cachedInfo) {
        const box = backdrop.querySelector('#inv-qr-box');
        if (box) box.innerHTML = `<span style="color:#F43F5E;font-size:0.78rem;">Unable to load QR link.</span>`;
      }
    }
  }

  /* ============== Serverless Direct P2P Pairing Modal ============== */
  openDirectPairModal({ isConnected = false, peerName = '', serverUrl = '', autoOffer = false, onCreateOffer, onAcceptOffer, onApplyAnswer, onDisconnect, onResetPairing, onConnectServer }) {
    let pairScanner = null;
    const { backdrop, close } = this.openModal('direct-pair', `
      <div class="modal__header">
        <div>
          <h2 class="modal__title">Direct P2P Pair</h2>
          <div class="modal__subtitle">Scan each other's QR codes — no typing, zero cloud</div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body scroll-area" style="max-height:66dvh;">
        ${isConnected ? `
          <div class="info-note info-note--ok">Connected directly to <strong>${escapeHtml(peerName)}</strong> over WebRTC! Tap their node on the radar or drop files to beam.</div>
          <button id="btn-dp-disconnect" class="btn btn--danger btn--sm" type="button">Disconnect Peer</button>
        ` : `
          <div style="display:flex;flex-direction:column;gap:8px;">
            <label class="field-label" style="margin:0;">Step 1 — Show this QR to the other device</label>
            <div class="input-row">
              <button id="btn-dp-offer" class="btn btn--primary btn--sm" type="button" style="flex:1;">Show My QR Code</button>
              <button id="btn-dp-refresh" class="btn btn--glass btn--sm" type="button" title="Reset pairing and generate a fresh QR code">&#8635; Refresh</button>
            </div>
            <div id="dp-offer-qr-wrap" class="hidden" style="display:flex;flex-direction:column;align-items:center;gap:6px;">
              <canvas id="dp-offer-qr" style="width:min(420px,92vw);max-width:100%;height:auto;border-radius:16px;background:#FFFFFF;image-rendering:pixelated;" aria-label="Pairing QR code"></canvas>
              <div class="modal__subtitle" style="text-align:center;">Other device: open AirBeam &rarr; Pair Device &rarr; <strong>Scan QR</strong>, and point the camera here. Keep screens bright and close.</div>
            </div>
            <textarea id="dp-offer-out" class="text-area" style="min-height:48px;font-family:var(--font-mono);font-size:0.7rem;" readonly placeholder="Your pairing code (AB2:...) will also appear here if you prefer copy-paste."></textarea>
            <button id="btn-dp-copy-offer" class="btn btn--glass btn--sm" type="button" disabled>Copy Code Instead</button>
          </div>

          <div style="display:flex;flex-direction:column;gap:8px;">
            <label class="field-label" for="dp-remote-in" style="margin:0;">Step 2 — Scan the other device's QR</label>
            <button id="btn-dp-scan" class="btn btn--primary btn--sm" type="button">&#128247; Scan QR Code</button>
            <div id="dp-scan-wrap" class="hidden" style="display:flex;flex-direction:column;gap:6px;">
              <video id="dp-scan-video" playsinline muted style="width:100%;max-height:320px;object-fit:cover;border-radius:16px;background:#000;"></video>
              <div id="dp-scan-status" class="modal__subtitle" style="text-align:center;">Point the camera at the other device's QR code&hellip;</div>
              <button id="btn-dp-scan-stop" class="btn btn--glass btn--sm" type="button">Stop Scanning</button>
            </div>
            <textarea id="dp-remote-in" class="text-area" style="min-height:48px;font-family:var(--font-mono);font-size:0.7rem;" placeholder="Or paste AB2:... code from the other device here"></textarea>
            <div class="input-row">
              <button id="btn-dp-accept" class="btn btn--glass btn--sm" type="button" style="flex:1;">Join &amp; Make Reply</button>
              <button id="btn-dp-apply" class="btn btn--primary btn--sm" type="button" style="flex:1;">Finish Pairing</button>
            </div>
          </div>

          <div id="dp-reply-wrap" class="hidden" style="display:flex;flex-direction:column;gap:6px;align-items:center;">
            <label class="field-label" style="margin:0;text-align:center;">Step 3 — Show this reply QR back to the first device:</label>
            <canvas id="dp-reply-qr" style="width:min(420px,92vw);max-width:100%;height:auto;border-radius:16px;background:#FFFFFF;image-rendering:pixelated;" aria-label="Reply QR code"></canvas>
            <div class="modal__subtitle" style="text-align:center;">First device: tap <strong>Scan QR</strong> and scan this. Pairing completes automatically.</div>
            <textarea id="dp-reply-out" class="text-area" style="min-height:48px;width:100%;font-family:var(--font-mono);font-size:0.7rem;" readonly></textarea>
            <button id="btn-dp-copy-reply" class="btn btn--primary btn--sm" type="button">Copy Reply Code Instead</button>
          </div>
        `}

        <div style="border-top:1px solid var(--glass-border);padding-top:12px;display:flex;flex-direction:column;gap:6px;">
          <label class="field-label" for="dp-server-url" style="margin:0;">Or connect to a local AirBeam server (auto-discovery)</label>
          <div class="input-row">
            <input id="dp-server-url" class="text-input" type="url" value="${escapeHtml(serverUrl)}" placeholder="wss://192.168.0.x:3443">
            <button id="btn-dp-server" class="btn btn--glass btn--sm" type="button">Connect</button>
          </div>
          <div class="modal__subtitle" style="font-size:0.71rem;">Tip: On iPhone Safari, use <code>wss://</code> from HTTPS pages or open your computer's LAN URL directly.</div>
        </div>
      </div>
      <div class="modal__footer">
        <button class="btn btn--glass btn--sm js-modal-close" type="button">Done</button>
      </div>
    `, { onClose: () => pairScanner?.stop() });

    const $q = (sel) => backdrop.querySelector(sel);
    const discBtn = $q('#btn-dp-disconnect');
    if (discBtn) {
      discBtn.onclick = () => { onDisconnect?.(); close(); };
    }

    const offerBtn = $q('#btn-dp-offer');
    const refreshBtn = $q('#btn-dp-refresh');
    const offerOut = $q('#dp-offer-out');
    const offerQrWrap = $q('#dp-offer-qr-wrap');
    const offerQr = $q('#dp-offer-qr');
    const copyOfferBtn = $q('#btn-dp-copy-offer');
    const remoteIn = $q('#dp-remote-in');
    const acceptBtn = $q('#btn-dp-accept');
    const applyBtn = $q('#btn-dp-apply');
    const replyWrap = $q('#dp-reply-wrap');
    const replyOut = $q('#dp-reply-out');
    const replyQr = $q('#dp-reply-qr');
    const copyReplyBtn = $q('#btn-dp-copy-reply');
    const scanBtn = $q('#btn-dp-scan');
    const scanWrap = $q('#dp-scan-wrap');
    const scanVideo = $q('#dp-scan-video');
    const scanStatus = $q('#dp-scan-status');
    const scanStopBtn = $q('#btn-dp-scan-stop');

    const showQr = (canvas, wrap, code) => {
      try {
        renderPairQrCanvas(canvas, code);
        wrap?.classList.remove('hidden');
        return true;
      } catch {
        this.toast({ title: 'QR too large to draw', message: 'Use Copy Code and paste it on the other device.', type: 'warning' });
        return false;
      }
    };

    const generateOffer = async () => {
      if (!offerBtn) return;
      offerBtn.disabled = true;
      offerBtn.textContent = 'Generating…';
      try {
        const code = await onCreateOffer?.();
        offerOut.value = code || '';
        copyOfferBtn.disabled = !code;
        if (code) showQr(offerQr, offerQrWrap, code);
        this.toast({ title: 'QR ready', message: 'Other device: tap Scan QR and scan this code.', type: 'success' });
      } catch (err) {
        this.toast({ title: 'Could not create code', message: err?.message, type: 'error' });
      } finally {
        offerBtn.disabled = false;
        offerBtn.textContent = 'Show My QR Code';
      }
    };

    const acceptOffer = async (val) => {
      acceptBtn.disabled = true;
      acceptBtn.textContent = 'Generating…';
      try {
        const reply = await onAcceptOffer?.(val);
        replyOut.value = reply || '';
        replyWrap.classList.remove('hidden');
        if (reply) showQr(replyQr, null, reply);
        replyWrap.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        this.toast({ title: 'Reply QR ready', message: 'Show this QR back to the first device to finish.', type: 'success' });
      } catch (err) {
        this.toast({ title: 'Pairing failed', message: err?.message, type: 'error' });
      } finally {
        acceptBtn.disabled = false;
        acceptBtn.textContent = 'Join & Make Reply';
      }
    };

    const applyAnswer = async (val) => {
      try {
        await onApplyAnswer?.(val);
        this.toast({ title: 'Connecting directly…', message: 'Keep both devices on the same Wi-Fi.', type: 'info' });
        close();
      } catch (err) {
        this.toast({ title: 'Invalid reply code', message: err?.message, type: 'error' });
      }
    };

    /* A scanned/pasted code drives the correct next step by itself:
     * offer -> make reply QR to show back; answer -> finish pairing. */
    const handleRemoteCode = async (raw) => {
      const code = extractPairCode(raw) || String(raw || '').trim();
      if (!code) return;
      remoteIn.value = code;
      const kind = pairCodeKind(code);
      if (kind === 'offer') await acceptOffer(code);
      else if (kind === 'answer') await applyAnswer(code);
      else this.toast({ title: 'Not an AirBeam pairing QR', message: 'Scan the QR shown in Pair Device on the other device.', type: 'error' });
    };

    const stopScanning = () => {
      pairScanner?.stop();
      pairScanner = null;
      this.activePairScanner = null;
      scanWrap?.classList.add('hidden');
      if (scanBtn) scanBtn.disabled = false;
    };

    if (scanBtn) {
      scanBtn.onclick = async () => {
        scanBtn.disabled = true;
        scanWrap.classList.remove('hidden');
        scanStatus.textContent = 'Starting camera…';
        pairScanner = new PairQrScanner(scanVideo, {
          onCode: (code) => {
            stopScanning();
            this.toast({ title: 'QR scanned!', type: 'success', duration: 1800 });
            handleRemoteCode(code);
          },
        });
        this.activePairScanner = pairScanner;
        try {
          await pairScanner.start();
          scanStatus.textContent = 'Point the camera at the other device\u2019s QR code — fill the frame, keep it steady.';
        } catch (err) {
          stopScanning();
          this.toast({ title: 'Camera scan unavailable', message: err?.message, type: 'error', duration: 5200 });
        }
      };
    }
    if (scanStopBtn) scanStopBtn.onclick = stopScanning;

    if (offerBtn) offerBtn.onclick = generateOffer;

    if (refreshBtn) {
      refreshBtn.onclick = async () => {
        stopScanning();
        onResetPairing?.();
        offerOut.value = '';
        remoteIn.value = '';
        replyOut.value = '';
        copyOfferBtn.disabled = true;
        offerQrWrap.classList.add('hidden');
        replyWrap.classList.add('hidden');
        this.toast({ title: 'Pairing reset', message: 'Generating a fresh QR code…', type: 'info', duration: 1800 });
        await generateOffer();
      };
    }

    if (copyOfferBtn) {
      copyOfferBtn.onclick = async () => {
        const ok = await copyToClipboard(offerOut.value);
        copyOfferBtn.textContent = ok ? 'Copied!' : 'Copy Code Instead';
        setTimeout(() => { copyOfferBtn.textContent = 'Copy Code Instead'; }, 1600);
      };
    }

    if (acceptBtn) {
      acceptBtn.onclick = async () => {
        const val = remoteIn.value.trim();
        if (!val) {
          this.toast({ title: 'Scan or paste an offer code first', type: 'warning' });
          return;
        }
        await acceptOffer(val);
      };
    }

    if (copyReplyBtn) {
      copyReplyBtn.onclick = async () => {
        const ok = await copyToClipboard(replyOut.value);
        copyReplyBtn.textContent = ok ? 'Copied!' : 'Copy Reply Code Instead';
        setTimeout(() => { copyReplyBtn.textContent = 'Copy Reply Code Instead'; }, 1600);
      };
    }

    if (applyBtn) {
      applyBtn.onclick = async () => {
        const val = remoteIn.value.trim();
        if (!val) {
          this.toast({ title: 'Scan or paste the reply code first', type: 'warning' });
          return;
        }
        await applyAnswer(val);
      };
    }

    const serverBtn = $q('#btn-dp-server');
    const serverInput = $q('#dp-server-url');
    if (serverBtn && serverInput) {
      serverBtn.onclick = () => {
        const u = serverInput.value.trim();
        stopScanning();
        onConnectServer?.(u);
        close();
      };
    }

    if (autoOffer && offerBtn) generateOffer();
  }

  /* ============== Incoming Transfer Prompt ============== */
  openIncomingModal(request, { onAccept, onDecline }) {
    const files = Array.isArray(request.files) ? request.files : [];
    const totalSize = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
    const canPickSave = files.length === 1 && typeof window.showSaveFilePicker === 'function' && window.isSecureContext;

    const listHtml = files.slice(0, 40).map((f) => `
      <div class="file-row">
        <span style="color:var(--cyan-soft);display:inline-flex;width:16px;height:16px;flex-shrink:0;">${icons.file()}</span>
        <span class="file-row__name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</span>
        <span class="file-row__size">${formatBytes(f.size)}</span>
      </div>
    `).join('') + (files.length > 40 ? `<div class="modal__subtitle" style="text-align:center;">+${files.length - 40} more files…</div>` : '');

    const { backdrop, close } = this.openModal('incoming', `
      <div class="modal__header">
        <div style="display:flex;align-items:center;gap:11px;min-width:0;">
          <div class="device-dot" style="width:40px;height:40px;background:${escapeHtml(request.fromColor || '#06B6D4')};">${deviceIcon(request.fromDeviceType)}</div>
          <div style="min-width:0;">
            <h2 class="modal__title">Incoming Transfer</h2>
            <div class="modal__subtitle">${escapeHtml(request.fromName)} wants to send ${files.length} ${files.length === 1 ? 'file' : 'files'} (${formatBytes(totalSize)})</div>
          </div>
        </div>
        <span class="status-chip status-chip--pending">Pending</span>
      </div>
      <div class="modal__body">
        <div class="file-list scroll-area">${listHtml}</div>
      </div>
      <div class="modal__footer modal__footer--split">
        <button id="btn-inc-decline" class="btn btn--danger btn--sm" type="button">Decline</button>
        <div style="display:flex;gap:8px;">
          ${canPickSave ? `<button id="btn-inc-save-as" class="btn btn--glass btn--sm" type="button">Save As…</button>` : ''}
          <button id="btn-inc-accept" class="btn btn--primary btn--sm" type="button">Accept</button>
        </div>
      </div>
    `, { dismissOnBackdrop: false });

    let decided = false;
    const decline = () => {
      if (decided) return;
      decided = true;
      close();
      onDecline?.();
    };

    backdrop.querySelector('#btn-inc-decline').onclick = decline;
    backdrop.querySelector('#btn-inc-accept').onclick = () => {
      if (decided) return;
      decided = true;
      close();
      onAccept?.({ fileHandle: null });
    };

    const saveAsBtn = backdrop.querySelector('#btn-inc-save-as');
    if (saveAsBtn) {
      saveAsBtn.onclick = async () => {
        try {
          const handle = await window.showSaveFilePicker({ suggestedName: files[0].name });
          if (decided) return;
          decided = true;
          close();
          onAccept?.({ fileHandle: handle });
        } catch (err) {
          // User canceled save picker; leave modal open
          if (err?.name !== 'AbortError') {
            this.toast({ title: 'Could not open file picker', message: err?.message, type: 'warning' });
          }
        }
      };
    }

    return { closeIfOpen: () => { if (!decided) { decided = true; close(); } } };
  }

  /* ============== Text / Clipboard Snippet Send Modal ============== */
  openSendTextModal({ peers, preselectedPeerId = null, initialText = '', onSend }) {
    let selectedId = preselectedPeerId || peers[0]?.id || null;

    const { backdrop, close } = this.openModal('send-text', `
      <div class="modal__header">
        <div>
          <h2 class="modal__title">Send Text Snippet</h2>
          <div class="modal__subtitle">Share a link, note, or clipboard text directly over Wi-Fi</div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body">
        <div>
          <label class="field-label">Recipient</label>
          <div id="text-peer-chips" class="peer-chip-list">
            ${peers.length === 0
              ? `<span style="font-size:0.8rem;color:var(--text-secondary);">No other devices on the radar yet.</span>`
              : peers.map((p) => `
                  <button class="peer-chip ${p.id === selectedId ? 'is-selected' : ''}" type="button" data-peer-id="${escapeHtml(p.id)}">
                    <span class="device-dot" style="width:18px;height:18px;background:${escapeHtml(p.color || '#06B6D4')};">${deviceIcon(p.deviceType)}</span>
                    ${escapeHtml(p.name)}
                  </button>
                `).join('')}
          </div>
        </div>
        <div>
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
            <label class="field-label" for="snippet-textarea" style="margin:0;">Message / Clipboard</label>
            <button id="btn-paste-clip" class="btn btn--glass btn--sm" type="button" style="height:26px;font-size:0.72rem;padding:0 10px;">Paste</button>
          </div>
          <textarea id="snippet-textarea" class="text-area" placeholder="Paste a URL, Wi-Fi password, code snippet, or message…">${escapeHtml(initialText)}</textarea>
        </div>
      </div>
      <div class="modal__footer">
        <button class="btn btn--glass btn--sm js-modal-close" type="button">Cancel</button>
        <button id="btn-send-snippet" class="btn btn--primary btn--sm" type="button" ${peers.length === 0 ? 'disabled' : ''}>${icons.send()} Send Snippet</button>
      </div>
    `);

    const chips = backdrop.querySelectorAll('.peer-chip');
    chips.forEach((chip) => {
      chip.addEventListener('click', () => {
        selectedId = chip.dataset.peerId;
        chips.forEach((c) => c.classList.toggle('is-selected', c === chip));
      });
    });

    const textarea = backdrop.querySelector('#snippet-textarea');
    setTimeout(() => textarea?.focus(), 60);

    backdrop.querySelector('#btn-paste-clip').onclick = async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (text) textarea.value = text;
      } catch {
        this.toast({ title: 'Clipboard read blocked', message: 'Use Ctrl/Cmd+V to paste.', type: 'warning', duration: 2400 });
      }
    };

    backdrop.querySelector('#btn-send-snippet').onclick = () => {
      const text = textarea.value.trim();
      const target = peers.find((p) => p.id === selectedId);
      if (!target) {
        this.toast({ title: 'Choose a device first', type: 'warning' });
        return;
      }
      if (!text) {
        this.toast({ title: 'Enter text to send', type: 'warning' });
        return;
      }
      onSend?.(target, text);
      close();
    };
  }

  /* ============== Received Text Snippet Modal ============== */
  openReceivedTextModal(msg) {
    const url = isLikelyUrl(msg.text) ? msg.text.trim() : null;
    const { backdrop } = this.openModal('recv-text', `
      <div class="modal__header">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="device-dot" style="width:36px;height:36px;background:${escapeHtml(msg.fromColor || '#06B6D4')};">${deviceIcon(msg.fromDeviceType)}</div>
          <div>
            <h2 class="modal__title">Text from ${escapeHtml(msg.fromName)}</h2>
            <div class="modal__subtitle">${formatTime(msg.sentAt || Date.now())} · Local Wi-Fi</div>
          </div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body">
        <div class="history-snippet selectable-text" style="max-height:220px;overflow-y:auto;font-size:0.88rem;padding:13px;">${escapeHtml(msg.text)}</div>
      </div>
      <div class="modal__footer">
        ${url ? `<a class="btn btn--glass btn--sm" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open Link</a>` : ''}
        <button id="btn-copy-recv" class="btn btn--primary btn--sm" type="button">${icons.copy()} Copy Text</button>
      </div>
    `);

    backdrop.querySelector('#btn-copy-recv').onclick = async () => {
      const ok = await copyToClipboard(msg.text);
      this.toast({
        title: ok ? 'Copied to clipboard' : 'Copy failed',
        type: ok ? 'success' : 'error',
        duration: 2200,
      });
    };
  }

  /* ============== Edit Device Identity Modal ============== */
  openDeviceModal(current, { onSave }) {
    let deviceType = current.deviceType || 'laptop';
    let color = current.color || '#06B6D4';

    const { backdrop, close } = this.openModal('device', `
      <div class="modal__header">
        <div>
          <h2 class="modal__title">Your Device</h2>
          <div class="modal__subtitle">How nearby devices see you on the radar</div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body">
        <div>
          <label class="field-label" for="device-name-input">Nickname</label>
          <div class="input-row">
            <input id="device-name-input" class="text-input" type="text" maxlength="28" value="${escapeHtml(current.name || '')}" placeholder="e.g. Cyan Fox">
            <button id="btn-dice-name" class="btn btn--glass" type="button" title="Random name" aria-label="Generate random nickname" style="padding:0 12px;">${icons.dice()}</button>
          </div>
        </div>
        <div>
          <label class="field-label">Device Icon</label>
          <div class="picker-grid">
            ${['phone', 'tablet', 'laptop', 'desktop'].map((t) => `
              <button class="type-option ${t === deviceType ? 'is-selected' : ''}" type="button" data-type="${t}">
                <span style="width:22px;height:22px;display:inline-flex;">${deviceIcon(t)}</span>
                <span style="text-transform:capitalize;">${t}</span>
              </button>
            `).join('')}
          </div>
        </div>
        <div>
          <label class="field-label">Accent Glow</label>
          <div class="swatch-row">
            ${AVATAR_COLORS.map((c) => `
              <button class="color-swatch ${c.toLowerCase() === color.toLowerCase() ? 'is-selected' : ''}" type="button" data-color="${c}" style="background:${c};" aria-label="Select color ${c}"></button>
            `).join('')}
          </div>
        </div>
      </div>
      <div class="modal__footer">
        <button class="btn btn--glass btn--sm js-modal-close" type="button">Cancel</button>
        <button id="btn-save-device" class="btn btn--primary btn--sm" type="button">Save Changes</button>
      </div>
    `);

    const nameInput = backdrop.querySelector('#device-name-input');
    backdrop.querySelector('#btn-dice-name').onclick = () => {
      nameInput.value = randomFunName();
    };

    const typeBtns = backdrop.querySelectorAll('.type-option');
    typeBtns.forEach((btn) => {
      btn.onclick = () => {
        deviceType = btn.dataset.type;
        typeBtns.forEach((b) => b.classList.toggle('is-selected', b === btn));
      };
    });

    const colorBtns = backdrop.querySelectorAll('.color-swatch');
    colorBtns.forEach((btn) => {
      btn.onclick = () => {
        color = btn.dataset.color;
        colorBtns.forEach((b) => b.classList.toggle('is-selected', b === btn));
      };
    });

    backdrop.querySelector('#btn-save-device').onclick = () => {
      const nextName = nameInput.value.trim().slice(0, 28) || current.name;
      onSave?.({ name: nextName, deviceType, color });
      close();
    };
  }

  /* ============== iOS Safari Add to Home Screen Hint ============== */
  openIosInstallModal() {
    this.openModal('ios-install', `
      <div class="modal__header">
        <div>
          <h2 class="modal__title">Install AirBeam on iOS</h2>
          <div class="modal__subtitle">Add AirBeam to your Home Screen for standalone native feel</div>
        </div>
        <button class="icon-close js-modal-close" type="button" aria-label="Close">${icons.close()}</button>
      </div>
      <div class="modal__body">
        <ol class="ios-steps">
          <li><span class="ios-step-num">1</span><span>Tap the <strong>Share</strong> icon in Safari's bottom toolbar.</span></li>
          <li><span class="ios-step-num">2</span><span>Scroll down and choose <strong>Add to Home Screen</strong>.</span></li>
          <li><span class="ios-step-num">3</span><span>Tap <strong>Add</strong> — AirBeam launches fullscreen offline on your LAN.</span></li>
        </ol>
      </div>
      <div class="modal__footer">
        <button class="btn btn--primary btn--sm js-modal-close" type="button">Got it</button>
      </div>
    `);
  }
}
