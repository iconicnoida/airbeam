# AirBeam — Local Wi-Fi File Transfer PWA

A fast, installable, zero-cloud **Progressive Web App (PWA)** for direct peer-to-peer file and text snippet sharing over your local Wi-Fi network (inspired by PairDrop, LocalSend, and AirDrop).

Everything runs strictly on your LAN:
- **Zero external cloud servers** — no STUN/TURN, no analytics, no CDNs.
- **Self-hosted fonts, icons, and offline Service Worker (`sw.js`)** — loads instantaneously even on an isolated Wi-Fi router with zero internet access.
- **WebRTC DataChannels (`iceServers: []`)** as primary peer-to-peer transport with 64 KB chunking and event-driven backpressure (`bufferedAmountLowThreshold`), plus an automatic **zero-disk LAN HTTP chunked stream fallback** when a Wi-Fi AP blocks direct UDP/mDNS peer connections.
- **Memory-safe large file receiving** via File System Access API (`Save As…` on Chromium desktop) or a Service Worker `ReadableStream` download proxy (`/__airbeam_dl/<id>`).

---

## Use on iPhone (GitHub Pages & Standalone HTML)

GitHub Pages serves static HTTPS (it does not run the Node.js WebSocket server), so AirBeam automatically switches to **Direct P2P Mode** when opened from `https://iconicnoida.github.io/airbeam/` or the standalone [`airbeam.html`](./airbeam.html) file:

1. Open **https://iconicnoida.github.io/airbeam/** in **iPhone Safari** (or download [`airbeam.html`](./airbeam.html) from the repo root).
2. Tap **Share → Add to Home Screen** to install AirBeam as a fullscreen PWA on your iPhone.
3. Tap **Pair Device** (or the QR icon) to connect two devices directly over Wi-Fi using a zero-server WebRTC pairing code (`AB1:...`) — no Node.js server or cloud required.
4. For **automatic Wi-Fi radar discovery** (no pairing codes) and LAN HTTP stream fallback, run `npm run start:https` on a computer on the same Wi-Fi and scan the QR code with your iPhone Camera.

To rebuild `docs/` (GitHub Pages) and `airbeam.html` after editing `public/`:
```bash
npm run build:pages
```

---

## Quick Start (Local Node.js Auto-Discovery Server)

```bash
cd airbeam
npm install
npm start
```

Open the printed URL in your browser (typically `http://localhost:3000` on the host machine). Click the **QR Code** button in the top bar (or scan the QR code printed in your terminal) to open AirBeam on any phone or tablet connected to the same Wi-Fi.

### Start with Local HTTPS (Recommended for PWA Install & Share Sheet)

Browsers require **HTTPS** (or `localhost`) to register Service Workers, show the **"Install App"** prompt, and enable the native mobile **Share Sheet (`share_target`)** on other devices over LAN.

**Option A — One-command auto self-signed HTTPS (zero extra tools):**
```bash
npm run start:https
```
Starts HTTP on `:3000` and HTTPS on `:3443` with an auto-generated SAN certificate covering `localhost`, `127.0.0.1`, and all detected LAN IPv4 addresses. Accept the one-time browser security prompt on each device.

