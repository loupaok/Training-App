import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authorizeRole } from '../middleware/auth.js';
import { removeUploadedFile, validateImageUpload } from '../utils/upload-security.js';

const router = express.Router();
const mediaUploadDir = path.join(process.cwd(), 'uploads', 'media');

fs.mkdirSync(mediaUploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: mediaUploadDir,
    filename: (req, file, cb) => {
      const extension = path.extname(file.originalname || '').toLowerCase();
      cb(null, `media-${Date.now()}-${Math.round(Math.random() * 1e9)}${extension}`);
    },
  }),
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname || '').toLowerCase();
    const isAdminSvg = req.user?.role === 'admin' && extension === '.svg' && file.mimetype === 'image/svg+xml';
    const isRaster = ['.jpg', '.jpeg', '.png'].includes(extension) && ['image/jpeg', 'image/png'].includes(file.mimetype);
    cb(isAdminSvg || isRaster ? null : new Error('Only JPG and PNG images are allowed. SVG is restricted to administrators.'), isAdminSvg || isRaster);
  },
  limits: { fileSize: 8 * 1024 * 1024 },
});

function uploadSingleMedia(req, res, next) {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    return res.status(400).json({ message: error.code === 'LIMIT_FILE_SIZE' ? 'File is too large' : error.message || 'Upload failed' });
  });
}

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

  const [columns] = await connection.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'media_assets'
       AND COLUMN_NAME = 'folder_id'`
  );

  if (columns.length === 0) {
    await connection.query('ALTER TABLE media_assets ADD COLUMN folder_id INT NULL');
    await connection.query('ALTER TABLE media_assets ADD INDEX idx_folder_id (folder_id)');
  }
}

async function ensureMediaCategories(connection) {
  if (isPostgres) return {};
  await ensureMediaTable(connection);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS media_category_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      category ENUM('exercise', 'food', 'progress_photo') NOT NULL,
      entity_id INT NOT NULL,
      folder_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (folder_id) REFERENCES media_folders(id) ON DELETE CASCADE,
      UNIQUE KEY uniq_category_entity (category, entity_id),
      INDEX idx_folder_id (folder_id)
    )
  `);

  return {};
}

