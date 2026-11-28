'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');

const BASE_PORT = 4300;
const GW = `http://127.0.0.1:${BASE_PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-test-'));
const env = { ...process.env, BASE_PORT: String(BASE_PORT), DATA_DIR: dataDir, RATE_MAX: '100000', REGISTRY_URL: '', AUTH_RATE_MAX: '100000' };

// load the stack definition with the test env (ports derive from BASE_PORT)
process.env.BASE_PORT = String(BASE_PORT);
const { stack } = require('../scripts/stack');

const procs = new Map();
function start(svc) {
  const p = spawn(process.execPath, [svc.file], { env: { ...env, PORT: String(svc.port) }, stdio: 'ignore' });
  procs.set(svc.name, p);
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, { token, body, raw } = {}) {
  const res = await fetch(GW + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function waitHealthy(expectedTargets = 5) {
  for (let i = 0; i < 80; i++) {
    try {
      const { data } = await api('GET', '/gateway/status');
      const all = Object.values(data.pools).flatMap((p) => p.targets);
      if (all.length === expectedTargets && all.every((t) => t.healthy && t.checked)) return;
    } catch { /* gateway not up yet */ }
    await sleep(250);
  }
  throw new Error('stack did not become healthy in time');
}

let admin, vendorA, vendorB, customer, customer2;

before(async () => {
  stack.forEach(start);
  await waitHealthy();
});

after(() => {
  procs.forEach((p) => p.kill('SIGTERM'));
  setTimeout(() => fs.rmSync(dataDir, { recursive: true, force: true }), 500).unref();
});

const pw = 'Passw0rd!';
async function register(role, name) {
  const r = await api('POST', '/api/auth/register', { body: { name, email: `${name.toLowerCase().replace(/\s/g, '')}@test.com`, password: pw, role } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return { token: r.data.accessToken, refresh: r.data.refreshToken, user: r.data.user };
}

// ------------------------------------------------------------------ JWT / AUTH
test('auth: register, validation, duplicate email', async () => {
  vendorA = await register('vendor', 'Vendor Alpha');
  vendorB = await register('vendor', 'Vendor Beta');
  customer = await register('customer', 'Customer One');
  customer2 = await register('customer', 'Customer Two');
  assert.ok(vendorA.user.tenantId && vendorB.user.tenantId && vendorA.user.tenantId !== vendorB.user.tenantId);
  assert.equal(customer.user.tenantId, null);

  let r = await api('POST', '/api/auth/register', { body: { name: 'X', email: 'bad', password: 'short' } });
  assert.equal(r.status, 400);
  assert.ok(r.data.details.email && r.data.details.password);

  r = await api('POST', '/api/auth/register', { body: { name: 'Dup', email: 'customerone@test.com', password: pw } });
  assert.equal(r.status, 409);

  r = await api('POST', '/api/auth/register', { body: { name: 'Hacker', email: 'h@test.com', password: pw, role: 'admin' } });
  assert.equal(r.status, 400, 'self-registering as admin must be rejected');
});

test('auth: login, /me, wrong password, admin seed', async () => {
  let r = await api('POST', '/api/auth/login', { body: { email: 'admin@marketplace.com', password: 'Admin@12345' } });
  assert.equal(r.status, 200);
  admin = { token: r.data.accessToken, user: r.data.user };
  assert.equal(admin.user.role, 'admin');

  r = await api('GET', '/api/auth/me', { token: customer.token });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.email, 'customerone@test.com');
  assert.equal(r.data.user.password_hash, undefined);

  r = await api('POST', '/api/auth/login', { body: { email: 'customerone@test.com', password: 'WrongPass1' } });
  assert.equal(r.status, 401);
  r = await api('POST', '/api/auth/login', { body: { email: 'nobody@test.com', password: 'WrongPass1' } });
  assert.equal(r.status, 401);
});

test('jwt: missing / tampered / alg=none / wrong-secret / refresh-as-access tokens are rejected', async () => {
  assert.equal((await api('GET', '/api/auth/me')).status, 401);
  assert.equal((await api('GET', '/api/auth/me', { token: 'garbage' })).status, 401);
  assert.equal((await api('GET', '/api/auth/me', { token: customer.token.slice(0, -3) + 'abc' })).status, 401);

  const decoded = jwt.decode(customer.token);
  const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url') + '.' + Buffer.from(JSON.stringify({ ...decoded, role: 'admin' })).toString('base64url') + '.';
  assert.equal((await api('GET', '/api/auth/users', { token: none })).status, 401);

  const forged = jwt.sign({ ...decoded, role: 'admin' }, 'some-other-secret');
  assert.equal((await api('GET', '/api/auth/users', { token: forged })).status, 401);

  assert.equal((await api('GET', '/api/auth/me', { token: customer.refresh })).status, 401, 'refresh token must not work as access token');
});

test('jwt: role-based access (RBAC)', async () => {
  assert.equal((await api('GET', '/api/auth/users', { token: customer.token })).status, 403);
  assert.equal((await api('GET', '/api/auth/users', { token: admin.token })).status, 200);
});

test('jwt: refresh token rotation + reuse detection + logout', async () => {
  const u = await register('customer', 'Rotate Me');
  let r = await api('POST', '/api/auth/refresh', { body: { refreshToken: u.refresh } });
  assert.equal(r.status, 200);
  const newRefresh = r.data.refreshToken;
  assert.notEqual(newRefresh, u.refresh);

  r = await api('POST', '/api/auth/refresh', { body: { refreshToken: u.refresh } }); // reuse of old token
  assert.equal(r.status, 401);
  r = await api('POST', '/api/auth/refresh', { body: { refreshToken: newRefresh } }); // family revoked
  assert.equal(r.status, 401);

  const v = await register('customer', 'Logout Me');
  assert.equal((await api('POST', '/api/auth/logout', { body: { refreshToken: v.refresh } })).status, 204);
  assert.equal((await api('POST', '/api/auth/refresh', { body: { refreshToken: v.refresh } })).status, 401);
});

test('auth: account lockout after repeated failed logins', async () => {
  await register('customer', 'Lock Me');
  for (let i = 0; i < 5; i++) await api('POST', '/api/auth/login', { body: { email: 'lockme@test.com', password: 'Wrong1234' } });
  const r = await api('POST', '/api/auth/login', { body: { email: 'lockme@test.com', password: pw } });
  assert.equal(r.status, 429);
});

// ------------------------------------------------------------------ MICROSERVICES: vendor + tenant rules
let productA;
test('vendor mgmt: profile, approval gate, tenant rules', async () => {
  let r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Early', price: 5, stock: 1 } });
  assert.equal(r.status, 403, 'no vendor profile yet');

  r = await api('POST', '/api/vendors', { token: customer.token, body: { storeName: 'Nope', contactEmail: 'n@x.com' } });
  assert.equal(r.status, 403);

  r = await api('POST', '/api/vendors', { token: vendorA.token, body: { storeName: 'Alpha Store', description: 'Gadgets', contactEmail: 'alpha@store.com' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.status, 'pending');
  assert.equal(r.data.tenantId, vendorA.user.tenantId);
  assert.equal((await api('POST', '/api/vendors', { token: vendorA.token, body: { storeName: 'Alpha 2', contactEmail: 'a@x.com' } })).status, 409);

  r = await api('POST', '/api/vendors', { token: vendorB.token, body: { storeName: 'Beta Store', contactEmail: 'beta@store.com' } });
  assert.equal(r.status, 201);

  r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Early', price: 5, stock: 1 } });
  assert.equal(r.status, 403, 'pending vendor cannot list products');

  assert.equal((await api('PATCH', `/api/vendors/${vendorA.user.tenantId}/status`, { token: vendorA.token, body: { status: 'approved' } })).status, 403, 'vendor cannot self-approve');
  for (const v of [vendorA, vendorB]) {
    r = await api('PATCH', `/api/vendors/${v.user.tenantId}/status`, { token: admin.token, body: { status: 'approved' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'approved');
  }
  r = await api('GET', '/api/vendors');
  assert.equal(r.status, 200);
  assert.equal(r.data.total, 2);

  r = await api('PUT', `/api/vendors/${vendorA.user.tenantId}`, { token: vendorB.token, body: { description: 'hijack' } });
  assert.equal(r.status, 403);
  r = await api('PUT', `/api/vendors/${vendorA.user.tenantId}`, { token: vendorA.token, body: { description: 'Best gadgets' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.description, 'Best gadgets');
});

// ------------------------------------------------------------------ CRUD (products)
test('CRUD: create / read / update / delete a product', async () => {
  let r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Wireless Mouse', description: 'Ergonomic', category: 'Electronics', price: 19.99, stock: 50 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  productA = r.data;
  assert.equal(productA.tenantId, vendorA.user.tenantId);
  assert.equal(productA.price, 19.99);
  assert.equal(productA.category, 'electronics');

  r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Mechanical Keyboard', category: 'electronics', price: 79, stock: 10, tenantId: 'forged-tenant' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.tenantId, vendorA.user.tenantId, 'tenantId in body must be ignored');

  r = await api('GET', `/api/products/${productA.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.name, 'Wireless Mouse');

  r = await api('PUT', `/api/products/${productA.id}`, { token: vendorA.token, body: { price: 24.5, stock: 40 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.price, 24.5);
  assert.equal(r.data.stock, 40);
  assert.equal(r.data.name, 'Wireless Mouse');

  const tmp = (await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Temp Item', price: 1, stock: 1 } })).data;
  assert.equal((await api('DELETE', `/api/products/${tmp.id}`, { token: vendorA.token })).status, 204);
  assert.equal((await api('GET', `/api/products/${tmp.id}`)).status, 404);
  assert.equal((await api('DELETE', `/api/products/${tmp.id}`, { token: vendorA.token })).status, 404);
});

test('CRUD: validation, list filters, pagination, SQL-injection attempt', async () => {
  let r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Bad', price: -5, stock: 1 } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Bad', price: 5, stock: 1.5 } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/products', { token: vendorA.token, body: { price: 5, stock: 1 } });
  assert.equal(r.status, 400);

  await api('POST', '/api/products', { token: vendorB.token, body: { name: 'Yoga Mat', category: 'fitness', price: 30, stock: 20 } });

  r = await api('GET', '/api/products?limit=2&page=1');
  assert.equal(r.status, 200);
  assert.equal(r.data.data.length, 2);
  assert.equal(r.data.total, 3);
  r = await api('GET', '/api/products?category=fitness');
  assert.equal(r.data.total, 1);
  r = await api('GET', '/api/products?q=mouse');
  assert.equal(r.data.total, 1);
  r = await api('GET', `/api/products?tenantId=${vendorB.user.tenantId}`);
  assert.equal(r.data.total, 1);
  r = await api('GET', '/api/products?sort=price&order=asc');
  assert.deepEqual(r.data.data.map((p) => p.price), [24.5, 30, 79]);
  r = await api('GET', "/api/products?q=' OR 1=1 --");
  assert.equal(r.status, 200);
  assert.equal(r.data.total, 0);
});

