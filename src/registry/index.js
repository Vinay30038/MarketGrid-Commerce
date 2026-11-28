'use strict';
// Eureka-style SERVICE REGISTRY + dashboard (default port 8761, same as Netflix Eureka).
// Services register on start, send a heartbeat every 5s. No heartbeat for 15s -> DOWN, 60s -> removed.
const config = require('../shared/config');
const { HttpError, asyncHandler, createApp, finish, listen } = require('../shared/http');

const NAME = 'service-registry';
const PORT = Number(process.env.PORT || config.ports.registry);
const DOWN_AFTER_MS = 15000;
const REMOVE_AFTER_MS = 60000;

const instances = new Map(); // instanceId -> record

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const statusOf = (i) => (Date.now() - i.lastHeartbeat > DOWN_AFTER_MS ? 'DOWN' : 'UP');

setInterval(() => {
  for (const [id, i] of instances) if (Date.now() - i.lastHeartbeat > REMOVE_AFTER_MS) instances.delete(id);
}, 5000).unref();

const app = createApp(NAME, PORT);

// Register (Eureka: POST /eureka/apps/{APP})
app.post('/eureka/apps/:app', (req, res) => {
  const b = req.body || {};
  const port = Number(b.port);
  if (!b.instanceId || !Number.isInteger(port)) throw new HttpError(400, 'instanceId and port are required');
  const app_ = req.params.app.toUpperCase().slice(0, 60);
  instances.set(String(b.instanceId).slice(0, 80), {
    app: app_, instanceId: String(b.instanceId).slice(0, 80), host: String(b.host || 'localhost').slice(0, 80), port,
    registeredAt: Date.now(), lastHeartbeat: Date.now(),
  });
  res.status(204).end();
});

// Heartbeat (Eureka: PUT /eureka/apps/{APP}/{ID})
app.put('/eureka/apps/:app/:id', (req, res) => {
  const i = instances.get(req.params.id);
  if (!i) throw new HttpError(404, 'Instance not registered');
  i.lastHeartbeat = Date.now();
  res.status(200).end();
});

// Deregister
app.delete('/eureka/apps/:app/:id', (req, res) => {
  instances.delete(req.params.id);
  res.status(200).end();
});

// All registered apps as JSON (Eureka: GET /eureka/apps)
app.get('/eureka/apps', (req, res) => {
  const apps = {};
  for (const i of instances.values()) (apps[i.app] ||= []).push({ instanceId: i.instanceId, host: i.host, port: i.port, status: statusOf(i), url: `http://${i.host}:${i.port}`, lastHeartbeatSecondsAgo: Math.round((Date.now() - i.lastHeartbeat) / 1000) });
  res.json({ applications: Object.entries(apps).map(([name, list]) => ({ name, instances: list })) });
});

// Dashboard (like Eureka's home page)
app.get('/', (req, res) => {
  const list = [...instances.values()].sort((a, b) => a.app.localeCompare(b.app) || a.port - b.port);
  const byApp = {};
  list.forEach((i) => (byApp[i.app] ||= []).push(i));
  const rows = Object.entries(byApp).map(([name, arr]) => `
    <tr><td><b>${esc(name)}</b></td><td class="n">${arr.length}</td><td>${arr.map((i) => {
      const st = statusOf(i);
      return `<a href="http://${esc(i.host)}:${i.port}/health" target="_blank">${esc(i.instanceId)}</a> <span class="${st}">${st}</span>`;
    }).join('<br>')}</td></tr>`).join('') || '<tr><td colspan="3">No instances available</td></tr>';
  const up = list.filter((i) => statusOf(i) === 'UP').length;
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5">
<title>Service Registry (Eureka-style)</title>
<style>body{font-family:Arial,sans-serif;margin:0;background:#f4f4f4}header{background:#1f3a5f;color:#fff;padding:14px 24px;font-size:22px}
main{padding:24px}h2{background:#6db33f;color:#fff;margin:0;padding:8px 12px;font-size:17px}
table{border-collapse:collapse;width:100%;background:#fff;margin-bottom:24px}th,td{border:1px solid #ddd;padding:8px 12px;text-align:left;vertical-align:top}
th{background:#eee}td.n{width:90px;text-align:center}.UP{color:#fff;background:#2e8b2e;padding:1px 8px;border-radius:3px;font-size:12px}
.DOWN{color:#fff;background:#c0392b;padding:1px 8px;border-radius:3px;font-size:12px}a{color:#0366d6}</style></head>
<body><header>Service Registry &nbsp;<small style="font-size:13px">(Eureka-style) &middot; auto-refreshes every 5s</small></header><main>
<h2>System Status</h2><table><tr><th>Registry port</th><td>${PORT}</td><th>Instances UP</th><td>${up} / ${list.length}</td></tr></table>
<h2>Instances currently registered</h2>
<table><tr><th>Application</th><th>Instances</th><th>Instance ids (status)</th></tr>${rows}</table>
<p>JSON: <a href="/eureka/apps">/eureka/apps</a></p></main></body></html>`);
});

finish(app);
listen(app, NAME, PORT, { register: false });
