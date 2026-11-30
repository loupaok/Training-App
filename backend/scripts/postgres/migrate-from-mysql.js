/*
 * Copies the live MySQL schema and data into a separate PostgreSQL database.
 *
 * Safety properties:
 * - opens MySQL read-only (only SELECT statements are issued)
 * - never drops or truncates a PostgreSQL table
 * - stops if the target database already contains application tables
 * - foreign keys and indexes are created only after data has been copied
 *
 * Usage: npm run db:migrate:postgres
 */
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import { createHash } from 'crypto';
import { createPostgresPool } from '../../src/database/postgres/config.js';

dotenv.config();

const BATCH_SIZE = Number(process.env.POSTGRES_MIGRATION_BATCH_SIZE || 250);
const quote = (identifier) => `"${String(identifier).replaceAll('"', '""')}"`;
const mysqlQuote = (identifier) => `\`${String(identifier).replaceAll('`', '``')}\``;
const qualified = (table) => `${quote('public')}.${quote(table)}`;
const upperKeys = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toUpperCase(), value]));
function pgObjectName(...parts) {
  const source = parts.join('_').replace(/[^a-zA-Z0-9_]/g, '_');
  if (source.length <= 63) return source;
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 10);
  return `${source.slice(0, 52)}_${hash}`;
}

function mysqlConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'coach_management',
    decimalNumbers: true,
  };
}

function isUnsigned(column) {
  return String(column.COLUMN_TYPE || '').toLowerCase().includes('unsigned');
}

function pgType(column) {
  const type = String(column.DATA_TYPE || '').toLowerCase();
  const length = Number(column.CHARACTER_MAXIMUM_LENGTH || 0);
  const precision = Number(column.NUMERIC_PRECISION || 0);
  const scale = Number(column.NUMERIC_SCALE || 0);
  switch (type) {
    case 'tinyint': return 'smallint'; // preserves existing 0/1 semantics
    case 'smallint': return isUnsigned(column) ? 'integer' : 'smallint';
    case 'mediumint': return 'integer';
    case 'int':
    case 'integer': return isUnsigned(column) ? 'bigint' : 'integer';
    // PostgreSQL identities require a smallint/integer/bigint type. Existing
    // application ids are well inside signed bigint range, including MySQL's
    // BIGINT UNSIGNED columns used for receipts and activity rows.
    case 'bigint': return 'bigint';
    case 'decimal':
    case 'numeric': return precision ? `numeric(${precision}${scale ? `,${scale}` : ''})` : 'numeric';
    case 'float': return 'real';
    case 'double':
    case 'double precision': return 'double precision';
    case 'bit': return 'bit';
    case 'json': return 'jsonb';
    case 'date': return 'date';
    case 'datetime':
    case 'timestamp': return 'timestamp without time zone';
    case 'time': return 'time without time zone';
    case 'year': return 'smallint';
    case 'blob':
    case 'tinyblob':
    case 'mediumblob':
    case 'longblob':
    case 'binary':
    case 'varbinary': return 'bytea';
    case 'char': return length ? `char(${length})` : 'char';
    case 'varchar': return length ? `varchar(${length})` : 'text';
    case 'enum':
    case 'set': return 'text';
    default: return 'text';
  }
}

function pgDefault(value) {
  if (value === null || value === undefined) return '';
  const source = String(value).trim();
  if (!source || source.toUpperCase() === 'NULL') return '';
  if (/^current_timestamp(?:\(\))?$/i.test(source) || /^now\(\)$/i.test(source)) return ' DEFAULT CURRENT_TIMESTAMP';
  if (/^b'([01]+)'$/i.test(source)) return ` DEFAULT ${parseInt(source.slice(2, -1), 2)}`;
  if (/^-?\d+(\.\d+)?$/.test(source)) return ` DEFAULT ${source}`;
  return ` DEFAULT '${source.replaceAll("'", "''")}'`;
}

