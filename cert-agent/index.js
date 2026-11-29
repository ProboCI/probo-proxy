#!/usr/bin/env node
'use strict';

/**
 * Probo cert agent: Let's Encrypt certificates for hosted sites' custom
 * domains, on the nginx host where HTTPS ends.
 *
 * The coordinator calls it when a custom domain is verified and when one goes
 * away. It runs certbot's HTTP-01 challenge (nginx serves
 * /.well-known/acme-challenge/ from the webroot for every host), installs the
 * certificate as <certsDir>/<host>.crt and .key, where one generic nginx
 * server block finds it by name ($ssl_server_name), and reloads nginx.
 * Renewals are certbot's own timer plus deploy-hook.sh.
 *
 *   POST   /certificates {host}   issue (or keep a valid one), 200 {host, expiresAt}
 *   GET    /certificates/:host    200 {host, expiresAt}, or 404
 *   DELETE /certificates/:host    204, or 404
 *   GET    /health                200 {ok: true}
 *
 * Every route but /health needs `Authorization: Bearer <CERT_AGENT_TOKEN>`.
 * No dependencies beyond Node 18+, so it can be copied to the nginx host alone.
 * Settings come from the environment; see settings() and README.md.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const {execFile} = require('child_process');

function truthy(value) {
  return ['true', 't', 'yes', 'y', '1'].indexOf(String(value || '').toLowerCase()) >= 0;
}

function words(value) {
  return String(value || '').split(/\s+/).filter(Boolean);
}

function settings(env) {
  env = env || process.env;
  return {
    port: Number(env.CERT_AGENT_PORT) || 3061,
    // The coordinator calls it from another machine: set the LAN address and
    // firewall the port to the coordinator.
    host: env.CERT_AGENT_HOST || '127.0.0.1',
    token: env.CERT_AGENT_TOKEN || '',
    certbot: env.CERTBOT || 'certbot',
    // Extra certbot arguments, e.g. "--config-dir /srv/le" (space-separated).
    certbotArgs: words(env.CERTBOT_ARGS),
    webroot: env.ACME_WEBROOT || '/var/www/acme',
    liveDir: env.LETSENCRYPT_LIVE || '/etc/letsencrypt/live',
    certsDir: env.CERTS_DIR || '/etc/nginx/certs',
    // The group nginx's worker processes run as (the `user` line in
    // nginx.conf): www-data on Debian and Ubuntu, nginx with nginx.org's
    // packages. A name or a numeric id. See installCertificate().
    certsGroup: env.CERTS_GROUP || 'www-data',
    email: env.ACME_EMAIL || '',
    // Let's Encrypt's staging CA: untrusted certificates, generous rate limits.
    staging: truthy(env.ACME_STAGING),
    // A shell command line (it's the operator's, never a request's).
    reload: env.NGINX_RELOAD || 'nginx -s reload',
    // Domains whose hosts never get a certificate of their own: the hosting
    // domain has a wildcard, and the agent shouldn't be talked into others.
    excludeDomains: words(String(env.EXCLUDE_DOMAINS || '').replace(/,/g, ' ')).map(d => d.toLowerCase()),
    timeoutMs: Number(env.CERTBOT_TIMEOUT_MS) || 3 * 60 * 1000,
  };
}

const HOST_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * @param {string} raw - a hostname
 * @param {object} config - settings()
 * @return {string|null} the normalized host, or null when it can't have a certificate here
 */
function validHost(raw, config) {
  const host = String(raw || '').trim().toLowerCase().replace(/\.$/, '');
  if (!HOST_PATTERN.test(host)) {
    return null;
  }
  if (config.excludeDomains.some(domain => host === domain || host.endsWith('.' + domain))) {
    return null;
  }
  return host;
}

function run(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {timeout: timeoutMs, maxBuffer: 1024 * 1024}, (err, stdout, stderr) => {
      if (err) {
        const lines = String(stderr || stdout || err.message).trim().split('\n');
        const failure = new Error(lines[lines.length - 1] || err.message);
        failure.output = String(stderr || '') + String(stdout || '');
        return reject(failure);
      }
      resolve(stdout);
    });
  });
}

