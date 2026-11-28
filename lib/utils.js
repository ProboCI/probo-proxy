'use strict';

var url = require('url');

var parseErrorPrefix = 'Destination identifier parse error: ';

/**
 * Destination identifier can be specified either via a subdomain or by
 * a proboDest/proboBuildId request param.
 *
 * @param {Object} req - The request object.
 * @return {string} The destination from a subdomain, header, or request parameter.
 */
function getDest(req) {
  // check query first
  var query = url.parse(req.url, true).query;
  if (query.proboDest || query.proboBuildId) {
    return query.proboDest || query.proboBuildId;
  }

  // Check the hostname. The hostname includes the port.
  var hostname = req.headers.host.split(':')[0];
  var parts = hostname.split('.');

  if (parts.length < 3) {
    throw new Error(`Destination identifier not found in domain or query param, host: ${req.headers.host}, url: ${req.url}`);
  }

  // parse out buildid[.host.com] part
  var dest = parts[0];

  return dest;
}

/**
 * Parses/decodes the build id into its parts.
 * For example, BUILDID--site-us would get parsed into build:BUILDID, site: us
 *
 * Spec (simplified EBNF):
 *
 *  dest = build id | project id | project alias , {modifier} ;
 *  modifier = separator , ( pr modifier | branch modifier | site modifier ) ;
 *  separator = "--" ;
 *  pr modifier = "pr-" , pr number ;
 *  branch modifier = "br-" , branch name ;
 *  site modifier = "site-" , site identifier ;
 *  (* The following are specified as regexps for convenience: *)
 *  build id = ? /[0-9a-zA-Z-]+/ ? ;
 *  project id = ? /[0-9a-zA-Z-]+/ ? ;
 *  project alias = ? /[0-9a-zA-Z-]+/ ? ;
 *  pr number = ? /[1-9][0-9]* / ? ;
 *  branch name = ? /[0-9a-zA-Z-]+/ ? ;
 *  site identifier name = ? /[0-9a-zA-Z-]+/ ? ;
 *
 * Examples:
 *   "ccb2f22d-6b31-49e3-b95b-98ec823bd6f8"                      --  build id
 *   "ccb2f22d-6b31-49e3-b95b-98ec823bd6f8--site-us"             --  build id with site identifier
 *   "123e4567-e89b-12d3-a456-426655440000--pr-2"                --  project id with pull request number
 *   "123e4567-e89b-12d3-a456-426655440000--pr-2--site-us"       --  project id with pull request number and site identifier
 *   "123e4567-e89b-12d3-a456-426655440000--br-master"           --  project id with branch name (master)
 *   "123e4567-e89b-12d3-a456-426655440000--br-master--site-us"  --  project id with branch name (master)
 *   "github-proboci-probo-proxy--pr-23"                         --  project alias with pull request number
 *
 * @param {string} dest - A string representing the requested destination.
 * @return {Object} An object containing type, value, an modifier.
 */
function parseDest(dest) {
  var modifiers = dest.split('--');

  var identifier = modifiers[0];
  var ret = {
    dest: dest,
  };

  var i;
  for (i = 1; i < modifiers.length; i++) {
    var modifier = parseModifier(modifiers[i]);
    switch (modifier.type) {
      case 'pr':
        setPr(ret, modifier);
        ret.project = identifier;
        break;
      case 'br':
        setBranch(ret, modifier);
        ret.project = identifier;
        break;
      case 'site':
        setSite(ret, modifier);
        break;
      default:
        throw new Error(parseErrorPrefix + 'invalid modifier type: ' + modifier.type);
    }
  }

  if (!ret.project) {
    ret.build = identifier;
  }

  return ret;

  function parseModifier(modifier) {
    var parts = modifier.split('-');

    if (!parts[1]) {
      throw new Error(parseErrorPrefix + 'invalid modifier: ' + modifier);
    }

    // Reassemble parts[1:] pieces into a string
    return {
      type: parts[0],
      value: parts.slice(1).join('-'),
      modifier: modifier,
    };
  }

  function setBranch(dest, branch) {
    if (dest.pr) {
      throw new Error(parseErrorPrefix + `branch specified (${branch.value}), but PR already set (${dest.pr})`);
    }

    dest.branch = branch.value;
  }

  function setPr(dest, pr) {
    if (dest.branch) {
      throw new Error(parseErrorPrefix + `PR specified (${pr.value}), but branch already set (${dest.branch})`);
    }

    dest.pr = pr.value;
  }

  function setSite(dest, site) {
    if (dest.site) {
      throw new Error(parseErrorPrefix + `multiple site definitions not allowed: ${site.value}`);
    }

    dest.site = site.value;
  }
}

/**
 * A list of domains from config: a YAML list, or a comma-separated string from
 * an environment variable (BUILD_DOMAINS=probo.build,probo.ci).
 *
 * @param {Array|string} value - The configured value.
 * @return {Array<string>} Lowercased domains without leading or trailing dots.
 */
function domainList(value) {
  if (!value) {
    return [];
  }
  var list = Array.isArray(value) ? value : String(value).split(',');
  return list
    .map(function(domain) { return String(domain).trim().toLowerCase().replace(/^\.+|\.+$/g, ''); })
    .filter(Boolean);
}

function isUnder(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}

/**
 * The host of a request for a hosted environment (production, staging) rather
 * than a build, or null. With `hostingDomain` set (probo.sh), a host under it
 * is an environment's own (client-site.probo.sh). With `buildDomains` set as
 * well, any other host outside them is a customer's custom domain. Hosts under
 * a build domain, a `proboDest`/`proboBuildId` query, IP addresses and
 * single-label hosts are builds, as before. Cheap enough to run before the
 * rate-limit and maintenance gates, which hosted sites skip.
 *
 * @param {Object} req - The request object.
 * @param {Object} config - The proxy config.
 * @return {string|null} The normalized host, or null for a build request.
 */
function hostedHost(req, config) {
  var hostingDomain = domainList(config && config.hostingDomain)[0];
  if (!hostingDomain || !req.headers.host) {
    return null;
  }
  var query = url.parse(req.url, true).query;
  if (query.proboDest || query.proboBuildId) {
    return null;
  }

  var raw = String(req.headers.host).trim().toLowerCase();
  // [::1]:3050, 10.0.0.5:3050, localhost: never a site's host.
  if (raw[0] === '[') {
    return null;
  }
  var host = raw.split(':')[0].replace(/\.$/, '');
  if (host.indexOf('.') < 0 || /^[\d.]+$/.test(host)) {
    return null;
  }

  var buildDomains = domainList(config.buildDomains);
  if (buildDomains.some(function(domain) { return isUnder(host, domain); })) {
    return null;
  }
  if (host !== hostingDomain && host.endsWith('.' + hostingDomain)) {
    return host;
  }
  // Without the build domains there's no telling a custom domain from a build.
  return buildDomains.length && host !== hostingDomain ? host : null;
}

/**
 * The request's destination: a hosted environment's host, or a parsed build
 * destination.
 *
 * @param {Object} req - The request object.
 * @param {Object} [config] - The proxy config; without it every request is a build's.
 * @return {Object} {dest, host, hosted: true} for a hosted site, else parseDest's result.
 */
function getAndParseDest(req, config) {
  var host = hostedHost(req, config);
  if (host) {
    return {dest: host, host: host, hosted: true};
  }
  return parseDest(getDest(req));
}


module.exports = {
  getDest: getDest,
  parseDest: parseDest,
  getAndParseDest: getAndParseDest,
  hostedHost: hostedHost,
  domainList: domainList,
};
