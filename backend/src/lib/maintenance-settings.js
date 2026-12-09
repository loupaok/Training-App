import { isPostgres } from '../database/pool.js';

export const DEFAULT_MAINTENANCE_MESSAGE = 'Κάνουμε αναβαθμίσεις αυτή τη στιγμή. Θα είμαστε πίσω πολύ σύντομα.';

// 'strict': only staff (admin/coach/moderator), via the private staff portal,
// get through — no exceptions.
// 'clients_allowed': any user who already has a login can sign in and use the
// app normally; new registration still follows ΠΡΟΣΒΑΣΗ ΠΕΛΑΤΩΝ exactly as it
// would with maintenance mode off.
export const MAINTENANCE_MODES = ['strict', 'clients_allowed'];
const DEFAULT_MAINTENANCE_MODE = 'strict';

let maintenanceSchemaReady = false;
let maintenanceSchemaEnsuring = null;

export async function ensureMaintenanceSchema(connection) {
  if (maintenanceSchemaReady) return;
  if (!maintenanceSchemaEnsuring) {
    maintenanceSchemaEnsuring = (async () => {
      await connection.query(`
        CREATE TABLE IF NOT EXISTS maintenance_settings (
          id INTEGER PRIMARY KEY,
          enabled BOOLEAN NOT NULL DEFAULT FALSE,
          message TEXT NOT NULL DEFAULT '',
          mode VARCHAR(20) NOT NULL DEFAULT 'strict',
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_by INTEGER NULL
        )
      `);
      if (isPostgres) {
        await connection.query("ALTER TABLE maintenance_settings ADD COLUMN IF NOT EXISTS mode VARCHAR(20) NOT NULL DEFAULT 'strict'");
      } else {
        try { await connection.query("ALTER TABLE maintenance_settings ADD COLUMN mode VARCHAR(20) NOT NULL DEFAULT 'strict'"); } catch (error) { if (error.code !== 'ER_DUP_FIELDNAME') throw error; }
      }
      const values = [1, DEFAULT_MAINTENANCE_MESSAGE, DEFAULT_MAINTENANCE_MODE];
      if (isPostgres) {
        await connection.query('INSERT INTO maintenance_settings (id, message, mode) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING', values);
      } else {
        await connection.query('INSERT IGNORE INTO maintenance_settings (id, message, mode) VALUES (?, ?, ?)', values);
      }
      maintenanceSchemaReady = true;
    })();
  }
  await maintenanceSchemaEnsuring;
}

export function normalizeMaintenanceSettings(row = {}) {
  return {
    enabled: Boolean(row.enabled),
    message: String(row.message || '').trim() || DEFAULT_MAINTENANCE_MESSAGE,
    mode: MAINTENANCE_MODES.includes(row.mode) ? row.mode : DEFAULT_MAINTENANCE_MODE,
    updatedAt: row.updated_at || null,
  };
}

export async function getMaintenanceSettings(connection) {
  await ensureMaintenanceSchema(connection);
  const [rows] = await connection.query('SELECT enabled, message, mode, updated_at FROM maintenance_settings WHERE id = 1 LIMIT 1');
  return normalizeMaintenanceSettings(rows[0]);
}

export async function saveMaintenanceSettings(connection, input = {}, updatedBy = null) {
  const enabled = input.enabled === true;
  const message = String(input.message || '').trim().slice(0, 1000) || DEFAULT_MAINTENANCE_MESSAGE;
  const mode = MAINTENANCE_MODES.includes(input.mode) ? input.mode : DEFAULT_MAINTENANCE_MODE;
  await ensureMaintenanceSchema(connection);
  await connection.query(
    'UPDATE maintenance_settings SET enabled = ?, message = ?, mode = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = 1',
    [enabled ? 1 : 0, message, mode, updatedBy],
  );
  settingsCache = null;
  return getMaintenanceSettings(connection);
}

let settingsCache = null;

// Every authenticated request consults this, so it must not cost a query each
// time. A few seconds of staleness after a toggle is fine.
export async function getMaintenanceSettingsCached(pool) {
  if (settingsCache && settingsCache.expiresAt > Date.now()) return settingsCache.settings;
  const connection = await pool.getConnection();
  try {
    const settings = await getMaintenanceSettings(connection);
    settingsCache = { settings, expiresAt: Date.now() + 5000 };
    return settings;
  } finally {
    connection.release();
  }
}

// 'strict' mode: only the team (admin/coach/moderator) — who all log in
// through the private staff portal anyway — ever gets through. No client,
// however they signed up, bypasses it.
// 'clients_allowed' mode: anyone who already has a working login (any role,
// including clients) gets through; only visitors with no account yet stay on
// the coming-soon page, and whether they can even reach /register to become
// one is governed entirely by ΠΡΟΣΒΑΣΗ ΠΕΛΑΤΩΝ, unrelated to this toggle.
export function computeMaintenanceBypass(user, mode = DEFAULT_MAINTENANCE_MODE) {
  if (!user) return false;
  if (mode === 'clients_allowed') return true;
  return ['admin', 'coach', 'moderator'].includes(user.role);
}