function normalizedValue(value, column) {
  if (value === undefined || value === null) return null;
  if (String(column.DATA_TYPE).toLowerCase() === 'json' && typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function applicationTables(mysqlConnection) {
  const [tables] = await mysqlConnection.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return tables.map(upperKeys).map((row) => row.TABLE_NAME);
}

async function loadMetadata(mysqlConnection, tableNames) {
  const placeholders = tableNames.map(() => '?').join(',');
  const [columns] = await mysqlConnection.query(
    `SELECT table_name, column_name, column_type, data_type, is_nullable, column_default,
            extra, character_maximum_length, numeric_precision, numeric_scale, ordinal_position
     FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name IN (${placeholders})
     ORDER BY table_name, ordinal_position`, tableNames,
  );
  const [indexes] = await mysqlConnection.query(
    `SELECT table_name, index_name, non_unique, seq_in_index, column_name
     FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name IN (${placeholders})
     ORDER BY table_name, index_name, seq_in_index`, tableNames,
  );
  const [foreignKeys] = await mysqlConnection.query(
    `SELECT kcu.table_name, kcu.constraint_name, kcu.column_name, kcu.referenced_table_name,
            kcu.referenced_column_name, kcu.ordinal_position, rc.update_rule, rc.delete_rule
     FROM information_schema.key_column_usage kcu
     JOIN information_schema.referential_constraints rc ON rc.constraint_schema = kcu.constraint_schema
       AND rc.constraint_name = kcu.constraint_name AND rc.table_name = kcu.table_name
     WHERE kcu.table_schema = DATABASE() AND kcu.table_name IN (${placeholders})
       AND kcu.referenced_table_name IS NOT NULL
     ORDER BY kcu.table_name, kcu.constraint_name, kcu.ordinal_position`, tableNames,
  );
  const columnsByTable = new Map(tableNames.map((table) => [table, []]));
  const normalizedColumns = columns.map(upperKeys);
  const normalizedIndexes = indexes.map(upperKeys);
  const normalizedForeignKeys = foreignKeys.map(upperKeys);
  for (const column of normalizedColumns) columnsByTable.get(column.TABLE_NAME).push(column);
  return { columnsByTable, indexes: normalizedIndexes, foreignKeys: normalizedForeignKeys };
}

function grouped(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const value = key(row);
    if (!result.has(value)) result.set(value, []);
    result.get(value).push(row);
  }
  return result;
}

async function createTables(pg, tableNames, columnsByTable) {
  for (const table of tableNames) {
    const definitions = columnsByTable.get(table).map((column) => {
      const identity = /auto_increment/i.test(String(column.EXTRA || '')) ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
      const nullable = column.IS_NULLABLE === 'NO' ? ' NOT NULL' : '';
      return `${quote(column.COLUMN_NAME)} ${pgType(column)}${identity}${pgDefault(column.COLUMN_DEFAULT)}${nullable}`;
    });
    await pg.query(`CREATE TABLE ${qualified(table)} (${definitions.join(', ')})`);
  }
}

async function copyData(mysqlConnection, pg, tableNames, columnsByTable) {
  for (const table of tableNames) {
    const columns = columnsByTable.get(table);
    const names = columns.map((column) => column.COLUMN_NAME);
    const [rows] = await mysqlConnection.query(`SELECT * FROM ${mysqlQuote(table)}`);
    if (!rows.length) { console.log(`  ${table}: 0 rows`); continue; }
    for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
      const batch = rows.slice(offset, offset + BATCH_SIZE);
      const values = [];
      const tuples = batch.map((row, rowIndex) => `(${names.map((name, columnIndex) => {
        values.push(normalizedValue(row[name], columns[columnIndex]));
        return `$${rowIndex * names.length + columnIndex + 1}`;
      }).join(', ')})`);
      await pg.query(`INSERT INTO ${qualified(table)} (${names.map(quote).join(', ')}) VALUES ${tuples.join(', ')}`, values);
    }
    console.log(`  ${table}: ${rows.length} rows`);
  }
}

