/**
 * Transactional write smoke test for PostgreSQL.
 * Every operation is rolled back, so this never leaves demo data behind.
 *
 * Usage: npm run smoke:writes:postgres
 */
import dotenv from 'dotenv';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();

const pool = createPostgresPool();
const db = await pool.connect();
const marker = `pg-smoke-${Date.now()}`;

try {
  await db.query('BEGIN');
  const { rows: clients } = await db.query(
    "SELECT id FROM users WHERE role = 'client' AND is_active = 1 ORDER BY id LIMIT 1",
  );
  const { rows: staff } = await db.query(
    "SELECT id FROM users WHERE role IN ('admin', 'coach') AND is_active = 1 ORDER BY id LIMIT 1",
  );
  if (!clients[0] || !staff[0]) throw new Error('An active client and staff account are required.');
  const clientId = clients[0].id;
  const coachId = staff[0].id;

  await db.query(
    `INSERT INTO social_links (user_id, platform, url)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, platform) DO UPDATE SET url = EXCLUDED.url`,
    [clientId, 'postgres-smoke', `https://example.test/${marker}`],
  );
  console.log('OK social-link upsert');

  await db.query(
    `INSERT INTO coach_clients (coach_id, client_id, status)
     VALUES ($1, $2, 'active')
     ON CONFLICT (coach_id, client_id) DO UPDATE SET status = 'active'`,
    [coachId, clientId],
  );
  await db.query(
    `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
     VALUES ($1, $2, 'weekly', 1, 1, CURRENT_DATE)
     ON CONFLICT (coach_id, client_id) DO UPDATE
     SET day_of_week = EXCLUDED.day_of_week, reminder_enabled = EXCLUDED.reminder_enabled,
         next_due_date = EXCLUDED.next_due_date`,
    [coachId, clientId],
  );
  console.log('OK coach assignment and update-schedule upserts');

  await db.query(
    `INSERT INTO client_points (client_id, total_points)
     VALUES ($1, 1)
     ON CONFLICT (client_id) DO UPDATE SET total_points = client_points.total_points + EXCLUDED.total_points`,
    [clientId],
  );
  console.log('OK points upsert');

  const { rows: folders } = await db.query(
    'INSERT INTO media_folders (name, parent_id) VALUES ($1, NULL) RETURNING id',
    [marker],
  );
  await db.query(
    `INSERT INTO media_assets (title, asset_type, url, source, folder_id)
     SELECT $1, 'photo', $2, 'postgres_smoke', $3
     WHERE NOT EXISTS (SELECT 1 FROM media_assets WHERE source = 'postgres_smoke' AND url = $4)`,
    [marker, `/uploads/${marker}.jpg`, folders[0].id, `/uploads/${marker}.jpg`],
  );
  console.log('OK media insert/select guard');

  await db.query(
    `INSERT INTO menu_settings (user_id, menu_config)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET menu_config = EXCLUDED.menu_config`,
    [coachId, JSON.stringify(['dashboard', 'clients'])],
  );
  console.log('OK settings JSON upsert');

  await db.query('ROLLBACK');
  console.log('PostgreSQL transactional write smoke test passed; all changes rolled back.');
} catch (error) {
  await db.query('ROLLBACK').catch(() => {});
  throw error;
} finally {
  db.release();
  await pool.end();
}
