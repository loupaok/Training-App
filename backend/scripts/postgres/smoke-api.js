/**
 * Read-only API smoke test for a locally running PostgreSQL backend.
 * Start the backend with DB_DIALECT=postgres on POSTGRES_SMOKE_PORT first.
 *
 * Usage: npm run smoke:postgres
 */
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();

const baseUrl = `http://localhost:${Number(process.env.POSTGRES_SMOKE_PORT || 5011)}`;
const secret = process.env.JWT_SECRET;
if (!secret) throw new Error('JWT_SECRET is required for the protected API smoke test.');

const pool = createPostgresPool();

async function getUser(role) {
  const { rows } = await pool.query(
    'SELECT id, email, role FROM users WHERE role = $1 AND is_active = 1 ORDER BY id LIMIT 1',
    [role],
  );
  if (!rows[0]) throw new Error(`No active ${role} account exists in PostgreSQL.`);
  return rows[0];
}

async function request(path, user = null) {
  const token = user ? jwt.sign({ id: user.id, email: user.email, role: user.role }, secret, { expiresIn: '5m' }) : null;
  const response = await fetch(`${baseUrl}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${await response.text()}`);
  return response;
}

try {
  const [client, admin] = await Promise.all([getUser('client'), getUser('admin')]);
  const checks = [
    ['branding', '/api/branding', null],
    ['client dashboard', '/api/client-dashboard', client],
    ['client billing', '/api/clients/me/billing', client],
    ['weekly update form', '/api/updates/form/current', client],
    ['admin clients list', '/api/clients', admin],
    ['admin settings menu', '/api/settings/menu', admin],
  ];

  for (const [name, path, user] of checks) {
    await request(path, user);
    console.log(`OK ${name}`);
  }
  console.log('PostgreSQL API smoke test passed.');
} finally {
  await pool.end();
}
