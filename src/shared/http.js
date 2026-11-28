'use strict';
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { registerWithRegistry } = require('./registry-client');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createApp(name, port) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // real client IP comes from the gateway's X-Forwarded-For
  app.use(helmet());
  app.use(cors());
  app.use((req, res, next) => {
    res.setHeader('X-Served-By', `${name}:${port}`); // proves which instance answered (load balancing demo)
    const start = Date.now();
    res.on('finish', () => {
      if (req.path === '/health') return; // keep logs readable
      console.log(`[${name}:${port}] ${req.method} ${req.originalUrl.split('?')[0]} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.get('/health', (req, res) => res.json({ status: 'ok', service: name, port, uptimeSec: Math.round(process.uptime()) }));
  return app;
}

// Must be called AFTER all routes are registered.
function finish(app) {
  app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
    if (err.code && String(err.code).startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({ error: 'Resource already exists or violates a constraint' });
    }
    console.error('Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });
}

function listen(app, name, port, { register = true } = {}) {
  const server = app.listen(port, '0.0.0.0', () => console.log(`[${name}] listening on port ${port}`));
  const bye = register ? registerWithRegistry(name, port) : undefined;
  const stop = async () => { if (bye) await bye(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 800).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return server;
}

function paginate(query, { defaultLimit = 10, maxLimit = 50 } = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

module.exports = { HttpError, asyncHandler, createApp, finish, listen, paginate };