test('multi-tenancy: a vendor cannot touch another vendor\'s products', async () => {
  const bProd = (await api('GET', `/api/products?tenantId=${vendorB.user.tenantId}`)).data.data[0];
  assert.equal((await api('PUT', `/api/products/${bProd.id}`, { token: vendorA.token, body: { price: 1 } })).status, 403);
  assert.equal((await api('DELETE', `/api/products/${bProd.id}`, { token: vendorA.token })).status, 403);
  assert.equal((await api('PUT', `/api/products/${productA.id}`, { token: customer.token, body: { price: 1 } })).status, 403);
  assert.equal((await api('POST', '/api/products', { token: customer.token, body: { name: 'Nope', price: 1, stock: 1 } })).status, 403);
  assert.equal((await api('PUT', `/api/products/${productA.id}`, { body: { price: 1 } })).status, 401);
  assert.equal((await api('PUT', `/api/products/${bProd.id}`, { token: admin.token, body: { stock: 21 } })).status, 200, 'admin may edit any product');
});

test('security: internal endpoints are not reachable through the gateway', async () => {
  const r = await api('POST', `/api/products/internal/${productA.id}/reserve`, { body: { quantity: 1 } });
  assert.ok([401, 404].includes(r.status));
  const direct = await fetch(`http://127.0.0.1:${BASE_PORT + 3}/internal/products/${productA.id}/reserve`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quantity: 1 }),
  });
  assert.equal(direct.status, 401, 'no service key -> rejected');
});

