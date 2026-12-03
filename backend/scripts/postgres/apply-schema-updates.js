/**
 * Applies additive PostgreSQL schema changes introduced after the initial
 * MySQL-to-PostgreSQL copy. It is safe to run repeatedly and never drops data.
 *
 * Usage: npm run db:update:postgres
 */
import dotenv from 'dotenv';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();

const migrations = [
  {
    version: '20261201_smtp_delivery_provider',
    statements: [
      `ALTER TABLE IF EXISTS smtp_settings
         ADD COLUMN IF NOT EXISTS delivery_provider varchar(32) NOT NULL DEFAULT 'smtp'`,
      `ALTER TABLE IF EXISTS smtp_settings
         ADD COLUMN IF NOT EXISTS brevo_api_key_encrypted text NULL`,
    ],
  },
  {
    version: '20261202_staff_login_settings',
    statements: [
      `CREATE TABLE IF NOT EXISTS staff_login_settings (
        id integer PRIMARY KEY,
        slug varchar(80) NOT NULL UNIQUE,
        updated_at timestamp DEFAULT CURRENT_TIMESTAMP,
        updated_by integer NULL
      )`,
      `INSERT INTO staff_login_settings (id, slug) VALUES (1, 'team-access')
       ON CONFLICT (id) DO NOTHING`,
    ],
  },
  {
    version: '20261203_cron_support',
    statements: [
      `CREATE TABLE IF NOT EXISTS cron_settings (
        id serial PRIMARY KEY,
        job_key varchar(50) UNIQUE NOT NULL,
        job_name varchar(150) NOT NULL,
        description text,
        hour integer DEFAULT 9,
        minute integer DEFAULT 0,
        is_active boolean DEFAULT TRUE,
        last_run timestamp NULL,
        updated_at timestamp DEFAULT CURRENT_TIMESTAMP
      )`,
      `INSERT INTO cron_settings (job_key, job_name, description, hour, minute) VALUES
        ('update_reminder', 'Υπενθυμίσεις Update', 'Στέλνει υπενθύμιση στους πελάτες που δεν έχουν στείλει update.', 9, 0),
        ('subscription_expiry', 'Υπενθυμίσεις λήξης συνδρομής', 'Ειδοποιεί για συνδρομές που λήγουν σε επτά ημέρες.', 8, 0),
        ('subscription_status', 'Ενημέρωση κατάστασης συνδρομών', 'Ενημερώνει αυτόματα την κατάσταση των συνδρομών.', 0, 0),
        ('monthly_review', 'Μηνιαίες ανασκοπήσεις', 'Ανοίγει και υπενθυμίζει μηνιαίες ανασκοπήσεις.', 8, 10)
       ON CONFLICT (job_key) DO UPDATE SET job_name = EXCLUDED.job_name, description = EXCLUDED.description`,
      `CREATE TABLE IF NOT EXISTS birthday_notification_deliveries (
        id bigserial PRIMARY KEY,
        client_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        birthday_year smallint NOT NULL,
        created_at timestamp DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (client_id, recipient_user_id, birthday_year)
      )`,
    ],
  },
];

const pool = createPostgresPool();

try {
  await pool.query(`CREATE TABLE IF NOT EXISTS postgres_schema_migrations (
    version varchar(120) PRIMARY KEY,
    applied_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  let applied = 0;
  for (const migration of migrations) {
    const existing = await pool.query('SELECT version FROM postgres_schema_migrations WHERE version = $1', [migration.version]);
    if (existing.rows.length) continue;
    await pool.query('BEGIN');
    try {
      for (const statement of migration.statements) await pool.query(statement);
      await pool.query('INSERT INTO postgres_schema_migrations (version) VALUES ($1)', [migration.version]);
      await pool.query('COMMIT');
      applied += 1;
      console.log(`Applied ${migration.version}`);
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }
  }
  console.log(`PostgreSQL schema is current (${applied} migration${applied === 1 ? '' : 's'} applied).`);
} finally {
  await pool.end();
}
