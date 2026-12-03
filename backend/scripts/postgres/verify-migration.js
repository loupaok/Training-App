/* Compares row counts only. It never mutates MySQL or PostgreSQL. */
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();
const quote = (identifier) => `"${String(identifier).replaceAll('"', '""')}"`;
const mysqlQuote = (identifier) => `\`${String(identifier).replaceAll('`', '``')}\``;
const volatileTables = new Set(['refresh_tokens', 'sessions']);
const criticalTables = new Set(['users', 'clients', 'payments', 'subscriptions', 'points_transactions', 'receipts', 'weekly_updates', 'monthly_reviews']);

async function main() {
  const mysqlConnection = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'coach_management' });
  const pg = createPostgresPool();
  try {
    const [tables] = await mysqlConnection.query("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name");
    let mismatches = 0;
    for (const row of tables) {
      const table = row.TABLE_NAME || row.table_name;
      if (volatileTables.has(table)) {
        console.log(`SKIP ${table}: runtime session data changes after cutover.`);
        continue;
      }
      const [[mysqlCount]] = await mysqlConnection.query(`SELECT COUNT(*) AS count FROM ${mysqlQuote(table)}`);
      const result = await pg.query(`SELECT COUNT(*)::integer AS count FROM ${quote(table)}`);
      const postgresCount = Number(result.rows[0].count);
      const ok = Number(mysqlCount.count) === postgresCount;
      console.log(`${ok ? 'OK' : 'MISMATCH'}  ${table}: MySQL=${mysqlCount.count}, PostgreSQL=${postgresCount}`);
      if (!ok) mismatches += 1;
      if (ok && criticalTables.has(table)) {
        const [[mysqlRange]] = await mysqlConnection.query(`SELECT MIN(id) AS min_id, MAX(id) AS max_id FROM ${mysqlQuote(table)}`);
        const pgRange = await pg.query(`SELECT MIN(id)::bigint AS min_id, MAX(id)::bigint AS max_id FROM ${quote(table)}`);
        const pgRow = pgRange.rows[0];
        if (String(mysqlRange.min_id ?? '') !== String(pgRow.min_id ?? '') || String(mysqlRange.max_id ?? '') !== String(pgRow.max_id ?? '')) {
          console.log(`MISMATCH  ${table} id range: MySQL=${mysqlRange.min_id}-${mysqlRange.max_id}, PostgreSQL=${pgRow.min_id}-${pgRow.max_id}`);
          mismatches += 1;
        } else console.log(`OK  ${table} id range: ${mysqlRange.min_id ?? '-'}-${mysqlRange.max_id ?? '-'}`);
      }
    }
    if (mismatches) throw new Error(`${mismatches} table count mismatches found.`);
    console.log('Verification passed: every table has the same row count.');
  } finally { await pg.end(); await mysqlConnection.end(); }
}

main().catch((error) => { console.error('Verification failed:', error.message); process.exitCode = 1; });