// ------------------------------------------------------------------ LOAD BALANCING
test('load balancing: requests are spread round-robin over both product-service instances', async () => {
  const counts = {};
  for (let i = 0; i < 12; i++) {
    const r = await api('GET', '/api/products');
    assert.equal(r.status, 200);
    const by = r.headers.get('x-served-by');
    counts[by] = (counts[by] || 0) + 1;
  }
  console.log('      distribution over 12 requests:', counts);
  assert.equal(Object.keys(counts).length, 2);
  assert.ok(Object.values(counts).every((c) => c === 6), 'strict round-robin -> 6/6');
});

test('load balancing: failover when an instance dies, and recovery when it returns', async () => {
  procs.get('product-service-2').kill('SIGKILL');
  await sleep(300);
  const served = new Set();
  for (let i = 0; i < 10; i++) {
    const r = await api('GET', '/api/products');
    assert.equal(r.status, 200, 'no request may fail while one instance is down');
    served.add(r.headers.get('x-served-by'));
  }
  assert.equal(served.size, 1);
  assert.ok([...served][0].endsWith(String(BASE_PORT + 3)));
  // writes must also keep working
  const w = await api('PUT', `/api/products/${productA.id}`, { token: vendorA.token, body: { stock: 40 } });
  assert.equal(w.status, 200);

  start(stack.find((s) => s.name === 'product-service-2'));
  await waitHealthy();
  const after = new Set();
  for (let i = 0; i < 6; i++) after.add((await api('GET', '/api/products')).headers.get('x-served-by'));
  assert.equal(after.size, 2, 'recovered instance receives traffic again');
});

