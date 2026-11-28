'use strict';
const { HttpError } = require('./http');

// Tiny schema validator. Only fields listed in the schema are returned
// (unknown fields are dropped -> protects against mass-assignment).
// rule: { type: 'string'|'number'|'int', required, min, max, pattern, enum, default }
function validate(body, schema, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  const errors = {};
  const value = {};

  for (const [key, rule] of Object.entries(schema)) {
    let v = body[key];
    const missing = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (missing) {
      if (rule.required && !partial) errors[key] = 'is required';
      else if (rule.default !== undefined && !partial) value[key] = rule.default;
      continue;
    }

    if (rule.type === 'string') {
      if (typeof v !== 'string') { errors[key] = 'must be a string'; continue; }
      v = v.trim();
      if (rule.min && v.length < rule.min) { errors[key] = `must be at least ${rule.min} characters`; continue; }
      if (rule.max && v.length > rule.max) { errors[key] = `must be at most ${rule.max} characters`; continue; }
      if (rule.pattern && !rule.pattern.test(v)) { errors[key] = rule.message || 'has an invalid format'; continue; }
      if (rule.enum && !rule.enum.includes(v)) { errors[key] = `must be one of: ${rule.enum.join(', ')}`; continue; }
    } else if (rule.type === 'number' || rule.type === 'int') {
      if (typeof v !== 'number' || !Number.isFinite(v)) { errors[key] = 'must be a number'; continue; }
      if (rule.type === 'int' && !Number.isInteger(v)) { errors[key] = 'must be an integer'; continue; }
      if (rule.min !== undefined && v < rule.min) { errors[key] = `must be >= ${rule.min}`; continue; }
      if (rule.max !== undefined && v > rule.max) { errors[key] = `must be <= ${rule.max}`; continue; }
    }
    value[key] = v;
  }

  if (Object.keys(errors).length) throw new HttpError(400, 'Validation failed', errors);
  return value;
}

module.exports = { validate };
