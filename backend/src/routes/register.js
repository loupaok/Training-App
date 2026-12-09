import express from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import bcrypt from 'bcryptjs';
import { ensureAuthSchema, generateAccessToken, generateRefreshToken, setAuthCookies } from './auth.js';
import { getDefaultCoachId, notifyCoaches, ensureNotificationsSchema } from './clients.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { ensureQuestionnaireSchema } from './questionnaire.js';
import { ensurePackagesSchema, ensurePricingPlansSchema, getPackageQuote, getPaymentSettings } from './pricingPlans.js';
import { getEmailTemplate, sendMail } from '../lib/mailer.js';
import { registrationEmail } from '../lib/email-templates.js';
import { logClientActivity } from '../lib/client-activity-log.js';
import { optimizeImageBufferToFile, optimizeUploadedImages } from '../utils/image-optimization.js';
import { registerClientIntakePhotos } from './media.js';
import { getRegistrationAccessSettings, isEmailAllowedToRegister } from '../lib/registration-access-settings.js';
import { getMaintenanceSettingsCached, computeMaintenanceBypass } from '../lib/maintenance-settings.js';

// Registration-time intake photos/PDF. The user doesn't exist yet when the
// upload arrives, so files are buffered in memory and only written to
// uploads/media/progress/{userId}/ once the transaction below has actually
// created that user — never to a path keyed on a not-yet-real id.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isPhoto = file.fieldname === 'photos' && /^image\/(jpeg|png|webp)$/.test(file.mimetype);
    const isPdf = file.fieldname === 'pdf' && file.mimetype === 'application/pdf';
    (isPhoto || isPdf) ? cb(null, true) : cb(new Error('Only JPG/PNG/WEBP photos or a PDF are allowed'));
  },
});

const progressUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join('uploads', 'media', 'progress', String(req.user.id));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isPhoto = file.fieldname === 'photos' && /^image\/(jpeg|png|webp)$/.test(file.mimetype);
    const isPdf = file.fieldname === 'pdf' && file.mimetype === 'application/pdf';
    (isPhoto || isPdf) ? cb(null, true) : cb(new Error('Only JPG/PNG/WEBP photos or a PDF are allowed'));
  },
});

function normalizedQuestionText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('el-GR');
}

function registrationAnswer(activeQuestions, answers, matches) {
  const question = activeQuestions.find((item) => matches(normalizedQuestionText(item.question)));
  const entry = question ? answers.find((item) => item && Number(item.question_id) === Number(question.id)) : null;
  return entry?.answer === undefined || entry?.answer === null ? null : String(entry.answer).trim() || null;
}

function numericRegistrationAnswer(value) {
  const number = Number(String(value || '').replace(',', '.'));
  return Number.isFinite(number) ? number : null;
}

