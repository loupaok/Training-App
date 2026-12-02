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
    ['client billing data', '/api/clients/me/notifications', client],
    ['weekly update form', '/api/updates/form', client],
    ['public privacy policy', '/api/settings/legal/privacy', null],
    ['public terms', '/api/settings/legal/terms', null],
    ['admin clients list', '/api/clients', admin],
    ['client training plan with exercise images', `/api/training-plans/${client.id}/full`, admin],
    ['client nutrition plan with food images', `/api/nutrition-plans/${client.id}/full`, admin],
    ['coach message inbox', '/api/clients/messages/inbox', admin],
    ['monthly review counts', '/api/updates/monthly-reviews/counts', admin],
    ['monthly reviews list', '/api/updates/monthly-reviews?filter=pending&page=1', admin],
    ['admin settings menu', '/api/settings/menu', admin],
    ['exercise library', '/api/exercises?limit=1', admin],
    ['food library', '/api/foods?limit=1', admin],
    ['supplement library', '/api/supplements', admin],
    ['media library', '/api/media?limit=1', admin],
    ['pricing catalog', '/api/pricing-plans', null],
    ['pricing management', '/api/pricing-plans/manage', admin],
    ['receipt settings', '/api/receipts/settings', admin],
    ['receipts list', '/api/receipts?limit=1', admin],
  ];

  for (const [name, path, user] of checks) {
    await request(path, user);
    console.log(`OK ${name}`);
  }
  const media = await (await request('/api/media?limit=1', admin)).json();
  if (media[0] && !Object.hasOwn(media[0], 'folderId')) throw new Error('Media API did not preserve folderId alias.');
  const folders = await (await request('/api/media/folders', admin)).json();
  if (folders[0] && (!Object.hasOwn(folders[0], 'parentId') || !Object.hasOwn(folders[0], 'itemCount'))) {
    throw new Error('Media folders API did not preserve camelCase aliases.');
  }
  console.log('OK media folder/image field aliases');
  console.log('PostgreSQL API smoke test passed.');
} finally {
  await pool.end();
}
