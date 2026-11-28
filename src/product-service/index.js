'use strict';
const crypto = require('crypto');
const config = require('../shared/config');
const { openDb } = require('../shared/db');
const { HttpError, asyncHandler, createApp, finish, listen, paginate } = require('../shared/http');
const { validate } = require('../shared/validate');
const { authenticate, authorize, requireServiceKey } = require('../shared/jwt');
const { RoundRobinPool, callPool } = require('../shared/lb');

const NAME = 'product-service';
const PORT = Number(process.env.PORT || config.ports.product[0]);

// All product-service instances share the same product.db (stateless instances behind the load balancer).
const db = openDb('product');
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    category    TEXT NOT NULL DEFAULT 'general',
    price_cents INTEGER NOT NULL CHECK (price_cents > 0),
    stock       INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
`);

const vendorPool = new RoundRobinPool('vendor', config.upstreams.vendor);

const toApi = (p) => ({
  id: p.id,
  tenantId: p.tenant_id,
  name: p.name,
  description: p.description,
  category: p.category,
  price: p.price_cents / 100,
  stock: p.stock,
  createdAt: p.created_at,
  updatedAt: p.updated_at,
});

const productSchema = {
  name: { type: 'string', required: true, min: 2, max: 120 },
  description: { type: 'string', max: 1000, default: '' },
  category: { type: 'string', max: 50, default: 'general' },
  price: { type: 'number', required: true, min: 0.01, max: 10000000 },
  stock: { type: 'int', required: true, min: 0, max: 1000000 },
};

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const getProduct = (id) => (ID_RE.test(id) ? db.prepare('SELECT * FROM products WHERE id = ?').get(id) : undefined);

const app = createApp(NAME, PORT);

// ---------- Internal endpoints (service key only; NOT reachable through the gateway) ----------
// Atomic stock reservation: the WHERE stock >= ? guard makes overselling impossible even with 2 instances.
app.post('/internal/products/:id/reserve', requireServiceKey, asyncHandler(async (req, res) => {
  const { quantity } = validate(req.body, { quantity: { type: 'int', required: true, min: 1, max: 1000 } });
  const info = db.prepare(`UPDATE products SET stock = stock - ?, updated_at = datetime('now') WHERE id = ? AND stock >= ?`).run(quantity, req.params.id, quantity);
  if (!info.changes) {
    if (!getProduct(req.params.id)) throw new HttpError(404, 'Product not found');
    throw new HttpError(409, 'Insufficient stock');
  }
  const p = getProduct(req.params.id);
  res.json({ id: p.id, name: p.name, priceCents: p.price_cents, tenantId: p.tenant_id });
}));

app.post('/internal/products/:id/release', requireServiceKey, asyncHandler(async (req, res) => {
  const { quantity } = validate(req.body, { quantity: { type: 'int', required: true, min: 1, max: 1000 } });
  db.prepare(`UPDATE products SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?`).run(quantity, req.params.id);
  res.json({ ok: true });
}));

// ---------- Public / authenticated CRUD ----------
// CREATE - approved vendors only; tenant comes from the JWT, never from the request body
app.post('/products', authenticate, authorize('vendor'), asyncHandler(async (req, res) => {
  const tenantId = req.user.tenantId;
  const d = validate(req.body, productSchema);

  const r = await callPool(vendorPool, 'GET', `/internal/vendors/${encodeURIComponent(tenantId)}/status`);
  if (r.status === 404) throw new HttpError(403, 'Create your vendor store profile first');
  if (r.status !== 200) throw new HttpError(503, 'Vendor service unavailable');
  if (r.data.status !== 'approved') throw new HttpError(403, `Your store is ${r.data.status}; only approved vendors can list products`);

  const id = crypto.randomUUID();
  db.prepare('INSERT INTO products (id, tenant_id, name, description, category, price_cents, stock) VALUES (?,?,?,?,?,?,?)')
    .run(id, tenantId, d.name, d.description, d.category.toLowerCase(), Math.round(d.price * 100), d.stock);
  res.status(201).json(toApi(getProduct(id)));
}));

// READ (list) - public marketplace browsing with search / filter / sort / pagination
app.get('/products', asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const where = [];
  const params = [];
  if (req.query.q) { where.push('(name LIKE ? OR description LIKE ?)'); const q = `%${String(req.query.q).slice(0, 60)}%`; params.push(q, q); }
  if (req.query.category) { where.push('category = ?'); params.push(String(req.query.category).toLowerCase()); }
  if (req.query.tenantId) { where.push('tenant_id = ?'); params.push(String(req.query.tenantId)); }
  if (req.query.minPrice && Number.isFinite(Number(req.query.minPrice))) { where.push('price_cents >= ?'); params.push(Math.round(Number(req.query.minPrice) * 100)); }
  if (req.query.maxPrice && Number.isFinite(Number(req.query.maxPrice))) { where.push('price_cents <= ?'); params.push(Math.round(Number(req.query.maxPrice) * 100)); }
  if (req.query.inStock === 'true') where.push('stock > 0');
  const sortCol = { price: 'price_cents', name: 'name', created: 'created_at' }[req.query.sort] || 'created_at';
  const dir = req.query.order === 'asc' ? 'ASC' : 'DESC';
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM products ${clause}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM products ${clause} ORDER BY ${sortCol} ${dir}, id LIMIT ? OFFSET ?`).all(...params, limit, offset);
  res.json({ data: rows.map(toApi), page, limit, total, servedBy: res.getHeader('X-Served-By') });
}));

// READ (one)
app.get('/products/:id', asyncHandler(async (req, res) => {
  const p = getProduct(req.params.id);
  if (!p) throw new HttpError(404, 'Product not found');
  res.json(toApi(p));
}));

// UPDATE - only the owning vendor (tenant isolation) or an admin
app.put('/products/:id', authenticate, authorize('vendor', 'admin'), asyncHandler(async (req, res) => {
  const p = getProduct(req.params.id);
  if (!p) throw new HttpError(404, 'Product not found');
  if (req.user.role === 'vendor' && p.tenant_id !== req.user.tenantId) throw new HttpError(403, 'This product belongs to another vendor');
  const d = validate(req.body, productSchema, { partial: true });
  if (!Object.keys(d).length) throw new HttpError(400, 'No updatable fields provided');
  db.prepare(`UPDATE products SET name = ?, description = ?, category = ?, price_cents = ?, stock = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(
      d.name ?? p.name,
      d.description ?? p.description,
      (d.category ?? p.category).toLowerCase(),
      d.price !== undefined ? Math.round(d.price * 100) : p.price_cents,
      d.stock ?? p.stock,
      p.id
    );
  res.json(toApi(getProduct(p.id)));
}));

// DELETE
app.delete('/products/:id', authenticate, authorize('vendor', 'admin'), asyncHandler(async (req, res) => {
  const p = getProduct(req.params.id);
  if (!p) throw new HttpError(404, 'Product not found');
  if (req.user.role === 'vendor' && p.tenant_id !== req.user.tenantId) throw new HttpError(403, 'This product belongs to another vendor');
  db.prepare('DELETE FROM products WHERE id = ?').run(p.id);
  res.status(204).end();
}));

finish(app);
listen(app, NAME, PORT);