// certbot lineages the agent owns are named probo-<host>. The nginx host's
// certbot often manages other sites' certificates too, usually named after
// their first domain. Under the bare host name, a request would replace such
// a lineage (dropping its other names, such as www) and a delete would remove
// it. deploy-hook.sh relies on the prefix as well.
const LINEAGE_PREFIX = 'probo-';

function certName(host) {
  return LINEAGE_PREFIX + host;
}

function certPaths(config, host) {
  return {
    crt: path.join(config.certsDir, `${host}.crt`),
    key: path.join(config.certsDir, `${host}.key`),
    live: path.join(config.liveDir, certName(host)),
  };
}

function expiresAt(crtPath) {
  const pem = fs.readFileSync(crtPath);
  return new Date(new crypto.X509Certificate(pem).validTo).toISOString();
}

/**
 * Whether a lineage holds a certificate from Let's Encrypt's staging CA,
 * whose intermediates are named "(STAGING) ..." (earlier, "Fake LE ...").
 *
 * @param {string} pemPath - the lineage's fullchain.pem
 * @return {boolean} false when there's no certificate there
 */
function isTestCertificate(pemPath) {
  try {
    return /\(STAGING\)|Fake LE/i.test(new crypto.X509Certificate(fs.readFileSync(pemPath)).issuer);
  }
  catch (err) {
    return false;
  }
}

/**
 * A group's id, from a number or a name in /etc/group.
 *
 * @param {string} group - CERTS_GROUP
 * @param {string} [groupFile] - tests pass their own
 * @return {number} the gid
 */
function groupId(group, groupFile) {
  if (/^\d+$/.test(String(group))) {
    return Number(group);
  }
  const line = fs.readFileSync(groupFile || '/etc/group', 'utf8').split('\n')
    .find(entry => entry.split(':')[0] === group);
  if (!line) {
    throw new Error(`There's no group ${group} for nginx to read keys as. Set CERTS_GROUP to the group of nginx.conf's user.`);
  }
  return Number(line.split(':')[2]);
}

// Written beside the target and renamed over it, so nginx never reads half a file.
function installFile(from, to, mode, gid) {
  const tmp = `${to}.tmp-${process.pid}`;
  fs.copyFileSync(from, tmp);
  if (typeof gid === 'number') {
    fs.chownSync(tmp, -1, gid);
  }
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, to);
}

/**
 * Installs a lineage's certificate and key where the nginx config finds them.
 * Its server block names them with a variable ($ssl_server_name), so nginx
 * reads them during each handshake, in its worker processes rather than the
 * root master. The key is therefore readable by the workers' group (0640);
 * a root-only key fails every handshake with "Permission denied" in nginx's
 * error log.
 *
 * @param {object} config - settings()
 * @param {object} paths - certPaths()
 */
function installCertificate(config, paths) {
  const gid = groupId(config.certsGroup);
  fs.mkdirSync(config.certsDir, {recursive: true});
  installFile(path.join(paths.live, 'fullchain.pem'), paths.crt, 0o644);
  installFile(path.join(paths.live, 'privkey.pem'), paths.key, 0o640, gid);
}

function createAgent(config) {
  // certbot runs one at a time; its own lock would make a second one fail.
  let queue = Promise.resolve();
  function serially(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => null);
    return next;
  }

  // Promise chains rather than async functions: this repo's ESLint 2 can't
  // parse those.
  function reloadNginx() {
    return run('/bin/sh', ['-c', config.reload], 30000);
  }

  function issue(host) {
    return serially(() => {
      const paths = certPaths(config, host);
      // A still-valid certificate is kept (a retry costs no rate limit),
      // except a staging one once staging is off: certbot would keep that
      // too, and the domain would go on serving an untrusted certificate.
      const replaceTestCert = !config.staging && isTestCertificate(path.join(paths.live, 'fullchain.pem'));
      const args = ['certonly', '--webroot', '-w', config.webroot, '-d', host, '--cert-name', certName(host),
        '--non-interactive', '--agree-tos', replaceTestCert ? '--force-renewal' : '--keep-until-expiring'];
      args.push(...(config.email ? ['-m', config.email] : ['--register-unsafely-without-email']));
      if (config.staging) {
        args.push('--test-cert');
      }
      args.push(...config.certbotArgs);
      return run(config.certbot, args, config.timeoutMs)
        .then(() => {
          installCertificate(config, paths);
          return reloadNginx();
        })
        .then(() => ({host, expiresAt: expiresAt(paths.crt)}));
    });
  }

  function status(host) {
    const paths = certPaths(config, host);
    return fs.existsSync(paths.crt) ? {host, expiresAt: expiresAt(paths.crt)} : null;
  }

  function remove(host) {
    return serially(() => {
      const paths = certPaths(config, host);
      const installed = fs.existsSync(paths.crt) || fs.existsSync(paths.key);
      return run(config.certbot, ['delete', '--cert-name', certName(host), '--non-interactive', ...config.certbotArgs], config.timeoutMs)
        // certbot has no certificate by that name: fine if we had files.
        .then(() => true, () => installed)
        .then(known => {
          fs.rmSync(paths.crt, {force: true});
          fs.rmSync(paths.key, {force: true});
          return (installed ? reloadNginx() : Promise.resolve()).then(() => known);
        });
    });
  }

  return {issue, status, remove};
}

