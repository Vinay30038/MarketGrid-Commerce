'use strict';
const path = require('path');

const BASE = parseInt(process.env.BASE_PORT || '3000', 10);
const HOST = '127.0.0.1';

// Port layout (all derived from BASE_PORT):
//   gateway  : BASE      (the only port clients talk to)
//   auth     : BASE + 1
//   vendor   : BASE + 2
//   product  : BASE + 3 and BASE + 4   (two instances -> load balanced)
//   order    : BASE + 5
const ports = {
  gateway: BASE,
  auth: BASE + 1,
  vendor: BASE + 2,
  product: [BASE + 3, BASE + 4],
  order: BASE + 5,
  registry: parseInt(process.env.REGISTRY_PORT || '8761', 10),
};

const url = (p) => `http://${HOST}:${p}`;
const list = (envName, defaults) =>
  process.env[envName]
    ? process.env[envName].split(',').map((s) => s.trim()).filter(Boolean)
    : defaults;

const isProd = process.env.NODE_ENV === 'production';
const DEV_SECRET = 'dev-only-secret-change-me-before-production-0123456789';
const DEV_INTERNAL_KEY = 'dev-internal-service-key-change-me';

const jwtSecret = process.env.JWT_SECRET || DEV_SECRET;
const internalKey = process.env.INTERNAL_SERVICE_KEY || DEV_INTERNAL_KEY;

if (isProd && (jwtSecret === DEV_SECRET || internalKey === DEV_INTERNAL_KEY)) {
  throw new Error('Set JWT_SECRET and INTERNAL_SERVICE_KEY in production');
}

module.exports = {
  isProd,
  host: HOST,
  ports,
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'),
  jwt: {
    secret: jwtSecret,
    accessTtl: process.env.ACCESS_TTL || '15m',
    refreshTtl: '7d',
    refreshTtlSeconds: 7 * 24 * 60 * 60,
    issuer: 'marketplace-auth',
    audience: 'marketplace-api',
  },
  internalKey,
  // '' disables registration (used by tests)
  registryUrl: process.env.REGISTRY_URL !== undefined ? process.env.REGISTRY_URL : `http://${HOST}:${ports.registry}`,
  upstreams: {
    auth: list('AUTH_URLS', [url(ports.auth)]),
    vendor: list('VENDOR_URLS', [url(ports.vendor)]),
    product: list('PRODUCT_URLS', ports.product.map(url)),
    order: list('ORDER_URLS', [url(ports.order)]),
  },
  rateLimit: {
    max: parseInt(process.env.RATE_MAX || '600', 10), // per minute per IP (gateway)
    authMax: parseInt(process.env.AUTH_RATE_MAX || '30', 10), // login/register per minute per IP
  },
  admin: {
    name: 'Platform Admin',
    email: process.env.ADMIN_EMAIL || 'admin@marketplace.com',
    password: process.env.ADMIN_PASSWORD || 'Admin@12345',
  },
};