// ------------------------------------------------------------------ ORDERS (inter-service: order -> product via LB)
let order;
test('orders: place order, stock reserved, totals right', async () => {
  let r = await api('POST', '/api/orders', { token: customer.token, body: { items: [{ productId: productA.id, quantity: 3 }] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  order = r.data;
  assert.equal(order.status, 'pending');
  assert.equal(order.total, 73.5);
  assert.equal((await api('GET', `/api/products/${productA.id}`)).data.stock, 37);

  assert.equal((await api('POST', '/api/orders', { body: { items: [] } })).status, 401);
  assert.equal((await api('POST', '/api/orders', { token: vendorA.token, body: { items: [{ productId: productA.id, quantity: 1 }] } })).status, 403);
  assert.equal((await api('POST', '/api/orders', { token: customer.token, body: { items: [] } })).status, 400);
});

test('orders: insufficient stock / unknown product -> nothing is reserved (compensation)', async () => {
  const bProd = (await api('GET', `/api/products?tenantId=${vendorB.user.tenantId}`)).data.data[0];
  const before = (await api('GET', `/api/products/${productA.id}`)).data.stock;
  let r = await api('POST', '/api/orders', { token: customer.token, body: { items: [{ productId: productA.id, quantity: 2 }, { productId: bProd.id, quantity: 9999 }] } });
  assert.equal(r.status, 400); // quantity validation (max 100)
  r = await api('POST', '/api/orders', { token: customer.token, body: { items: [{ productId: productA.id, quantity: 2 }, { productId: bProd.id, quantity: 100 }] } });
  assert.equal(r.status, 409);
  assert.equal((await api('GET', `/api/products/${productA.id}`)).data.stock, before, 'first item was released again');
  r = await api('POST', '/api/orders', { token: customer.token, body: { items: [{ productId: 'does-not-exist', quantity: 1 }] } });
  assert.equal(r.status, 404);
});

test('orders: visibility rules (customer / vendor / admin)', async () => {
  assert.equal((await api('GET', `/api/orders/${order.id}`, { token: customer.token })).status, 200);
  assert.equal((await api('GET', `/api/orders/${order.id}`, { token: customer2.token })).status, 404);
  assert.equal((await api('GET', `/api/orders/${order.id}`, { token: vendorA.token })).status, 200);
  assert.equal((await api('GET', `/api/orders/${order.id}`, { token: vendorB.token })).status, 404);
  assert.equal((await api('GET', '/api/orders', { token: customer2.token })).data.total, 0);
  assert.equal((await api('GET', '/api/orders', { token: vendorA.token })).data.total, 1);
  assert.equal((await api('GET', '/api/orders', { token: vendorB.token })).data.total, 0);
  assert.equal((await api('GET', '/api/orders', { token: admin.token })).data.total, 1);
});

test('orders: status workflow, cancel restocks, delete', async () => {
  assert.equal((await api('PATCH', `/api/orders/${order.id}/status`, { token: customer.token, body: { status: 'shipped' } })).status, 403);
  assert.equal((await api('PATCH', `/api/orders/${order.id}/status`, { token: vendorA.token, body: { status: 'delivered' } })).status, 409);
  assert.equal((await api('PATCH', `/api/orders/${order.id}/status`, { token: vendorB.token, body: { status: 'confirmed' } })).status, 404);
  assert.equal((await api('PATCH', `/api/orders/${order.id}/status`, { token: vendorA.token, body: { status: 'confirmed' } })).data.status, 'confirmed');

  const r = await api('PATCH', `/api/orders/${order.id}/status`, { token: vendorA.token, body: { status: 'cancelled' } });
  assert.equal(r.data.status, 'cancelled');
  assert.equal((await api('GET', `/api/products/${productA.id}`)).data.stock, 40, 'stock restored after cancel');

  const o2 = (await api('POST', '/api/orders', { token: customer.token, body: { items: [{ productId: productA.id, quantity: 1 }] } })).data;
  assert.equal((await api('PATCH', `/api/orders/${o2.id}/status`, { token: customer.token, body: { status: 'cancelled' } })).status, 200);
  assert.equal((await api('DELETE', `/api/orders/${o2.id}`, { token: customer.token })).status, 403);
  assert.equal((await api('DELETE', `/api/orders/${o2.id}`, { token: admin.token })).status, 204);
});

test('concurrency: parallel orders can never oversell stock', async () => {
  const p = (await api('POST', '/api/products', { token: vendorA.token, body: { name: 'Limited Edition', price: 10, stock: 5 } })).data;
  const results = await Promise.all(
    Array.from({ length: 12 }, () => api('POST', '/api/orders', { token: customer2.token, body: { items: [{ productId: p.id, quantity: 1 }] } }))
  );
  const ok = results.filter((r) => r.status === 201).length;
  const rejected = results.filter((r) => r.status === 409).length;
  assert.equal(ok, 5);
  assert.equal(rejected, 7);
  assert.equal((await api('GET', `/api/products/${p.id}`)).data.stock, 0);
});

test('gateway: unknown route and invalid JSON handled cleanly', async () => {
  assert.equal((await api('GET', '/api/nothing')).status, 404);
  const res = await fetch(`${GW}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json' });
  assert.equal(res.status, 400);
});
