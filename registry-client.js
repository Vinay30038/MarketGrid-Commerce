'use strict';
const config = require('./config');

// Registers this service with the registry and sends a heartbeat every 5s.
// If the registry is down/disabled the service simply keeps working (it retries on the next beat).
function registerWithRegistry(name, port) {
  const base = config.registryUrl;
  if (!base) return;
  const app = encodeURIComponent(name.toUpperCase());
  const instanceId = `${name}:${port}`;
  const post = () => fetch(`${base}/eureka/apps/${app}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId, host: 'localhost', port }), signal: AbortSignal.timeout(1500),
  }).then(() => undefined);
  const beat = async () => {
    try {
      const r = await fetch(`${base}/eureka/apps/${app}/${encodeURIComponent(instanceId)}`, { method: 'PUT', signal: AbortSignal.timeout(1500) });
      if (r.status === 404) await post();
    } catch { /* registry unavailable: try again next beat */ }
  };
  post().catch(() => {});
  setInterval(beat, 5000).unref();
  const bye = () => fetch(`${base}/eureka/apps/${app}/${encodeURIComponent(instanceId)}`, { method: 'DELETE', signal: AbortSignal.timeout(500) }).catch(() => {});
  return bye;
}
module.exports = { registerWithRegistry };
