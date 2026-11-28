'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

// Uses Node's BUILT-IN SQLite (node:sqlite, Node 22.13+). No native compilation, nothing to install.
// This file adds a tiny wrapper so the services can use a simple API:
//   db.exec(sql), db.prepare(sql).run/get/all(...params), db.transaction(fn)()
// One SQLite file per service ("database per service" pattern).
// WAL + busy_timeout lets the 2 product-service instances share product.db safely.

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  throw new Error('This project needs Node.js 22.13 or newer (built-in SQLite). Install the LTS version from https://nodejs.org');
}

// Make constraint errors look like err.code === 'SQLITE_CONSTRAINT...' (what the services check for).
function tagError(err) {
  if (err && typeof err.errcode === 'number' && (err.errcode & 0xff) === 19) err.code = 'SQLITE_CONSTRAINT';
  return err;
}

function wrapStatement(stmt) {
  const guard = (fn) => (...args) => {
    try { return fn.apply(stmt, args); } catch (e) { throw tagError(e); }
  };
  return { run: guard(stmt.run), get: guard(stmt.get), all: guard(stmt.all) };
}

function openDb(name) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const raw = new DatabaseSync(path.join(config.dataDir, `${name}.db`));
  raw.exec('PRAGMA busy_timeout = 5000'); // FIRST: so two instances starting together wait instead of failing
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');

  return {
    exec: (sql) => { try { raw.exec(sql); } catch (e) { throw tagError(e); } },
    prepare: (sql) => wrapStatement(raw.prepare(sql)),
    transaction: (fn) => (...args) => {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn(...args);
        raw.exec('COMMIT');
        return result;
      } catch (e) {
        try { raw.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw tagError(e);
      }
    },
  };
}

module.exports = { openDb };
