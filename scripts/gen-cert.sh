#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERT_DIR="${ROOT_DIR}/certs"
mkdir -p "${CERT_DIR}"

# Collect all non-loopback local IPv4 addresses for Subject Alternative Names (SANs)
IPS=$(node --input-type=module -e "
  import { getLocalIPv4Interfaces } from '${ROOT_DIR}/server/network.js';
  console.log(getLocalIPv4Interfaces().map(i => i.address).join(' '));
")

HOSTNAME_SHORT="$(hostname -s 2>/dev/null || echo airbeam)"
HOSTNAME_LOCAL="${HOSTNAME_SHORT}.local"

if command -v mkcert >/dev/null 2>&1; then
  echo "Found mkcert — generating locally trusted LAN certificate..."
  HOSTS=("localhost" "127.0.0.1" "::1" "${HOSTNAME_LOCAL}")
  for ip in ${IPS}; do
    HOSTS+=("${ip}")
  done
  echo "SAN hosts: ${HOSTS[*]}"
  mkcert -key-file "${CERT_DIR}/key.pem" -cert-file "${CERT_DIR}/cert.pem" "${HOSTS[@]}"
  echo ""
  echo "Done! Certificates saved to ${CERT_DIR}/cert.pem and ${CERT_DIR}/key.pem"
  echo "Tip: Run 'mkcert -CAROOT' to locate rootCA.pem if you want phones on your LAN to trust it without warnings."
  exit 0
fi

echo "mkcert not found — falling back to OpenSSL self-signed certificate (valid 365 days)."
echo "Tip: Install mkcert for warning-free HTTPS on desktop & mobile (https://github.com/FiloSottile/mkcert)."

SAN="DNS:localhost,DNS:${HOSTNAME_LOCAL},IP:127.0.0.1,IP:::1"
for ip in ${IPS}; do
  SAN="${SAN},IP:${ip}"
done

TMP_CFG="$(mktemp)"
trap 'rm -f "${TMP_CFG}"' EXIT

cat > "${TMP_CFG}" <<EOF
[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = AirBeam Local LAN

[v3_req]
subjectAltName = ${SAN}
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
EOF

openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout "${CERT_DIR}/key.pem" \
  -out "${CERT_DIR}/cert.pem" \
  -config "${TMP_CFG}"

echo ""
echo "Done! Self-signed certificate created with SAN: ${SAN}"
echo "Start HTTPS server with: npm run start:https"