function send(res, status, body) {
  res.writeHead(status, body ? {'Content-Type': 'application/json'} : {});
  res.end(body ? JSON.stringify(body) : '');
}

function authorized(req, config) {
  const expected = Buffer.from(`Bearer ${config.token}`);
  const given = Buffer.from(String(req.headers.authorization || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10000) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      }
      catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function createServer(config, log) {
  log = log || ((level, message, extra) => console.log(JSON.stringify(Object.assign({level, message, time: new Date().toISOString()}, extra || {}))));
  const agent = createAgent(config);

  function failed(req, res, url, err) {
    log('error', 'Request failed', {method: req.method, path: url.pathname, error: err.message});
    send(res, 500, {error: 'The cert agent failed; its log says why.'});
  }

  function issue(req, res) {
    return readJson(req).catch(() => null).then(body => {
      const host = body && validHost(body.host, config);
      if (!host) {
        return send(res, 400, {error: 'host must be a domain name this agent issues certificates for.'});
      }
      return agent.issue(host).then(
        result => {
          log('info', 'Certificate issued', result);
          send(res, 200, result);
        },
        err => {
          log('error', 'Certificate not issued', {host, error: err.message, output: err.output});
          send(res, 502, {error: `No certificate was issued and installed for ${host}: ${err.message}`});
        }
      );
    });
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://agent');
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, {ok: true});
    }
    if (!authorized(req, config)) {
      return send(res, 401, {error: 'A valid bearer token is required.'});
    }
    if (req.method === 'POST' && url.pathname === '/certificates') {
      return issue(req, res).catch(err => failed(req, res, url, err));
    }

    const match = /^\/certificates\/([^/]+)$/.exec(url.pathname);
    let host = null;
    try {
      host = match && validHost(decodeURIComponent(match[1]), config);
    }
    catch (e) {
      host = null;
    }
    if (match && !host) {
      return send(res, 400, {error: 'Not a domain name this agent issues certificates for.'});
    }
    if (req.method === 'GET' && host) {
      try {
        const found = agent.status(host);
        return found ? send(res, 200, found) : send(res, 404, {error: `No certificate for ${host}.`});
      }
      catch (err) {
        return failed(req, res, url, err);
      }
    }
    if (req.method === 'DELETE' && host) {
      return agent.remove(host)
        .then(known => {
          log('info', 'Certificate removed', {host, known});
          return known ? send(res, 204) : send(res, 404, {error: `No certificate for ${host}.`});
        })
        .catch(err => failed(req, res, url, err));
    }
    return send(res, 404, {error: 'Not found.'});
  });
}

module.exports = {createServer, settings, validHost, groupId};

if (require.main === module) {
  const config = settings();
  try {
    groupId(config.certsGroup);
  }
  catch (err) {
    // Issuing would fail at the install; say so now rather than at the first domain.
    console.log(JSON.stringify({level: 'error', message: err.message}));
  }
  if (config.token) {
    createServer(config).listen(config.port, config.host, () => {
      console.log(JSON.stringify({level: 'info', message: `Cert agent listening on ${config.host}:${config.port}`, staging: config.staging}));
    });
  }
  else {
    console.error('CERT_AGENT_TOKEN must be set: the coordinator sends it as a bearer token.');
    process.exitCode = 1;
  }
}
