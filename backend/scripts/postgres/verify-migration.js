/* Compares row counts only. It never mutates MySQL or PostgreSQL. */
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();
const quote = (identifier) => `"${String(identifier).replaceAll('"', '""')}"`;
const mysqlQuote = (identifier) => `\`${String(identifier).replaceAll('`', '``')}\``;

async function main() {
  const mysqlConnection = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306), user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'coach_management' });
  const pg = createPostgresPool();
  try {
    const [tables] = await mysqlConnection.query("SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name");
    let mismatches = 0;
    for (const row of tables) {
      const table = row.TABLE_NAME || row.table_name;
      const [[mysqlCount]] = await mysqlConnection.query(`SELECT COUNT(*) AS count FROM ${mysqlQuote(table)}`);
      const result = await pg.query(`SELECT COUNT(*)::integer AS count FROM ${quote(table)}`);
      const postgresCount = Number(result.rows[0].count);
      const ok = Number(mysqlCount.count) === postgresCount;
      console.log(`${ok ? 'OK' : 'MISMATCH'}  ${table}: MySQL=${mysqlCount.count}, PostgreSQL=${postgresCount}`);
      if (!ok) mismatches += 1;
    }
    if (mismatches) throw new Error(`${mismatches} table count mismatches found.`);
    console.log('Verification passed: every table has the same row count.');
  } finally { await pg.end(); await mysqlConnection.end(); }
}

main().catch((error) => { console.error('Verification failed:', error.message); process.exitCode = 1; });
