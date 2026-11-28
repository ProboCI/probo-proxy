'use strict';

var http = require('http');
var path = require('path');
var httpProxy = require('http-proxy');
var auth = require('basic-auth');
var uuid = require('uuid');
var _ = require('lodash');

var utils = require('./utils');
var proxyLookup = require('./proxy-lookup');
var proxyRewrite = require('./proxy-rewrite');
var healthCheck = require('./health-check');
var maintenance = require('./maintenance');
var rateLimit = require('./rate-limit');
var template = require('./template');
var configLoader = require('./config');

var DEFAULT_ACTIVATING_TEMPLATE = path.join(__dirname, '..', 'templates', 'activating.html');
var DEFAULT_ACTIVATING_MESSAGE = 'Your build is spinning up and will be ready in a moment.';
var DEFAULT_HOSTED_ACTIVATING_MESSAGE = 'This site is starting up and will be back in a moment.';

// The same page probo-web shows everyone but administrators during maintenance.
var DEFAULT_MAINTENANCE_TEMPLATE = path.join(__dirname, '..', 'templates', 'maintenance.html');
var MAINTENANCE_MESSAGE = 'Probo.CI is down for scheduled maintenance.';
// Matches the auto-refresh on the maintenance page itself.
var MAINTENANCE_RETRY_AFTER = 60;

var log = require('./logger').getLogger();

//
// Create a proxy server with custom application logic
//
var proxy = httpProxy.createProxyServer({});

// To modify the proxy connection before data is sent, you can listen
// for the 'proxyReq' event. When the event is fired, you will receive
// the following arguments:
// (http.ClientRequest proxyReq, http.IncomingMessage req,
//  http.ServerResponse res, Object options). This mechanism is useful when
// you need to modify the proxy request before the proxy connection
// is made to the target.
//
proxy.on('proxyReq', proxyRewrite);

//
// Listen for the `proxyRes` event on `proxy`.
//
proxy.on('proxyRes', function (proxyRes, req, res) {
  req.log.info({ status: proxyRes.statusCode }, 'proxy response');

  // Set a header with the ID of the initial request.
  res.setHeader('X-Proxy-Request-Id', req.id);
});

// What a hosted site's visitors see when the proxy can't reach it. The error
// itself, which names internal hosts, goes to the log only.
var HOSTED_UNREACHABLE = 'This site can\'t be reached right now. Try again in a moment.';

function respondWithLookupError(req, res, err, hosted) {
  req.log.error({ err }, 'Error looking up proxy information');
  if (res.headersSent) return;
  if (err.errorCode) {
    return respondWith404Message(req, res, err);
  }

  if (hosted) {
    res.writeHead(502, { 'Retry-After': 10 });
    return res.end(HOSTED_UNREACHABLE + '\n');
  }
  res.writeHead(400);
  res.end(`Proxy error: ${err.message}\n`);
}

function respondWithProxyError(req, res, err, hosted) {
  req.log.error({ err }, 'Error proxying request to container');
  if (res.headersSent) return;
  if (hosted) {
    res.writeHead(502, { 'Retry-After': 10 });
    return res.end(HOSTED_UNREACHABLE + '\n');
  }
  res.writeHead(500);
  res.end(`Proxy error: ${err.message}\n`);
}

function respondWith404Message(req, res, err) {
  if (res.headersSent) return;
  // If the request was from a browser asking for HTML, then hand back a
  // redirect to another page.
  function accepts(s) {
    return req.headers.accept && req.headers.accept.indexOf(s) >= 0;
  }
  var htmlAcceptStrings = ['text/html', 'application/xhtml', 'application/xml'];
  var jsonAcceptStrings = ['application/json'];

  if (_.includes(_.map(htmlAcceptStrings, accepts), true)) {
    if (err.redirectUrl) {
      res.writeHead(302, {
        location: err.redirectUrl,
      });
    } else {
      res.writeHead(404, {
        'Content-Type': 'text/html',
      });
      res.write(err.htmlResponse);
    }
  } else if (_.includes(_.map(jsonAcceptStrings, accepts), true)) {
    res.writeHead(404, {
      'Content-Type': 'application/json',
    });
    res.write(JSON.stringify(err));
  } else {
    res.writeHead(404);
    res.write(`Proxy error: ${err.message}\n`);
  }
  res.end();
}

