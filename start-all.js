'use strict';
// Starts the whole system (6 processes) with one command:  npm start
const { spawn } = require('child_process');
const { stack: services, registry } = require('./stack');
const stack = [registry, ...services];

const children = [];
let shuttingDown = false;

for (const svc of stack) {
  const child = spawn(process.execPath, [svc.file], {
    env: { ...process.env, PORT: String(svc.port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pipe = (stream, out) => stream.on('data', (d) => out.write(d));
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    if (!shuttingDown) console.error(`!! ${svc.name} exited with code ${code}`);
  });
  children.push(child);
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nStopping all services...');
  children.forEach((c) => c.kill('SIGTERM'));
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

setTimeout(() => {
  console.log('\n=====================================================');
  console.log(' Marketplace is up. Use ONLY the gateway: http://localhost:' + services[services.length - 1].port);
  console.log(' Admin login : admin@marketplace.com / Admin@12345');
  console.log(' Registry   : http://localhost:' + registry.port + '   (Eureka-style dashboard)');
  console.log(' LB status   : http://localhost:' + services[services.length - 1].port + '/gateway/status');
  console.log('=====================================================\n');
}, 1500);
