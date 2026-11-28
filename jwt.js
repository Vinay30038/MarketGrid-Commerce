'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { HttpError } = require('./http');

const ALG = 'HS256'; // algorithm is pinned on verify -> blocks "alg: none" and algorithm-confusion attacks

const claimsBase = { issuer: config.jwt.issuer, audience: config.jwt.audience, algorithm: ALG };

function signAccess(user) {
  return jwt.sign(
    { role: user.role, tenantId: user.tenant_id || null, email: user.email, typ: 'access' },
    config.jwt.secret,
    { ...claimsBase, subject: user.id, expiresIn: config.jwt.accessTtl }
  );
}

function signRefresh(user, jti) {
  return jwt.sign({ typ: 'refresh' }, config.jwt.secret, {
    ...claimsBase,
    subject: user.id,
    jwtid: jti,
    expiresIn: config.jwt.refreshTtl,
  });
}

function verifyToken(token, expectedType) {
  const payload = jwt.verify(token, config.jwt.secret, {
    algorithms: [ALG],
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
  });
  if (payload.typ !== expectedType) throw new Error('wrong token type');
  return payload;
}

function userFromPayload(p) {
  return { id: p.sub, role: p.role, tenantId: p.tenantId || null, email: p.email };
}

// Every service verifies the JWT itself (defence in depth - the gateway is not trusted blindly).
function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return next(new HttpError(401, 'Missing or malformed Authorization header'));
  try {
    req.user = userFromPayload(verifyToken(token, 'access'));
    next();
  } catch (err) {
    const msg = err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token';
    next(new HttpError(401, msg));
  }
}

// Same as authenticate but anonymous callers are allowed (public marketplace browsing).
function optionalAuth(req, res, next) {
  if (!req.headers.authorization) return next();
  return authenticate(req, res, next);
}

const authorize = (...roles) => (req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'Authentication required'));
  if (!roles.includes(req.user.role)) return next(new HttpError(403, 'You do not have permission to perform this action'));
  next();
};

// Service-to-service calls carry a shared secret (never exposed through the gateway).
function requireServiceKey(req, res, next) {
  const given = Buffer.from(String(req.headers['x-service-key'] || ''));
  const expected = Buffer.from(config.internalKey);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return next(new HttpError(401, 'Invalid service key'));
  }
  next();
}

module.exports = { signAccess, signRefresh, verifyToken, authenticate, optionalAuth, authorize, requireServiceKey };
