'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const { rateLimit } = require('express-rate-limit');

const config = require('../shared/config');
const { HttpError, asyncHandler, createApp, finish, listen } = require('../shared/http');
const { RoundRobinPool } = require('../shared/lb');

const NAME = 'api-gateway';
const PORT = Number(process.env.PORT || config.ports.gateway);

// One load-balanced pool per backend service. Product has 2 instances by default.
const pools = {
  auth: new RoundRobinPool('auth', config.upstreams.auth, { initialHealthy: false }),
  vendor: new RoundRobinPool('vendor', config.upstreams.vendor, { initialHealthy: false }),
  product: new RoundRobinPool('product', config.upstreams.product, { initialHealthy: false }),
  order: new RoundRobinPool('order', config.upstreams.order, { initialHealthy: false }),
};
Object.values(pools).forEach((p) => p.startHealthChecks());

// public path prefix -> [pool, path on the service]
const routes = [
  ['/api/auth', pools.auth, '/auth'],
  ['/api/vendors', pools.vendor, '/vendors'],
  ['/api/products', pools.product, '/products'],
  ['/api/orders', pools.order, '/orders'],
];

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) tooBig = true;
      else chunks.push(c);
    });
    req.on('end', () => (tooBig ? reject(new HttpError(413, 'Payload too large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function forwardOnce(target, req, upstreamPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(target.url);
    const headers = { ...req.headers, host: u.host, 'x-forwarded-for': req.socket.remoteAddress, 'x-forwarded-proto': req.protocol };
    if (body.length) headers['content-length'] = String(body.length);
    const preq = http.request({ hostname: u.hostname, port: u.port, path: upstreamPath, method: req.method, headers, timeout: 15000 }, resolve);
    preq.on('timeout', () => preq.destroy(Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })));
    preq.on('error', reject);
    preq.end(body);
  });
}

const app = createApp(NAME, PORT);
app.use(rateLimit({ windowMs: 60 * 1000, limit: config.rateLimit.max, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' } }));

// Admin portal (static web UI). It calls the same /api routes below, using the admin's JWT.
app.use('/admin', express.static(path.join(__dirname, 'public'), { index: 'admin.html' }));

// Load balancer status (handy for the demo / viva)
app.get('/gateway/status', (req, res) => {
  res.json({ gateway: { port: PORT }, pools: Object.fromEntries(Object.entries(pools).map(([k, p]) => [k, p.status()])) });
});

// NOTE: express.json() in createApp already consumed JSON bodies, so re-serialise instead of re-reading the stream.
for (const [prefix, pool, servicePath] of routes) {
  app.use(prefix, asyncHandler(async (req, res) => {
    const rest = req.originalUrl.slice(prefix.length); // "", "/123", "?page=2" ...
    const upstreamPath = servicePath + rest;
    const body = req.body !== undefined && Object.keys(req.body || {}).length
      ? Buffer.from(JSON.stringify(req.body))
      : (req.readable ? await readBody(req) : Buffer.alloc(0));
    if (body.length && req.headers['content-type']) req.headers['content-type'] = 'application/json';

    let lastErr;
    for (let attempt = 0; attempt < pool.targets.length; attempt++) {
      const target = pool.next();
      if (!target) break;
      try {
        const pres = await forwardOnce(target, req, upstreamPath, body);
        pool.markOk(target);
        res.status(pres.statusCode);
        for (const [k, v] of Object.entries(pres.headers)) if (!HOP_BY_HOP.has(k)) res.setHeader(k, v);
        res.setHeader('X-Gateway-Target', target.url);
        pres.pipe(res);
        return;
      } catch (err) {
        pool.markFail(target);
        lastErr = err;
        // Retry another instance if nothing could have been processed (connection refused) or the call is idempotent.
        const neverReached = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH'].includes(err.code);
        if (!neverReached && !SAFE_METHODS.has(req.method)) break;
      }
    }
    console.error(`[${NAME}] upstream ${pool.name} failed:`, lastErr ? lastErr.code || lastErr.message : 'no target');
    throw new HttpError(lastErr && lastErr.code === 'ETIMEDOUT' ? 504 : 503, `${pool.name} service unavailable`);
  }));
}

finish(app);
listen(app, NAME, PORT);