**Option B — Warning-free trusted HTTPS with [`mkcert`](https://github.com/FiloSottile/mkcert) (recommended):**
```bash
# Install mkcert once (macOS: brew install mkcert | Ubuntu/Debian: apt install mkcert)
mkcert -install

# Generate locally trusted LAN cert (automatically uses detected IPv4 addresses)
npm run cert

# Launch AirBeam with your trusted cert (auto-detected whenever certs/*.pem exist)
npm start
```
To make phones on your Wi-Fi trust the certificate with zero warnings, run `mkcert -CAROOT`, transfer `rootCA.pem` to your phone once, and install/trust it in system certificate settings (on iOS: *Settings → General → VPN & Device Management* then enable full trust under *Certificate Trust Settings*).

### Environment Variables & Flags

| Flag / Env | Default | Description |
| :--- | :--- | :--- |
| `--https` / `HTTPS=1` | off (auto-on if `certs/*.pem` exist) | Run HTTP (`:3000`) and HTTPS (`:3443`) side by side |
| `--https-only` / `HTTPS_ONLY=1` | off | Serve HTTPS only on `HTTPS_PORT` (or `PORT`) |
| `PORT` | `3000` | HTTP port |
| `HTTPS_PORT` | `3443` | HTTPS port |
| `HOST` | `0.0.0.0` | Bind interface |
| `TLS_CERT` / `TLS_KEY` | `certs/cert.pem`, `certs/key.pem` | Custom certificate paths |

---

## Key Features

- **Whole-Wi-Fi Device Discovery:** Background scanner (`server/lanScanner.js`, every 12s + manual **Rescan** button) merges active AirBeam peers (`ready`) with other devices detected on the same Wi-Fi (`on-wifi`) using the OS ARP/neighbor table (`ip neigh` / `arp -a`), lightweight non-blocking `/24` UDP warmup + TCP hints, reverse DNS, and pure-Node mDNS/Bonjour queries — automatically pausing active sweeps during file transfers and falling back gracefully if ping/mDNS is restricted.
- **Filter & Invite Popover:** Toggle between **All Wi-Fi** and **Ready to Transfer**. Click (or drop a file on) any muted `on-wifi` device to open a QR/link invite popover so you can launch AirBeam on that device and start beaming immediately.
- **Automatic LAN Peer Discovery:** Real-time WebSocket radar with auto-assigned names (`Cyan Fox`, `Solar Lynx`, etc.), editable nicknames, device icons (`phone`, `tablet`, `laptop`, `desktop`, `tv`, `router`, `device`), and accent glow colors.
- **Drag-and-Drop + Multi-File Queue:** Drop files onto the full window to queue them, or drop directly onto a specific device node to beam immediately.
- **Chunked Streaming & Live Stats:** Real-time MB/s speed (EMA-smoothed), percentage progress, ETA, animated curved transfer beam with traveling particles, and circular SVG progress ring around the peer avatar.
- **Accept / Decline Prompt:** Receivers inspect sender name, file list, and total size before accepting (with optional `Save As…` direct-to-disk streaming on supported browsers).
- **Text & Clipboard Snippet Sharing:** Send URLs, passwords, or notes directly to any peer with one-tap Copy and safe link detection.
- **PWA Essentials:** `manifest.json` (`standalone`, `#0B0F19` theme/background, maskable icons, app shortcuts, `share_target`), offline Service Worker (`sw.js`), dismissible `"Install App"` button (`beforeinstallprompt`), and iOS Safari *"Add to Home Screen"* guide.
- **Transfer History Drawer:** Local history of sent/received files and text snippets with copy buttons and status chips.

---

## Architecture

```text
airbeam/
├── server/
│   ├── index.js          # Express HTTP/HTTPS server, /api/info, /api/qr, /api/devices, /api/scan, /api/stream
│   ├── lanScanner.js     # Background LAN scanner (ARP/neighbor, UDP /24 warmup, TCP, mDNS, reverse DNS)
│   ├── signaling.js      # WebSocket (/ws) discovery, WebRTC SDP/ICE relay, text-share, rescan
│   ├── streamRelay.js    # Zero-disk token-authorized LAN HTTP chunked stream fallback
│   ├── network.js        # Physical LAN IPv4 ranking, fun identity generator, UA parsing
│   └── tls.js            # Certificate loader & auto openssl SAN generator
├── public/
│   ├── index.html        # Semantic PWA shell
│   ├── manifest.json     # Standalone manifest + icons + shortcuts + share_target
│   ├── sw.js             # Offline precache + share_target POST handler + streaming downloads
│   ├── css/              # tokens.css, base.css, components.css
│   ├── js/               # app.js, radar.js, transfer.js, signaling.js, ui.js, storage.js, icons.js, utils.js
│   ├── fonts/            # Self-hosted Plus Jakarta Sans woff2 (weights 400–800)
│   └── icons/            # Custom supersampled PNG + SVG icons
└── scripts/
    ├── gen-cert.sh       # Local TLS cert generator (mkcert or openssl SAN fallback)
    ├── gen-icons.py      # Re-render custom app icons
    └── test-backend.mjs  # Automated signaling + stream relay verification test
```

---

## Troubleshooting

- **Phone can't see laptop:** Make sure both devices are on the same Wi-Fi network (not Guest Wi-Fi / Client Isolation) and allow inbound TCP/UDP on port `3000` (and `3443` for HTTPS) in your OS firewall.
- **Multiple network adapters (VPN/Docker/WSL):** Open the **QR Code** modal and pick your Wi-Fi interface IP (`192.168.x.x`) from the **Network Interface** dropdown.
- **WebRTC blocked on strict hotspot:** AirBeam automatically detects ICE timeout/failure (~5.5s) and switches seamlessly to the zero-disk direct LAN HTTP chunked stream relay (`LAN Stream`).
- **Verify backend logic:** Run `node scripts/test-backend.mjs`.
