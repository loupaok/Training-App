import { isPostgres } from '../database/pool.js';

export const MAINTENANCE_BYPASS_COOKIE = 'mx_bypass';
export const DEFAULT_MAINTENANCE_MESSAGE = 'Κάνουμε αναβαθμίσεις αυτή τη στιγμή. Θα είμαστε πίσω πολύ σύντομα.';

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
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_by INTEGER NULL
        )
      `);
      const values = [1, DEFAULT_MAINTENANCE_MESSAGE];
      if (isPostgres) {
        await connection.query('INSERT INTO maintenance_settings (id, message) VALUES (?, ?) ON CONFLICT (id) DO NOTHING', values);
      } else {
        await connection.query('INSERT IGNORE INTO maintenance_settings (id, message) VALUES (?, ?)', values);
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
    updatedAt: row.updated_at || null,
  };
}

export async function getMaintenanceSettings(connection) {
  await ensureMaintenanceSchema(connection);
  const [rows] = await connection.query('SELECT enabled, message, updated_at FROM maintenance_settings WHERE id = 1 LIMIT 1');
  return normalizeMaintenanceSettings(rows[0]);
}

export async function saveMaintenanceSettings(connection, input = {}, updatedBy = null) {
  const enabled = input.enabled === true;
  const message = String(input.message || '').trim().slice(0, 1000) || DEFAULT_MAINTENANCE_MESSAGE;
  await ensureMaintenanceSchema(connection);
  await connection.query(
    'UPDATE maintenance_settings SET enabled = ?, message = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = 1',
    [enabled ? 1 : 0, message, updatedBy],
  );
  return getMaintenanceSettings(connection);
}

// Strict, no-exceptions gate: only the team (admin/coach/moderator) — who all
// log in through the private staff portal anyway — ever gets through while
// maintenance mode is on. No client, however they signed up, bypasses it.
export function computeMaintenanceBypass(user) {
  return Boolean(user) && ['admin', 'coach', 'moderator'].includes(user.role);
}