function isAtLeast18(dateOfBirth) {
  const value = String(dateOfBirth || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const birthDate = new Date(`${value}T12:00:00`);
  if (Number.isNaN(birthDate.getTime())) return false;
  const eighteenthBirthday = new Date(birthDate);
  eighteenthBirthday.setFullYear(birthDate.getFullYear() + 18);
  return eighteenthBirthday <= new Date();
}

async function ensureClientIntakeFilesSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_intake_files (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      file_url VARCHAR(255) NOT NULL,
      file_type ENUM('photo', 'pdf') NOT NULL,
      original_name VARCHAR(255),
      angle ENUM('front', 'side', 'back', 'other') NOT NULL DEFAULT 'other',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id)
    )
  `);
  try {
    await connection.query("ALTER TABLE client_intake_files ADD COLUMN angle ENUM('front', 'side', 'back', 'other') NOT NULL DEFAULT 'other' AFTER original_name");
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }
}

async function ensureSocialLinksSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS social_links (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      platform VARCHAR(64) NOT NULL,
      url VARCHAR(500) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_social_link_platform (user_id, platform),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

async function ensureProgressPhotoConsentSchema(connection) {
  if (isPostgres) return;
  for (const statement of [
    "ALTER TABLE clients ADD COLUMN progress_photo_social_consent ENUM('yes', 'no') NULL",
    'ALTER TABLE clients ADD COLUMN progress_photo_social_consent_at DATETIME NULL',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

function parseSocialLinks(value) {
  const allowedPlatforms = new Set(['Instagram', 'TikTok', 'Facebook', 'YouTube', 'Άλλο']);
  try {
    const links = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(links)) return [];
    return links
      .map((link) => ({ platform: String(link?.platform || '').trim().slice(0, 64), url: String(link?.url || '').trim().slice(0, 500) }))
      .filter((link) => allowedPlatforms.has(link.platform) && /^https?:\/\/[^\s]+$/i.test(link.url));
  } catch {
    return [];
  }
}

// The subscription created at registration must not read as "active" to the
// coach before they've actually approved the payment — the status ENUM only
// had post-approval states, so this adds the missing pre-approval one.
async function ensureSubscriptionPendingStatus(connection) {
  if (isPostgres) return;
  await connection.query(
    "ALTER TABLE subscriptions MODIFY COLUMN status ENUM('pending_payment', 'active', 'expiring_soon', 'paused', 'cancelled', 'expired') NOT NULL DEFAULT 'active'"
  );
}

async function ensureRegistrationPaymentMethods(connection) {
  if (isPostgres) return;
  await connection.query(
    "ALTER TABLE users MODIFY COLUMN payment_method ENUM('bank', 'stripe', 'paypal', 'cash') DEFAULT 'bank'"
  );
}

async function ensureRegistrationEmailVerificationSchema(connection) {
  if (isPostgres) return;
  try {
    await connection.query('ALTER TABLE users ADD COLUMN email_verified_at TIMESTAMP NULL');
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }
  await connection.query(`
    CREATE TABLE IF NOT EXISTS email_verifications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMP NOT NULL,
      used_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_email_verification_user (user_id),
      INDEX idx_email_verification_expiry (expires_at)
    )
  `);
}

function verificationEmail(clientName, verificationUrl) {
  const safeName = String(clientName || '');
  return {
    subject: 'Επιβεβαίωσε το email σου',
    html: `<div style="background:#f4f4f2;padding:32px 16px;font-family:Arial,sans-serif;color:#0b0b0b"><div style="max-width:560px;margin:auto;border-radius:20px;background:#fff;padding:32px"><div style="width:48px;height:48px;border-radius:50%;background:#b0f90c;display:grid;place-items:center;font-size:24px">✓</div><h1 style="margin:22px 0 10px;font-size:26px">Επιβεβαίωσε το email σου</h1><p style="line-height:1.6;color:#555">Γεια σου ${safeName}, η εγγραφή σου καταχωρήθηκε. Επιβεβαίωσε τη διεύθυνση email σου για να λαμβάνεις ενημερώσεις για την πληρωμή και τα πλάνα σου.</p><a href="${verificationUrl}" style="display:inline-block;margin-top:18px;border-radius:999px;background:#b0f90c;padding:14px 22px;color:#0b0b0b;font-weight:800;text-decoration:none">Επιβεβαίωση email</a><p style="margin-top:22px;font-size:12px;color:#6a6a6a">Ο σύνδεσμος ισχύει για 24 ώρες.</p></div></div>`,
  };
}

// A reliable reference back to the pricing plan a subscription was created
// from — subscriptions.plan_name is just a copied text snapshot, so without
// this, points-reward lookup would have to guess by matching that text.
export async function ensureSubscriptionPlanIdColumn(connection) {
  if (isPostgres) return;
  try {
    await connection.query('ALTER TABLE subscriptions ADD COLUMN plan_id INT NULL');
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }
}

async function ensureRegistrationProgressSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_onboarding (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL UNIQUE,
      onboarding_completed TINYINT(1) NOT NULL DEFAULT 0,
      completed_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  for (const statement of [
    "ALTER TABLE client_onboarding ADD COLUMN onboarding_status VARCHAR(20) NOT NULL DEFAULT 'not_started'",
    'ALTER TABLE client_onboarding ADD COLUMN current_step TINYINT NOT NULL DEFAULT 0',
    'ALTER TABLE client_onboarding ADD COLUMN draft_data JSON NULL',
    'ALTER TABLE clients ADD COLUMN target_weight_kg DECIMAL(6,2) NULL',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

// New public registration flow — replaces POST /auth/register as the primary
// signup path (collects account details + questionnaire + plan + payment in
// one transactional call). The old /auth/register, /clients/me/onboarding and
// /clients/me/billing endpoints are left untouched for any in-progress client
// already partway through that older flow.

const router = express.Router();

async function requirePublicRegistrationAccess(req, res, next) {
  const maintenance = await getMaintenanceSettingsCached(pool).catch(() => null);
  if (maintenance?.enabled && !computeMaintenanceBypass({ role: 'client' }, maintenance.mode)) {
    return res.status(503).json({ code: 'MAINTENANCE', message: maintenance.message });
  }
  const connection = await pool.getConnection();
  try {
    const settings = await getRegistrationAccessSettings(connection);
    if (isEmailAllowedToRegister(settings, req.body?.email)) return next();
    return res.status(403).json({
      code: 'REGISTRATION_NOT_AVAILABLE',
      mode: settings.mode,
      message: settings.message,
    });
  } catch (error) {
    console.error('Registration access check failed:', error);
    return res.status(503).json({ message: 'Η εγγραφή δεν είναι διαθέσιμη αυτή τη στιγμή.' });
  } finally {
    connection.release();
  }
}

const WEEKDAY_INDEX = {
  Κυριακή: 0,
  Δευτέρα: 1,
  Τρίτη: 2,
  Τετάρτη: 3,
  Πέμπτη: 4,
  Παρασκευή: 5,
  Σάββατο: 6,
};

function nextDateForWeekday(day) {
  const now = new Date();
  const currentDay = now.getDay();
  const diff = (Number(day) - currentDay + 7) % 7 || 7;
  const next = new Date(now);
  next.setDate(now.getDate() + diff);
  return next.toISOString().slice(0, 10);
}

function subscriptionPlanType(period) {
  const value = String(period || '').toLowerCase();
  if (value.includes('3') || value.includes('τρίμη') || value.includes('quarter')) return 'quarterly';
  if (value.includes('6') || value.includes('εξάμη')) return 'semi_annual';
  if (value.includes('12') || value.includes('έτος') || value.includes('year')) return 'annual';
  return 'monthly';
}

router.post('/check-email', requirePublicRegistrationAccess, [body('email').isEmail()], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ message: 'Μη έγκυρο email.' });

  try {
    const connection = await pool.getConnection();
    const [rows] = await connection.query('SELECT id FROM users WHERE email = ?', [req.body.email]);
    connection.release();
    res.json({ available: rows.length === 0 });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Live price preview for the registration wizard's package/payment steps —
// unauthenticated (the registrant has no account yet). Never trust a price
// computed on the client; /register recomputes the same quote server-side.
router.post('/register/quote', [
  body('packageId').isInt({ min: 1 }),
  body('durationMonths').isInt({ min: 1 }),
  body('couponCode').optional({ nullable: true }).isString().isLength({ max: 64 }),
  body('email').optional({ nullable: true }).isEmail(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ message: 'Μη έγκυρο αίτημα τιμής.' });
  const connection = await pool.getConnection();
  try {
    const { getPrice } = await import('../lib/pricing.js');
    const quote = await getPrice(connection, {
      clientId: null,
      email: req.body.email || null,
      packageId: Number(req.body.packageId),
      months: Number(req.body.durationMonths),
      couponCode: req.body.couponCode || null,
    });
    if (!quote) return res.status(400).json({ message: 'Μη έγκυρο πακέτο ή διάρκεια.' });
    if (req.body.couponCode && quote.couponError) return res.status(400).json({ message: quote.couponError });
    res.json(quote);
  } catch (error) {
    console.error('Registration quote failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/bank-details', async (_req, res) => {
  let connection;
  try {
    connection = await pool.getConnection();
    const settings = await getPaymentSettings(connection, { publicOnly: true });
    const primary = settings.bankAccounts[0];
    res.json({
      ...settings,
      bankName: primary?.bankName || process.env.BANK_NAME || '',
      beneficiary: primary?.accountHolder || process.env.BANK_BENEFICIARY || process.env.BANK_NAME || '',
      iban: primary?.iban || process.env.BANK_IBAN || '',
      supportEmail: process.env.BANK_SUPPORT_EMAIL || '',
      supportPhone: process.env.BANK_SUPPORT_PHONE || '',
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally { connection?.release(); }
});

router.get('/register/progress', authenticateToken, authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureRegistrationProgressSchema(connection);
    await ensureClientIntakeFilesSchema(connection);
    const [rows] = await connection.query(
      `SELECT onboarding_status, current_step, draft_data, onboarding_completed
       FROM client_onboarding WHERE client_id = ? LIMIT 1`,
      [req.user.id]
    );
    const [files] = await connection.query(
      `SELECT id, file_url, file_type, original_name
       FROM client_intake_files WHERE client_id = ? ORDER BY created_at ASC`,
      [req.user.id]
    );
    const progress = rows[0];
    const data = typeof progress?.draft_data === 'string'
      ? JSON.parse(progress.draft_data || '{}')
      : (progress?.draft_data || {});
    res.json({
      status: progress?.onboarding_status || 'not_started',
      currentStep: Number(progress?.current_step || 0),
      completed: Boolean(progress?.onboarding_completed),
      data,
      files,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Unable to load registration progress' });
  } finally {
    connection.release();
  }
});

router.put('/register/progress', authenticateToken, authorizeRole(['client']), [
  body('step').isInt({ min: 1, max: 6 }),
  body('data').isObject(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ message: 'Invalid registration progress' });

  const connection = await pool.getConnection();
  try {
    await ensureRegistrationProgressSchema(connection);
    const step = Number(req.body.step);
    const [existingRows] = await connection.query(
      'SELECT current_step, onboarding_completed FROM client_onboarding WHERE client_id = ? LIMIT 1',
      [req.user.id]
    );
    const existing = existingRows[0];
    if (existing?.onboarding_completed) return res.status(409).json({ message: 'Registration is already complete' });
    if (existing && step > Number(existing.current_step) + 1) {
      return res.status(400).json({ message: 'Invalid registration step' });
    }

    await connection.query(
      isPostgres
        ? `INSERT INTO client_onboarding (client_id, onboarding_status, current_step, draft_data, onboarding_completed)
           VALUES (?, 'in_progress', ?, ?, 0)
           ON CONFLICT (client_id) DO UPDATE SET onboarding_status = 'in_progress',
             current_step = GREATEST(client_onboarding.current_step, EXCLUDED.current_step),
             draft_data = EXCLUDED.draft_data, onboarding_completed = 0, completed_at = NULL`
        : `INSERT INTO client_onboarding (client_id, onboarding_status, current_step, draft_data, onboarding_completed)
           VALUES (?, 'in_progress', ?, ?, 0)
           ON DUPLICATE KEY UPDATE onboarding_status = 'in_progress',
             current_step = GREATEST(current_step, VALUES(current_step)), draft_data = VALUES(draft_data),
             onboarding_completed = 0, completed_at = NULL`,
      [req.user.id, step, JSON.stringify(req.body.data)]
    );
    res.json({ status: 'in_progress', currentStep: step });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Unable to save registration progress' });
  } finally {
    connection.release();
  }
});

router.post('/register/progress/files', authenticateToken, authorizeRole(['client']), (req, res, next) => {
  progressUpload.fields([{ name: 'photos', maxCount: 4 }, { name: 'pdf', maxCount: 1 }])(req, res, (error) => {
    if (error) return res.status(400).json({ message: error.message });
    next();
  });
}, async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureClientIntakeFilesSchema(connection);
    try {
      await optimizeUploadedImages(req.files?.photos || []);
    } catch {
      return res.status(400).json({ message: 'One of the uploaded photos is invalid.' });
    }
    const uploadedPhotos = req.files?.photos || [];
    const uploadedPdfs = req.files?.pdf || [];
    const uploaded = [...uploadedPhotos, ...uploadedPdfs];
    if (!uploaded.length) return res.json({ files: [] });
    let photoAngles = [];
    try { photoAngles = JSON.parse(req.body?.photoAngles || '[]'); } catch { photoAngles = []; }
    await connection.query('DELETE FROM client_intake_files WHERE client_id = ?', [req.user.id]);
    const rows = [
      ...uploadedPhotos.map((file, index) => [
        req.user.id, file.path.replace(/\\/g, '/'), 'photo', file.originalname,
        ['front', 'side', 'back'].includes(photoAngles[index]) ? photoAngles[index] : 'other',
      ]),
      ...uploadedPdfs.map((file) => [req.user.id, file.path.replace(/\\/g, '/'), 'pdf', file.originalname, 'other']),
    ];
    await connection.query(
      'INSERT INTO client_intake_files (client_id, file_url, file_type, original_name, angle) VALUES ?',
      [rows]
    );
    await registerClientIntakePhotos(connection, req.user.id);
    res.json({ files: rows.map((row) => ({ fileUrl: row[1], fileType: row[2], originalName: row[3], angle: row[4] })) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Unable to save registration files' });
  } finally {
    connection.release();
  }
});

router.get('/verify-email', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    return res.status(400).send('Μη έγκυρος σύνδεσμος επιβεβαίωσης.');
  }

  const connection = await pool.getConnection();
  try {
    await ensureRegistrationEmailVerificationSchema(connection);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const [rows] = await connection.query(
      `SELECT id, user_id FROM email_verifications
       WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );
    if (!rows.length) return res.status(400).send('Ο σύνδεσμος επιβεβαίωσης έχει λήξει ή έχει ήδη χρησιμοποιηθεί.');

    await connection.beginTransaction();
    await connection.query('UPDATE email_verifications SET used_at = NOW() WHERE id = ?', [rows[0].id]);
    await connection.query('UPDATE users SET email_verified_at = NOW() WHERE id = ?', [rows[0].user_id]);
    await connection.commit();
    return res.redirect(`${(process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '')}/register/success?email=verified`);
  } catch (error) {
    await connection.rollback();
    console.error('Email verification failed', error);
    return res.status(500).send('Δεν ήταν δυνατή η επιβεβαίωση του email.');
  } finally {
    connection.release();
  }
});

