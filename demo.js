'use strict';
// Live demo for the viva:  npm start (one terminal)  ->  npm run demo (another terminal)
const GW = process.env.GATEWAY_URL || 'http://localhost:3000';

async function call(method, path, { token, body } = {}) {
  const res = await fetch(GW + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null, servedBy: res.headers.get('x-served-by') };
}
const step = (t) => console.log(`\n=== ${t}`);

(async () => {
  const run = Date.now().toString(36);
  step('1. Admin login (JWT issued)');
  const admin = await call('POST', '/api/auth/login', { body: { email: 'admin@marketplace.com', password: 'Admin@12345' } });
  console.log('status', admin.status, '| role:', admin.data.user.role, '| token expires in', admin.data.expiresIn, 'sec');

  step('2. Vendor registers -> gets own tenant, creates store (pending)');
  const v = await call('POST', '/api/auth/register', { body: { name: 'Demo Vendor', email: `vendor-${run}@demo.com`, password: 'Passw0rd!', role: 'vendor' } });
  await call('POST', '/api/vendors', { token: v.data.accessToken, body: { storeName: `Demo Store ${run}`, contactEmail: 'store@demo.com' } });
  const early = await call('POST', '/api/products', { token: v.data.accessToken, body: { name: 'Too early', price: 1, stock: 1 } });
  console.log('tenant:', v.data.user.tenantId, '| add product before approval ->', early.status, early.data.error);

  step('3. Admin approves vendor -> vendor can now add products');
  await call('PATCH', `/api/vendors/${v.data.user.tenantId}/status`, { token: admin.data.accessToken, body: { status: 'approved' } });

  step('4. CRUD on products');
  const created = await call('POST', '/api/products', { token: v.data.accessToken, body: { name: 'Wireless Mouse', category: 'electronics', price: 19.99, stock: 50 } });
  console.log('CREATE', created.status, created.data.id);
  const upd = await call('PUT', `/api/products/${created.data.id}`, { token: v.data.accessToken, body: { price: 24.5 } });
  console.log('UPDATE', upd.status, 'new price', upd.data.price);
  console.log('READ  ', (await call('GET', `/api/products/${created.data.id}`)).status);

  step('5. LOAD BALANCING - 10 requests to the same URL, who answered?');
  const hits = {};
  for (let i = 1; i <= 10; i++) {
    const r = await call('GET', '/api/products');
    hits[r.servedBy] = (hits[r.servedBy] || 0) + 1;
    console.log(`request ${String(i).padStart(2)} -> served by ${r.servedBy}`);
  }
  console.log('totals:', hits);

  step('6. Customer orders -> stock is reserved (order-service calls product-service through the LB)');
  const c = await call('POST', '/api/auth/register', { body: { name: 'Demo Customer', email: `cust-${run}@demo.com`, password: 'Passw0rd!' } });
  const o = await call('POST', '/api/orders', { token: c.data.accessToken, body: { items: [{ productId: created.data.id, quantity: 2 }] } });
  console.log('ORDER', o.status, 'total', o.data.total, '| stock now', (await call('GET', `/api/products/${created.data.id}`)).data.stock, '(was 50)');

  step('7. Security checks');
  console.log('no token            ->', (await call('GET', '/api/auth/me')).status);
  console.log('customer -> admin API ->', (await call('GET', '/api/auth/users', { token: c.data.accessToken })).status);
  console.log('customer creates product ->', (await call('POST', '/api/products', { token: c.data.accessToken, body: { name: 'x', price: 1, stock: 1 } })).status);

  console.log('\nDone. Load balancer status: ' + GW + '/gateway/status');
})().catch((e) => { console.error('Demo failed. Is `npm start` running?', e.message); process.exit(1); });
