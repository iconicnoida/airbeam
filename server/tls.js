import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getLocalIPv4Interfaces } from './network.js';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const DEFAULT_CERT_DIR = path.join(ROOT_DIR, 'certs');
const DEFAULT_CERT_PATH = process.env.TLS_CERT || path.join(DEFAULT_CERT_DIR, 'cert.pem');
const DEFAULT_KEY_PATH = process.env.TLS_KEY || path.join(DEFAULT_CERT_DIR, 'key.pem');

export function hasTlsCerts() {
  return fs.existsSync(DEFAULT_CERT_PATH) && fs.existsSync(DEFAULT_KEY_PATH);
}

export function getTlsCertPaths() {
  return { certPath: DEFAULT_CERT_PATH, keyPath: DEFAULT_KEY_PATH, certDir: DEFAULT_CERT_DIR };
}

/**
 * Loads existing cert/key or auto-generates a local self-signed SAN cert via openssl
 * covering localhost, 127.0.0.1, and all detected LAN IPv4 addresses.
 */
export function loadOrCreateTlsOptions({ autoGenerate = false } = {}) {
  if (hasTlsCerts()) {
    return {
      cert: fs.readFileSync(DEFAULT_CERT_PATH),
      key: fs.readFileSync(DEFAULT_KEY_PATH),
      source: 'existing',
      certPath: DEFAULT_CERT_PATH,
      keyPath: DEFAULT_KEY_PATH,
    };
  }

  if (!autoGenerate) return null;

  fs.mkdirSync(DEFAULT_CERT_DIR, { recursive: true });
  const ips = getLocalIPv4Interfaces().map((i) => i.address);
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1'];
  for (const ip of ips) {
    sanEntries.push(`IP:${ip}`);
  }

  const extPath = path.join(DEFAULT_CERT_DIR, 'openssl-san.cnf');
  const opensslConfig = `[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = AirBeam Local LAN

[v3_req]
subjectAltName = ${sanEntries.join(',')}
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
`;
  fs.writeFileSync(extPath, opensslConfig, 'utf8');

  try {
    execFileSync('openssl', [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '365',
      '-keyout',
      DEFAULT_KEY_PATH,
      '-out',
      DEFAULT_CERT_PATH,
      '-config',
      extPath,
    ], { stdio: 'pipe' });

    return {
      cert: fs.readFileSync(DEFAULT_CERT_PATH),
      key: fs.readFileSync(DEFAULT_KEY_PATH),
      source: 'self-signed-auto',
      certPath: DEFAULT_CERT_PATH,
      keyPath: DEFAULT_KEY_PATH,
    };
  } catch (err) {
    console.warn('[AirBeam TLS] Could not auto-generate certificate via openssl:', err.message);
    return null;
  } finally {
    try { fs.unlinkSync(extPath); } catch {}
  }
}