function accepts(req, s) {
  return req.headers.accept && req.headers.accept.indexOf(s) >= 0;
}

function wantsHtml(req) {
  return accepts(req, 'text/html') || accepts(req, 'application/xhtml');
}

// Rewrite the URL reported by the lookup service into the one we actually
// connect to: the lookup reports localhost:<port> over http, but the container
// is reached over https at the configured hostname.
function rewriteTargetUrl(url, config) {
  return url.replace('localhost', config.hostname).replace('http', 'https');
}

// Minimal inline fallback, only used if the template file can't be read.
var fallbackActivatingHtml =
  '<!DOCTYPE html><html><head>' +
  '<meta charset="utf-8">' +
  '<meta http-equiv="refresh" content="{{refresh}}">' +
  '<title>{{title}}</title>' +
  '</head><body><h1>Probo.CI</h1><p>{{message}}</p></body></html>';

// The container is not answering health checks yet. Tell the client to come
// back: browsers get an auto-refreshing HTML page rendered from the activating
// template, everything else gets a 503 (JSON or plain text) with a Retry-After.
function respondWithActivating(req, res, config, hosted) {
  if (res.headersSent) return;

  var refresh = config.healthCheckRefreshSeconds || 3;
  var message = config.activatingMessage || DEFAULT_ACTIVATING_MESSAGE;
  var title = config.activatingTitle || 'Build activating';
  if (hosted) {
    message = config.hostedActivatingMessage || DEFAULT_HOSTED_ACTIVATING_MESSAGE;
    title = config.hostedActivatingTitle || 'Starting up';
  }

  if (wantsHtml(req)) {
    var templatePath = config.activatingTemplate || DEFAULT_ACTIVATING_TEMPLATE;
    var html = template.render(
      templatePath,
      { refresh: refresh, message: message, title: title },
      fallbackActivatingHtml
    );
    res.writeHead(503, {
      'Content-Type': 'text/html',
      'Retry-After': refresh,
    });
    return res.end(html);
  }

  if (accepts(req, 'application/json')) {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': refresh,
    });
    return res.end(JSON.stringify({ status: 'activating', message: message }));
  }

  res.writeHead(503, { 'Retry-After': refresh });
  res.end(message + '\n');
}

// Minimal inline fallback, only used if the maintenance page can't be read.
var fallbackMaintenanceHtml =
  '<!DOCTYPE html><html><head>' +
  '<meta charset="utf-8">' +
  '<meta http-equiv="refresh" content="' + MAINTENANCE_RETRY_AFTER + '">' +
  '<title>Down for maintenance | Probo.CI</title>' +
  '</head><body><h1>Probo.CI</h1><p>' + MAINTENANCE_MESSAGE + '</p></body></html>';

// Probo is in maintenance mode: every build is unavailable until it ends.
// Browsers get the maintenance page (which refreshes itself), everything else
// a 503 (JSON or plain text) with a Retry-After.
function respondWithMaintenance(req, res, config) {
  if (res.headersSent) return;

  var headers = {
    'Retry-After': MAINTENANCE_RETRY_AFTER,
    'Cache-Control': 'no-store',
  };

  if (wantsHtml(req)) {
    var html = template.render(
      config.maintenanceTemplate || DEFAULT_MAINTENANCE_TEMPLATE,
      {},
      fallbackMaintenanceHtml
    );
    res.writeHead(503, _.assign({ 'Content-Type': 'text/html' }, headers));
    return res.end(html);
  }

  if (accepts(req, 'application/json')) {
    res.writeHead(503, _.assign({ 'Content-Type': 'application/json' }, headers));
    return res.end(JSON.stringify({ status: 'maintenance', message: MAINTENANCE_MESSAGE }));
  }

  res.writeHead(503, headers);
  res.end(MAINTENANCE_MESSAGE + '\n');
}

// The request's base URL is black-holed. By default just close the connection
// without answering (no bytes spent on a bot); with rateLimitAction '429' send
// a bare 429 so a human caught in the block can tell what happened.
function blackHole(req, res) {
  if (rateLimit.getAction() === '429') {
    if (res.headersSent) return;
    res.writeHead(429, {
      'Retry-After': rateLimit.getBlockSeconds(),
      'Connection': 'close',
    });
    return res.end();
  }

  if (!req.socket.destroyed) {
    req.socket.destroy();
  }
}

