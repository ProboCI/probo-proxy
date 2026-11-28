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
    args.slice(0, 7).should.eql(['certonly', '--webroot', '-w', env.ACME_WEBROOT, '-d', 'www.clientsite.com', '--cert-name']);
    args.should.containEql('--keep-until-expiring');
    args.should.containEql('--non-interactive');
    args[args.indexOf('-m') + 1].should.equal('ops@example.com');
    args.should.not.containEql('--test-cert');

    fs.readFileSync(path.join(dir, 'certs', 'www.clientsite.com.crt'), 'utf8').should.match(/BEGIN CERTIFICATE/);
    (fs.statSync(path.join(dir, 'certs', 'www.clientsite.com.key')).mode & 0o777).should.equal(0o600);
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
    fs.existsSync(path.join(dir, 'live', 'www.clientsite.com')).should.be.false();
    reloads().should.equal(2);
    (yield call('DELETE', '/certificates/www.clientsite.com')).status.should.equal(404);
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
});
