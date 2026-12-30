/* QR show/scan helpers for Direct P2P pairing codes (AB1:...).
 * Rendering + decoding are fully client-side/offline via vendored libs
 * (see qrVendor.js). Camera scanning prefers the native BarcodeDetector
 * (Chrome/Android/desktop) and falls back to jsQR frame decoding, which is
 * what makes scanning work on iOS Safari (no BarcodeDetector there).
 */
import { qrCodeFactory, jsQrDecoder } from './qrVendor.js';

/* Draw `text` as a QR code onto a canvas. Error-correction level L keeps the
 * module count lowest; AB2 codes are short (~170 chars, ~45 modules) so the
 * QR stays coarse and easily scannable off another screen. Big quiet zone +
 * pure black on white for maximum contrast. Returns module count. */
export function renderPairQrCanvas(canvas, text) {
  const qr = qrCodeFactory(0, 'L');
  qr.addData(String(text), 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const scale = 10;
  const size = (count + quiet * 2) * scale;
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        ctx.fillRect((col + quiet) * scale, (row + quiet) * scale, scale, scale);
      }
    }
  }
  return count;
}

/* Peek at an AB1 code to learn whether it is an offer or an answer, so a
 * scanned code can drive the right next step automatically. */
export function pairCodeKind(code) {
  try {
    const text = String(code || '').trim();
    if (text.startsWith('AB2:')) {
      const cleaned = text.slice(4).replace(/-/g, '+').replace(/_/g, '/');
      const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
      const firstByte = atob(padded).charCodeAt(0);
      return (firstByte & 1) ? 'answer' : 'offer';
    }
    const cleaned = text.replace(/^AB1:/, '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    return parsed && (parsed.k === 'offer' || parsed.k === 'answer') ? parsed.k : null;
  } catch {
    return null;
  }
}

export function extractPairCode(raw) {
  const text = String(raw || '').trim();
  const match = text.match(/AB[12]:[A-Za-z0-9_-]+/);
  return match ? match[0] : null;
}

/* Camera QR scanner bound to a <video> element.
 * onCode(code) fires once with the extracted AB2:/AB1: code, then scanning stops.
 * onError(message) fires for permission/camera failures. */
export class PairQrScanner {
  constructor(videoEl, { onCode, onError } = {}) {
    this.video = videoEl;
    this.onCode = onCode;
    this.onError = onError;
    this.stream = null;
    this.timer = null;
    this.detector = null;
    this.stopped = true;
    this.frameCanvas = document.createElement('canvas');
    this.frameCount = 0;
  }

  get isRunning() {
    return !this.stopped;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera is not available in this browser. Paste the pairing code instead.');
    }
    this.stopped = false;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
    } catch (err) {
      this.stopped = true;
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        throw new Error('Camera permission denied. Allow camera access, or paste the AB1 code instead.');
      }
      throw new Error('Could not open the camera. Paste the pairing code instead.');
    }
    if (this.stopped) { this.releaseStream(); return; }
    this.video.srcObject = this.stream;
    this.video.setAttribute('playsinline', '');
    this.video.muted = true;
    await this.video.play().catch(() => {});

    if ('BarcodeDetector' in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) {
          this.detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        }
      } catch { this.detector = null; }
    }
    if (!this.detector && !jsQrDecoder) {
      this.stop();
      throw new Error('QR scanning is not supported in this browser. Paste the pairing code instead.');
    }
    this.scheduleFrame(60);
  }

  scheduleFrame(delayMs) {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.scanFrame(), delayMs);
  }

  async scanFrame() {
    if (this.stopped) return;
    try {
      const code = this.detector ? await this.detectNative() : this.decodeFrameJsQr();
      if (code) {
        this.stop();
        this.onCode?.(code);
        return;
      }
    } catch { /* transient frame errors: keep scanning */ }
    this.scheduleFrame(this.detector ? 150 : 120);
  }

  async detectNative() {
    if (this.video.readyState < 2) return null;
    const results = await this.detector.detect(this.video);
    for (const r of results || []) {
      const code = extractPairCode(r.rawValue);
      if (code) return code;
    }
    return null;
  }

  decodeFrameJsQr() {
    const vw = this.video.videoWidth;
    const vh = this.video.videoHeight;
    if (!vw || !vh || this.video.readyState < 2) return null;
    this.frameCount += 1;
    /* Alternate strategies each frame: full center crop, tighter center
     * crop (QR fills frame), and inverted attempt — screens glare and
     * moire, so trying harder beats one fixed crop. */
    const strategy = this.frameCount % 3;
    const fullSide = Math.min(vw, vh);
    const side = strategy === 1 ? Math.floor(fullSide * 0.72) : fullSide;
    const sx = Math.floor((vw - side) / 2);
    const sy = Math.floor((vh - side) / 2);
    const canvas = this.frameCanvas;
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.video, sx, sy, side, side, 0, 0, side, side);
    const image = ctx.getImageData(0, 0, side, side);
    const result = jsQrDecoder(image.data, side, side, {
      inversionAttempts: strategy === 2 ? 'attemptBoth' : 'dontInvert',
    });
    return result ? extractPairCode(result.data) : null;
  }

  releaseStream() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.video) this.video.srcObject = null;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.releaseStream();
  }
}
