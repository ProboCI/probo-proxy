# Probo cert agent

Runs on the nginx host in front of probo-proxy, where HTTPS for hosted sites
ends. Environments' own hosts (`client-site.probo.sh`) share one wildcard
certificate. Each verified custom domain gets its own Let's Encrypt
certificate from this agent:

1. The coordinator verifies a custom domain's DNS and calls `POST /certificates {host}`.
2. The agent runs certbot's HTTP-01 challenge. nginx serves
   `/.well-known/acme-challenge/` from the webroot for every host.
3. It installs `/etc/nginx/certs/<host>.crt` and `.key` and reloads nginx.
   One server block serves every custom domain with the certificate named
   after `$ssl_server_name`.
4. The coordinator marks the domain's TLS active, or error. Verifying the
   domain again retries.

When the domain or its environment is removed, the coordinator calls
`DELETE /certificates/<host>`. certbot's own timer renews certificates, and
`deploy-hook.sh` copies the renewed files into place.

It's one file with no dependencies (Node 18+), so copy this directory to the
nginx host on its own.

The nginx host's certbot can keep managing other sites' certificates. The
agent names its certbot lineages `probo-<host>` and only ever requests,
deletes or (in the deploy hook) copies those, so a lineage named after a
domain, such as certbot's default `example.com`, is never touched. A domain
that already has its own `server_name` block on this nginx is served by that
block, challenges included, so test with a name this nginx doesn't serve yet.

## Install

On the nginx host, as root:

```sh
apt-get install -y certbot nodejs        # if not already there
mkdir -p /opt/probo-cert-agent /var/www/acme /etc/nginx/certs /etc/probo
cp index.js /opt/probo-cert-agent/
install -m 755 deploy-hook.sh /etc/letsencrypt/renewal-hooks/deploy/probo-cert-agent.sh
cp nginx/probo-hosting.conf /etc/nginx/conf.d/
cp nginx/probo-hosting-proxy.conf /etc/nginx/snippets/
cp probo-cert-agent.service /etc/systemd/system/
```

`/etc/probo/cert-agent.env`:

```sh
CERT_AGENT_TOKEN=<a long random string; the coordinator's hosting.certAgentToken>
CERT_AGENT_HOST=<this host's LAN address, which the coordinator reaches>
CERT_AGENT_PORT=3061
ACME_EMAIL=<who Let's Encrypt writes to about expiry>
EXCLUDE_DOMAINS=probo.sh
# ACME_STAGING=true      # Let's Encrypt's staging CA while testing: untrusted certificates, no rate limits
```

Then `systemctl daemon-reload && systemctl enable --now probo-cert-agent`, and
firewall the port so only the coordinator reaches it.

Point the coordinator at it:

```yaml
hosting:
  certAgentUrl: 'http://<nginx host>:3061'
  certAgentToken: '<the same token>'
```

## The wildcard certificate

`*.probo.sh` needs a DNS-01 challenge, done once by hand with the certbot DNS
plugin for wherever probo.sh's DNS lives. For example, with Cloudflare:

```sh
apt-get install -y python3-certbot-dns-cloudflare
certbot certonly --dns-cloudflare --dns-cloudflare-credentials /root/.secrets/cloudflare.ini \
  -d 'probo.sh' -d '*.probo.sh'
```

It lands in `/etc/letsencrypt/live/probo.sh/`, where `probo-hosting.conf`
expects it, and certbot renews it like any other.

## Settings

| Variable | Default | |
|---|---|---|
| `CERT_AGENT_TOKEN` | required | Bearer token the coordinator sends |
| `CERT_AGENT_HOST` / `CERT_AGENT_PORT` | `127.0.0.1` / `3061` | Where it listens |
| `ACME_EMAIL` | none | Let's Encrypt account email |
| `ACME_STAGING` | off | Use Let's Encrypt's staging CA. Once it's off, a domain still holding a staging certificate gets a real one the next time it's requested (`--force-renewal`); certbot would otherwise keep the valid test certificate |
| `ACME_WEBROOT` | `/var/www/acme` | Where nginx serves challenges from |
| `CERTS_DIR` | `/etc/nginx/certs` | Where nginx reads `<host>.crt` and `.key` |
| `CERTS_GROUP` | `www-data` | The group of nginx.conf's `user` (`nginx` with nginx.org's packages). Keys are installed `0640` to it: the server block names certificates with a variable, so nginx's workers read them during handshakes. `deploy-hook.sh` reads the same variable, so set it in certbot's environment too if it isn't `www-data` |
| `LETSENCRYPT_LIVE` | `/etc/letsencrypt/live` | certbot's live directory |
| `CERTBOT` / `CERTBOT_ARGS` | `certbot` / none | The certbot command, plus extra arguments |
| `NGINX_RELOAD` | `nginx -s reload` | How to reload nginx |
| `EXCLUDE_DOMAINS` | none | Domains it never issues for (the wildcard's), comma or space separated |

## API

All but `/health` need `Authorization: Bearer <CERT_AGENT_TOKEN>`.

- `POST /certificates {host}`: issues a certificate, or keeps one still valid. Answers `200 {host, expiresAt}`, or `502 {error}` when certbot fails.
- `GET /certificates/:host`: answers `200 {host, expiresAt}`, or `404`.
- `DELETE /certificates/:host`: answers `204`, or `404`.
- `GET /health`: answers `200 {ok: true}`.