router.post('/register', upload.fields([{ name: 'photos', maxCount: 4 }, { name: 'pdf', maxCount: 1 }]), requirePublicRegistrationAccess, [
  body('firstName').notEmpty(),
  body('lastName').notEmpty(),
  body('email').isEmail(),
  body('phone').notEmpty(),
  body('password').isLength({ min: 8 }),
  body('dateOfBirth').isISO8601().withMessage('Valid date of birth is required'),
  body('gender').optional({ nullable: true, checkFalsy: true }).isIn(['male', 'female', 'other']),
  body('heightCm').optional({ nullable: true, checkFalsy: true }).isNumeric(),
  body('weightKg').optional({ nullable: true, checkFalsy: true }).isNumeric(),
  body('targetWeightKg').optional({ nullable: true, checkFalsy: true }).isNumeric(),
  body('fitnessGoal').optional({ nullable: true }).isString(),
  body('plan_id').optional({ nullable: true, checkFalsy: true }).isInt(),
  body('package_id').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1 }),
  body('duration_months').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1, max: 24 }),
  body('payment_method').isIn(['bank', 'stripe', 'paypal', 'cash']),
  body('coupon_code').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 64 }),
  body('privacyConsent').equals('true').withMessage('Privacy policy acceptance is required'),
  body('progressPhotoSocialConsent').isIn(['yes', 'no']).withMessage('Choose whether progress photos may be used on social media'),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const validationErrors = errors.array();
    const fieldLabels = {
      firstName: 'Όνομα',
      lastName: 'Επώνυμο',
      email: 'Email',
      phone: 'Τηλέφωνο',
      password: 'Κωδικός',
      dateOfBirth: 'Ημερομηνία γέννησης',
      gender: 'Φύλο',
      heightCm: 'Ύψος',
      weightKg: 'Τρέχον βάρος',
      fitnessGoal: 'Στόχος',
      plan_id: 'Πλάνο συνδρομής',
      payment_method: 'Τρόπος πληρωμής',
    };
    const firstError = validationErrors[0];
    const field = fieldLabels[firstError.path] || firstError.path || 'πεδίο';
    return res.status(400).json({
      message: `Έλεγξε το πεδίο: ${field}.`,
      errors: validationErrors,
    });
  }

  const {
    firstName,
    lastName,
    email,
    phone,
    password,
    dateOfBirth,
    gender,
    heightCm: submittedHeightCm,
    weightKg: submittedWeightKg,
    targetWeightKg: submittedTargetWeightKg,
    fitnessGoal: submittedFitnessGoal,
    plan_id: planId,
    package_id: packageId,
    duration_months: durationMonths,
    payment_method: paymentMethod,
    coupon_code: couponCode,
    socialLinks,
    progressPhotoSocialConsent,
  } = req.body;

  if (!isAtLeast18(dateOfBirth)) {
    return res.status(400).json({ message: 'Πρέπει να είσαι τουλάχιστον 18 χρονών για να κάνεις εγγραφή.' });
  }

  // The wizard sends plain JSON when Step 3 (photos/PDF) was skipped, and
  // multipart/form-data — with `answers` as a JSON string alongside the
  // files — only when there's actually something to upload.
  let answers = [];
  try {
    answers = typeof req.body.answers === 'string' ? JSON.parse(req.body.answers) : (req.body.answers || []);
  } catch {
    return res.status(400).json({ message: 'Μη έγκυρες απαντήσεις.' });
  }
  if (!Array.isArray(answers)) {
    return res.status(400).json({ message: 'Μη έγκυρες απαντήσεις.' });
  }

  const connection = await pool.getConnection();

  try {
    await ensureAuthSchema(connection);
    await ensureQuestionnaireSchema(connection);
    await ensurePricingPlansSchema(connection);
    await ensurePackagesSchema(connection);
    await ensureNotificationsSchema(connection);
    await ensureClientIntakeFilesSchema(connection);
    await ensureSocialLinksSchema(connection);
    await ensureProgressPhotoConsentSchema(connection);
    await ensureRegistrationProgressSchema(connection);
    await ensureSubscriptionPendingStatus(connection);
    await ensureRegistrationPaymentMethods(connection);
    await ensureRegistrationEmailVerificationSchema(connection);
    await ensureSubscriptionPlanIdColumn(connection);

    const paymentSettings = await getPaymentSettings(connection, { publicOnly: true });
    const paymentEnabled = (paymentMethod === 'bank' && paymentSettings.bankTransferEnabled)
      || (paymentMethod === 'stripe' && paymentSettings.stripeEnabled)
      || (paymentMethod === 'paypal' && paymentSettings.paypalEnabled)
      || (paymentMethod === 'cash' && paymentSettings.cashEnabled);
    if (!paymentEnabled) {
      connection.release();
      return res.status(400).json({ message: 'Ο επιλεγμένος τρόπος πληρωμής δεν είναι διαθέσιμος.' });
    }

    const [existingRows] = await connection.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (existingRows.length) {
      connection.release();
      return res.status(400).json({ message: 'Το email χρησιμοποιείται ήδη.' });
    }

    let packageQuote = null;
    let plan = null;
    let priceQuote = null;
    if (packageId && durationMonths) {
      packageQuote = await getPackageQuote(connection, Number(packageId), Number(durationMonths));
      if (!packageQuote) {
        connection.release();
        return res.status(400).json({ message: 'Το επιλεγμένο πακέτο ή η διάρκειά του δεν είναι διαθέσιμα.' });
      }
      // A brand-new registrant is always a "new" customer (clientId: null) —
      // the same getPrice() the client checkout uses, priced server-side only.
      const { getPrice } = await import('../lib/pricing.js');
      priceQuote = await getPrice(connection, {
        clientId: null,
        email,
        packageId: Number(packageId),
        months: Number(durationMonths),
        couponCode: couponCode || null,
      });
      if (couponCode && priceQuote?.couponError) {
        connection.release();
        return res.status(400).json({ message: priceQuote.couponError });
      }
      if (priceQuote) packageQuote.priceCents = priceQuote.finalCents;
      plan = {
        id: null,
        name: packageQuote.package.name,
        price: priceQuote ? priceQuote.finalCents / 100 : packageQuote.price,
        currency: 'EUR',
        period: `${packageQuote.duration.months} ${packageQuote.duration.months === 1 ? 'μήνας' : 'μήνες'}`,
      };
    } else {
      const [planRows] = await connection.query(
        'SELECT * FROM pricing_plans WHERE id = ? AND is_active = 1 LIMIT 1',
        [planId]
      );
      if (!planRows.length) {
        connection.release();
        return res.status(400).json({ message: 'Μη έγκυρο πλάνο.' });
      }
      plan = planRows[0];
    }

    const [activeQuestions] = await connection.query('SELECT * FROM questionnaire_questions WHERE is_active = 1');
    const requiredIds = activeQuestions.filter((q) => q.is_required).map((q) => q.id);
    const answeredIds = new Set(
      (answers || [])
        .filter((a) => a && String(a.answer ?? '').trim() !== '')
        .map((a) => Number(a.question_id))
    );
    const missing = requiredIds.filter((id) => !answeredIds.has(id));
    if (missing.length) {
      connection.release();
      return res.status(400).json({ message: 'Λείπουν υποχρεωτικές απαντήσεις στο ερωτηματολόγιο.', missingQuestionIds: missing });
    }

    const fullName = `${firstName} ${lastName}`.trim();
    const hashedPassword = await bcrypt.hash(password, 10);
    const heightCm = numericRegistrationAnswer(submittedHeightCm)
      ?? numericRegistrationAnswer(registrationAnswer(activeQuestions, answers, (question) => question.includes('υψ')));
    const weightKg = numericRegistrationAnswer(submittedWeightKg)
      ?? numericRegistrationAnswer(registrationAnswer(activeQuestions, answers, (question) => question.includes('τρεχ') && question.includes('βαρ')));
    const fitnessGoal = String(submittedFitnessGoal || '').trim()
      || registrationAnswer(activeQuestions, answers, (question) => question.includes('στοχ'));

    const targetWeightKg = numericRegistrationAnswer(submittedTargetWeightKg);

    await connection.beginTransaction();

    const [userResult] = await connection.query(
      `INSERT INTO users (email, password, full_name, first_name, last_name, role, status, payment_method, privacy_accepted_at, terms_accepted_at)
       VALUES (?, ?, ?, ?, ?, 'client', 'pending_payment', ?, NOW(), NOW())${isPostgres ? ' RETURNING id' : ''}`,
      [email, hashedPassword, fullName, firstName, lastName, ['stripe', 'paypal', 'cash'].includes(paymentMethod) ? paymentMethod : 'bank']
    );
    const userId = userResult.insertId;
    const emailVerificationToken = crypto.randomBytes(32).toString('hex');
    const emailVerificationHash = crypto.createHash('sha256').update(emailVerificationToken).digest('hex');
    await connection.query('DELETE FROM email_verifications WHERE user_id = ?', [userId]);
    await connection.query(
      'INSERT INTO email_verifications (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
      [userId, emailVerificationHash, new Date(Date.now() + 24 * 60 * 60 * 1000)]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO clients (user_id, date_of_birth, gender, phone, height_cm, weight_kg, target_weight_kg, fitness_goal, progress_photo_social_consent, progress_photo_social_consent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
           ON CONFLICT (user_id) DO UPDATE SET date_of_birth = EXCLUDED.date_of_birth, gender = EXCLUDED.gender, phone = EXCLUDED.phone,
             height_cm = EXCLUDED.height_cm, weight_kg = EXCLUDED.weight_kg, target_weight_kg = EXCLUDED.target_weight_kg, fitness_goal = EXCLUDED.fitness_goal,
             progress_photo_social_consent = EXCLUDED.progress_photo_social_consent, progress_photo_social_consent_at = NOW()`
        : `INSERT INTO clients (user_id, date_of_birth, gender, phone, height_cm, weight_kg, target_weight_kg, fitness_goal, progress_photo_social_consent, progress_photo_social_consent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE date_of_birth = VALUES(date_of_birth), gender = VALUES(gender), phone = VALUES(phone),
             height_cm = VALUES(height_cm), weight_kg = VALUES(weight_kg), target_weight_kg = VALUES(target_weight_kg), fitness_goal = VALUES(fitness_goal),
             progress_photo_social_consent = VALUES(progress_photo_social_consent), progress_photo_social_consent_at = NOW()`,
      [userId, dateOfBirth || null, gender || null, phone, heightCm, weightKg, targetWeightKg, fitnessGoal, progressPhotoSocialConsent]
    );

    for (const link of parseSocialLinks(socialLinks)) {
      await connection.query(
        isPostgres
          ? `INSERT INTO social_links (user_id, platform, url) VALUES (?, ?, ?) ON CONFLICT (user_id, platform) DO UPDATE SET url = EXCLUDED.url`
          : `INSERT INTO social_links (user_id, platform, url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE url = VALUES(url)`,
        [userId, link.platform, link.url]
      );
    }

    await connection.query('DELETE FROM questionnaire_answers WHERE client_id = ?', [userId]);
    for (const entry of answers || []) {
      if (!entry || entry.question_id === undefined) continue;
      const value = Array.isArray(entry.answer) ? JSON.stringify(entry.answer) : (entry.answer ?? '');
      await connection.query(
        'INSERT INTO questionnaire_answers (client_id, question_id, answer) VALUES (?, ?, ?)',
        [userId, entry.question_id, String(value)]
      );
    }

    const coachId = await getDefaultCoachId(connection);
    if (coachId) {
      await connection.query(
        isPostgres
          ? `INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, 'active') ON CONFLICT (coach_id, client_id) DO UPDATE SET status = 'active'`
          : `INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, 'active') ON DUPLICATE KEY UPDATE status = 'active'`,
        [coachId, userId]
      );

      // Best-effort: seed the weekly update-day schedule from the question
      // marked as the "update_day" standard field, taking the first selected
      // day since update_schedule only supports a single weekday.
      const scheduleQuestion = activeQuestions.find((q) => q.standard_key === 'update_day');
      const scheduleAnswer = scheduleQuestion
        ? (answers || []).find((a) => a && Number(a.question_id) === scheduleQuestion.id)
        : null;
      let dayOfWeek = 1;
      if (scheduleAnswer) {
        // The answer is a plain string for single_select (e.g. "Τετάρτη") but
        // a JSON-encoded array for multi_select — try to parse it as JSON and
        // fall back to the raw string when it isn't (JSON.parse throws on a
        // bare, unquoted word).
        let parsed;
        try {
          parsed = JSON.parse(scheduleAnswer.answer);
        } catch {
          parsed = scheduleAnswer.answer;
        }
        const first = Array.isArray(parsed) ? parsed[0] : parsed;
        if (first && WEEKDAY_INDEX[first] !== undefined) dayOfWeek = WEEKDAY_INDEX[first];
      }

      await connection.query(
        isPostgres
          ? `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?) ON CONFLICT (client_id) DO UPDATE SET day_of_week = EXCLUDED.day_of_week, reminder_enabled = 1, next_due_date = EXCLUDED.next_due_date`
          : `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?) ON DUPLICATE KEY UPDATE day_of_week = VALUES(day_of_week), reminder_enabled = 1, next_due_date = VALUES(next_due_date)`,
        [coachId, userId, dayOfWeek, nextDateForWeekday(dayOfWeek)]
      );
    }

    const startDate = new Date().toISOString().slice(0, 10);
    // These dates are placeholders required by the existing schema. The coach
    // approval replaces both dates, which is when the subscription starts.
    const pendingDate = new Date().toISOString().slice(0, 10);

    const [subscriptionResult] = await connection.query(
      `INSERT INTO subscriptions (client_id, coach_id, plan_id, plan_name, plan_type, price, currency, start_date, end_date, status, notes, package_id, duration_months, price_cents, package_name_snapshot, features_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [
        userId,
        coachId,
        plan.id,
        plan.name,
        subscriptionPlanType(plan.period),
        plan.price,
        plan.currency || 'EUR',
        pendingDate,
        pendingDate,
        paymentMethod === 'stripe' ? 'Η πληρωμή με κάρτα αναμένει επιβεβαίωση.' : paymentMethod === 'paypal' ? 'Η πληρωμή με PayPal αναμένει επιβεβαίωση.' : paymentMethod === 'cash' ? 'Η πληρωμή με μετρητά αναμένει επιβεβαίωση coach.' : 'Το τραπεζικό έμβασμα αναμένει έγκριση coach.',
        packageQuote?.package.id || null,
        packageQuote?.duration.months || null,
        packageQuote?.priceCents || null,
        packageQuote?.package.name || null,
        packageQuote ? JSON.stringify(packageQuote.features) : null,
      ]
    );

    const referenceNumber = `REG-${String(userId).padStart(4, '0')}-${Date.now().toString().slice(-4)}`;
    const [paymentResult] = await connection.query(
      `INSERT INTO payments (client_id, coach_id, subscription_id, amount, currency, method, status, reference_number, notes, package_id, duration_months, price_cents, package_name_snapshot, features_snapshot, original_amount_cents, discount_amount_cents, offer_id, coupon_id)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [
        userId,
        coachId,
        subscriptionResult.insertId,
        plan.price,
        plan.currency || 'EUR',
        paymentMethod === 'stripe' ? 'stripe' : paymentMethod === 'paypal' ? 'paypal' : paymentMethod === 'cash' ? 'cash' : 'bank_transfer',
        referenceNumber,
        paymentMethod === 'stripe' ? 'Stripe integration pending.' : paymentMethod === 'paypal' ? 'PayPal integration pending.' : paymentMethod === 'cash' ? 'Αναμένεται παραλαβή μετρητών από τον coach.' : 'Αναμένεται τραπεζικό έμβασμα.',
        packageQuote?.package.id || null,
        packageQuote?.duration.months || null,
        packageQuote?.priceCents || null,
        packageQuote?.package.name || null,
        packageQuote ? JSON.stringify(packageQuote.features) : null,
        priceQuote?.originalCents ?? null,
        priceQuote?.discountCents || null,
        priceQuote?.appliedOfferId || null,
        priceQuote?.appliedCouponId || null,
      ]
    );

    if (priceQuote?.appliedOfferId && priceQuote.offer?.maxRedemptions !== null && priceQuote.offer?.maxRedemptions !== undefined) {
      const { createOfferReservation, holdMinutesForMethod } = await import('../lib/offer-reservations.js');
      await createOfferReservation(connection, {
        offerId: priceQuote.appliedOfferId,
        clientId: null,
        email,
        packageId: Number(packageId),
        durationMonths: Number(durationMonths),
        paymentId: paymentResult.insertId,
        holdMinutes: holdMinutesForMethod(paymentMethod),
      });
    }

    await logClientActivity(connection, {
      clientId: userId,
      action: 'Client created',
      performedBy: coachId || userId,
      performedByName: coachId ? null : fullName,
      details: `Registered for plan: ${plan.name}`,
    });

    await notifyCoaches(connection, {
      clientId: userId,
      paymentId: paymentResult.insertId,
      type: 'payment_request_created',
      title: 'Νέα εγγραφή πελάτη',
      body: `${fullName} εγγράφηκε στο πλάνο ${plan.name} (${Number(plan.price).toFixed(2)} ${plan.currency || 'EUR'}, ${paymentMethod === 'stripe' ? 'Stripe' : paymentMethod === 'paypal' ? 'PayPal' : paymentMethod === 'cash' ? 'Μετρητά' : 'Τραπεζικό έμβασμα'}).`,
      linkUrl: `/clients/${userId}`,
    });

    await connection.query(
      isPostgres
        ? `INSERT INTO client_onboarding (client_id, onboarding_status, current_step, draft_data, onboarding_completed, completed_at)
           VALUES (?, 'completed', 7, NULL, 1, NOW())
           ON CONFLICT (client_id) DO UPDATE SET onboarding_status = 'completed', current_step = 7,
             draft_data = NULL, onboarding_completed = 1, completed_at = NOW()`
        : `INSERT INTO client_onboarding (client_id, onboarding_status, current_step, draft_data, onboarding_completed, completed_at)
           VALUES (?, 'completed', 7, NULL, 1, NOW())
           ON DUPLICATE KEY UPDATE onboarding_status = 'completed', current_step = 7,
             draft_data = NULL, onboarding_completed = 1, completed_at = NOW()`,
      [userId]
    );

    await connection.commit();

    const uploadedPhotos = req.files?.photos || [];
    const uploadedPdf = req.files?.pdf || [];
    let photoAngles = [];
    try { photoAngles = JSON.parse(req.body?.photoAngles || '[]'); } catch { photoAngles = []; }
    if (uploadedPhotos.length || uploadedPdf.length) {
      const dir = path.join('uploads', 'media', 'progress', String(userId));
      fs.mkdirSync(dir, { recursive: true });
      const fileRows = [];
      for (const [index, file] of uploadedPhotos.entries()) {
        const filename = `${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`;
        const optimizedPhotoPath = await optimizeImageBufferToFile(file, dir, filename);
        const savedPath = optimizedPhotoPath || path.join(dir, filename);
        if (!optimizedPhotoPath) fs.writeFileSync(savedPath, file.buffer);
        fileRows.push([
          userId,
          savedPath.replace(/\\/g, '/'),
          'photo',
          file.originalname,
          ['front', 'side', 'back'].includes(photoAngles[index]) ? photoAngles[index] : 'other',
        ]);
      }
      for (const file of uploadedPdf) {
        const filename = `${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`;
        const savedPath = path.join(dir, filename);
        fs.writeFileSync(savedPath, file.buffer);
        fileRows.push([userId, savedPath.replace(/\\/g, '/'), 'pdf', file.originalname, 'other']);
      }
      try {
        await connection.query(
          'INSERT INTO client_intake_files (client_id, file_url, file_type, original_name, angle) VALUES ?',
          [fileRows]
        );
        await registerClientIntakePhotos(connection, userId);
      } catch (fileError) {
        console.error('Failed to record intake files (files were saved to disk):', fileError);
      }
    }

    connection.release();

    // Best-effort: a brand-new registrant may have been sitting on the
    // Brevo-only waitlist. Never let this block or fail the registration.
    import('../lib/waitlist.js')
      .then(async ({ removeFromWaitlistAndCountConversion }) => {
        const waitlistConnection = await pool.getConnection();
        try { await removeFromWaitlistAndCountConversion(waitlistConnection, email); }
        finally { waitlistConnection.release(); }
      })
      .catch((error) => console.error('Waitlist conversion cleanup failed:', error.message));

    try {
      getEmailTemplate('registration', {
        clientName: firstName,
        planName: plan.name,
      }).then((template) => sendMail({
        to: email,
        ...(template || registrationEmail(firstName, plan.name)),
      })).catch((error) => console.error('Email failed', error));
      const verificationUrl = `${(process.env.BACKEND_URL || 'http://localhost:5000').replace(/\/$/, '')}/api/verify-email?token=${emailVerificationToken}`;
      sendMail({ to: email, ...verificationEmail(firstName, verificationUrl) })
        .catch((error) => console.error('Email verification failed', error));
    } catch (error) {
      console.error('Email failed', error);
    }

    const accessToken = generateAccessToken({ id: userId, email, role: 'client' });
    const refreshToken = generateRefreshToken();
    await pool.query(
      'INSERT INTO refresh_tokens (user_id, token, expires_at) VALUES (?, ?, ?)',
      [userId, refreshToken, new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)]
    );
    setAuthCookies(res, accessToken, refreshToken);

    res.status(201).json({
      success: true,
      clientId: userId,
      paymentId: paymentResult.insertId,
      paymentMethod,
      message: 'Η εγγραφή ολοκληρώθηκε.',
      accessToken,
      refreshToken,
      user: {
        id: userId,
        email,
        fullName,
        role: 'client',
        status: 'pending_payment',
        onboardingCompleted: true,
      },
      redirectTo: '/register/success',
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
