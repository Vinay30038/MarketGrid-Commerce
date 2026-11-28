'use strict';
const config = require('../shared/config');
const { openDb } = require('../shared/db');
const { HttpError, asyncHandler, createApp, finish, listen, paginate } = require('../shared/http');
const { validate } = require('../shared/validate');
const { authenticate, optionalAuth, authorize, requireServiceKey } = require('../shared/jwt');

const NAME = 'vendor-service';
const PORT = Number(process.env.PORT || config.ports.vendor);

const db = openDb('vendor');
db.exec(`
  CREATE TABLE IF NOT EXISTS vendors (
    tenant_id     TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    store_name    TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description   TEXT NOT NULL DEFAULT '',
    contact_email TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','suspended')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const toApi = (v) => ({
  tenantId: v.tenant_id,
  ownerUserId: v.owner_user_id,
  storeName: v.store_name,
  description: v.description,
  contactEmail: v.contact_email,
  status: v.status,
  createdAt: v.created_at,
  updatedAt: v.updated_at,
});

const profileSchema = {
  storeName: { type: 'string', required: true, min: 2, max: 80 },
  description: { type: 'string', max: 500, default: '' },
  contactEmail: { type: 'string', required: true, max: 120, pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: 'must be a valid email' },
};

const app = createApp(NAME, PORT);

// Internal (service-to-service only): product-service asks "is this tenant approved?"
app.get('/internal/vendors/:tenantId/status', requireServiceKey, asyncHandler(async (req, res) => {
  const v = db.prepare('SELECT tenant_id, status FROM vendors WHERE tenant_id = ?').get(req.params.tenantId);
  if (!v) throw new HttpError(404, 'Vendor profile not found');
  res.json({ tenantId: v.tenant_id, status: v.status });
}));

// CREATE - a vendor user creates the store profile of their own tenant (starts as "pending")
app.post('/vendors', authenticate, authorize('vendor'), asyncHandler(async (req, res) => {
  const tenantId = req.user.tenantId;
  if (!tenantId) throw new HttpError(403, 'Vendor account has no tenant');
  const d = validate(req.body, profileSchema);
  if (db.prepare('SELECT 1 FROM vendors WHERE tenant_id = ?').get(tenantId)) throw new HttpError(409, 'Vendor profile already exists');
  try {
    db.prepare('INSERT INTO vendors (tenant_id, owner_user_id, store_name, description, contact_email) VALUES (?,?,?,?,?)')
      .run(tenantId, req.user.id, d.storeName, d.description, d.contactEmail);
  } catch (e) {
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'Store name already taken');
    throw e;
  }
  res.status(201).json(toApi(db.prepare('SELECT * FROM vendors WHERE tenant_id = ?').get(tenantId)));
}));

// READ (list) - public sees approved stores only; admin can see/filter all
app.get('/vendors', optionalAuth, asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const isAdmin = req.user && req.user.role === 'admin';
  const where = [];
  const params = [];
  if (isAdmin && ['pending', 'approved', 'suspended'].includes(req.query.status)) { where.push('status = ?'); params.push(req.query.status); }
  if (!isAdmin) where.push("status = 'approved'");
  if (req.query.q) { where.push('store_name LIKE ?'); params.push(`%${String(req.query.q).slice(0, 50)}%`); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM vendors ${clause}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM vendors ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  res.json({ data: rows.map(toApi), page, limit, total });
}));

// READ (one)
app.get('/vendors/:tenantId', optionalAuth, asyncHandler(async (req, res) => {
  const v = db.prepare('SELECT * FROM vendors WHERE tenant_id = ?').get(req.params.tenantId);
  const privileged = req.user && (req.user.role === 'admin' || req.user.tenantId === req.params.tenantId);
  if (!v || (v.status !== 'approved' && !privileged)) throw new HttpError(404, 'Vendor not found');
  res.json(toApi(v));
}));

// UPDATE - owner of the tenant or admin
app.put('/vendors/:tenantId', authenticate, authorize('vendor', 'admin'), asyncHandler(async (req, res) => {
  const { tenantId } = req.params;
  const v = db.prepare('SELECT * FROM vendors WHERE tenant_id = ?').get(tenantId);
  if (!v) throw new HttpError(404, 'Vendor not found');
  if (req.user.role !== 'admin' && req.user.tenantId !== tenantId) throw new HttpError(403, 'You can only edit your own store');
  const d = validate(req.body, profileSchema, { partial: true });
  if (!Object.keys(d).length) throw new HttpError(400, 'No updatable fields provided');
  try {
    db.prepare(`UPDATE vendors SET store_name = ?, description = ?, contact_email = ?, updated_at = datetime('now') WHERE tenant_id = ?`)
      .run(d.storeName ?? v.store_name, d.description ?? v.description, d.contactEmail ?? v.contact_email, tenantId);
  } catch (e) {
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'Store name already taken');
    throw e;
  }
  res.json(toApi(db.prepare('SELECT * FROM vendors WHERE tenant_id = ?').get(tenantId)));
}));

// Vendor management: admin approves / suspends a store
app.patch('/vendors/:tenantId/status', authenticate, authorize('admin'), asyncHandler(async (req, res) => {
  const { status } = validate(req.body, { status: { type: 'string', required: true, enum: ['pending', 'approved', 'suspended'] } });
  const info = db.prepare(`UPDATE vendors SET status = ?, updated_at = datetime('now') WHERE tenant_id = ?`).run(status, req.params.tenantId);
  if (!info.changes) throw new HttpError(404, 'Vendor not found');
  res.json(toApi(db.prepare('SELECT * FROM vendors WHERE tenant_id = ?').get(req.params.tenantId)));
}));

// DELETE - admin only
app.delete('/vendors/:tenantId', authenticate, authorize('admin'), asyncHandler(async (req, res) => {
  const info = db.prepare('DELETE FROM vendors WHERE tenant_id = ?').run(req.params.tenantId);
  if (!info.changes) throw new HttpError(404, 'Vendor not found');
  res.status(204).end();
}));

finish(app);
listen(app, NAME, PORT);
