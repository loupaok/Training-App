/**
 * Applies additive PostgreSQL schema changes introduced after the initial
 * MySQL-to-PostgreSQL copy. It is safe to run repeatedly and never drops data.
 *
 * Usage: npm run db:update:postgres
 */
import dotenv from 'dotenv';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();

const statements = [
  `ALTER TABLE IF EXISTS smtp_settings
     ADD COLUMN IF NOT EXISTS delivery_provider varchar(32) NOT NULL DEFAULT 'smtp'`,
  `ALTER TABLE IF EXISTS smtp_settings
     ADD COLUMN IF NOT EXISTS brevo_api_key_encrypted text NULL`,
];

const pool = createPostgresPool();

try {
  for (const statement of statements) await pool.query(statement);
  console.log(`Applied ${statements.length} PostgreSQL schema updates.`);
} finally {
  await pool.end();
}
