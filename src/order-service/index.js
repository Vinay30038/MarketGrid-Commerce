'use strict';
const crypto = require('crypto');
const config = require('../shared/config');
const { openDb } = require('../shared/db');
const { HttpError, asyncHandler, createApp, finish, listen, paginate } = require('../shared/http');
const { validate } = require('../shared/validate');
const { authenticate, authorize } = require('../shared/jwt');
const { RoundRobinPool, callPool } = require('../shared/lb');

const NAME = 'order-service';
const PORT = Number(process.env.PORT || config.ports.order);

const db = openDb('order');
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id          TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','shipped','delivered','cancelled')),
    total_cents INTEGER NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id         TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id       TEXT NOT NULL,
    tenant_id        TEXT NOT NULL,
    name             TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    quantity         INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
  CREATE INDEX IF NOT EXISTS idx_items_tenant ON order_items(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
`);

// order-service -> product-service calls go through the same round-robin pool (load balanced + failover)
const productPool = new RoundRobinPool('product', config.upstreams.product);
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

const TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
};

const itemsOf = (orderId) => db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId);

// Vendors only see the line items that belong to their own tenant.
function toApi(order, viewer) {
  let items = itemsOf(order.id);
  if (viewer.role === 'vendor') items = items.filter((i) => i.tenant_id === viewer.tenantId);
  return {
    id: order.id,
    customerId: order.customer_id,
    status: order.status,
    total: order.total_cents / 100,
    items: items.map((i) => ({
      productId: i.product_id,
      tenantId: i.tenant_id,
      name: i.name,
      unitPrice: i.unit_price_cents / 100,
      quantity: i.quantity,
    })),
    createdAt: order.created_at,
    updatedAt: order.updated_at,
  };
}

const releaseStock = (items) =>
  Promise.allSettled(items.map((i) => callPool(productPool, 'POST', `/internal/products/${encodeURIComponent(i.product_id ?? i.productId)}/release`, { body: { quantity: i.quantity } })));

function canView(order, viewer) {
  if (viewer.role === 'admin') return true;
  if (viewer.role === 'customer') return order.customer_id === viewer.id;
  if (viewer.role === 'vendor') return !!db.prepare('SELECT 1 FROM order_items WHERE order_id = ? AND tenant_id = ?').get(order.id, viewer.tenantId);
  return false;
}

function loadOrder(id, viewer) {
  const order = ID_RE.test(id) ? db.prepare('SELECT * FROM orders WHERE id = ?').get(id) : undefined;
  // 404 (not 403) when not visible, so ids of other people's orders are not revealed
  if (!order || !canView(order, viewer)) throw new HttpError(404, 'Order not found');
  return order;
}

const app = createApp(NAME, PORT);

// CREATE - customer places an order; stock is reserved atomically in product-service
app.post('/orders', authenticate, authorize('customer'), asyncHandler(async (req, res) => {
  const body = req.body;
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20) {
    throw new HttpError(400, 'items must be an array with 1 to 20 entries');
  }
  const merged = new Map(); // merge duplicate product lines
  for (const raw of body.items) {
    const it = validate(raw, {
      productId: { type: 'string', required: true, pattern: ID_RE, message: 'is not a valid product id' },
      quantity: { type: 'int', required: true, min: 1, max: 100 },
    });
    merged.set(it.productId, (merged.get(it.productId) || 0) + it.quantity);
  }

  const reserved = [];
  try {
    for (const [productId, quantity] of merged) {
      const r = await callPool(productPool, 'POST', `/internal/products/${encodeURIComponent(productId)}/reserve`, { body: { quantity } });
      if (r.status === 404) throw new HttpError(404, `Product ${productId} not found`);
      if (r.status === 409) throw new HttpError(409, `Insufficient stock for product ${productId}`);
      if (r.status !== 200) throw new HttpError(502, 'Product service error');
      reserved.push({ productId, quantity, name: r.data.name, priceCents: r.data.priceCents, tenantId: r.data.tenantId });
    }
    const orderId = crypto.randomUUID();
    const total = reserved.reduce((s, i) => s + i.priceCents * i.quantity, 0);
    db.transaction(() => {
      db.prepare('INSERT INTO orders (id, customer_id, total_cents) VALUES (?,?,?)').run(orderId, req.user.id, total);
      const ins = db.prepare('INSERT INTO order_items (order_id, product_id, tenant_id, name, unit_price_cents, quantity) VALUES (?,?,?,?,?,?)');
      for (const i of reserved) ins.run(orderId, i.productId, i.tenantId, i.name, i.priceCents, i.quantity);
    })();
    res.status(201).json(toApi(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId), req.user));
  } catch (err) {
    await releaseStock(reserved); // compensate: give back whatever was reserved
    throw err;
  }
}));

// READ (list) - customer: own orders | vendor: orders containing their products | admin: all
app.get('/orders', authenticate, asyncHandler(async (req, res) => {
  const { page, limit, offset } = paginate(req.query);
  const u = req.user;
  const where = [];
  const params = [];
  if (u.role === 'customer') { where.push('customer_id = ?'); params.push(u.id); }
  if (u.role === 'vendor') { where.push('id IN (SELECT order_id FROM order_items WHERE tenant_id = ?)'); params.push(u.tenantId || ''); }
  if (['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'].includes(req.query.status)) { where.push('status = ?'); params.push(req.query.status); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM orders ${clause}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM orders ${clause} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`).all(...params, limit, offset);
  res.json({ data: rows.map((o) => toApi(o, u)), page, limit, total });
}));

// READ (one)
app.get('/orders/:id', authenticate, asyncHandler(async (req, res) => {
  res.json(toApi(loadOrder(req.params.id, req.user), req.user));
}));

// UPDATE - status workflow. Customer may only cancel their own pending order; vendor/admin move it forward.
app.patch('/orders/:id/status', authenticate, asyncHandler(async (req, res) => {
  const { status } = validate(req.body, { status: { type: 'string', required: true, enum: Object.keys(TRANSITIONS) } });
  const order = loadOrder(req.params.id, req.user);
  if (req.user.role === 'customer' && !(status === 'cancelled' && order.status === 'pending')) {
    throw new HttpError(403, 'Customers can only cancel their own pending orders');
  }
  if (!TRANSITIONS[order.status].includes(status)) {
    throw new HttpError(409, `Cannot change status from ${order.status} to ${status}`);
  }
  // compare-and-set so two concurrent updates cannot both succeed
  const info = db.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = ?`).run(status, order.id, order.status);
  if (!info.changes) throw new HttpError(409, 'Order was modified concurrently, please retry');
  if (status === 'cancelled') await releaseStock(itemsOf(order.id)); // restock
  res.json(toApi(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id), req.user));
}));

// DELETE - admin only (hard delete, e.g. test/spam orders). Active orders must be cancelled first.
app.delete('/orders/:id', authenticate, authorize('admin'), asyncHandler(async (req, res) => {
  const order = loadOrder(req.params.id, req.user);
  if (!['cancelled', 'delivered'].includes(order.status)) throw new HttpError(409, 'Only cancelled or delivered orders can be deleted');
  db.prepare('DELETE FROM orders WHERE id = ?').run(order.id);
  res.status(204).end();
}));

finish(app);
listen(app, NAME, PORT);
