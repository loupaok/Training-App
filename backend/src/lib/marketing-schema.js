import { isPostgres } from '../database/pool.js';

export async function addColumns(connection, table, columns) {
  if (isPostgres) {
    for (const definition of columns) {
      await connection.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${definition}`);
    }
  } else {
    for (const definition of columns) {
      try {
        await connection.query(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
      } catch (error) {
        if (error.code !== 'ER_DUP_FIELDNAME') throw error;
      }
    }
  }
}

// Shared, idempotent schema for the Marketing feature (offers + coupons v2).
// Every route that touches these tables calls this first, same convention as
// ensureCouponSchema / ensureRegistrationAccessSchema elsewhere in the app.
export async function ensureMarketingSchema(connection) {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS offers (
      id ${isPostgres ? 'SERIAL' : 'INT AUTO_INCREMENT'} PRIMARY KEY,
      name VARCHAR(160) NOT NULL,
      description TEXT NULL,
      discount_type VARCHAR(12) NOT NULL,
      discount_value_cents INT NOT NULL,
      starts_at TIMESTAMP NULL,
      ends_at TIMESTAMP NULL,
      package_ids TEXT NULL,
      duration_months TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by INT NULL
    )
  `);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS offer_reservations (
      id ${isPostgres ? 'SERIAL' : 'INT AUTO_INCREMENT'} PRIMARY KEY,
      offer_id INT NOT NULL,
      client_id INT NULL,
      email VARCHAR(255) NULL,
      package_id INT NULL,
      duration_months INT NULL,
      payment_id INT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'HELD',
      held_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NULL,
      confirmed_at TIMESTAMP NULL,
      released_at TIMESTAMP NULL
    )
  `);
  await addColumns(connection, 'offer_reservations', ['payment_id INT NULL']);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS coupon_redemptions (
      id ${isPostgres ? 'SERIAL' : 'INT AUTO_INCREMENT'} PRIMARY KEY,
      coupon_id INT NOT NULL,
      client_id INT NULL,
      email VARCHAR(255) NULL,
      payment_id INT NULL,
      discount_amount_cents INT NOT NULL DEFAULT 0,
      redeemed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS marketing_automation_settings (
      id ${isPostgres ? 'INTEGER' : 'TINYINT'} PRIMARY KEY,
      win_back_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      abandoned_checkout_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      offer_start_notify_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      double_points_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  if (isPostgres) {
    await connection.query('INSERT INTO marketing_automation_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
  } else {
    await connection.query('INSERT IGNORE INTO marketing_automation_settings (id) VALUES (1)');
  }
  await addColumns(connection, 'marketing_automation_settings', ['waitlist_converted_count INT NOT NULL DEFAULT 0']);

  await addColumns(connection, 'promo_coupons', [
    "audience VARCHAR(20) NOT NULL DEFAULT 'all'",
    'client_id INT NULL',
    'client_email VARCHAR(255) NULL',
    'per_client_limit INT NULL',
    'stack_with_offer BOOLEAN NOT NULL DEFAULT FALSE',
    'source VARCHAR(120) NULL',
    'duration_months TEXT NULL',
    'updated_at TIMESTAMP NULL',
  ]);

  await addColumns(connection, 'payments', [
    'original_amount_cents INT NULL',
    'discount_amount_cents INT NULL',
    'offer_id INT NULL',
    'coupon_id INT NULL',
  ]);

  await addColumns(connection, 'offers', [
    "audience VARCHAR(20) NOT NULL DEFAULT 'all'",
    'max_redemptions INT NULL',
    'redemptions_count INT NOT NULL DEFAULT 0',
    'stack_with_coupons BOOLEAN NOT NULL DEFAULT FALSE',
    'notify_clients BOOLEAN NOT NULL DEFAULT TRUE',
    'show_countdown BOOLEAN NOT NULL DEFAULT TRUE',
    'close_registrations_on_end BOOLEAN NOT NULL DEFAULT TRUE',
    'registrations_closed_at TIMESTAMP NULL',
    'start_notified_at TIMESTAMP NULL',
  ]);

  // Dedup flag for the abandoned-checkout reminder cron — win-back reuses an
  // exact end_date match (like the existing +7-day expiry reminder) so it
  // doesn't need one, but "pending_payment for >2h" is an inequality check
  // that would otherwise re-fire every run.
  await addColumns(connection, 'subscriptions', [
    'abandoned_checkout_notified_at TIMESTAMP NULL',
  ]);
}
