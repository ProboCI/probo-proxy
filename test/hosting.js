'use strict';

var http = require('http');
var nock = require('nock');

var config = require('../lib/config');

// __setup points containerLookupHost here
var COORDINATOR = 'http://localhost:3020';

function req(host, url) {
  return {headers: {host: host}, url: url || '/'};
}

describe('hosting', function() {
  var utils;

  before('load config', function(done) {
    config.load(function(err) {
      // require after config is loaded, like the other lib modules
      utils = require('../lib/utils');
      done(err);
    });
  });

  describe('hostedHost', function() {
    var conf = {hostingDomain: 'probo.sh', buildDomains: ['probo.build']};

    it('is off without hostingDomain', function() {
      (utils.hostedHost(req('client-site.probo.sh'), {}) === null).should.be.true();
    });

    it('takes a host under the hosting domain, normalized', function() {
      utils.hostedHost(req('client-site.probo.sh'), conf).should.equal('client-site.probo.sh');
      utils.hostedHost(req('Client-Site.Probo.SH:443'), conf).should.equal('client-site.probo.sh');
      utils.hostedHost(req('client-site.probo.sh.'), conf).should.equal('client-site.probo.sh');
    });

    it('takes a custom domain once the build domains are known', function() {
      utils.hostedHost(req('www.clientsite.com'), conf).should.equal('www.clientsite.com');
      (utils.hostedHost(req('www.clientsite.com'), {hostingDomain: 'probo.sh'}) === null).should.be.true();
    });

    it('leaves builds alone', function() {
      (utils.hostedHost(req('abc123.probo.build'), conf) === null).should.be.true();
      (utils.hostedHost(req('client-site.probo.sh', '/?proboDest=abc123'), conf) === null).should.be.true();
      (utils.hostedHost(req('probo.sh'), conf) === null).should.be.true();
      (utils.hostedHost(req('localhost:3050'), conf) === null).should.be.true();
      (utils.hostedHost(req('10.0.0.5:3050'), conf) === null).should.be.true();
      (utils.hostedHost(req('[::1]:3050'), conf) === null).should.be.true();
    });

    it('reads build domains from a comma-separated string, and they win over the hosting domain', function() {
      var fromEnv = {hostingDomain: 'probo.sh', buildDomains: ' probo.build, .Preview.probo.sh '};
      (utils.hostedHost(req('abc.preview.probo.sh'), fromEnv) === null).should.be.true();
      (utils.hostedHost(req('abc.probo.build'), fromEnv) === null).should.be.true();
      utils.hostedHost(req('client-site.probo.sh'), fromEnv).should.equal('client-site.probo.sh');
    });

    it('makes a hosted destination', function() {
      utils.getAndParseDest(req('client-site.probo.sh'), conf).should.eql({
        dest: 'client-site.probo.sh', host: 'client-site.probo.sh', hosted: true,
      });
      utils.getAndParseDest(req('abc123.probo.build'), conf).should.eql({dest: 'abc123', build: 'abc123'});
    });
  });

  describe('routing', function() {
    var server;
    var port;
    var maintenance;
    var rateLimit;

    before('start a proxy with hosting on', function(done) {
      config.load(function(err, conf) {
        if (err) {
          return done(err);
        }
        maintenance = require('../lib/maintenance');
        rateLimit = require('../lib/rate-limit');
        server = require('../lib/proxy').setupServer(Object.assign({}, conf, {
          hostingDomain: 'probo.sh',
          buildDomains: ['probo.build'],
        }));
        server.listen(0, function() {
          port = server.address().port;
          done();
        });
      });
    });

    afterEach(function() {
      nock.cleanAll();
      maintenance.configure({enabled: false});
      rateLimit.configure({enabled: false});
    });

    after(function() {
      server.close();
    });

    function get(host, opts) {
      opts = opts || {};
      return new Promise(function(resolve, reject) {
        var headers = Object.assign({host: host}, opts.headers || {});
        var r = http.get({port: port, path: opts.path || '/', headers: headers}, function(res) {
          var body = '';
          res.on('data', function(chunk) { body += chunk; });
          res.on('end', function() { resolve({status: res.statusCode, body: body, headers: res.headers}); });
        });
        r.on('error', function(e) { resolve({error: e}); });
        r.setTimeout(3000, function() { r.destroy(new Error('timeout')); reject(new Error('timeout')); });
      });
    }

    function lookupByHost(host, containerPort, extra) {
      return nock(COORDINATOR)
        .post('/container/proxy')
        .query({host: host, dest: host})
        .reply(200, Object.assign({
          proxy: {host: 'localhost', port: containerPort, url: 'http://localhost:' + containerPort + '/', basicAuth: null},
          // A preview's multisite mapping, which production traffic must not get.
          buildConfig: {sites: {default: 'preview.example.com'}},
          hosted: true,
        }, extra || {}));
    }

    it('routes an environment host to its container, keeping the visitor\'s Host', function* () {
      var lookup = lookupByHost('client-site.probo.sh', 40001);
      var container = nock('https://localhost:40001')
        .matchHeader('host', 'client-site.probo.sh')
        .get('/about')
        .reply(200, 'the live site');

      var res = yield get('client-site.probo.sh', {path: '/about'});
      res.status.should.equal(200);
      res.body.should.equal('the live site');
      lookup.isDone().should.be.true();
      container.isDone().should.be.true();
    });

    it('routes a custom domain by its host, and a build host as before', function* () {
      lookupByHost('www.clientsite.com', 40002);
      nock('https://localhost:40002').get('/').reply(200, 'custom');
      (yield get('www.clientsite.com')).body.should.equal('custom');

      var build = nock(COORDINATOR)
        .post('/container/proxy')
        .query({build: 'abc123', dest: 'abc123'})
        .reply(200, {proxy: {host: 'localhost', port: 40003, url: 'http://localhost:40003/'}, buildConfig: {}});
      nock('https://localhost:40003').get('/').reply(200, 'preview');
      (yield get('abc123.probo.build')).body.should.equal('preview');
      build.isDone().should.be.true();
    });

    it('asks for the environment\'s password', function* () {
      lookupByHost('client-site-staging.probo.sh', 40004, {
        proxy: {host: 'localhost', port: 40004, url: 'http://localhost:40004/', basicAuth: {username: 'client', password: 's3cret'}},
      });
      (yield get('client-site-staging.probo.sh')).status.should.equal(401);

      lookupByHost('client-site-staging.probo.sh', 40004, {
        proxy: {host: 'localhost', port: 40004, url: 'http://localhost:40004/', basicAuth: {username: 'client', password: 's3cret'}},
      });
      nock('https://localhost:40004').get('/').reply(200, 'staging');
      var auth = 'Basic ' + Buffer.from('client:s3cret').toString('base64');
      (yield get('client-site-staging.probo.sh', {headers: {authorization: auth}})).body.should.equal('staging');
    });

    it('keeps hosted sites up during maintenance', function* () {
      maintenance.configure({enabled: true, host: COORDINATOR, authToken: 'coordinator-token', cacheMaxAge: '1m'});
      nock(COORDINATOR).get('/maintenance').reply(200, {enabled: true});
      lookupByHost('client-site.probo.sh', 40005);
      nock('https://localhost:40005').get('/').reply(200, 'still up');

      (yield get('client-site.probo.sh')).body.should.equal('still up');
      (yield get('abc123.probo.build', {headers: {accept: 'text/plain'}})).status.should.equal(503);
    });

    it('never black-holes a hosted site', function* () {
      rateLimit.configure({enabled: true, max: 1, window: '1m', blockDuration: '1m', action: '429'});
      for (var i = 0; i < 3; i++) {
        lookupByHost('client-site.probo.sh', 40006);
        nock('https://localhost:40006').get('/search').reply(200, 'results');
        (yield get('client-site.probo.sh', {path: '/search'})).status.should.equal(200);
      }
      nock(COORDINATOR).post('/container/proxy').query(true).times(3)
        .reply(200, {proxy: {host: 'localhost', port: 40007, url: 'http://localhost:40007/'}, buildConfig: {}});
      nock('https://localhost:40007').get('/search').times(3).reply(200, 'results');
      (yield get('abc123.probo.build', {path: '/search'})).status.should.equal(200);
      (yield get('abc123.probo.build', {path: '/search'})).status.should.equal(429);
    });

    it('shows a site-not-found page, not Probo\'s build page, for an unknown host', function* () {
      nock(COORDINATOR).post('/container/proxy').query({host: 'nobody.probo.sh', dest: 'nobody.probo.sh'})
        .reply(404, {errorCode: '404H', message: 'There\'s no site at this address.'});
      var res = yield get('nobody.probo.sh', {headers: {accept: 'text/html'}});
      res.status.should.equal(404);
      res.body.should.match(/Site not found/);
      res.body.should.match(/There's no site at this address\./);
      res.body.should.not.match(/Build Not Found/);
    });

    it('keeps internal errors from a hosted site\'s visitors', function* () {
      nock(COORDINATOR).post('/container/proxy').query(true).replyWithError('connect ECONNREFUSED 10.20.0.5:3000');
      var res = yield get('client-site.probo.sh');
      res.status.should.equal(502);
      res.body.should.match(/can't be reached right now/);
      res.body.should.not.match(/10\.20\.0\.5|ECONNREFUSED/);

      lookupByHost('client-site.probo.sh', 40008);
      nock('https://localhost:40008').get('/').replyWithError('connect ECONNREFUSED 10.20.0.9:40008');
      res = yield get('client-site.probo.sh');
      res.status.should.equal(502);
      res.body.should.not.match(/10\.20\.0\.9/);
    });
  });

  describe('health check for a hosted site', function() {
    var healthCheck;

    before(function(done) {
      config.load(function(err) {
        healthCheck = require('../lib/health-check');
        done(err);
      });
    });

    afterEach(function() {
      nock.cleanAll();
    });

    it('probes with the visitor\'s Host, and forgets on request', function* () {
      var target = {
        url: 'https://localhost:40010/',
        dest: {dest: 'client-site.probo.sh', host: 'client-site.probo.sh', hosted: true},
        buildConfig: {sites: {default: 'preview.example.com'}},
        hosted: true,
      };
      // Named, so the container's log collector leaves it out of the Logs tab.
      var probe = nock('https://localhost:40010')
        .matchHeader('host', 'client-site.probo.sh')
        .matchHeader('user-agent', 'Probo-Healthcheck/1')
        .get('/healthcheck')
        .reply(200, 'OK');
      var healthy = yield new Promise(function(resolve) {
        healthCheck.check(target, {}, function(err, ok) { resolve(ok); });
      });
      healthy.should.be.true();
      probe.isDone().should.be.true();
      healthCheck.isKnownHealthy(target.url).should.be.true();
      healthCheck.forget(target.url);
      healthCheck.isKnownHealthy(target.url).should.be.false();
    });
  });
});
