#!/bin/sh
# certbot renewal deploy hook for the Probo cert agent. Install it as
# /etc/letsencrypt/renewal-hooks/deploy/probo-cert-agent.sh (executable).
# certbot runs it after renewing a certificate, with RENEWED_LINEAGE set to
# /etc/letsencrypt/live/<name>. Only the agent's own lineages are copied:
# it names them probo-<host> and installs them in CERTS_DIR as <host>.crt.
# Every other certificate on this host is left to whatever manages it.
set -e

CERTS_DIR="${CERTS_DIR:-/etc/nginx/certs}"
# nginx's workers read the key during handshakes, so their group needs it
# (the agent's CERTS_GROUP; www-data on Debian and Ubuntu).
CERTS_GROUP="${CERTS_GROUP:-www-data}"
name="$(basename "$RENEWED_LINEAGE")"

case "$name" in
  probo-*) ;;
  *) exit 0 ;;
esac
host="${name#probo-}"
case "$host" in
  ''|*[!a-z0-9.-]*) exit 0 ;;
esac
[ -f "$CERTS_DIR/$host.crt" ] || exit 0

install -m 644 "$RENEWED_LINEAGE/fullchain.pem" "$CERTS_DIR/$host.crt.tmp"
install -m 640 -g "$CERTS_GROUP" "$RENEWED_LINEAGE/privkey.pem" "$CERTS_DIR/$host.key.tmp"
mv "$CERTS_DIR/$host.crt.tmp" "$CERTS_DIR/$host.crt"
mv "$CERTS_DIR/$host.key.tmp" "$CERTS_DIR/$host.key"
nginx -s reload
