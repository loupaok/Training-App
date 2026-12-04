import fs from 'fs';
import path from 'path';
import { isPostgres } from '../database/pool.js';

// media_folders / media_assets are already ensured independently in
// clients.js, media.js and exercises.js (same MySQL-only DDL — on Postgres
// these tables are provisioned by a one-time migration instead, so every
// one of those ensure functions is a no-op there). Duplicated here too so
// this module has no import dependency on those route files.
async function ensureMediaTable(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS media_folders (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      parent_id INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (parent_id) REFERENCES media_folders(id) ON DELETE SET NULL,
      INDEX idx_parent_id (parent_id)
    )
  `);
  await connection.query(`
    CREATE TABLE IF NOT EXISTS media_assets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      asset_type ENUM('photo', 'icon') DEFAULT 'photo',
      url VARCHAR(600) NOT NULL,
      source VARCHAR(80) DEFAULT 'upload',
      folder_id INT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (folder_id) REFERENCES media_folders(id) ON DELETE SET NULL,
      INDEX idx_asset_type (asset_type),
      INDEX idx_source (source),
      INDEX idx_folder_id (folder_id)
    )
  `);
}

// Same root folder clients.js's /me/profile-photo already files its uploads
// under, so every role's profile photo ends up grouped in one place in the
// Media Library instead of scattered loose in uploads/media.
export async function ensureProfilePhotoFolder(connection) {
  await ensureMediaTable(connection);
  const [folders] = await connection.query(
    'SELECT id FROM media_folders WHERE LOWER(name) = LOWER(?) LIMIT 1',
    ['foto profil']
  );
  if (folders.length) return folders[0].id;
  const [result] = await connection.query(
    'INSERT INTO media_folders (name, parent_id) VALUES (?, NULL)',
    ['foto profil']
  );
  return result.insertId;
}

// Called after a replace/delete commits successfully, so the old file is
// only removed once the DB no longer references it.
export function deleteProfilePhotoFile(url) {
  if (!url) return;
  const filename = path.basename(url);
  if (!filename) return;
  const filePath = path.join('uploads', 'media', filename);
  fs.unlink(filePath, (err) => {
    if (err && err.code !== 'ENOENT') console.error('Profile photo file delete failed:', err.message);
  });
}
