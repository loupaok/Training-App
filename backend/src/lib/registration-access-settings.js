import { isPostgres } from '../database/pool.js';

export const REGISTRATION_ACCESS_MODES = ['open', 'invite_only', 'closed'];
export const DEFAULT_CLOSED_REGISTRATION_MESSAGE = 'Οι νέες εγγραφές δεν είναι διαθέσιμες αυτή τη στιγμή. Επικοινώνησε μαζί μας για να ενημερωθείς όταν ανοίξουν ξανά.';

export function normalizeRegistrationAccessSettings(row = {}) {
  const mode = REGISTRATION_ACCESS_MODES.includes(row.mode) ? row.mode : 'invite_only';
  return {
    mode,
    message: String(row.closed_message || DEFAULT_CLOSED_REGISTRATION_MESSAGE).trim() || DEFAULT_CLOSED_REGISTRATION_MESSAGE,
    inviteEmails: String(row.invite_emails || '').split(/[\s,;]+/).map((email) => email.trim().toLowerCase()).filter(Boolean),
    updatedAt: row.updated_at || null,
  };
}

export async function ensureRegistrationAccessSchema(connection) {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS registration_access_settings (
      id INTEGER PRIMARY KEY,
      mode VARCHAR(20) NOT NULL DEFAULT 'invite_only',
      closed_message TEXT NOT NULL,
      invite_emails TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER NULL
    )
  `);
  if (isPostgres) {
    await connection.query("ALTER TABLE registration_access_settings ADD COLUMN IF NOT EXISTS invite_emails TEXT NOT NULL DEFAULT ''");
  } else {
    try { await connection.query("ALTER TABLE registration_access_settings ADD COLUMN invite_emails TEXT NOT NULL"); } catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
  }
  const values = [1, 'invite_only', DEFAULT_CLOSED_REGISTRATION_MESSAGE];
  if (isPostgres) {
    await connection.query('INSERT INTO registration_access_settings (id, mode, closed_message) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING', values);
  } else {
    await connection.query('INSERT IGNORE INTO registration_access_settings (id, mode, closed_message) VALUES (?, ?, ?)', values);
  }
}

export async function getRegistrationAccessSettings(connection) {
  await ensureRegistrationAccessSchema(connection);
  const [rows] = await connection.query('SELECT mode, closed_message, invite_emails, updated_at FROM registration_access_settings WHERE id = 1 LIMIT 1');
  return normalizeRegistrationAccessSettings(rows[0]);
}

export async function saveRegistrationAccessSettings(connection, input = {}, updatedBy = null) {
  const mode = REGISTRATION_ACCESS_MODES.includes(input.mode) ? input.mode : null;
  if (!mode) {
    const error = new Error('Μη έγκυρη κατάσταση εγγραφών.');
    error.code = 'INVALID_REGISTRATION_ACCESS_MODE';
    throw error;
  }
  const message = String(input.message || '').trim().slice(0, 1000) || DEFAULT_CLOSED_REGISTRATION_MESSAGE;
  const inviteEmails = [...new Set(String(input.inviteEmails || '').split(/[\s,;]+/).map((email) => email.trim().toLowerCase()).filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))].slice(0, 250);
  await ensureRegistrationAccessSchema(connection);
  await connection.query(
    'UPDATE registration_access_settings SET mode = ?, closed_message = ?, invite_emails = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = 1',
    [mode, message, inviteEmails.join('\n'), updatedBy],
  );
  return getRegistrationAccessSettings(connection);
}

export function isEmailAllowedToRegister(settings, email) {
  if (settings.mode === 'open') return true;
  if (settings.mode !== 'invite_only') return false;
  return settings.inviteEmails.includes(String(email || '').trim().toLowerCase());
}
