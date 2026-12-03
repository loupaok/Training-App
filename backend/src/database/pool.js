import mysql from 'mysql2/promise';
import { createPostgresPool } from './postgres/config.js';

const MYSQL_ONLY_SYNTAX = [
  [/\bON\s+DUPLICATE\s+KEY\b/i, 'ON DUPLICATE KEY'],
  [/\bINSERT\s+IGNORE\b/i, 'INSERT IGNORE'],
  [/\bAUTO_INCREMENT\b/i, 'AUTO_INCREMENT'],
  [/\bDATE_(?:ADD|SUB|FORMAT)\s*\(/i, 'MySQL date functions'],
  [/\bDATEDIFF\s*\(/i, 'DATEDIFF'],
  [/\bGROUP_CONCAT\s*\(/i, 'GROUP_CONCAT'],
  [/\bSUBSTRING_INDEX\s*\(/i, 'SUBSTRING_INDEX'],
  [/\bJSON_OBJECT\s*\(/i, 'JSON_OBJECT'],
  [/\bDAYOFWEEK\s*\(/i, 'DAYOFWEEK'],
];

export const databaseDialect = (process.env.DB_DIALECT || 'mysql').trim().toLowerCase();
export const isPostgres = databaseDialect === 'postgres';

/** Converts mysql2 positional parameters without altering quoted literals. */
export function postgresPlaceholders(sql) {
  let index = 0;
  let quote = null;
  let escaped = false;
  let result = '';

  for (const char of String(sql)) {
    if (quote) {
      result += char === quote && quote === '`' ? '"' : char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      result += char === '`' ? '"' : char;
    } else if (char === '?') {
      index += 1;
      result += `$${index}`;
    } else result += char;
  }
  return result;
}

export function assertPostgresCompatible(sql) {
  const unsupported = MYSQL_ONLY_SYNTAX.find(([pattern]) => pattern.test(sql));
  if (unsupported) {
    throw new Error(`PostgreSQL compatibility: ${unsupported[1]} has not been ported yet. Keep DB_DIALECT=mysql until this route is migrated.`);
  }
}

function parameterCount(sql) {
  const converted = postgresPlaceholders(sql);
  const matches = converted.match(/\$\d+/g);
  return matches ? matches.length : 0;
}

function expandMysqlBulkValues(sql, values) {
  // mysql2 accepts `VALUES ?` with an array of rows. PostgreSQL requires a
  // placeholder for every individual value. Only this exact mysql2 bulk form
  // is expanded; JSON arrays inside `VALUES (?)` stay untouched.
  const match = /\bVALUES\s+\?/i.exec(sql);
  if (!match) return { sql, values };

  const valueIndex = parameterCount(sql.slice(0, match.index + match[0].length - 1));
  const rows = values[valueIndex];
  if (!Array.isArray(rows) || !rows.length || !rows.every(Array.isArray)) return { sql, values };
  const width = rows[0].length;
  if (!width || rows.some((row) => row.length !== width)) {
    throw new Error('PostgreSQL compatibility: bulk insert rows must have the same number of columns.');
  }

  const expandedSql = `${sql.slice(0, match.index)}VALUES ${rows.map((row) => `(${row.map(() => '?').join(', ')})`).join(', ')}${sql.slice(match.index + match[0].length)}`;
  return {
    sql: expandedSql,
    values: [...values.slice(0, valueIndex), ...rows.flat(), ...values.slice(valueIndex + 1)],
  };
}

export function postgresQuery(sql, values = []) {
  const expanded = expandMysqlBulkValues(sql, values);
  let text = postgresPlaceholders(expanded.sql)
    .replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
    .replace(/\bCURDATE\s*\(\s*\)/gi, 'CURRENT_DATE')
    // MySQL's default collation makes LIKE case-insensitive; PostgreSQL's LIKE
    // is case-sensitive. Every existing route relies on the MySQL behavior
    // (search boxes for client/food/exercise names, etc.), so translate to
    // PostgreSQL's case-insensitive equivalent instead of silently changing
    // search results. `\b` doesn't match inside "ILIKE" (I is a word char).
    .replace(/\bLIKE\b/gi, 'ILIKE');

  // PostgreSQL folds unquoted identifiers to lower case. The existing MySQL
  // routes use camelCase aliases extensively (e.g. `AS imageUrl`), which
  // would otherwise arrive at the frontend as `imageurl`. Quote camelCase
  // aliases so the API response keeps its established field names.
  text = text.replace(/\bAS\s+([A-Za-z_][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, (_match, alias) => `AS "${alias}"`);

  expanded.values.forEach((value, index) => {
    if (!Array.isArray(value)) return;
    const parameter = index + 1;
    const inList = new RegExp(String.raw`\bIN\s*\(\s*\$${parameter}\s*\)`, 'gi');
    text = text.replace(inList, `= ANY($${parameter})`);
  });

  return { text, values: expanded.values };
}

function toMysqlResult(result) {
  if (result.command === 'SELECT' || result.command === 'SHOW') return [result.rows];
  return [{
    insertId: result.rows?.[0]?.id ?? 0,
    affectedRows: result.rowCount ?? 0,
    changedRows: result.rowCount ?? 0,
  }];
}

class PostgresConnection {
  constructor(client) { this.client = client; }
  async query(sql, values = []) {
    assertPostgresCompatible(sql);
    return toMysqlResult(await this.client.query(postgresQuery(sql, values)));
  }
  async beginTransaction() { await this.client.query('BEGIN'); }
  async commit() { await this.client.query('COMMIT'); }
  async rollback() { await this.client.query('ROLLBACK'); }
  release() { this.client.release(); }
}

function createPostgresCompatibilityPool() {
  const pgPool = createPostgresPool();
  return {
    async query(sql, values = []) {
      assertPostgresCompatible(sql);
      return toMysqlResult(await pgPool.query(postgresQuery(sql, values)));
    },
    async getConnection() { return new PostgresConnection(await pgPool.connect()); },
    async end() { await pgPool.end(); },
  };
}

export function createDatabasePool(mysqlOptions = {}) {
  if (isPostgres) return createPostgresCompatibilityPool();
  if (databaseDialect !== 'mysql') throw new Error(`Unsupported DB_DIALECT "${databaseDialect}". Use mysql or postgres.`);
  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    decimalNumbers: true,
    ...mysqlOptions,
  });
}