function setupServer(config) {
  var server = http.createServer(function (req, res) {
    var dest;

    // A hosted environment (production, staging) rather than a build: a host
    // under hostingDomain, or a custom domain. Worked out from the Host header
    // alone, so it's as cheap as the gates it exempts the site from.
    var hosted = !!utils.hostedHost(req, config);

    // Rate limit gate: runs before anything else is allocated for the request
    // so a black-holed base URL costs one map lookup and nothing more — no
    // request id, no logger, no dest parse, and above all no lookup call.
    // A hosted site's real traffic is never black-holed.
    if (rateLimit.isEnabled() && !hosted) {
      var verdict = rateLimit.hit(req);
      if (verdict.blocked) {
        // Log the trip once, not every dropped request after it.
        if (verdict.tripped) {
          log.warn(
            {
              key: verdict.key,
              count: verdict.count,
              remoteAddress: req.socket.remoteAddress,
              userAgent: req.headers['user-agent'],
            },
            'rate limit tripped; black-holing base url'
          );
        }
        return blackHole(req, res);
      }
    }

    req.id = uuid();
    req.log = log.child({ req_id: req.id }, true);

    // Maintenance gate: while Probo is in maintenance mode every build shows the
    // maintenance page. It runs before the lookup, which would otherwise start
    // the build's container. Hosted sites stay up: they're customers' live
    // sites, not Probo's builds.
    if (!maintenance.isEnabled() || hosted) {
      return routeRequest();
    }

    maintenance.check({ log: req.log }, function (inMaintenance) {
      if (inMaintenance) {
        return respondWithMaintenance(req, res, config);
      }
      routeRequest();
    });

    function routeRequest() {
      try {
        dest = utils.getAndParseDest(req, config);
        req.log.info({ dest: dest }, 'using dest:');
      } catch (e) {
        return respondWithLookupError(req, res, e);
      }

      proxyLookup(dest, { log: req.log }, function (err, result) {
        if (err) {
          return respondWithLookupError(req, res, err, hosted);
        }

        var target = {
          url: rewriteTargetUrl(result.proxy.url, config),
          dest: dest,
          buildConfig: result.buildConfig,
          hosted: hosted,
        };

        if (result.proxy.basicAuth) {
          let creds = result.proxy.basicAuth;
          if (creds.username && creds.password) {
            let user = auth(req);
            if (
              !user ||
              String(user.name) !== String(creds.username) ||
              String(user.pass) !== String(creds.password)
            ) {
              res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="probo"' });
              return res.end('Access denied');
            }
          }
        }

        function proxyToTarget() {
          _proxy(target, function (err, request, response, targetObj) {
            // callback only fires on error
            if (hosted) {
              // Likely the container a deploy just replaced: ask again next time.
              proxyLookup.forget(dest);
              healthCheck.forget(target.url);
            }
            return respondWithProxyError(req, res, err, hosted);
          });
        }

        // Health-check gate: make sure the container is up before routing to it.
        if (!healthCheck.isEnabled()) {
          return proxyToTarget();
        }

        // Probe the container before routing anything to it, assets and API
        // calls included: a build nothing ever navigates to in a browser would
        // otherwise never get a passing probe, and 503 forever. Concurrent
        // probes for the same container are coalesced in health-check, so a
        // page's worth of assets against a cold build costs one probe.
        healthCheck.check(
          target,
          { log: req.log, basicAuth: result.proxy.basicAuth },
          function (hcErr, healthy) {
            if (healthy) {
              return proxyToTarget();
            }
            // Not ready: browsers get the auto-refreshing "activating" screen,
            // everything else a 503 with Retry-After.
            if (hosted) {
              proxyLookup.forget(dest);
            }
            return respondWithActivating(req, res, config, hosted);
          }
        );
      });
    }

    function _proxy(target, cb) {
      proxy.web(
        req,
        res,
        {
          target: target.url,
          xfwd: true,
          autoRewrite: true,
          secure: false,
          probo: {
            target: target,
          },
        },
        cb
      );
    }
  });
  return server;
}

module.exports = { setupServer, proxy };