async function addConstraintsAndIndexes(pg, indexes, foreignKeys, columnsByTable) {
  for (const rows of grouped(indexes, (row) => `${row.TABLE_NAME}\u0000${row.INDEX_NAME}`).values()) {
    const [first] = rows;
    const columns = rows.map((row) => quote(row.COLUMN_NAME)).join(', ');
    if (first.INDEX_NAME === 'PRIMARY') { await pg.query(`ALTER TABLE ${qualified(first.TABLE_NAME)} ADD PRIMARY KEY (${columns})`); continue; }
    const name = pgObjectName(first.TABLE_NAME, first.INDEX_NAME, ...rows.map((row) => row.COLUMN_NAME));
    await pg.query(`CREATE ${Number(first.NON_UNIQUE) === 0 ? 'UNIQUE ' : ''}INDEX ${quote(name)} ON ${qualified(first.TABLE_NAME)} (${columns})`);
  }
  // MySQL ENUM fields are deliberately copied as text. Some historic rows use
  // values no longer listed in a live column enum; a PostgreSQL CHECK would
  // reject those rows and turn a no-loss migration into a destructive one.
  // Application-level validation remains the source of truth until each enum
  // can be reviewed and tightened in a later, explicit schema migration.
  for (const rows of grouped(foreignKeys, (row) => `${row.TABLE_NAME}\u0000${row.CONSTRAINT_NAME}`).values()) {
    const [first] = rows;
    const localColumns = rows.map((row) => quote(row.COLUMN_NAME)).join(', ');
    const referencedColumns = rows.map((row) => quote(row.REFERENCED_COLUMN_NAME)).join(', ');
    const name = pgObjectName(first.TABLE_NAME, first.CONSTRAINT_NAME, ...rows.map((row) => row.COLUMN_NAME));
    await pg.query(`ALTER TABLE ${qualified(first.TABLE_NAME)} ADD CONSTRAINT ${quote(name)} FOREIGN KEY (${localColumns}) REFERENCES ${qualified(first.REFERENCED_TABLE_NAME)} (${referencedColumns}) ON UPDATE ${first.UPDATE_RULE} ON DELETE ${first.DELETE_RULE}`);
  }
}

async function addUpdatedAtTriggers(pg, columnsByTable) {
  await pg.query('CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = CURRENT_TIMESTAMP; RETURN NEW; END; $$');
  for (const [table, columns] of columnsByTable.entries()) {
    if (!columns.some((column) => column.COLUMN_NAME === 'updated_at')) continue;
    const trigger = pgObjectName(table, 'set_updated_at');
    await pg.query(`CREATE TRIGGER ${quote(trigger)} BEFORE UPDATE ON ${qualified(table)} FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()`);
  }
}

async function restartIdentities(pg, columnsByTable) {
  for (const [table, columns] of columnsByTable.entries()) {
    for (const column of columns.filter((item) => /auto_increment/i.test(String(item.EXTRA || '')))) {
      const result = await pg.query(`SELECT COALESCE(MAX(${quote(column.COLUMN_NAME)}), 0) + 1 AS next_value FROM ${qualified(table)}`);
      await pg.query(`ALTER TABLE ${qualified(table)} ALTER COLUMN ${quote(column.COLUMN_NAME)} RESTART WITH ${Number(result.rows[0].next_value)}`);
    }
  }
}

async function main() {
  const mysqlConnection = await mysql.createConnection(mysqlConfig());
  const pgPool = createPostgresPool();
  const pg = await pgPool.connect();
  try {
    const existing = await pg.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' LIMIT 1");
    if (existing.rows.length) throw new Error('Target PostgreSQL database is not empty. Refusing to overwrite it.');
    const tables = await applicationTables(mysqlConnection);
    const { columnsByTable, indexes, foreignKeys } = await loadMetadata(mysqlConnection, tables);
    console.log(`Creating ${tables.length} PostgreSQL tables...`);
    await createTables(pg, tables, columnsByTable);
    console.log('Copying data from MySQL (read-only source)...');
    await copyData(mysqlConnection, pg, tables, columnsByTable);
    console.log('Creating indexes, constraints and update triggers...');
    await addConstraintsAndIndexes(pg, indexes, foreignKeys, columnsByTable);
    await addUpdatedAtTriggers(pg, columnsByTable);
    await restartIdentities(pg, columnsByTable);
    console.log('PostgreSQL migration completed. Run npm run db:verify:postgres next.');
  } finally {
    pg.release(); await pgPool.end(); await mysqlConnection.end();
  }
}

main().catch((error) => { console.error('PostgreSQL migration failed:', error.message); process.exitCode = 1; });
