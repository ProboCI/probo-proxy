#!/bin/sh
# certbot renewal deploy hook for the Probo cert agent. Install it as
# /etc/letsencrypt/renewal-hooks/deploy/probo-cert-agent.sh (executable).
# certbot runs it after renewing a certificate, with RENEWED_LINEAGE set to
# /etc/letsencrypt/live/<name>. Only certificates the agent installed are
# copied: the agent names them after their host in CERTS_DIR.
set -e

CERTS_DIR="${CERTS_DIR:-/etc/nginx/certs}"
name="$(basename "$RENEWED_LINEAGE")"

case "$name" in
  ''|*[!a-z0-9.-]*) exit 0 ;;
esac
[ -f "$CERTS_DIR/$name.crt" ] || exit 0

install -m 644 "$RENEWED_LINEAGE/fullchain.pem" "$CERTS_DIR/$name.crt.tmp"
install -m 600 "$RENEWED_LINEAGE/privkey.pem" "$CERTS_DIR/$name.key.tmp"
mv "$CERTS_DIR/$name.crt.tmp" "$CERTS_DIR/$name.crt"
mv "$CERTS_DIR/$name.key.tmp" "$CERTS_DIR/$name.key"
nginx -s reload
