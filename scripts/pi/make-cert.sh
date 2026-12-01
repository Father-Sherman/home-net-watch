#!/bin/bash
# Makes the certificate for https://<pi>. Run with sudo. Safe to run again (renews the server certificate;
# the home certificate you installed on your phone/PC stays the same unless you pass --new-ca).
#
# How it works:
#  - A "Home Net Watch" certificate authority (CA) that is RESTRICTED (name constraints) to vouch only for
#    this Pi's address and name. Even if its key leaked, it could not impersonate any other website.
#    Its key stays root-only in /etc/homenetwatch.
#  - A server certificate for the Pi, signed by that CA, readable only by the homenetwatch account.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this with sudo."; exit 1; }
APP=/opt/homenetwatch
TLS=$APP/data/tls
CADIR=/etc/homenetwatch
IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}')
NAME=$(hostname | tr 'A-Z' 'a-z')
[ -n "$IP" ] || { echo "No network address found."; exit 1; }

install -d -m 700 -o root -g root "$CADIR"
install -d -m 700 -o homenetwatch -g homenetwatch "$TLS"
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

if [ "${1:-}" = "--new-ca" ] || [ ! -f "$CADIR/ca.key" ]; then
  openssl ecparam -name prime256v1 -genkey -noout -out "$CADIR/ca.key"
  chmod 400 "$CADIR/ca.key"
  cat > "$WORK/ca.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = Home Net Watch (only for $NAME at $IP)
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;IP:$IP/255.255.255.255, permitted;DNS:$NAME.local
CNF
  openssl req -x509 -new -key "$CADIR/ca.key" -days 3650 -sha256 -config "$WORK/ca.cnf" -extensions ext -out "$CADIR/ca.crt"
  echo "Made a new home certificate (install it on your phone and PC)."
fi

openssl ecparam -name prime256v1 -genkey -noout -out "$WORK/server.key"
cat > "$WORK/srv.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = IP:$IP, DNS:$NAME.local
authorityKeyIdentifier = keyid
CNF
openssl req -new -key "$WORK/server.key" -config "$WORK/srv.cnf" -out "$WORK/server.csr"
openssl x509 -req -in "$WORK/server.csr" -CA "$CADIR/ca.crt" -CAkey "$CADIR/ca.key" -CAcreateserial \
  -days 825 -sha256 -extfile "$WORK/srv.cnf" -extensions ext -out "$WORK/server.crt"
openssl verify -CAfile "$CADIR/ca.crt" "$WORK/server.crt" >/dev/null

install -m 600 -o homenetwatch -g homenetwatch "$WORK/server.key" "$TLS/server.key"
install -m 644 -o homenetwatch -g homenetwatch "$WORK/server.crt" "$TLS/server.crt"
install -m 644 -o homenetwatch -g homenetwatch "$CADIR/ca.crt" "$TLS/ca.crt"
openssl x509 -in "$CADIR/ca.crt" -outform DER -out "$WORK/ca.der"
install -m 644 -o homenetwatch -g homenetwatch "$WORK/ca.der" "$TLS/ca.der"
echo "Fingerprint of the home certificate:"
openssl x509 -in "$CADIR/ca.crt" -noout -fingerprint -sha256
echo "CERT-DONE for https://$IP (expires in about 2 years; run this again to renew)"
