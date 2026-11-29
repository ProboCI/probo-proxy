'use strict';

var childProcess = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');

var certAgent = require('../cert-agent');

describe('cert agent', function() {
  var dir;
  var server;
  var port;
  var env;

  before('make a certificate for the fake certbot to hand out', function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-agent-'));
    fs.mkdirSync(path.join(dir, 'pem'));
    childProcess.execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90', '-subj', '/CN=www.clientsite.com',
      '-keyout', path.join(dir, 'pem', 'key.pem'), '-out', path.join(dir, 'pem', 'cert.pem'),
    ], {stdio: 'ignore'});
    fs.chmodSync(path.join(__dirname, 'fixtures', 'fake-certbot'), 0o755);
  });

  after(function() {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  beforeEach(function(done) {
    ['live', 'certs', 'webroot'].forEach(function(sub) {
      fs.rmSync(path.join(dir, sub), {recursive: true, force: true});
      fs.mkdirSync(path.join(dir, sub));
    });
    fs.writeFileSync(path.join(dir, 'calls'), '');
    fs.writeFileSync(path.join(dir, 'reloads'), '');
    process.env.FAKE_CALLS = path.join(dir, 'calls');
    process.env.FAKE_LIVE_DIR = path.join(dir, 'live');
    process.env.FAKE_PEM_DIR = path.join(dir, 'pem');
    delete process.env.FAKE_CERTBOT_FAIL;
    env = {
      CERT_AGENT_TOKEN: 'agent-token',
      CERTBOT: path.join(__dirname, 'fixtures', 'fake-certbot'),
      ACME_WEBROOT: path.join(dir, 'webroot'),
      LETSENCRYPT_LIVE: path.join(dir, 'live'),
      CERTS_DIR: path.join(dir, 'certs'),
      ACME_EMAIL: 'ops@example.com',
      NGINX_RELOAD: 'sh -c "echo reload >> ' + path.join(dir, 'reloads') + '"',
      EXCLUDE_DOMAINS: 'probo.sh',
      // nginx's worker group; the test's own, so it can chown without root.
      CERTS_GROUP: String(process.getgid()),
    };
    server = certAgent.createServer(certAgent.settings(env), function() {});
    server.listen(0, '127.0.0.1', function() {
      port = server.address().port;
      done();
    });
  });

  afterEach(function(done) {
    server.close(done);
  });

  function call(method, urlPath, body, token) {
    var options = {
      method: method,
      headers: Object.assign({'content-type': 'application/json'}, token === null ? {} : {authorization: 'Bearer ' + (token || 'agent-token')}),
    };
    if (body) {
      options.body = JSON.stringify(body);
    }
    return fetch('http://127.0.0.1:' + port + urlPath, options).then(function(res) {
      return res.text().then(function(text) {
        return {status: res.status, body: text ? JSON.parse(text) : null};
      });
    });
  }

  function calls() {
    return fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  }

  function reloads() {
    return fs.readFileSync(path.join(dir, 'reloads'), 'utf8').trim().split('\n').filter(Boolean).length;
  }

  it('answers /health without a token, and nothing else', function* () {
    (yield call('GET', '/health', null, null)).should.eql({status: 200, body: {ok: true}});
    (yield call('POST', '/certificates', {host: 'www.clientsite.com'}, null)).status.should.equal(401);
    (yield call('POST', '/certificates', {host: 'www.clientsite.com'}, 'wrong-token')).status.should.equal(401);
    calls().should.have.length(0);
  });

  it('issues a certificate, installs it for nginx, and reloads it', function* () {
    var res = yield call('POST', '/certificates', {host: 'WWW.ClientSite.com'});
    res.status.should.equal(200);
    res.body.host.should.equal('www.clientsite.com');
    new Date(res.body.expiresAt).getTime().should.be.above(Date.now() + 80 * 24 * 3600 * 1000);

    var args = calls()[0];
    args.slice(0, 8).should.eql(['certonly', '--webroot', '-w', env.ACME_WEBROOT, '-d', 'www.clientsite.com', '--cert-name', 'probo-www.clientsite.com']);
    args.should.containEql('--keep-until-expiring');
    args.should.containEql('--non-interactive');
    args[args.indexOf('-m') + 1].should.equal('ops@example.com');
    args.should.not.containEql('--test-cert');

    fs.readFileSync(path.join(dir, 'certs', 'www.clientsite.com.crt'), 'utf8').should.match(/BEGIN CERTIFICATE/);
    // nginx's workers read the key during handshakes (the certificate path has a variable).
    var key = fs.statSync(path.join(dir, 'certs', 'www.clientsite.com.key'));
    (key.mode & 0o777).should.equal(0o640);
    key.gid.should.equal(process.getgid());
    reloads().should.equal(1);

    (yield call('GET', '/certificates/www.clientsite.com')).body.expiresAt.should.equal(res.body.expiresAt);
  });

  it('refuses hosts it shouldn\'t issue for', function* () {
    var bad = ['not a host', '*.clientsite.com', 'client-site.probo.sh', '10.0.0.5', 'localhost', ''];
    for (var i = 0; i < bad.length; i++) {
      (yield call('POST', '/certificates', {host: bad[i]})).status.should.equal(400);
    }
    calls().should.have.length(0);
  });

  it('says why when certbot fails, and leaves nginx alone', function* () {
    process.env.FAKE_CERTBOT_FAIL = '1';
    var res = yield call('POST', '/certificates', {host: 'www.clientsite.com'});
    res.status.should.equal(502);
    res.body.error.should.match(/Some challenges have failed\./);
    reloads().should.equal(0);
    (yield call('GET', '/certificates/www.clientsite.com')).status.should.equal(404);
  });

  it('removes a certificate, and 404s one it never had', function* () {
    yield call('POST', '/certificates', {host: 'www.clientsite.com'});
    (yield call('DELETE', '/certificates/www.clientsite.com')).status.should.equal(204);
    fs.existsSync(path.join(dir, 'certs', 'www.clientsite.com.crt')).should.be.false();
    fs.existsSync(path.join(dir, 'live', 'probo-www.clientsite.com')).should.be.false();
    reloads().should.equal(2);
    (yield call('DELETE', '/certificates/www.clientsite.com')).status.should.equal(404);
  });

  it('looks up nginx\'s group by name or id', function() {
    var groupFile = path.join(dir, 'group');
    fs.writeFileSync(groupFile, 'root:x:0:\nwww-data:x:33:\nnginx:x:101:\n');
    certAgent.groupId('www-data', groupFile).should.equal(33);
    certAgent.groupId('nginx', groupFile).should.equal(101);
    certAgent.groupId('33', groupFile).should.equal(33);
    (function() { certAgent.groupId('httpd', groupFile); }).should.throw(/no group httpd.*CERTS_GROUP/);
  });

  it('says so, and leaves nginx alone, when nginx\'s group doesn\'t exist', function* () {
    server.close();
    env.CERTS_GROUP = 'no-such-group-for-probo';
    server = certAgent.createServer(certAgent.settings(env), function() {});
    yield new Promise(function(resolve) {
      server.listen(0, '127.0.0.1', function() {
        port = server.address().port;
        resolve();
      });
    });
    var res = yield call('POST', '/certificates', {host: 'www.clientsite.com'});
    res.status.should.equal(502);
    res.body.error.should.match(/no group no-such-group-for-probo/);
    reloads().should.equal(0);
    fs.existsSync(path.join(dir, 'certs', 'www.clientsite.com.key')).should.be.false();
  });

  it('leaves the host\'s other certbot lineages alone', function* () {
    // Another site on the nginx host, managed by certbot under its first domain.
    var other = path.join(dir, 'live', 'clientsite.com');
    fs.mkdirSync(other, {recursive: true});
    fs.writeFileSync(path.join(other, 'fullchain.pem'), 'the other site\'s certificate');

    (yield call('POST', '/certificates', {host: 'clientsite.com'})).status.should.equal(200);
    (yield call('DELETE', '/certificates/clientsite.com')).status.should.equal(204);

    calls().map(function(args) { return args[args.indexOf('--cert-name') + 1]; })
      .should.eql(['probo-clientsite.com', 'probo-clientsite.com']);
    fs.readFileSync(path.join(other, 'fullchain.pem'), 'utf8').should.equal('the other site\'s certificate');
  });

  it('renews only its own lineages from the deploy hook', function() {
    var hook = path.join(__dirname, '..', 'cert-agent', 'deploy-hook.sh');
    var bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, {recursive: true});
    // nginx -s reload, recorded.
    fs.writeFileSync(path.join(bin, 'nginx'), '#!/bin/sh\necho reload >> "' + path.join(dir, 'reloads') + '"\n', {mode: 0o755});
    function lineage(name, body) {
      var live = path.join(dir, 'live', name);
      fs.mkdirSync(live, {recursive: true});
      fs.writeFileSync(path.join(live, 'fullchain.pem'), body);
      fs.writeFileSync(path.join(live, 'privkey.pem'), 'key of ' + body);
      return live;
    }
    function runHook(live) {
      childProcess.execFileSync('/bin/sh', [hook], {env: {
        PATH: bin + ':/usr/bin:/bin',
        RENEWED_LINEAGE: live,
        CERTS_DIR: path.join(dir, 'certs'),
        CERTS_GROUP: String(process.getgid()),
      }});
    }
    fs.writeFileSync(path.join(dir, 'certs', 'www.clientsite.com.crt'), 'old');
    fs.writeFileSync(path.join(dir, 'certs', 'www.clientsite.com.key'), 'old key');

    runHook(lineage('probo-www.clientsite.com', 'renewed'));
    fs.readFileSync(path.join(dir, 'certs', 'www.clientsite.com.crt'), 'utf8').should.equal('renewed');
    (fs.statSync(path.join(dir, 'certs', 'www.clientsite.com.key')).mode & 0o777).should.equal(0o640);
    fs.statSync(path.join(dir, 'certs', 'www.clientsite.com.key')).gid.should.equal(process.getgid());
    reloads().should.equal(1);

    // Another site's lineage of the same name, without the prefix: not ours.
    runHook(lineage('www.clientsite.com', 'someone else\'s'));
    fs.readFileSync(path.join(dir, 'certs', 'www.clientsite.com.crt'), 'utf8').should.equal('renewed');
    // One of ours that was removed: nothing to replace.
    runHook(lineage('probo-gone.clientsite.com', 'stale'));
    fs.existsSync(path.join(dir, 'certs', 'gone.clientsite.com.crt')).should.be.false();
    reloads().should.equal(1);
  });

  it('runs certbot one at a time', function* () {
    var results = yield Promise.all([
      call('POST', '/certificates', {host: 'a.clientsite.com'}),
      call('POST', '/certificates', {host: 'b.clientsite.com'}),
    ]);
    results.map(function(r) { return r.status; }).should.eql([200, 200]);
    calls().map(function(args) { return args[5]; }).sort().should.eql(['a.clientsite.com', 'b.clientsite.com']);
  });

  it('uses the staging CA when asked', function* () {
    server.close();
    server = certAgent.createServer(certAgent.settings(Object.assign({}, env, {ACME_STAGING: 'true'})), function() {});
    yield new Promise(function(resolve) { server.listen(port, '127.0.0.1', resolve); });
    yield call('POST', '/certificates', {host: 'www.clientsite.com'});
    calls()[0].should.containEql('--test-cert');
  });

  it('replaces a staging certificate once staging is off, and keeps a real one', function* () {
    // What certbot left from a test with ACME_STAGING on: issued by "(STAGING) ...".
    var live = path.join(dir, 'live', 'probo-www.clientsite.com');
    fs.mkdirSync(live, {recursive: true});
    childProcess.execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90', '-subj', '/CN=(STAGING) Pseudo Plum E5',
      '-keyout', path.join(live, 'privkey.pem'), '-out', path.join(live, 'fullchain.pem'),
    ], {stdio: 'ignore'});

    (yield call('POST', '/certificates', {host: 'www.clientsite.com'})).status.should.equal(200);
    calls()[0].should.containEql('--force-renewal');
    calls()[0].should.not.containEql('--keep-until-expiring');
    calls()[0].should.not.containEql('--test-cert');

    // The fake certbot left a certificate from another issuer: kept next time.
    (yield call('POST', '/certificates', {host: 'www.clientsite.com'})).status.should.equal(200);
    calls()[1].should.containEql('--keep-until-expiring');
    calls()[1].should.not.containEql('--force-renewal');
  });
});
