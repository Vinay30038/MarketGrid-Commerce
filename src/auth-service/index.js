'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit } = require('express-rate-limit');

const config = require('../shared/config');
const { openDb } = require('../shared/db');
const { HttpError, asyncHandler, createApp, finish, listen, paginate } = require('../shared/http');
const { validate } = require('../shared/validate');
const { signAccess, signRefresh, verifyToken, authenticate, authorize } = require('../shared/jwt');

const NAME = 'auth-service';
const PORT = Number(process.env.PORT || config.ports.auth);

const db = openDb('auth');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin','vendor','customer')),
    tenant_id     TEXT,
    failed_logins INTEGER NOT NULL DEFAULT 0,
    locked_until  INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    jti        TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);
`);

const MAX_FAILED_LOGINS = 5;
const LOCK_MS = 15 * 60 * 1000;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10); // constant-time-ish login for unknown emails

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, tenantId: u.tenant_id, createdAt: u.created_at });

const qUserByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
const qUserById = db.prepare('SELECT * FROM users WHERE id = ?');
const qInsertUser = db.prepare('INSERT INTO users (id, name, email, password_hash, role, tenant_id) VALUES (?,?,?,?,?,?)');
const qInsertRefresh = db.prepare('INSERT INTO refresh_tokens (jti, user_id, token_hash, expires_at) VALUES (?,?,?,?)');

function issueTokens(user) {
  const jti = crypto.randomUUID();
  const refreshToken = signRefresh(user, jti);
  const accessToken = signAccess(user);
  const { exp } = jwt.decode(refreshToken);
  qInsertRefresh.run(jti, user.id, sha256(refreshToken), exp);
  const access = jwt.decode(accessToken);
  return { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: access.exp - access.iat };
}

// Seed the platform admin on first start.
(async () => {
  if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get()) {
    const hash = await bcrypt.hash(config.admin.password, 10);
    qInsertUser.run(crypto.randomUUID(), config.admin.name, config.admin.email.toLowerCase(), hash, 'admin', null);
    console.log(`[${NAME}] seeded admin account: ${config.admin.email}`);
  }
})().catch((e) => console.error('admin seed failed', e));

const app = createApp(NAME, PORT);
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: config.rateLimit.authMax,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later' },
});

const registerSchema = {
  name: { type: 'string', required: true, min: 2, max: 80 },
  email: { type: 'string', required: true, max: 120, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: 'must be a valid email' },
  password: { type: 'string', required: true, min: 8, max: 72, pattern: /^(?=.*[A-Za-z])(?=.*\d).+$/, message: 'must contain at least one letter and one digit' },
  role: { type: 'string', enum: ['customer', 'vendor'], default: 'customer' },
};

// POST /auth/register  (self-service: customer or vendor; admin is seeded only)
app.post('/auth/register', authLimiter, asyncHandler(async (req, res) => {
  const { name, email, password, role } = validate(req.body, registerSchema);
  const lowerEmail = email.toLowerCase();
  if (qUserByEmail.get(lowerEmail)) throw new HttpError(409, 'Email already registered');

  const id = crypto.randomUUID();
  const tenantId = role === 'vendor' ? `t_${crypto.randomBytes(6).toString('hex')}` : null; // each vendor = one tenant
  const hash = await bcrypt.hash(password, 10);
  qInsertUser.run(id, name, lowerEmail, hash, role, tenantId);
  const user = qUserById.get(id);
  res.status(201).json({ user: publicUser(user), ...issueTokens(user) });
}));

// POST /auth/login
app.post('/auth/login', authLimiter, asyncHandler(async (req, res) => {
  const { email, password } = validate(req.body, {
    email: { type: 'string', required: true, max: 120 },
    password: { type: 'string', required: true, max: 72 },
  });
  const user = qUserByEmail.get(email.toLowerCase());
  if (user && user.locked_until > Date.now()) {
    throw new HttpError(429, 'Account temporarily locked due to repeated failed logins. Try again later.');
  }
  const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    if (user) {
      const failed = user.failed_logins + 1;
      if (failed >= MAX_FAILED_LOGINS) {
        db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(Date.now() + LOCK_MS, user.id);
      } else {
        db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(failed, user.id);
      }
    }
    throw new HttpError(401, 'Invalid email or password'); // same message for unknown email / wrong password
  }
  db.prepare('UPDATE users SET failed_logins = 0, locked_until = 0 WHERE id = ?').run(user.id);
  res.json({ user: publicUser(user), ...issueTokens(user) });
}));

// POST /auth/refresh  - refresh-token ROTATION with reuse detection
app.post('/auth/refresh', authLimiter, asyncHandler(async (req, res) => {
  const { refreshToken } = validate(req.body, { refreshToken: { type: 'string', required: true } });
  let payload;
  try { payload = verifyToken(refreshToken, 'refresh'); } catch { throw new HttpError(401, 'Invalid refresh token'); }

  const row = db.prepare('SELECT * FROM refresh_tokens WHERE jti = ?').get(payload.jti);
  if (!row || row.token_hash !== sha256(refreshToken)) throw new HttpError(401, 'Invalid refresh token');
  if (row.revoked) {
    // An already-used token came back -> likely stolen. Kill every session of this user.
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(row.user_id);
    throw new HttpError(401, 'Refresh token reuse detected. All sessions revoked, please log in again.');
  }
  const user = qUserById.get(row.user_id);
  if (!user) throw new HttpError(401, 'Invalid refresh token');

  const tokens = db.transaction(() => {
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE jti = ?').run(row.jti);
    return issueTokens(user);
  })();
  res.json({ user: publicUser(user), ...tokens });
}));

// POST /auth/logout  - revokes the refresh token (idempotent)
app.post('/auth/logout', asyncHandler(async (req, res) => {
  const { refreshToken } = validate(req.body, { refreshToken: { type: 'string', required: true } });
  db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token_hash = ?').run(sha256(refreshToken));
  res.status(204).end();
}));

// GET /auth/me
app.get('/auth/me', authenticate, asyncHandler(async (req, res) => {
  const user = qUserById.get(req.user.id);
  if (!user) throw new HttpError(401, 'User no longer exists');
  res.json({ user: publicUser(user) });
}));

// GET /auth/users  (admin only)
app.get('/auth/users', authenticate, authorize('admin'), asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const total = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const rows = db.prepare('SELECT * FROM users ORDER BY created_at DESC, id LIMIT ? OFFSET ?').all(limit, offset);
  res.json({ data: rows.map(publicUser), page, limit, total });
}));

finish(app);
listen(app, NAME, PORT);
