import { createWriteStream } from 'fs';
import { cp, mkdir, readdir, rm, stat, writeFile } from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import dotenv from 'dotenv';

dotenv.config({ path: process.env.ENV_FILE || '.env' });

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupRoot = path.resolve(process.env.BACKUP_DIR || path.join(process.cwd(), 'backups'));
const backupPath = path.join(backupRoot, timestamp);
const uploadsPath = path.resolve(process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads'));
const isPostgres = (process.env.DB_DIALECT || 'mysql').trim().toLowerCase() === 'postgres';
const mysqlDumpBinary = process.env.DB_DUMP_BIN || (process.platform === 'win32' ? 'mysqldump.exe' : 'mariadb-dump');
const postgresDumpBinary = process.env.POSTGRES_DUMP_BIN || (process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump');
const retentionDays = Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS || 30));
const shouldPruneBackups = process.env.BACKUP_PRUNE !== 'false';

function runMysqlDump(outputFile) {
  const args = [
    '--single-transaction', '--routines', '--events', '--add-drop-table',
    '--host', process.env.DB_HOST || '127.0.0.1',
    '--port', String(process.env.DB_PORT || 3306),
    '--user', process.env.DB_USER || 'root',
    '--databases', process.env.DB_NAME || 'coach_management',
  ];

  return new Promise((resolve, reject) => {
    const processDump = spawn(mysqlDumpBinary, args, {
      env: { ...process.env, MYSQL_PWD: process.env.DB_PASSWORD || '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const output = createWriteStream(outputFile, { flags: 'w' });
    let error = '';
    processDump.stdout.pipe(output);
    processDump.stderr.on('data', (chunk) => { error += chunk.toString(); });
    processDump.on('error', (cause) => reject(new Error(`Could not start ${mysqlDumpBinary}: ${cause.message}`)));
    processDump.on('close', (code) => {
      output.close();
      if (code === 0) resolve();
      else reject(new Error(`Database dump failed (${code}): ${error.trim()}`));
    });
  });
}

function runPostgresDump(outputFile) {
  const args = [
    '--format=custom', '--no-owner', '--no-privileges', '--file', outputFile,
    '--host', process.env.POSTGRES_HOST || '127.0.0.1',
    '--port', String(process.env.POSTGRES_PORT || 5432),
    '--username', process.env.POSTGRES_USER || 'postgres',
    process.env.POSTGRES_DB || 'coach_management_pg',
  ];
  return new Promise((resolve, reject) => {
    const processDump = spawn(postgresDumpBinary, args, {
      env: { ...process.env, PGPASSWORD: process.env.POSTGRES_PASSWORD || '' },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    let error = '';
    processDump.stderr.on('data', (chunk) => { error += chunk.toString(); });
    processDump.on('error', (cause) => reject(new Error(`Could not start ${postgresDumpBinary}: ${cause.message}`)));
    processDump.on('close', (code) => code === 0 ? resolve() : reject(new Error(`PostgreSQL dump failed (${code}): ${error.trim()}`)));
  });
}

async function pruneExpiredBackups() {
  const expiresAt = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await readdir(backupRoot, { withFileTypes: true });
  await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const target = path.join(backupRoot, entry.name);
    const info = await stat(target);
    if (info.mtimeMs < expiresAt) await rm(target, { recursive: true, force: true });
  }));
}

try {
  await mkdir(backupPath, { recursive: true });
  const databaseFile = path.join(backupPath, isPostgres ? 'database.dump' : 'database.sql');
  await (isPostgres ? runPostgresDump(databaseFile) : runMysqlDump(databaseFile));
  try {
    await cp(uploadsPath, path.join(backupPath, 'uploads'), { recursive: true, force: false, errorOnExist: false });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(path.join(backupPath, 'uploads'));
  }
  await writeFile(path.join(backupPath, 'manifest.json'), JSON.stringify({
    createdAt: new Date().toISOString(),
    dialect: isPostgres ? 'postgres' : 'mysql',
    database: isPostgres ? (process.env.POSTGRES_DB || 'coach_management_pg') : (process.env.DB_NAME || 'coach_management'),
    files: [isPostgres ? 'database.dump' : 'database.sql', 'uploads'],
  }, null, 2));
  if (shouldPruneBackups) await pruneExpiredBackups();
  console.log(`Backup completed: ${backupPath}`);
} catch (error) {
  console.error(`Backup failed: ${error.message}`);
  process.exitCode = 1;
}