async function registerWeeklyUpdatePhotos(connection, clientId) {
  await ensureMediaCategories(connection);

  const [photos] = await connection.query(
    `SELECT wuf.id, wuf.update_id, wuf.angle, wuf.file_url, wuf.original_name, wu.submitted_at, u.full_name, u.email
     FROM weekly_update_files wuf
     INNER JOIN weekly_updates wu ON wu.id = wuf.update_id
     INNER JOIN users u ON u.id = wu.client_id
     WHERE wu.client_id = ? AND wuf.file_type = 'photo'
     ORDER BY wu.submitted_at DESC, wuf.id DESC`,
    [clientId]
  );
  if (!photos.length) return 0;

  // Updates created before angle support stored every image as "other".
  // A complete legacy set is ordered as front / side / back by upload order.
  const legacySets = new Map();
  for (const photo of photos) {
    const batchKey = `${photo.update_id}:${new Date(photo.created_at || photo.submitted_at).toISOString()}`;
    const set = legacySets.get(batchKey) || [];
    set.push(photo);
    legacySets.set(batchKey, set);
  }
  for (const set of legacySets.values()) {
    if (set.length > 3 || set.some((photo) => ['front', 'side', 'back'].includes(photo.angle))) continue;
    const ordered = [...set].sort((a, b) => Number(a.id) - Number(b.id));
    for (const [index, photo] of ordered.entries()) {
      const angle = ['front', 'side', 'back'][index] || 'other';
      await connection.query('UPDATE weekly_update_files SET angle = ? WHERE id = ?', [angle, photo.id]);
      photo.angle = angle;
    }
  }

  let [[updatesFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id IS NULL AND LOWER(name) = LOWER(?) LIMIT 1',
    ['Updates']
  );
  if (!updatesFolder) {
    const [created] = await connection.query('INSERT INTO media_folders (name, parent_id) VALUES (?, NULL)', ['Updates']);
    updatesFolder = { id: created.insertId };
  }

  const clientName = String(photos[0].full_name || photos[0].email || `Client ${clientId}`).trim().slice(0, 220);
  let [[clientFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id = ? AND name = ? LIMIT 1',
    [updatesFolder.id, clientName]
  );
  if (!clientFolder) {
    const [created] = await connection.query(
      'INSERT INTO media_folders (name, parent_id) VALUES (?, ?)',
      [clientName, updatesFolder.id]
    );
    clientFolder = { id: created.insertId };
  }

  for (const photo of photos) {
    const url = String(photo.file_url || '').startsWith('/') ? photo.file_url : `/${photo.file_url}`;
    if (!url || url === '/') continue;
    const date = new Date(photo.submitted_at).toISOString().slice(0, 10);
    const filename = photo.original_name || path.basename(url);
    const title = `${clientName} - Update ${date} - ${filename}`.slice(0, 255);
    await connection.query(
      `INSERT INTO media_assets (title, asset_type, url, source, folder_id)
       SELECT ?, 'photo', ?, 'weekly_update', ?
       WHERE NOT EXISTS (
         SELECT 1 FROM media_assets WHERE source = 'weekly_update' AND url = ?
       )`,
      [title, url, clientFolder.id, url]
    );
  }

  return photos.length;
}

async function registerClientIntakePhotos(connection, clientId) {
  await ensureMediaCategories(connection);
  if (!isPostgres) {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS client_intake_files (
        id INT AUTO_INCREMENT PRIMARY KEY,
        client_id INT NOT NULL,
        file_url VARCHAR(255) NOT NULL,
        file_type ENUM('photo', 'pdf') NOT NULL,
        original_name VARCHAR(255),
        angle ENUM('front', 'side', 'back', 'other') NOT NULL DEFAULT 'other',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_client_id (client_id)
      )
    `);
    try {
      await connection.query("ALTER TABLE client_intake_files ADD COLUMN angle ENUM('front', 'side', 'back', 'other') NOT NULL DEFAULT 'other' AFTER original_name");
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
  const [photos] = await connection.query(
    `SELECT intake.id, intake.angle, intake.file_url, intake.original_name, intake.created_at, u.full_name, u.email
     FROM client_intake_files intake
     INNER JOIN users u ON u.id = intake.client_id
     WHERE intake.client_id = ? AND intake.file_type = 'photo'
     ORDER BY intake.created_at ASC, intake.id ASC`,
    [clientId],
  );
  if (!photos.length) return 0;

  // Registration photos were historically saved without their selected angle.
  // Only infer a conventional set of up to three unlabelled images.
  const intakeSet = photos.slice(0, 3);
  if (intakeSet.length === 3 && intakeSet.every((photo) => !['front', 'side', 'back'].includes(photo.angle))) {
    for (const [index, photo] of intakeSet.entries()) {
      const angle = ['front', 'side', 'back'][index] || 'other';
      await connection.query('UPDATE client_intake_files SET angle = ? WHERE id = ?', [angle, photo.id]);
      photo.angle = angle;
    }
  }

  let [[rootFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id IS NULL AND LOWER(name) = LOWER(?) LIMIT 1',
    ['Updates'],
  );
  if (!rootFolder) {
    const [created] = await connection.query('INSERT INTO media_folders (name, parent_id) VALUES (?, NULL)', ['Updates']);
    rootFolder = { id: created.insertId };
  }

  const clientName = String(photos[0].full_name || photos[0].email || `Client ${clientId}`).trim().slice(0, 220);
  let [[clientFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id = ? AND name = ? LIMIT 1',
    [rootFolder.id, clientName],
  );
  if (!clientFolder) {
    const [created] = await connection.query('INSERT INTO media_folders (name, parent_id) VALUES (?, ?)', [clientName, rootFolder.id]);
    clientFolder = { id: created.insertId };
  }

  for (const photo of photos) {
    const url = String(photo.file_url || '').startsWith('/') ? photo.file_url : `/${photo.file_url}`;
    if (!url || url === '/') continue;
    const filename = photo.original_name || path.basename(url);
    const title = `${clientName} - Αρχικές φωτογραφίες - ${filename}`.slice(0, 255);
    await connection.query(
      `INSERT INTO media_assets (title, asset_type, url, source, folder_id)
       SELECT ?, 'photo', ?, 'registration_progress', ?
       WHERE NOT EXISTS (SELECT 1 FROM media_assets WHERE source = 'registration_progress' AND url = ?)`,
      [title, url, clientFolder.id, url],
    );
  }
  return photos.length;
}

async function registerPaymentProofs(connection) {
  await ensureMediaTable(connection);
  const [proofs] = await connection.query(
    `SELECT p.id, p.proof_url, p.created_at, u.id AS client_id, u.full_name, u.email
     FROM payments p
     INNER JOIN users u ON u.id = p.client_id
     WHERE p.proof_url IS NOT NULL AND TRIM(p.proof_url) <> ''
     ORDER BY p.created_at DESC`
  );
  if (!proofs.length) return 0;

  let [[rootFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id IS NULL AND LOWER(name) = LOWER(?) LIMIT 1',
    ['Αποδεικτικά Πληρωμών']
  );
  if (!rootFolder) {
    const [created] = await connection.query(
      'INSERT INTO media_folders (name, parent_id) VALUES (?, NULL)',
      ['Αποδεικτικά Πληρωμών']
    );
    rootFolder = { id: created.insertId };
  }

  const foldersByClient = new Map();
  for (const proof of proofs) {
    const clientName = String(proof.full_name || proof.email || `Πελάτης ${proof.client_id}`).trim().slice(0, 220);
    let folderId = foldersByClient.get(proof.client_id);
    if (!folderId) {
      let [[clientFolder]] = await connection.query(
        'SELECT id FROM media_folders WHERE parent_id = ? AND name = ? LIMIT 1',
        [rootFolder.id, clientName]
      );
      if (!clientFolder) {
        const [created] = await connection.query(
          'INSERT INTO media_folders (name, parent_id) VALUES (?, ?)',
          [clientName, rootFolder.id]
        );
        clientFolder = { id: created.insertId };
      }
      folderId = clientFolder.id;
      foldersByClient.set(proof.client_id, folderId);
    }

    const rawUrl = String(proof.proof_url || '');
    const url = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
    const title = `${clientName} - Αποδεικτικό πληρωμής - ${path.basename(rawUrl)}`.slice(0, 255);
    await connection.query(
      `INSERT INTO media_assets (title, asset_type, url, source, folder_id)
       SELECT ?, 'photo', ?, 'payment_proof', ?
       WHERE NOT EXISTS (
         SELECT 1 FROM media_assets WHERE source = 'payment_proof' AND url IN (?, ?)
       )`,
      [title, url, folderId, url, rawUrl]
    );
  }
  return proofs.length;
}

export { ensureMediaCategories, registerWeeklyUpdatePhotos, registerClientIntakePhotos };

router.get('/', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const scope = req.query.scope === 'exercise' ? 'exercise' : null;
  const limit = req.query.limit === undefined ? null : Number(req.query.limit);
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
    return res.status(400).json({ message: 'limit must be a positive integer' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await ensureMediaTable(connection);
    await registerPaymentProofs(connection);
    // Backfill progress photos uploaded before the Media mirror existed.
    // registerWeeklyUpdatePhotos is idempotent (source + URL are unique), so
    // this also keeps the library in sync without duplicating assets.
    const [updateClients] = await connection.query(
      `SELECT DISTINCT wu.client_id
       FROM weekly_updates wu
       INNER JOIN weekly_update_files wuf ON wuf.update_id = wu.id
       WHERE wuf.file_type = 'photo'`,
    );
    for (const row of updateClients) await registerWeeklyUpdatePhotos(connection, row.client_id);
    const [intakeClients] = await connection.query(
      `SELECT DISTINCT client_id FROM client_intake_files WHERE file_type = 'photo'`,
    );
    for (const row of intakeClients) await registerClientIntakePhotos(connection, row.client_id);

    const params = [];
    const filters = [];
    if (search) {
      const pattern = `%${search.replace(/[!%_]/g, '!$&')}%`;
      filters.push(isPostgres
        ? `(ma.title LIKE ? ESCAPE '!' OR regexp_replace(split_part(split_part(ma.url, '?', 1), '#', 1), '^.*/', '') LIKE ? ESCAPE '!')`
        : `(ma.title LIKE ? ESCAPE '!' OR SUBSTRING_INDEX(SUBSTRING_INDEX(SUBSTRING_INDEX(ma.url, '?', 1), '#', 1), '/', -1) LIKE ? ESCAPE '!')`);
      params.push(pattern, pattern);
    }
    if (scope === 'exercise') {
      filters.push(`NOT EXISTS (SELECT 1 FROM foods f WHERE f.image_url = ma.url)`);
    }
    const filter = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    if (limit !== null) params.push(limit);
    const [mediaRows] = await connection.query(
      `SELECT ma.id, ma.title, ma.asset_type AS assetType, ma.url, ma.source,
              ma.folder_id AS folderId, mf.name AS folderName, 'media_asset' AS kind
       FROM media_assets ma
       LEFT JOIN media_folders mf ON mf.id = ma.folder_id
       ${filter}
       ORDER BY ma.updated_at DESC, ma.id DESC
       ${limit !== null ? 'LIMIT ?' : ''}`,
      params
    );

    res.json(mediaRows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection?.release();
  }
});

router.get('/folders', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    await registerPaymentProofs(connection);

    const [folders] = await connection.query(
      `SELECT mf.id, mf.name, mf.parent_id AS parentId, NULL AS category,
              (SELECT COUNT(*) FROM media_assets ma WHERE ma.folder_id = mf.id) AS itemCount
       FROM media_folders mf
       ORDER BY mf.name`
    );

    connection.release();
    res.json(folders);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/folders', authorizeRole(['coach', 'admin']), [
  body('name').trim().notEmpty(),
  body('parentId').optional({ nullable: true }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    const [result] = await connection.query(
      'INSERT INTO media_folders (name, parent_id) VALUES (?, ?)',
      [req.body.name, req.body.parentId || null]
    );
    connection.release();
    res.status(201).json({ id: result.insertId, name: req.body.name, parentId: req.body.parentId || null, itemCount: 0 });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/folders/:id', authorizeRole(['coach', 'admin']), [
  body('name').trim().notEmpty(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);

    const [[folder]] = await connection.query('SELECT id FROM media_folders WHERE id = ?', [req.params.id]);
    if (!folder) {
      connection.release();
      return res.status(404).json({ message: 'Folder not found' });
    }

    const [result] = await connection.query(
      'UPDATE media_folders SET name = ? WHERE id = ?',
      [req.body.name, req.params.id]
    );
    connection.release();

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Folder not found' });
    }

    res.json({ id: Number(req.params.id), name: req.body.name });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Deleting a folder is non-destructive to its contents: both the assets filed
// directly in it and any child subfolders are moved up to its own parent
// (or to the root, if it had none) before the folder row itself is removed.
router.delete('/folders/:id', authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);

    const [[folder]] = await connection.query('SELECT parent_id AS parentId FROM media_folders WHERE id = ?', [req.params.id]);
    if (!folder) {
      connection.release();
      return res.status(404).json({ message: 'Folder not found' });
    }

    await connection.query('UPDATE media_assets SET folder_id = ? WHERE folder_id = ?', [folder.parentId, req.params.id]);
    await connection.query('UPDATE media_folders SET parent_id = ? WHERE parent_id = ?', [folder.parentId, req.params.id]);
    await connection.query('DELETE FROM media_folders WHERE id = ?', [req.params.id]);
    connection.release();

    res.json({ message: 'Folder deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/upload', authorizeRole(['coach', 'admin']), uploadSingleMedia, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Media file required' });
  }

  try {
    await validateImageUpload(req.file, { allowSvg: req.user.role === 'admin' });
  } catch (error) {
    await removeUploadedFile(req.file);
    return res.status(400).json({ message: error.message || 'Invalid image file' });
  }

  const title = req.body.title || req.file.originalname || 'Media asset';
  const assetType = req.body.assetType === 'icon' ? 'icon' : 'photo';
  const folderId = req.body.folderId || null;
  const url = `/uploads/media/${req.file.filename}`;

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    const [result] = await connection.query(
      'INSERT INTO media_assets (title, asset_type, url, source, folder_id) VALUES (?, ?, ?, "upload", ?)',
      [title, assetType, url, folderId]
    );
    connection.release();
    res.status(201).json({ id: result.insertId, title, assetType, url, folderId, source: 'upload', kind: 'media_asset' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/assets/:id/folder', authorizeRole(['coach', 'admin']), [
  body('folderId').optional({ nullable: true }),
], async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    const [result] = await connection.query(
      'UPDATE media_assets SET folder_id = ? WHERE id = ?',
      [req.body.folderId || null, req.params.id]
    );
    connection.release();

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Asset not found' });
    }

    res.json({ message: 'Asset moved' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /assets/:id/file swaps the file for an existing media_asset (keeps the
// same row/id, just points it at a newly uploaded image).
router.put('/assets/:id/file', authorizeRole(['coach', 'admin']), uploadSingleMedia, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Image file required' });
  }

  try {
    await validateImageUpload(req.file, { allowSvg: req.user.role === 'admin' });
  } catch (error) {
    await removeUploadedFile(req.file);
    return res.status(400).json({ message: error.message || 'Invalid image file' });
  }

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    const url = `/uploads/media/${req.file.filename}`;
    const [result] = await connection.query('UPDATE media_assets SET url = ? WHERE id = ?', [url, req.params.id]);
    connection.release();

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Asset not found' });
    }
    res.json({ message: 'Media asset replaced', url });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/assets/bulk-move', authorizeRole(['coach', 'admin']), [
  body('ids').isArray({ min: 1 }),
  body('folderId').optional({ nullable: true }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);
    await connection.query(
      'UPDATE media_assets SET folder_id = ? WHERE id IN (?)',
      [req.body.folderId || null, req.body.ids]
    );
    connection.release();
    res.json({ message: 'Assets moved' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/:kind/:id', authorizeRole(['coach', 'admin']), [
  body('title').optional().isString(),
  body('url').optional({ nullable: true }).isString(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const { kind, id } = req.params;
  const { title, url } = req.body;

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);

    if (kind === 'exercise_image') {
      await connection.query('UPDATE exercises SET image_url = ? WHERE id = ?', [url || null, id]);
      connection.release();
      return res.json({ message: 'Exercise image updated' });
    }

    await connection.query(
      `UPDATE media_assets SET title = COALESCE(?, title) WHERE id = ?`,
      [title || null, id]
    );
    connection.release();
    res.json({ message: 'Media asset updated' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:kind/:id', authorizeRole(['coach', 'admin']), async (req, res) => {
  const { kind, id } = req.params;

  try {
    const connection = await pool.getConnection();
    await ensureMediaTable(connection);

    if (kind === 'exercise_image') {
      await connection.query('UPDATE exercises SET image_url = NULL WHERE id = ?', [id]);
      connection.release();
      return res.json({ message: 'Exercise image removed' });
    }

    const [[asset]] = await connection.query('SELECT url, source FROM media_assets WHERE id = ?', [id]);
    if (asset?.source === 'payment_proof') {
      const withoutLeadingSlash = asset.url.replace(/^\//, '');
      await connection.query(
        'UPDATE payments SET proof_url = NULL, proof_uploaded_at = NULL WHERE proof_url IN (?, ?)',
        [asset.url, withoutLeadingSlash]
      );
    }
    await connection.query('DELETE FROM media_assets WHERE id = ?', [id]);
    if (asset?.source === 'weekly_update') {
      const withoutLeadingSlash = asset.url.replace(/^\//, '');
      await connection.query('DELETE FROM weekly_update_files WHERE file_url IN (?, ?)', [asset.url, withoutLeadingSlash]);
    }
    if (asset?.source === 'registration_progress') {
      const withoutLeadingSlash = asset.url.replace(/^\//, '');
      await connection.query('DELETE FROM client_intake_files WHERE file_url IN (?, ?)', [asset.url, withoutLeadingSlash]);
    }
    connection.release();

    const removableUpload = asset?.url && /^(\/)?uploads\/(media|payments)\//.test(asset.url);
    if (removableUpload) {
      const filePath = path.resolve(process.cwd(), asset.url.replace(/^\//, ''));
      const uploadsRoot = path.resolve(process.cwd(), 'uploads');
      if (!filePath.startsWith(`${uploadsRoot}${path.sep}`)) {
        return res.status(400).json({ message: 'Invalid media path' });
      }
      fs.unlink(filePath, () => {});
    }

    res.json({ message: 'Media asset deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
