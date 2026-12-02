import { isPostgres } from '../database/pool.js';

const DEFAULT_STAFF_LOGIN_SLUG = 'team-access';

export function normalizeStaffLoginSlug(value) {
  const input = String(value || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/^staff\//i, '');

  return input
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function staffLoginPath(slug) {
  return `/staff/${slug}`;
}

export async function ensureStaffLoginSettingsSchema(connection) {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS staff_login_settings (
      id INTEGER PRIMARY KEY,
      slug VARCHAR(80) NOT NULL UNIQUE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER NULL
    )
  `);
  if (isPostgres) {
    await connection.query('INSERT INTO staff_login_settings (id, slug) VALUES (1, ?) ON CONFLICT (id) DO NOTHING', [DEFAULT_STAFF_LOGIN_SLUG]);
  } else {
    await connection.query('INSERT IGNORE INTO staff_login_settings (id, slug) VALUES (1, ?)', [DEFAULT_STAFF_LOGIN_SLUG]);
  }
}

export async function getStaffLoginSettings(connection) {
  await ensureStaffLoginSettingsSchema(connection);
  const [rows] = await connection.query('SELECT slug, updated_at, updated_by FROM staff_login_settings WHERE id = 1 LIMIT 1');
  const slug = normalizeStaffLoginSlug(rows[0]?.slug) || DEFAULT_STAFF_LOGIN_SLUG;
  return { slug, path: staffLoginPath(slug), updatedAt: rows[0]?.updated_at || null, updatedBy: rows[0]?.updated_by || null };
}

export async function saveStaffLoginSettings(connection, slug, updatedBy = null) {
  const normalizedSlug = normalizeStaffLoginSlug(slug);
  await ensureStaffLoginSettingsSchema(connection);
  // Never turn an accidental empty save into a broken staff login. Keep the
  // last configured value instead and let the UI render it back to the admin.
  if (!normalizedSlug) return getStaffLoginSettings(connection);
  if (normalizedSlug.length > 80) {
    const error = new Error('Το ιδιωτικό URL είναι πολύ μεγάλο.');
    error.code = 'INVALID_STAFF_LOGIN_SLUG';
    throw error;
  }
  await connection.query('UPDATE staff_login_settings SET slug = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = 1', [normalizedSlug, updatedBy]);
  return getStaffLoginSettings(connection);
}
