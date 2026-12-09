import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authenticateToken } from '../middleware/auth.js';
import { optimizeUploadedImage } from '../utils/image-optimization.js';
import { sendMail, getEmailTemplate } from '../lib/mailer.js';
import { passwordResetEmail } from '../lib/email-templates.js';
import { getStaffLoginSettings, normalizeStaffLoginSlug } from '../lib/staff-login-settings.js';
import { getRegistrationAccessSettings, isEmailAllowedToRegister } from '../lib/registration-access-settings.js';
import { ensureProfilePhotoFolder, deleteProfilePhotoFile } from '../lib/profile-photo.js';
import { getMaintenanceSettingsCached, computeMaintenanceBypass } from '../lib/maintenance-settings.js';
import { revokeAccessToken, revokeAllUserTokens } from '../lib/token-revocation.js';

const router = express.Router();
const isProduction = process.env.NODE_ENV === 'production';
const passwordResetExpirySql = isPostgres
  ? "CURRENT_TIMESTAMP + INTERVAL '1 hour'"
  : 'DATE_ADD(NOW(), INTERVAL 1 HOUR)';

const profilePhotoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join('uploads', 'media');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
    cb(null, `profile-${req.user.id}-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const profilePhotoUpload = multer({
  storage: profilePhotoStorage,
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype));
  }
});

// Omitting maxAge makes a browser-session cookie (cleared when the browser
// closes) instead of a persistent one — this is what "remember me" toggles.
function cookieOptions(maxAge) {
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/',
    ...(maxAge ? { maxAge } : {}),
  };
}

function readCookie(req, name) {
  const cookieHeader = req.headers.cookie || '';
  return cookieHeader
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

export function setAuthCookies(res, accessToken, refreshToken, { persistent = true } = {}) {
  res.cookie('accessToken', accessToken, cookieOptions(persistent ? 7 * 24 * 60 * 60 * 1000 : null));
  if (refreshToken) {
    res.cookie('refreshToken', refreshToken, cookieOptions(persistent ? 30 * 24 * 60 * 60 * 1000 : null));
  }
}

function clearAuthCookies(res) {
  res.clearCookie('accessToken', { path: '/' });
  res.clearCookie('refreshToken', { path: '/' });
}

// Sign-in is refused for anyone the maintenance gate would turn away, so a
// client cannot obtain a session while the app is closed to them.
async function maintenanceBlocks(user) {
  const maintenance = await getMaintenanceSettingsCached(pool).catch(() => null);
  return maintenance?.enabled && !computeMaintenanceBypass(user, maintenance.mode) ? maintenance : null;
}

function sendMaintenance(res, maintenance) {
  return res.status(503).json({ code: 'MAINTENANCE', message: maintenance.message });
}

function isNativeClient(req) {
  return req.get('x-client-platform') === 'native';
}

function tokenResponseFor(req, accessToken, refreshToken = null) {
  // Browsers authenticate exclusively with HttpOnly cookies. Bearer tokens are
  // returned only to the Capacitor app, where they are needed for native API
  // requests and are stored outside browser localStorage.
  if (!isNativeClient(req)) return {};
  return {
    token: accessToken,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
  };
}

export function generateAccessToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRATION || '7d', jwtid: crypto.randomUUID() }
  );
}

export function generateRefreshToken() {
  return crypto.randomBytes(64).toString('hex');
}

function normalizeStatus(user) {
  if (['coach', 'admin'].includes(user.role)) return 'active';
  return user.status || 'pending_payment';
}

function getRedirectPath(user, onboardingCompleted = true) {
  if (['coach', 'admin', 'moderator'].includes(user.role)) return '/coach/dashboard';
  if (user.role === 'client' && !onboardingCompleted) return '/register';
  if (user.role === 'client' && user.status === 'active') return '/client/dashboard';
  if (user.role === 'client' && user.status === 'expired') return '/client/expired';
  if (user.role === 'client') return '/client/pending';
  return '/login';
}

let authSchemaReady = false;
let authSchemaEnsuring = null;

export async function ensureAuthSchema(connection) {
  // PostgreSQL is provisioned by the explicit migration, never by the
  // MySQL-specific runtime ALTER/CREATE statements below.
  if (isPostgres) return;
  if (authSchemaReady) return;

  if (!authSchemaEnsuring) {
    authSchemaEnsuring = (async () => {
      for (const statement of [
        'ALTER TABLE users ADD COLUMN first_name VARCHAR(100)',
        'ALTER TABLE users ADD COLUMN last_name VARCHAR(100)',
        'ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMP NULL',
        "ALTER TABLE users ADD COLUMN status ENUM('pending_payment', 'active', 'expired') DEFAULT 'pending_payment'",
        "ALTER TABLE users ADD COLUMN payment_method ENUM('bank', 'stripe') DEFAULT 'bank'",
        'ALTER TABLE users ADD COLUMN approved_at TIMESTAMP NULL',
        'ALTER TABLE users ADD COLUMN approved_by INT NULL',
        'ALTER TABLE users ADD COLUMN profile_photo VARCHAR(255)',
        'ALTER TABLE users ADD COLUMN specializations TEXT',
        'ALTER TABLE users ADD COLUMN permissions TEXT NULL',
        'ALTER TABLE users ADD COLUMN push_enabled TINYINT(1) NOT NULL DEFAULT 0',
        'ALTER TABLE users ADD COLUMN push_token VARCHAR(255) DEFAULT NULL',
        'ALTER TABLE users ADD COLUMN privacy_accepted_at TIMESTAMP NULL',
        'ALTER TABLE users ADD COLUMN terms_accepted_at TIMESTAMP NULL',
        "ALTER TABLE users ADD COLUMN font_size ENUM('small', 'medium', 'large') NOT NULL DEFAULT 'medium'"
      ]) {
        try {
          await connection.query(statement);
        } catch (error) {
          if (error.code !== 'ER_DUP_FIELDNAME') throw error;
        }
      }

      await connection.query(`
        CREATE TABLE IF NOT EXISTS refresh_tokens (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          token VARCHAR(255) NOT NULL UNIQUE,
          expires_at TIMESTAMP NOT NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          INDEX idx_token (token),
          INDEX idx_user_id (user_id)
        )
      `);

      await connection.query(`
        CREATE TABLE IF NOT EXISTS password_resets (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          token_hash CHAR(64) NOT NULL UNIQUE,
          expires_at TIMESTAMP NOT NULL,
          used_at TIMESTAMP NULL,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
          INDEX idx_password_reset_user (user_id),
          INDEX idx_password_reset_expiry (expires_at)
        )
      `);
      authSchemaReady = true;
    })();
  }

  try {
    await authSchemaEnsuring;
  } finally {
    if (!authSchemaReady) {
      authSchemaEnsuring = null;
    }
  }
}

async function getOnboardingCompleted(connection, userId, role) {
  if (role !== 'client') return true;

  try {
    const [rows] = await connection.query(
      'SELECT onboarding_completed FROM client_onboarding WHERE client_id = ? LIMIT 1',
      [userId]
    );
    if (rows.length > 0) return Boolean(rows[0].onboarding_completed);
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE' && error.code !== 'ER_BAD_FIELD_ERROR') throw error;
  }

  try {
    const [rows] = await connection.query(
      'SELECT id FROM onboarding_forms WHERE client_id = ?',
      [userId]
    );
    if (rows.length > 0) return true;
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }

  // Clients created through the new /register wizard skip onboarding_forms
  // entirely — their questionnaire answers are the completion signal instead.
  try {
    const [rows] = await connection.query(
      'SELECT id FROM questionnaire_answers WHERE client_id = ? LIMIT 1',
      [userId]
    );
    return rows.length > 0;
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return false;
    throw error;
  }
}

function buildUserResponse(user, onboardingCompleted = true) {
  const status = normalizeStatus(user);
  const fullName = user.full_name || [user.first_name, user.last_name].filter(Boolean).join(' ') || '';
  const response = {
    id: user.id,
    email: user.email,
    role: user.role,
    status,
    firstName: user.first_name || '',
    lastName: user.last_name || '',
    fullName,
    profilePhoto: user.profile_photo || null,
    profileTitle: user.specializations || null,
    permissions: (() => { try { const parsed = JSON.parse(user.permissions || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; } })(),
    pushEnabled: Boolean(user.push_enabled),
    fontSize: user.font_size || 'medium',
    onboardingCompleted
  };
  return { ...response, redirectTo: getRedirectPath(response, onboardingCompleted) };
}

router.get('/me', authenticateToken, async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureAuthSchema(connection);

    const [rows] = await connection.query(
      `SELECT id, email, role, status, full_name, first_name, last_name, profile_photo, specializations, permissions, push_enabled, font_size
       FROM users
       WHERE id = ? AND is_active = 1`,
      [req.user.id]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'User not found' });
    }

    const onboardingCompleted = await getOnboardingCompleted(connection, rows[0].id, rows[0].role);
    connection.release();

    res.json({ user: buildUserResponse(rows[0], onboardingCompleted) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/register', [
  async (req, res, next) => {
    const maintenance = await maintenanceBlocks({ role: 'client' });
    if (maintenance) return sendMaintenance(res, maintenance);
    const connection = await pool.getConnection();
    try {
      const settings = await getRegistrationAccessSettings(connection);
      if (isEmailAllowedToRegister(settings, req.body?.email)) return next();
      return res.status(403).json({ code: 'REGISTRATION_NOT_AVAILABLE', mode: settings.mode, message: settings.message });
    } catch (error) {
      console.error('Registration access check failed:', error);
      return res.status(503).json({ message: 'Η εγγραφή δεν είναι διαθέσιμη αυτή τη στιγμή.' });
    } finally {
      connection.release();
    }
  },
  body('email').isEmail(),
  body('password').isLength({ min: 8 }),
  body('fullName').notEmpty()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const { email, password, fullName } = req.body;

    const [existing] = await connection.query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length > 0) {
      connection.release();
      return res.status(400).json({ message: 'Email already registered' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const [result] = await connection.query(
      'INSERT INTO users (email, password, full_name, role, status, payment_method) VALUES (?, ?, ?, "client", "pending_payment", "bank")',
      [email, hashedPassword, fullName]
    );

    const user = {
      id: result.insertId,
      email,
      role: 'client',
      status: 'pending_payment',
      full_name: fullName,
      profile_photo: null,
      specializations: null
    };

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken();

    await connection.query(
      'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
      [user.id, refreshToken, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)]
    );
    connection.release();

    setAuthCookies(res, accessToken, refreshToken);
    const responseUser = buildUserResponse(user, false);

    res.status(201).json({
      message: 'User registered successfully',
      ...tokenResponseFor(req, accessToken, refreshToken),
      role: responseUser.role,
      status: responseUser.status,
      redirectTo: responseUser.redirectTo,
      user: responseUser
    });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// The frontend uses this narrow check to render the private staff login only
// at the currently configured path. It intentionally returns no metadata and
// exposes no list of staff URLs.
router.get('/staff-login/:access', async (req, res) => {
  let connection;
  try {
    connection = await pool.getConnection();
    const staffLogin = await getStaffLoginSettings(connection);
    const requestedSlug = normalizeStaffLoginSlug(req.params.access);
    if (!requestedSlug || requestedSlug !== staffLogin.slug) return res.sendStatus(404);
    return res.sendStatus(204);
  } catch (error) {
    console.error('Staff login path check failed:', error);
    return res.sendStatus(404);
  } finally {
    connection?.release();
  }
});

router.post('/login', [
  body('email').isEmail(),
  body('password').notEmpty(),
  body('remember').optional().isBoolean(),
  body('staffPortal').optional().isBoolean(),
  body('staffPath').optional().isString().isLength({ max: 160 })
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const { email, password } = req.body;
    // Native apps keep their own persistent secure storage regardless of this
    // checkbox — only the browser's cookie-based session honors "remember me".
    const remember = req.body.remember !== false;

    const [users] = await connection.query(
      `SELECT id, email, password, role, status, full_name, first_name, last_name, profile_photo, specializations, permissions
       FROM users
       WHERE email = ? AND is_active = 1`,
      [email]
    );

    if (users.length === 0) {
      connection.release();
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const user = users[0];
    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      connection.release();
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const isStaff = ['admin', 'coach', 'moderator'].includes(user.role);
    const submittedStaffSlug = normalizeStaffLoginSlug(req.body.staffPath);
    if (isStaff) {
      const staffLogin = await getStaffLoginSettings(connection);
      if (!req.body.staffPortal || submittedStaffSlug !== staffLogin.slug) {
        connection.release();
        // Keep the public login deliberately non-enumerating: do not disclose
        // that an account belongs to staff or that another entry point exists.
        return res.status(401).json({ message: 'Λάθος στοιχεία σύνδεσης. Προσπάθησε ξανά.' });
      }
    } else if (req.body.staffPortal) {
      connection.release();
      return res.status(401).json({ message: 'Λάθος στοιχεία σύνδεσης. Προσπάθησε ξανά.' });
    }

    const maintenance = await maintenanceBlocks(user);
    if (maintenance) {
      connection.release();
      return sendMaintenance(res, maintenance);
    }

    const accessToken = generateAccessToken(user);
    let refreshToken = null;
    if (remember) {
      refreshToken = generateRefreshToken();
      await connection.query(
        'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
        [user.id, refreshToken, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)]
      );
    }

    const onboardingCompleted = await getOnboardingCompleted(connection, user.id, user.role);
    connection.release();

    setAuthCookies(res, accessToken, refreshToken, { persistent: remember });
    const responseUser = buildUserResponse(user, onboardingCompleted);

    res.json({
      ...tokenResponseFor(req, accessToken, refreshToken),
      role: responseUser.role,
      status: responseUser.status,
      redirectTo: responseUser.redirectTo,
      user: responseUser
    });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

const FORGOT_PASSWORD_GENERIC_MESSAGE = 'Αν υπάρχει λογαριασμός με αυτό το email, θα λάβεις σύντομα email με οδηγίες επαναφοράς.';

// Always responds with the same generic message whether or not the email is
// registered — confirming/denying an account's existence here would let
// anyone enumerate real client emails.
router.post('/forgot-password', [
  body('email').isEmail().withMessage('Valid email required')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();
  try {
    await ensureAuthSchema(connection);
    const { email } = req.body;

    const [users] = await connection.query(
      'SELECT id, email, full_name, first_name FROM users WHERE email = ? AND is_active = 1',
      [email]
    );

    if (!users.length) {
      connection.release();
      return res.json({ message: FORGOT_PASSWORD_GENERIC_MESSAGE });
    }

    const user = users[0];
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await connection.query('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
    await connection.query(
      `INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ${passwordResetExpirySql})`,
      [user.id, tokenHash]
    );
    connection.release();

    const resetUrl = `${(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '')}/reset-password?token=${token}`;
    const name = user.first_name || user.full_name || '';
    getEmailTemplate('password_reset', { clientName: name, resetUrl })
      .then((template) => sendMail({ to: user.email, ...(template || passwordResetEmail(name, resetUrl)) }))
      .catch((error) => console.error('Password reset email failed', error));

    res.json({ message: FORGOT_PASSWORD_GENERIC_MESSAGE });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET lets the reset page show "link expired" before the person types a new
// password, instead of only finding out after submitting the form.
router.get('/reset-password', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return res.json({ valid: false });
  }

  const connection = await pool.getConnection();
  try {
    await ensureAuthSchema(connection);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const [rows] = await connection.query(
      'SELECT id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() LIMIT 1',
      [tokenHash]
    );
    res.json({ valid: rows.length > 0 });
  } catch (error) {
    console.error(error);
    res.status(500).json({ valid: false });
  } finally {
    connection.release();
  }
});

router.post('/reset-password', [
  body('token').isString().isLength({ min: 20 }).withMessage('Valid token required'),
  body('newPassword').isLength({ min: 8 }).withMessage('New password must be at least 8 characters')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const { token, newPassword } = req.body;
  const connection = await pool.getConnection();
  try {
    await ensureAuthSchema(connection);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const [rows] = await connection.query(
      'SELECT id, user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() LIMIT 1',
      [tokenHash]
    );
    if (!rows.length) {
      connection.release();
      return res.status(400).json({ message: 'Ο σύνδεσμος έχει λήξει ή έχει ήδη χρησιμοποιηθεί.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await connection.beginTransaction();
    await connection.query('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, rows[0].user_id]);
    await connection.query('UPDATE password_resets SET used_at = NOW() WHERE id = ?', [rows[0].id]);
    // A password reset should log out every other existing session too.
    await connection.query('DELETE FROM refresh_tokens WHERE user_id = ?', [rows[0].user_id]);
    await connection.commit();
    await revokeAllUserTokens(connection, rows[0].user_id);
    connection.release();

    res.json({ message: 'Ο κωδικός άλλαξε. Συνδέσου με τον νέο σου κωδικό.' });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/profile', authenticateToken, [
  body('fullName').optional().notEmpty().withMessage('Full name required'),
  body('profileTitle').optional().isString(),
  body('fontSize').optional().isIn(['small', 'medium', 'large']),
  body('pushEnabled').optional().isBoolean()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const { fullName, profileTitle, fontSize, pushEnabled } = req.body;

    const updates = [];
    const values = [];
    if (fullName !== undefined) {
      updates.push('full_name = ?');
      values.push(fullName);
    }
    if (profileTitle !== undefined) {
      updates.push('specializations = ?');
      values.push(profileTitle || null);
    }
    if (fontSize !== undefined) {
      updates.push('font_size = ?');
      values.push(fontSize);
    }
    if (pushEnabled !== undefined) {
      updates.push('push_enabled = ?');
      values.push(pushEnabled ? 1 : 0);
    }

    if (updates.length > 0) {
      values.push(req.user.id);
      await connection.query(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, values);
    }

    const [rows] = await connection.query(
      `SELECT id, email, role, status, full_name, first_name, last_name, profile_photo, specializations, permissions, push_enabled, font_size
       FROM users
       WHERE id = ?`,
      [req.user.id]
    );

    const onboardingCompleted = rows[0] ? await getOnboardingCompleted(connection, rows[0].id, rows[0].role) : true;
    connection.release();

    if (rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json({ user: buildUserResponse(rows[0], onboardingCompleted) });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /auth/profile-photo — any authenticated role can change their own avatar
router.post('/profile-photo', authenticateToken, (req, res, next) => {
  profilePhotoUpload.single('photo')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    next();
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Profile photo required' });
  }

  try {
    await optimizeUploadedImage(req.file, { maxWidth: 800, quality: 84 });
  } catch (error) {
    return res.status(400).json({ message: 'Invalid profile image' });
  }

  const url = `/uploads/media/${req.file.filename}`;
  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const folderId = await ensureProfilePhotoFolder(connection);
    const [[existing]] = await connection.query('SELECT profile_photo FROM users WHERE id = ?', [req.user.id]);

    await connection.beginTransaction();
    await connection.query('UPDATE users SET profile_photo = ? WHERE id = ?', [url, req.user.id]);
    if (existing?.profile_photo) {
      await connection.query("DELETE FROM media_assets WHERE url = ? AND source = 'profile_photo'", [existing.profile_photo]);
    }
    await connection.query(
      "INSERT INTO media_assets (title, asset_type, url, source, folder_id) VALUES (?, 'photo', ?, 'profile_photo', ?)",
      [`Profile photo - user ${req.user.id}`, url, folderId]
    );
    await connection.commit();

    const [rows] = await connection.query(
      `SELECT id, email, role, status, full_name, first_name, last_name, profile_photo, specializations, permissions, push_enabled, font_size
       FROM users
       WHERE id = ?`,
      [req.user.id]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'User not found' });
    }

    const onboardingCompleted = await getOnboardingCompleted(connection, rows[0].id, rows[0].role);
    connection.release();

    if (existing?.profile_photo) deleteProfilePhotoFile(existing.profile_photo);

    res.json({ user: buildUserResponse(rows[0], onboardingCompleted) });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /auth/profile-photo — any authenticated role can remove their own
// avatar: deletes the file from uploads/media, its Media Library entry, and
// clears the user's profile_photo column, so nothing orphaned is left behind.
router.delete('/profile-photo', authenticateToken, async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const [[existing]] = await connection.query('SELECT profile_photo FROM users WHERE id = ?', [req.user.id]);
    await connection.query('UPDATE users SET profile_photo = NULL WHERE id = ?', [req.user.id]);
    if (existing?.profile_photo) {
      await connection.query("DELETE FROM media_assets WHERE url = ? AND source = 'profile_photo'", [existing.profile_photo]);
    }

    const [rows] = await connection.query(
      `SELECT id, email, role, status, full_name, first_name, last_name, profile_photo, specializations, permissions, push_enabled, font_size
       FROM users
       WHERE id = ?`,
      [req.user.id]
    );
    const onboardingCompleted = rows.length ? await getOnboardingCompleted(connection, rows[0].id, rows[0].role) : false;
    connection.release();

    if (existing?.profile_photo) deleteProfilePhotoFile(existing.profile_photo);

    res.json({ user: rows.length ? buildUserResponse(rows[0], onboardingCompleted) : null });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /auth/change-password — any authenticated role, requires the current password
router.put('/change-password', authenticateToken, [
  body('currentPassword').notEmpty().withMessage('Current password required'),
  body('newPassword').isLength({ min: 8 }).withMessage('New password must be at least 8 characters')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const { currentPassword, newPassword } = req.body;
  const connection = await pool.getConnection();

  try {
    const [rows] = await connection.query('SELECT id, password FROM users WHERE id = ?', [req.user.id]);

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'User not found' });
    }

    const validPassword = await bcrypt.compare(currentPassword, rows[0].password);
    if (!validPassword) {
      connection.release();
      return res.status(400).json({ message: 'Ο τρέχων κωδικός δεν είναι σωστός' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await connection.query('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, req.user.id]);

    // Every other session ends here; this one continues on a fresh token pair.
    const persistent = Boolean(readCookie(req, 'refreshToken')) || isNativeClient(req);
    await connection.query('DELETE FROM refresh_tokens WHERE user_id = ?', [req.user.id]);
    await revokeAllUserTokens(connection, req.user.id);
    const accessToken = generateAccessToken(req.user);
    let refreshToken = null;
    if (persistent) {
      refreshToken = generateRefreshToken();
      await connection.query(
        'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
        [req.user.id, refreshToken, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)]
      );
    }
    connection.release();

    setAuthCookies(res, accessToken, refreshToken, { persistent });
    res.json({ message: 'Password updated successfully', ...tokenResponseFor(req, accessToken, refreshToken) });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

async function refreshHandler(req, res) {
  const refreshToken = req.body.refreshToken || readCookie(req, 'refreshToken');

  if (!refreshToken) {
    return res.status(400).json({ message: 'Refresh token required' });
  }

  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    const [rows] = await connection.query(
      `SELECT rt.user_id, u.email, u.role, u.status
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
       WHERE rt.token = ? AND rt.expires_at > NOW() AND u.is_active = 1`,
      [refreshToken]
    );

    connection.release();

    if (rows.length === 0) {
      clearAuthCookies(res);
      return res.status(401).json({ message: 'Invalid or expired refresh token' });
    }

    const user = { id: rows[0].user_id, email: rows[0].email, role: rows[0].role, status: rows[0].status };
    const maintenance = await maintenanceBlocks(user);
    if (maintenance) return sendMaintenance(res, maintenance);
    const accessToken = generateAccessToken(user);
    setAuthCookies(res, accessToken);

    res.json({
      ...tokenResponseFor(req, accessToken),
      role: user.role,
      status: normalizeStatus(user),
      redirectTo: getRedirectPath({ ...user, status: normalizeStatus(user) })
    });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
}

router.post('/refresh-token', refreshHandler);
router.post('/refresh', refreshHandler);

router.post('/logout', async (req, res) => {
  const refreshToken = req.body.refreshToken || readCookie(req, 'refreshToken');

  const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.split(' ')[1] : null;
  let accessPayload = null;
  try {
    accessPayload = jwt.verify(readCookie(req, 'accessToken') || bearer || '', process.env.JWT_SECRET);
  } catch {
    // No valid access token to revoke.
  }

  try {
    if (refreshToken || accessPayload?.jti) {
      const connection = await pool.getConnection();
      try {
        if (refreshToken) await connection.query('DELETE FROM refresh_tokens WHERE token = ?', [refreshToken]);
        if (accessPayload?.jti) await revokeAccessToken(connection, accessPayload.jti, accessPayload.exp);
      } finally {
        connection.release();
      }
    }
    clearAuthCookies(res);
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
