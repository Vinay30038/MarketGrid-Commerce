'use strict';
const config = require('./config');
const { HttpError } = require('./http');

// Round-robin load balancer with active health checks + passive failover.
class RoundRobinPool {
  constructor(name, urls, { initialHealthy = true, healthPath = '/health', intervalMs = 2000 } = {}) {
    this.name = name;
    this.healthPath = healthPath;
    this.intervalMs = intervalMs;
    this.index = 0;
    this.targets = urls.map((url) => ({ url, healthy: initialHealthy, checked: false, served: 0, errors: 0 }));
  }

  // Next healthy target in rotation. If everything looks down, still try one (it may have recovered).
  next() {
    const n = this.targets.length;
    for (let i = 0; i < n; i++) {
      const t = this.targets[this.index++ % n];
      if (t.healthy) return t;
    }
    return this.targets[this.index++ % n] || null;
  }

  markFail(t) { t.healthy = false; t.errors++; }
  markOk(t) { t.healthy = true; t.served++; }

  startHealthChecks() {
    const check = async () => {
      await Promise.all(this.targets.map(async (t) => {
        try {
          const res = await fetch(t.url + this.healthPath, { signal: AbortSignal.timeout(1500) });
          t.healthy = res.ok;
        } catch {
          t.healthy = false;
        }
        t.checked = true;
      }));
    };
    check();
    this.timer = setInterval(check, this.intervalMs);
    this.timer.unref();
  }

  status() {
    return { strategy: 'round-robin', targets: this.targets.map(({ url, healthy, checked, served, errors }) => ({ url, healthy, checked, served, errors })) };
  }
}

// Service-to-service HTTP call that load balances + fails over across a pool.
async function callPool(pool, method, path, { body, headers } = {}, { timeoutMs = 4000 } = {}) {
  for (let attempt = 0; attempt < pool.targets.length; attempt++) {
    const target = pool.next();
    if (!target) break;
    try {
      const res = await fetch(target.url + path, {
        method,
        headers: { 'content-type': 'application/json', 'x-service-key': config.internalKey, ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
      pool.markOk(target);
      return { status: res.status, data };
    } catch (err) {
      pool.markFail(target);
      if (err.name === 'TimeoutError') break; // ambiguous: request may have been processed, don't retry
    }
  }
  throw new HttpError(503, `${pool.name} service unavailable`);
}

module.exports = { RoundRobinPool, callPool };
