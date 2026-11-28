'use strict';
const path = require('path');
const config = require('../src/shared/config');

const src = (...p) => path.join(__dirname, '..', 'src', ...p);

// Every process that makes up the system. Used by start-all.js and by the tests.
const stack = [
  { name: 'auth-service', file: src('auth-service', 'index.js'), port: config.ports.auth },
  { name: 'vendor-service', file: src('vendor-service', 'index.js'), port: config.ports.vendor },
  { name: 'product-service-1', file: src('product-service', 'index.js'), port: config.ports.product[0] },
  { name: 'product-service-2', file: src('product-service', 'index.js'), port: config.ports.product[1] },
  { name: 'order-service', file: src('order-service', 'index.js'), port: config.ports.order },
  { name: 'api-gateway', file: src('gateway', 'index.js'), port: config.ports.gateway },
];

// Service registry (Eureka-style dashboard). Kept separate so the tests don't need it.
const registry = { name: 'service-registry', file: src('registry', 'index.js'), port: config.ports.registry };

module.exports = { stack, registry };
