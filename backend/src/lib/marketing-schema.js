import { isPostgres } from '../database/pool.js';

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
      status VARCHAR(16) NOT NULL DEFAULT 'HELD',
      held_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expires_at TIMESTAMP NULL,
      confirmed_at TIMESTAMP NULL,
      released_at TIMESTAMP NULL
    )
  `);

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

  const couponColumns = [
    ["audience VARCHAR(20) NOT NULL DEFAULT 'all'", 'audience'],
    ['client_id INT NULL', 'client_id'],
    ['client_email VARCHAR(255) NULL', 'client_email'],
    ['per_client_limit INT NULL', 'per_client_limit'],
    ['stack_with_offer BOOLEAN NOT NULL DEFAULT FALSE', 'stack_with_offer'],
    ['source VARCHAR(120) NULL', 'source'],
    ['duration_months TEXT NULL', 'duration_months'],
    ['updated_at TIMESTAMP NULL', 'updated_at'],
  ];
  const paymentColumns = [
    ['original_amount_cents INT NULL', 'original_amount_cents'],
    ['discount_amount_cents INT NULL', 'discount_amount_cents'],
    ['offer_id INT NULL', 'offer_id'],
    ['coupon_id INT NULL', 'coupon_id'],
  ];

  if (isPostgres) {
    for (const [definition] of couponColumns) {
      await connection.query(`ALTER TABLE promo_coupons ADD COLUMN IF NOT EXISTS ${definition}`);
    }
    for (const [definition] of paymentColumns) {
      await connection.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS ${definition}`);
    }
  } else {
    for (const [definition] of couponColumns) {
      try {
        await connection.query(`ALTER TABLE promo_coupons ADD COLUMN ${definition}`);
      } catch (error) {
        if (error.code !== 'ER_DUP_FIELDNAME') throw error;
      }
    }
    for (const [definition] of paymentColumns) {
      try {
        await connection.query(`ALTER TABLE payments ADD COLUMN ${definition}`);
      } catch (error) {
        if (error.code !== 'ER_DUP_FIELDNAME') throw error;
      }
    }
  }
}
