import express from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authorizeRole, authorizeRoleOrPermission } from '../middleware/auth.js';
import { getVapidPublicKey, sendPushToUser, sendPushToUsers } from '../lib/webPush.js';
import { sendPushNotification } from '../utils/sendPushNotification.js';
import { sendMail } from '../lib/mailer.js';
import { insertTrainingPlanDays } from './trainingPlans.js';
import { insertNutritionPlanMeals } from './nutritionPlans.js';
import { getFullTrainingTemplate, getFullNutritionTemplate } from './templates.js';
import { ensureClientActivityLogSchema, logActivity, logClientActivity } from '../lib/client-activity-log.js';
import { supplementDetail } from '../lib/plan-activity.js';
import { ensureQuestionnaireSchema, syncUpdateDayQuestionnaireAnswer } from './questionnaire.js';
import { awardPoints } from './points.js';
import { ensureMaintenanceSchema } from '../lib/maintenance-settings.js';
import { deleteProfilePhotoFile } from '../lib/profile-photo.js';
import { ensureDiscordSchema } from './discord.js';
import { addRole, getActiveRoleId, removeRole } from '../lib/discord.js';
import { optimizeUploadedImage, optimizeUploadedImages } from '../utils/image-optimization.js';
import { ensurePaymentSettingsSchema, ensurePackagesSchema, getPackageQuote, getPaymentSettings } from './pricingPlans.js';
import { issueReceipt } from '../lib/receipts.js';
import { registerClientIntakePhotos, registerWeeklyUpdatePhotos } from './media.js';

const router = express.Router();
const activeMessageTypers = new Map();

async function syncDiscordSubscriptionRole(connection, clientId) {
  const [[user]] = await connection.query('SELECT discord_id FROM users WHERE id = ? LIMIT 1', [clientId]);
  if (!user?.discord_id) return { connected: false, active: false };

  const [[subscription]] = await connection.query(
    `SELECT id FROM subscriptions
     WHERE client_id = ? AND status IN ('active', 'expiring_soon')
       AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
     LIMIT 1`,
    [clientId]
  );
  const roleId = await getActiveRoleId();
  if (!roleId) return { connected: true, active: Boolean(subscription), roleUpdated: false };

  if (subscription) await addRole(user.discord_id, roleId);
  else await removeRole(user.discord_id, roleId);
  return { connected: true, active: Boolean(subscription), roleUpdated: true };
}

function setMessageTyping(clientId, typer) {
  if (!typer.isTyping) {
    activeMessageTypers.delete(String(clientId));
    return;
  }
  activeMessageTypers.set(String(clientId), { ...typer, expiresAt: Date.now() + 5000 });
}

function getMessageTyper(clientId, expectedRole) {
  const typer = activeMessageTypers.get(String(clientId));
  if (!typer || typer.expiresAt < Date.now()) {
    activeMessageTypers.delete(String(clientId));
    return null;
  }
  return typer.role === expectedRole ? { name: typer.name } : null;
}

const onboardingStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join('uploads', 'onboarding', String(req.user.id));
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${file.fieldname}-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const onboardingUpload = multer({
  storage: onboardingStorage,
  limits: { fileSize: parseInt(process.env.MAX_FILE_SIZE, 10) || 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const imageFields = ['frontPhoto', 'sidePhoto', 'backPhoto'];
    const pdfFields = ['trainingPlanPdf', 'nutritionPlanPdf', 'previousPlanPdf', 'bloodTestsPdf'];

    if (imageFields.includes(file.fieldname)) {
      const allowed = /jpeg|jpg|png|webp/;
      const valid = allowed.test(ext) && allowed.test(file.mimetype);
      return valid ? cb(null, true) : cb(new Error('Only image files are allowed for photos'));
    }

    if (pdfFields.includes(file.fieldname)) {
      const valid = ext === '.pdf' && file.mimetype === 'application/pdf';
      return valid ? cb(null, true) : cb(new Error('Only PDF files are allowed for plans'));
    }

    return cb(new Error('Unsupported upload field'));
  }
});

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

const paymentProofStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join('uploads', 'payments', String(req.user.id));
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    cb(null, `payment-proof-${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
  }
});

const paymentProofUpload = multer({
  storage: paymentProofStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /^image\/(jpeg|png)$/.test(file.mimetype) || file.mimetype === 'application/pdf';
    cb(null, allowed);
  }
});

const subscriptionPackages = {
  '2_months': { label: '2 μήνες', months: 2, price: 190 },
  '3_months': { label: '3 μήνες', months: 3, price: 270 },
  '4_months': { label: '4 μήνες', months: 4, price: 320 }
};

async function ensurePricingPlansSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS pricing_plans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      slug VARCHAR(80) NOT NULL UNIQUE,
      name VARCHAR(120) NOT NULL,
      badge VARCHAR(120),
      description TEXT,
      price DECIMAL(10,2) NOT NULL DEFAULT 0,
      currency VARCHAR(10) NOT NULL DEFAULT 'EUR',
      period VARCHAR(80) NOT NULL DEFAULT 'Μηνιαίο',
      theme_color VARCHAR(20) NOT NULL DEFAULT '#EF4444',
      features_json JSON,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      sort_order INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}

function monthsFromPeriod(period, fallback = 1) {
  const value = String(period || '').toLowerCase();
  if (value.includes('3') || value.includes('τρίμη') || value.includes('quarter')) return 3;
  if (value.includes('6') || value.includes('εξάμη')) return 6;
  if (value.includes('12') || value.includes('έτος') || value.includes('year')) return 12;
  if (value.includes('4')) return 4;
  if (value.includes('2')) return 2;
  return fallback;
}

async function getSelectedSubscriptionPlan(connection, slug) {
  await ensurePricingPlansSchema(connection);
  const [rows] = await connection.query(
    'SELECT id, slug, name, price, currency, period FROM pricing_plans WHERE slug = ? AND is_active = 1 LIMIT 1',
    [slug]
  );
  if (rows.length) {
    return {
      label: rows[0].name,
      planId: rows[0].id,
      months: monthsFromPeriod(rows[0].period),
      price: Number(rows[0].price),
      currency: rows[0].currency || 'EUR'
    };
  }

  return subscriptionPackages[slug] || null;
}

const paymentFrontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');

async function issueReceiptBestEffort(paymentId) {
  try {
    return await issueReceipt(paymentId);
  } catch (error) {
    // A receipt is important, but a temporary receipt/database issue must never
    // reverse a completed payment. Opening the receipt later can retry safely.
    console.error(`Receipt issuance failed for payment #${paymentId}:`, error.message);
    return null;
  }
}

async function finalizeOnlinePayment(paymentId, providerReference) {
  const connection = await pool.getConnection();
  try {
    await ensureNotificationsSchema(connection);
    await ensurePaymentProofColumns(connection);
    const { ensureSubscriptionPlanIdColumn } = await import('./register.js');
    await ensureSubscriptionPlanIdColumn(connection);
    await connection.beginTransaction();

    const [payments] = await connection.query(
      `SELECT p.id, p.client_id, p.subscription_id, p.status, p.method, p.package_id, p.duration_months, p.price_cents, p.package_name_snapshot,
              p.offer_id, p.coupon_id, p.discount_amount_cents, u.email AS client_email, s.plan_type, s.plan_id
       FROM payments p
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
       LEFT JOIN users u ON u.id = p.client_id
       WHERE p.id = ? FOR UPDATE`,
      [paymentId]
    );
    const payment = payments[0];
    if (!payment) throw new Error('Payment not found');
    if (payment.status === 'completed' || payment.status === 'confirmed') {
      await connection.commit();
      // A provider retry can safely heal a previous best-effort receipt failure.
      if (payment.status === 'completed') await issueReceiptBestEffort(payment.id);
      return { alreadyCompleted: true, clientId: payment.client_id };
    }
    if (payment.status !== 'pending') throw new Error('Payment is no longer pending');

    await connection.query(
      `UPDATE payments
       SET status = 'completed', paid_at = NOW(), reference_number = COALESCE(?, reference_number),
           notes = CONCAT(COALESCE(notes, ''), '\nΕπιβεβαιώθηκε online από τον πάροχο.')
       WHERE id = ? AND status = 'pending'`,
      [providerReference || null, payment.id]
    );

    if (payment.offer_id || payment.coupon_id) {
      const { confirmOfferAndCouponForPayment } = await import('../lib/offer-reservations.js');
      await confirmOfferAndCouponForPayment(connection, payment);
    }

    if (payment.subscription_id) {
      const monthsByPlanType = { monthly: 1, quarterly: 3, semi_annual: 6, annual: 12, custom: 1 };
      const months = Number(payment.duration_months) || monthsByPlanType[payment.plan_type] || 1;
      const [currentSubscriptions] = await connection.query(
        `SELECT end_date FROM subscriptions
         WHERE client_id = ? AND id <> ? AND status IN ('active', 'expiring_soon')
           AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
         ORDER BY end_date DESC LIMIT 1`,
        [payment.client_id, payment.subscription_id]
      );
      const currentEndDate = currentSubscriptions[0]?.end_date || null;
      if (isPostgres) {
        await connection.query(
          `UPDATE subscriptions
           SET start_date = CASE WHEN ? IS NULL THEN CURRENT_DATE ELSE (?::date + INTERVAL '1 day')::date END,
               end_date = (CASE WHEN ? IS NULL THEN CURRENT_DATE ELSE (?::date + INTERVAL '1 day')::date END + (? * INTERVAL '1 month'))::date,
               status = 'active'
           WHERE id = ?`,
          [currentEndDate, currentEndDate, currentEndDate, currentEndDate, months, payment.subscription_id]
        );
      } else {
        await connection.query(
          `UPDATE subscriptions
           SET start_date = CASE WHEN ? IS NULL THEN CURDATE() ELSE DATE_ADD(?, INTERVAL 1 DAY) END,
               end_date = DATE_ADD(CASE WHEN ? IS NULL THEN CURDATE() ELSE DATE_ADD(?, INTERVAL 1 DAY) END, INTERVAL ? MONTH),
               status = 'active'
           WHERE id = ?`,
          [currentEndDate, currentEndDate, currentEndDate, currentEndDate, months, payment.subscription_id]
        );
      }
    }

    await connection.query(
      "UPDATE users SET status = 'active', approved_at = NOW(), approved_by = NULL WHERE id = ?",
      [payment.client_id]
    );
    const [[client]] = await connection.query(
      'SELECT full_name, email FROM users WHERE id = ? LIMIT 1',
      [payment.client_id]
    );
    await notifyUser(connection, payment.client_id, {
      clientId: payment.client_id,
      paymentId: payment.id,
      type: 'payment_approved',
      title: 'Η πληρωμή σου επιβεβαιώθηκε',
      body: 'Η συνδρομή σου είναι ενεργή και τα προγράμματά σου ξεκλειδώθηκαν.',
      linkUrl: '/client-dashboard',
    });
    await notifyCoaches(connection, {
      clientId: payment.client_id,
      paymentId: payment.id,
      type: 'payment_approved',
      title: 'Online πληρωμή επιβεβαιώθηκε',
      body: `${client?.full_name || client?.email || 'Πελάτης'} ενεργοποιήθηκε αυτόματα μετά την επιβεβαίωση του παρόχου.`,
      linkUrl: `/clients/${payment.client_id}`,
    });
    await logClientActivity(connection, {
      clientId: payment.client_id,
      action: 'Online payment confirmed',
      details: `Payment #${payment.id} confirmed online`,
    });
    await connection.commit();
    try { await syncDiscordSubscriptionRole(connection, payment.client_id); } catch (error) { console.error('Discord role sync after online payment failed:', error.message); }
    if (payment.package_id) {
      const quote = await getPackageQuote(connection, payment.package_id, payment.duration_months, { visibleOnly: false, includeDeleted: true });
      if (quote) {
        // Points are earned on what was actually charged (price_cents may be
        // discounted by an offer/coupon), not the catalog's base price.
        const { getPointsPerEuro } = await import('../lib/pricing.js');
        const pointsPerEuro = await getPointsPerEuro(connection);
        const points = payment.price_cents ? Math.round((Number(payment.price_cents) / 100) * pointsPerEuro) : quote.points;
        await awardPoints(connection, { clientId: payment.client_id, paymentId: payment.id, pointsOverride: points, planNameOverride: payment.package_name_snapshot || quote.package.name });
      }
    } else if (payment.plan_id) await awardPoints(connection, { clientId: payment.client_id, planId: payment.plan_id, paymentId: payment.id });
    await issueReceiptBestEffort(payment.id);
    return { alreadyCompleted: false, clientId: payment.client_id };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

function verifyStripeSignature(rawBody, signature) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !signature || !Buffer.isBuffer(rawBody)) return false;
  const timestamp = signature.match(/(?:^|,)t=(\d+)/)?.[1];
  const candidates = [...signature.matchAll(/(?:^|,)v1=([^,]+)/g)].map((match) => match[1]);
  if (!timestamp || !candidates.length || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  return candidates.some((candidate) => {
    const candidateBuffer = Buffer.from(candidate, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    return candidateBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(candidateBuffer, expectedBuffer);
  });
}

export async function handleStripeWebhook(req, res) {
  if (!verifyStripeSignature(req.body, req.headers['stripe-signature'])) return res.status(400).json({ message: 'Invalid Stripe signature' });
  try {
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.type === 'checkout.session.completed' && event.data?.object?.payment_status === 'paid') {
      const paymentId = Number(String(event.data.object.client_reference_id || '').split(':')[0]);
      if (paymentId) await finalizeOnlinePayment(paymentId, event.data.object.id);
    }
    return res.json({ received: true });
  } catch (error) {
    console.error('Stripe webhook error:', error);
    return res.status(500).json({ message: 'Stripe webhook failed' });
  }
}

async function ensureOnboardingSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS onboarding_forms (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL UNIQUE,
      goal VARCHAR(120),
      level VARCHAR(120),
      available_days VARCHAR(255),
      injuries TEXT,
      dietary_restrictions TEXT,
      additional_notes TEXT,
      date_of_birth DATE,
      age INT,
      height_cm DECIMAL(5,2),
      weight_kg DECIMAL(6,2),
      update_day TINYINT,
      occupation_schedule TEXT,
      health_problem TEXT,
      cycle_history TEXT,
      cardio_sessions_per_week TEXT,
      sleep_schedule TEXT,
      blood_tests_pdf VARCHAR(500),
      current_training_plan TEXT,
      current_nutrition_plan TEXT,
      previous_plan_history TEXT,
      current_training_pdf VARCHAR(500),
      current_nutrition_pdf VARCHAR(500),
      previous_plan_pdf VARCHAR(500),
      selected_package VARCHAR(50),
      payment_method ENUM('bank_transfer', 'stripe_card') DEFAULT 'bank_transfer',
      visible_to_client TINYINT(1) NOT NULL DEFAULT 0,
      submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id)
    )
  `);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_onboarding (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL UNIQUE,
      goal VARCHAR(120),
      date_of_birth DATE,
      age INT,
      height_cm DECIMAL(5,2),
      update_day TINYINT,
      occupation_schedule TEXT,
      health_problem TEXT,
      injuries TEXT,
      cycle_history TEXT,
      cardio_sessions_per_week TEXT,
      sleep_schedule TEXT,
      blood_tests_pdf VARCHAR(500),
      current_training_plan TEXT,
      current_nutrition_plan TEXT,
      previous_plan_history TEXT,
      current_training_pdf VARCHAR(500),
      current_nutrition_pdf VARCHAR(500),
      previous_plan_pdf VARCHAR(500),
      selected_package VARCHAR(50),
      payment_method ENUM('bank_transfer', 'stripe_card') DEFAULT 'bank_transfer',
      onboarding_completed TINYINT(1) NOT NULL DEFAULT 0,
      completed_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id)
    )
  `);

  const createUpdateScheduleTable = async () => connection.query(`
    CREATE TABLE IF NOT EXISTS update_schedule (
      id INT AUTO_INCREMENT PRIMARY KEY,
      coach_id INT NULL,
      client_id INT NOT NULL UNIQUE,
      frequency ENUM('weekly', 'biweekly', 'monthly') NOT NULL DEFAULT 'weekly',
      day_of_week TINYINT NULL,
      reminder_enabled TINYINT(1) NOT NULL DEFAULT 1,
      next_due_date DATE NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (coach_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id),
      INDEX idx_next_due_date (next_due_date)
    )
  `);

  await createUpdateScheduleTable();
  try {
    await connection.query('SELECT id FROM update_schedule LIMIT 1');
  } catch (error) {
    if (String(error.sqlMessage || error.message || '').includes("doesn't exist in engine")) {
      await connection.query('DROP TABLE IF EXISTS update_schedule');
      await createUpdateScheduleTable();
    } else {
      throw error;
    }
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS weekly_updates (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      coach_id INT,
      weight_kg DECIMAL(6,2),
      training_score TINYINT,
      nutrition_score TINYINT,
      notes TEXT,
      submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      week_start DATE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (coach_id) REFERENCES users(id) ON DELETE SET NULL,
      UNIQUE KEY unique_client_week (client_id, week_start),
      INDEX idx_client_id (client_id),
      INDEX idx_week_start (week_start)
    )
  `);

  for (const statement of [
    'ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMP NULL',
    'ALTER TABLE clients ADD COLUMN coach_notes TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN level VARCHAR(120)',
    'ALTER TABLE onboarding_forms ADD COLUMN available_days VARCHAR(255)',
    'ALTER TABLE onboarding_forms ADD COLUMN dietary_restrictions TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN additional_notes TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN date_of_birth DATE',
    'ALTER TABLE onboarding_forms ADD COLUMN age INT',
    'ALTER TABLE onboarding_forms ADD COLUMN height_cm DECIMAL(5,2)',
    'ALTER TABLE onboarding_forms ADD COLUMN weight_kg DECIMAL(6,2)',
    'ALTER TABLE onboarding_forms ADD COLUMN update_day TINYINT',
    'ALTER TABLE onboarding_forms ADD COLUMN occupation_schedule TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN health_problem TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN cycle_history TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN cardio_sessions_per_week TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN sleep_schedule TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN blood_tests_pdf VARCHAR(500)',
    'ALTER TABLE onboarding_forms ADD COLUMN current_training_plan TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN current_nutrition_plan TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN previous_plan_history TEXT',
    'ALTER TABLE onboarding_forms ADD COLUMN current_training_pdf VARCHAR(500)',
    'ALTER TABLE onboarding_forms ADD COLUMN current_nutrition_pdf VARCHAR(500)',
    'ALTER TABLE onboarding_forms ADD COLUMN previous_plan_pdf VARCHAR(500)',
    'ALTER TABLE onboarding_forms ADD COLUMN selected_package VARCHAR(50)',
    "ALTER TABLE onboarding_forms ADD COLUMN payment_method ENUM('bank_transfer', 'stripe_card') DEFAULT 'bank_transfer'",
    'ALTER TABLE onboarding_forms ADD COLUMN visible_to_client TINYINT(1) NOT NULL DEFAULT 0',
    'ALTER TABLE onboarding_forms ADD COLUMN submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP'
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_onboarding (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL UNIQUE,
      goal VARCHAR(120),
      date_of_birth DATE,
      age INT,
      height_cm DECIMAL(5,2),
      update_day TINYINT,
      occupation_schedule TEXT,
      health_problem TEXT,
      injuries TEXT,
      cycle_history TEXT,
      cardio_sessions_per_week TEXT,
      sleep_schedule TEXT,
      blood_tests_pdf VARCHAR(500),
      current_training_plan TEXT,
      current_nutrition_plan TEXT,
      previous_plan_history TEXT,
      current_training_pdf VARCHAR(500),
      current_nutrition_pdf VARCHAR(500),
      previous_plan_pdf VARCHAR(500),
      selected_package VARCHAR(50),
      payment_method ENUM('bank_transfer', 'stripe_card') DEFAULT 'bank_transfer',
      onboarding_completed TINYINT(1) NOT NULL DEFAULT 0,
      completed_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id)
    )
  `);

  for (const statement of [
    'ALTER TABLE client_onboarding ADD COLUMN current_training_pdf VARCHAR(500)',
    'ALTER TABLE client_onboarding ADD COLUMN current_nutrition_pdf VARCHAR(500)',
    'ALTER TABLE client_onboarding ADD COLUMN previous_plan_pdf VARCHAR(500)',
    'ALTER TABLE client_onboarding ADD COLUMN age INT',
    'ALTER TABLE client_onboarding ADD COLUMN date_of_birth DATE',
    'ALTER TABLE client_onboarding ADD COLUMN height_cm DECIMAL(5,2)',
    'ALTER TABLE client_onboarding ADD COLUMN occupation_schedule TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN health_problem TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN injuries TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN cycle_history TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN cardio_sessions_per_week TEXT',
    'ALTER TABLE client_onboarding MODIFY cardio_sessions_per_week TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN sleep_schedule TEXT',
    'ALTER TABLE client_onboarding ADD COLUMN blood_tests_pdf VARCHAR(500)'
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

function addMonths(date, months) {
  const next = new Date(date);
  next.setMonth(next.getMonth() + months);
  return next.toISOString().slice(0, 10);
}

function nextDateForWeekday(day) {
  const now = new Date();
  const currentDay = now.getDay();
  const diff = (Number(day) - currentDay + 7) % 7 || 7;
  const next = new Date(now);
  next.setDate(now.getDate() + diff);
  return next.toISOString().slice(0, 10);
}

function calculateAge(dateOfBirth) {
  if (!dateOfBirth) return null;
  const birthDate = new Date(dateOfBirth);
  if (Number.isNaN(birthDate.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - birthDate.getFullYear();
  const monthDiff = today.getMonth() - birthDate.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
    age -= 1;
  }
  return age;
}

function normalizeDateOfBirth(value) {
  if (value === null || value === undefined || value === '') return null;
  const raw = String(value).trim();
  const greekMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const day = greekMatch?.[1] || isoMatch?.[3];
  const month = greekMatch?.[2] || isoMatch?.[2];
  const year = greekMatch?.[3] || isoMatch?.[1];
  if (!day || !month || !year) return null;

  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) {
    return null;
  }

  return `${year}-${month}-${day}`;
}

function parseDecimalText(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseFloat(String(value).replace(',', '.').replace(/[^\d.]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeRegistrationQuestion(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('el-GR');
}

async function getRegistrationBodyFallback(connection, clientId) {
  const [rows] = await connection.query(
    `SELECT qq.question, qa.answer
     FROM questionnaire_answers qa
     INNER JOIN questionnaire_questions qq ON qq.id = qa.question_id
     WHERE qa.client_id = ?`,
    [clientId]
  );

  const findAnswer = (matches) => rows.find((row) => matches(normalizeRegistrationQuestion(row.question)))?.answer || null;
  return {
    heightCm: parseDecimalText(findAnswer((question) => question.includes('υψ'))),
    weightKg: parseDecimalText(findAnswer((question) => question.includes('τρεχ') && question.includes('βαρ'))),
    targetWeightKg: parseDecimalText(findAnswer((question) => question.includes("\u03b5\u03c0\u03b9\u03b8\u03c5\u03bc") && question.includes("\u03b2\u03b1\u03c1"))),
    goal: findAnswer((question) => question.includes('στοχ')),
  };
}

function normalizeSocialLinks(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => item.platform && item.url) : [];
  } catch {
    return [];
  }
}

export async function getDefaultCoachId(connection) {
  const [rows] = await connection.query(
    isPostgres
      ? "SELECT id FROM users WHERE role IN ('admin', 'coach') AND is_active = 1 ORDER BY CASE role WHEN 'coach' THEN 0 ELSE 1 END, id LIMIT 1"
      : "SELECT id FROM users WHERE role IN ('admin', 'coach') AND is_active = 1 ORDER BY FIELD(role, 'coach', 'admin'), id LIMIT 1"
  );
  return rows[0]?.id || null;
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
}

async function ensureProfilePhotoFolder(connection) {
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

async function ensurePaymentProofMediaFolder(connection, clientId, clientName) {
  await ensureMediaTable(connection);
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

  const clientFolderName = String(clientName || `Πελάτης ${clientId}`).trim().slice(0, 220);
  let [[clientFolder]] = await connection.query(
    'SELECT id FROM media_folders WHERE parent_id = ? AND name = ? LIMIT 1',
    [rootFolder.id, clientFolderName]
  );
  if (!clientFolder) {
    const [created] = await connection.query(
      'INSERT INTO media_folders (name, parent_id) VALUES (?, ?)',
      [clientFolderName, rootFolder.id]
    );
    clientFolder = { id: created.insertId };
  }
  return clientFolder.id;
}

async function ensurePaymentProofColumns(connection) {
  if (isPostgres) return;
  await ensureNotificationsSchema(connection);
  for (const statement of [
    'ALTER TABLE payments ADD COLUMN proof_url VARCHAR(500)',
    'ALTER TABLE payments ADD COLUMN proof_uploaded_at TIMESTAMP NULL',
    'ALTER TABLE payments ADD COLUMN privacy_policy_accepted_at TIMESTAMP NULL',
    'ALTER TABLE payments ADD COLUMN privacy_policy_version VARCHAR(32) NULL'
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

async function ensureClientDetailColumns(connection) {
  if (isPostgres) return;
  for (const statement of [
    'ALTER TABLE clients ADD COLUMN discord_id VARCHAR(50) NULL',
    'ALTER TABLE clients ADD COLUMN target_weight_kg DECIMAL(6,2) NULL',
    'ALTER TABLE clients ADD COLUMN is_demo TINYINT(1) NOT NULL DEFAULT 0',
    'ALTER TABLE clients ADD COLUMN demo_updates_enabled TINYINT(1) NOT NULL DEFAULT 0',
    "ALTER TABLE clients ADD COLUMN progress_photo_social_consent ENUM('yes', 'no') NULL",
    'ALTER TABLE clients ADD COLUMN progress_photo_social_consent_at DATETIME NULL',
    'ALTER TABLE clients ADD COLUMN city VARCHAR(120) NULL',
    'ALTER TABLE clients ADD COLUMN eshop_access TINYINT(1) NOT NULL DEFAULT 1',
    'ALTER TABLE clients ADD COLUMN cycle_protocol_visible_to_client TINYINT(1) NOT NULL DEFAULT 1',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

async function ensureClientSoftDeleteColumns(connection) {
  if (isPostgres) return;
  for (const statement of [
    'ALTER TABLE clients ADD COLUMN deleted_at TIMESTAMP NULL DEFAULT NULL',
    'ALTER TABLE clients ADD COLUMN deleted_by INT NULL DEFAULT NULL',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

export async function ensureMessagesSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      coach_id INT NOT NULL,
      sender_role ENUM('coach', 'client') NOT NULL,
      body TEXT NOT NULL,
      read_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (coach_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_client_id (client_id)
    )
  `);
}

export async function ensureNotificationsSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      type VARCHAR(80) NOT NULL,
      title VARCHAR(255) NOT NULL,
      body TEXT,
      link_url VARCHAR(500),
      read_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_user_id (user_id),
      INDEX idx_read_at (read_at)
    )
  `);

  for (const statement of [
    'ALTER TABLE notifications ADD COLUMN client_id INT NULL',
    'ALTER TABLE notifications ADD COLUMN payment_id INT NULL',
    'ALTER TABLE notifications ADD COLUMN manual_notification_id INT NULL'
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS notification_preferences (
      user_id INT NOT NULL,
      category VARCHAR(40) NOT NULL,
      push_enabled TINYINT(1) NOT NULL DEFAULT 1,
      email_enabled TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, category),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
}

const notificationPreferenceCategories = new Set(['payments', 'programs', 'nutrition', 'messages', 'points']);

function notificationCategory(type = '') {
  if (type.includes('payment') || type.includes('subscription')) return 'payments';
  if (type.includes('training')) return 'programs';
  if (type.includes('nutrition') || type.includes('supplement') || type.includes('cycle')) return 'nutrition';
  if (type.includes('message')) return 'messages';
  if (type.includes('points')) return 'points';
  return null;
}

function defaultNotificationPreferences() {
  return ['payments', 'programs', 'nutrition', 'messages', 'points'].map((category) => ({
    category,
    pushEnabled: true,
    emailEnabled: category === 'payments',
  }));
}

function escapeNotificationEmailHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}

async function notificationPreferenceFor(connection, userId, type) {
  const category = notificationCategory(type);
  if (!category) return { pushEnabled: true, emailEnabled: false };
  const [[row]] = await connection.query(
    'SELECT push_enabled, email_enabled FROM notification_preferences WHERE user_id = ? AND category = ? LIMIT 1',
    [userId, category],
  );
  const fallback = defaultNotificationPreferences().find((item) => item.category === category);
  return {
    pushEnabled: row ? Boolean(row.push_enabled) : Boolean(fallback?.pushEnabled),
    emailEnabled: category === 'payments' && (row ? Boolean(row.email_enabled) : Boolean(fallback?.emailEnabled)),
  };
}

export async function notifyCoaches(connection, notification) {
  await ensureNotificationsSchema(connection);
  const [coaches] = await connection.query(
    "SELECT id FROM users WHERE role IN ('admin', 'coach') AND is_active = 1"
  );

  for (const coach of coaches) {
    await connection.query(
      `INSERT INTO notifications (user_id, client_id, payment_id, type, title, body, link_url)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        coach.id,
        notification.clientId || null,
        notification.paymentId || null,
        notification.type,
        notification.title,
        notification.body || null,
        notification.linkUrl || null,
      ]
    );
  }

  try {
    await sendPushToUsers(coaches.map((coach) => coach.id), {
      title: notification.title,
      body: notification.body || '',
      url: notification.linkUrl || '/'
    });
  } catch (error) {
    console.error('Push notification failed:', error.message);
  }
}

export async function notifyUser(connection, userId, notification) {
  await ensureNotificationsSchema(connection);
  await connection.query(
    `INSERT INTO notifications (user_id, client_id, payment_id, type, title, body, link_url)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      notification.clientId || null,
      notification.paymentId || null,
      notification.type,
      notification.title,
      notification.body || null,
      notification.linkUrl || null,
    ]
  );

  const preferences = await notificationPreferenceFor(connection, userId, notification.type || '');

  if (preferences.pushEnabled) {
    try {
      await sendPushToUser(userId, {
        title: notification.title,
        body: notification.body || '',
        url: notification.linkUrl || '/'
      });
    } catch (error) {
      console.error('Push notification failed:', error.message);
    }

    try {
      const [[user]] = await connection.query('SELECT push_token FROM users WHERE id = ? LIMIT 1', [userId]);
      await sendPushNotification(user?.push_token, notification.title, notification.body || '');
    } catch (error) {
      console.error('Native push notification failed:', error.message);
    }
  }

  if (preferences.emailEnabled) {
    try {
      const [[user]] = await connection.query('SELECT email FROM users WHERE id = ? LIMIT 1', [userId]);
      if (user?.email) {
        await sendMail({
          to: user.email,
          subject: notification.title,
          html: `<p>${escapeNotificationEmailHtml(notification.body || notification.title).replace(/\n/g, '<br>')}</p>`,
        });
      }
    } catch (error) {
      console.error('Notification email failed:', error.message);
    }
  }
}

async function refreshClientPaymentStatus(connection, clientId) {
  const [[activeSubscription]] = await connection.query(
    `SELECT id FROM subscriptions
     WHERE client_id = ? AND status IN ('active', 'expiring_soon')
       AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
     LIMIT 1`,
    [clientId]
  );
  const [[pending]] = await connection.query(
    "SELECT id FROM payments WHERE client_id = ? AND status = 'pending' LIMIT 1",
    [clientId]
  );

  if (activeSubscription) {
    await connection.query(
      "UPDATE users SET status = 'active' WHERE id = ? AND role = 'client'",
      [clientId]
    );
  } else if (pending) {
    await connection.query(
      "UPDATE users SET status = 'pending_payment' WHERE id = ? AND role = 'client'",
      [clientId]
    );
  } else {
    await connection.query(
      "UPDATE users SET status = 'expired' WHERE id = ? AND role = 'client'",
      [clientId]
    );
  }
}

async function ensureSubscriptionPauseSchema(connection) {
  if (isPostgres) return;
  const [columns] = await connection.query('SHOW COLUMNS FROM subscriptions');
  const present = new Set(columns.map((column) => column.Field));
  if (!present.has('paused_at')) await connection.query('ALTER TABLE subscriptions ADD COLUMN paused_at DATETIME NULL');
  if (!present.has('paused_remaining_days')) await connection.query('ALTER TABLE subscriptions ADD COLUMN paused_remaining_days INT NULL');
  if (!present.has('cancelled_at')) await connection.query('ALTER TABLE subscriptions ADD COLUMN cancelled_at DATETIME NULL');
}

// GET /clients/me/onboarding — current client's onboarding state
router.get('/me/onboarding', authorizeRole(['client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureOnboardingSchema(connection);
    await ensurePaymentProofColumns(connection);

    const [rows] = await connection.query(
      'SELECT submitted_at FROM onboarding_forms WHERE client_id = ?',
      [req.user.id]
    );

    connection.release();
    res.json({ completed: rows.length > 0, submittedAt: rows[0]?.submitted_at || null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /clients/me/onboarding — first questionnaire after client register
router.post('/me/onboarding', authorizeRole(['client']), (req, res, next) => {
  onboardingUpload.fields([
    { name: 'frontPhoto', maxCount: 1 },
    { name: 'sidePhoto', maxCount: 1 },
    { name: 'backPhoto', maxCount: 1 },
    { name: 'trainingPlanPdf', maxCount: 1 },
    { name: 'nutritionPlanPdf', maxCount: 1 },
    { name: 'previousPlanPdf', maxCount: 1 },
    { name: 'bloodTestsPdf', maxCount: 1 }
  ])(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    next();
  });
}, async (req, res) => {
  try {
    await optimizeUploadedImages(['frontPhoto', 'sidePhoto', 'backPhoto'].flatMap((field) => req.files?.[field] || []));
  } catch (error) {
    return res.status(400).json({ message: 'One of the uploaded photos is invalid.' });
  }

  const {
    fullName,
    email,
    countryCode,
    phone,
    dateOfBirth,
    heightCm,
    goal,
    updateDay,
    weightKg,
    occupationSchedule,
    healthProblem,
    injuries,
    cycleHistory,
    cardioSessionsPerWeek,
    sleepSchedule,
    currentTrainingPlan,
    currentNutritionPlan,
    previousPlanHistory,
    socialLinks,
    subscriptionPackage,
    paymentMethod
  } = req.body;

  if (!fullName || !email || !phone || !goal || updateDay === undefined || !weightKg) {
    return res.status(400).json({ message: 'Συμπλήρωσε όλα τα απαραίτητα πεδία.' });
  }

  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);

    await connection.beginTransaction();

    const [pendingPayments] = await connection.query(
      `SELECT id FROM payments
       WHERE client_id = ? AND status = 'pending'
       LIMIT 1 FOR UPDATE`,
      [req.user.id]
    );
    if (pendingPayments.length) {
      await connection.rollback();
      return res.status(409).json({ message: 'Υπάρχει ήδη μία πληρωμή σε εκκρεμότητα.' });
    }

    const coachId = await getDefaultCoachId(connection);
    const fullPhone = `${countryCode || ''}${phone}`.trim();
    const calculatedAge = calculateAge(dateOfBirth);
    const parsedHeightCm = parseDecimalText(heightCm);
    const parsedWeightKg = parseDecimalText(weightKg);

    await connection.query(
      'UPDATE users SET full_name = ?, email = ? WHERE id = ?',
      [fullName, email, req.user.id]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO clients (user_id, phone, date_of_birth, height_cm, weight_kg, fitness_goal, medical_notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET
             phone = EXCLUDED.phone, date_of_birth = EXCLUDED.date_of_birth,
             height_cm = EXCLUDED.height_cm, weight_kg = EXCLUDED.weight_kg,
             fitness_goal = EXCLUDED.fitness_goal, medical_notes = EXCLUDED.medical_notes`
        : `INSERT INTO clients (user_id, phone, date_of_birth, height_cm, weight_kg, fitness_goal, medical_notes)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             phone = VALUES(phone), date_of_birth = VALUES(date_of_birth),
             height_cm = VALUES(height_cm), weight_kg = VALUES(weight_kg),
             fitness_goal = VALUES(fitness_goal), medical_notes = VALUES(medical_notes)`,
      [req.user.id, fullPhone, dateOfBirth || null, parsedHeightCm, parsedWeightKg, goal, [healthProblem, injuries].filter(Boolean).join('\n\n') || null]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO onboarding_forms
           (client_id, goal, injuries, additional_notes, date_of_birth, age, height_cm, weight_kg,
            update_day, occupation_schedule, health_problem, cycle_history, cardio_sessions_per_week,
            sleep_schedule, blood_tests_pdf, current_training_plan, current_nutrition_plan,
            previous_plan_history, current_training_pdf, current_nutrition_pdf, previous_plan_pdf,
            selected_package, payment_method, visible_to_client, submitted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW())
           ON CONFLICT (client_id) DO UPDATE SET
             goal = EXCLUDED.goal, injuries = EXCLUDED.injuries, additional_notes = EXCLUDED.additional_notes,
             date_of_birth = EXCLUDED.date_of_birth, age = EXCLUDED.age, height_cm = EXCLUDED.height_cm,
             weight_kg = EXCLUDED.weight_kg, update_day = EXCLUDED.update_day,
             occupation_schedule = EXCLUDED.occupation_schedule, health_problem = EXCLUDED.health_problem,
             cycle_history = EXCLUDED.cycle_history, cardio_sessions_per_week = EXCLUDED.cardio_sessions_per_week,
             sleep_schedule = EXCLUDED.sleep_schedule,
             blood_tests_pdf = COALESCE(EXCLUDED.blood_tests_pdf, onboarding_forms.blood_tests_pdf),
             current_training_plan = EXCLUDED.current_training_plan, current_nutrition_plan = EXCLUDED.current_nutrition_plan,
             previous_plan_history = EXCLUDED.previous_plan_history,
             current_training_pdf = COALESCE(EXCLUDED.current_training_pdf, onboarding_forms.current_training_pdf),
             current_nutrition_pdf = COALESCE(EXCLUDED.current_nutrition_pdf, onboarding_forms.current_nutrition_pdf),
             previous_plan_pdf = COALESCE(EXCLUDED.previous_plan_pdf, onboarding_forms.previous_plan_pdf),
             selected_package = EXCLUDED.selected_package, payment_method = EXCLUDED.payment_method,
             visible_to_client = 0, submitted_at = COALESCE(onboarding_forms.submitted_at, NOW())`
        : `INSERT INTO onboarding_forms
         (client_id, goal, injuries, additional_notes, date_of_birth, age, height_cm, weight_kg,
          update_day, occupation_schedule, health_problem, cycle_history, cardio_sessions_per_week,
          sleep_schedule, blood_tests_pdf, current_training_plan, current_nutrition_plan,
          previous_plan_history, current_training_pdf, current_nutrition_pdf, previous_plan_pdf,
          selected_package, payment_method, visible_to_client, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW())
       ON DUPLICATE KEY UPDATE
         goal = VALUES(goal),
         injuries = VALUES(injuries),
         additional_notes = VALUES(additional_notes),
         date_of_birth = VALUES(date_of_birth),
         age = VALUES(age),
         height_cm = VALUES(height_cm),
         weight_kg = VALUES(weight_kg),
         update_day = VALUES(update_day),
         occupation_schedule = VALUES(occupation_schedule),
         health_problem = VALUES(health_problem),
         cycle_history = VALUES(cycle_history),
         cardio_sessions_per_week = VALUES(cardio_sessions_per_week),
         sleep_schedule = VALUES(sleep_schedule),
         blood_tests_pdf = COALESCE(VALUES(blood_tests_pdf), blood_tests_pdf),
         current_training_plan = VALUES(current_training_plan),
         current_nutrition_plan = VALUES(current_nutrition_plan),
         previous_plan_history = VALUES(previous_plan_history),
         current_training_pdf = COALESCE(VALUES(current_training_pdf), current_training_pdf),
         current_nutrition_pdf = COALESCE(VALUES(current_nutrition_pdf), current_nutrition_pdf),
         previous_plan_pdf = COALESCE(VALUES(previous_plan_pdf), previous_plan_pdf),
         selected_package = VALUES(selected_package),
         payment_method = VALUES(payment_method),
         visible_to_client = 0,
         submitted_at = COALESCE(submitted_at, NOW())`,
      [
        req.user.id,
        goal,
        injuries || null,
        [currentTrainingPlan, currentNutritionPlan, previousPlanHistory].filter(Boolean).join('\n\n') || null,
        dateOfBirth || null,
        calculatedAge,
        parsedHeightCm,
        parsedWeightKg,
        updateDay,
        occupationSchedule || null,
        healthProblem || null,
        cycleHistory || null,
        cardioSessionsPerWeek || null,
        sleepSchedule || null,
        req.files?.bloodTestsPdf?.[0]?.path.replace(/\\/g, '/') || null,
        currentTrainingPlan || null,
        currentNutritionPlan || null,
        previousPlanHistory || null,
        req.files?.trainingPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        req.files?.nutritionPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        req.files?.previousPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        subscriptionPackage || null,
        paymentMethod || null
      ]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO client_onboarding
           (client_id, goal, date_of_birth, age, height_cm, update_day, occupation_schedule, health_problem,
            injuries, cycle_history, cardio_sessions_per_week, sleep_schedule, blood_tests_pdf,
            current_training_plan, current_nutrition_plan, previous_plan_history,
            current_training_pdf, current_nutrition_pdf, previous_plan_pdf,
            selected_package, payment_method, onboarding_completed, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())
           ON CONFLICT (client_id) DO UPDATE SET
             goal = EXCLUDED.goal, date_of_birth = EXCLUDED.date_of_birth, age = EXCLUDED.age,
             height_cm = EXCLUDED.height_cm, update_day = EXCLUDED.update_day,
             occupation_schedule = EXCLUDED.occupation_schedule, health_problem = EXCLUDED.health_problem,
             injuries = EXCLUDED.injuries, cycle_history = EXCLUDED.cycle_history,
             cardio_sessions_per_week = EXCLUDED.cardio_sessions_per_week, sleep_schedule = EXCLUDED.sleep_schedule,
             blood_tests_pdf = COALESCE(EXCLUDED.blood_tests_pdf, client_onboarding.blood_tests_pdf),
             current_training_plan = EXCLUDED.current_training_plan, current_nutrition_plan = EXCLUDED.current_nutrition_plan,
             previous_plan_history = EXCLUDED.previous_plan_history,
             current_training_pdf = COALESCE(EXCLUDED.current_training_pdf, client_onboarding.current_training_pdf),
             current_nutrition_pdf = COALESCE(EXCLUDED.current_nutrition_pdf, client_onboarding.current_nutrition_pdf),
             previous_plan_pdf = COALESCE(EXCLUDED.previous_plan_pdf, client_onboarding.previous_plan_pdf),
             selected_package = EXCLUDED.selected_package, payment_method = EXCLUDED.payment_method,
             onboarding_completed = 1, completed_at = NOW()`
        : `INSERT INTO client_onboarding
         (client_id, goal, date_of_birth, age, height_cm, update_day, occupation_schedule, health_problem,
          injuries, cycle_history, cardio_sessions_per_week, sleep_schedule, blood_tests_pdf,
          current_training_plan, current_nutrition_plan, previous_plan_history,
          current_training_pdf, current_nutrition_pdf, previous_plan_pdf,
          selected_package, payment_method, onboarding_completed, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW())
       ON DUPLICATE KEY UPDATE
         goal = VALUES(goal),
         date_of_birth = VALUES(date_of_birth),
         age = VALUES(age),
         height_cm = VALUES(height_cm),
         update_day = VALUES(update_day),
         occupation_schedule = VALUES(occupation_schedule),
         health_problem = VALUES(health_problem),
         injuries = VALUES(injuries),
         cycle_history = VALUES(cycle_history),
         cardio_sessions_per_week = VALUES(cardio_sessions_per_week),
         sleep_schedule = VALUES(sleep_schedule),
         blood_tests_pdf = COALESCE(VALUES(blood_tests_pdf), blood_tests_pdf),
         current_training_plan = VALUES(current_training_plan),
         current_nutrition_plan = VALUES(current_nutrition_plan),
         previous_plan_history = VALUES(previous_plan_history),
         current_training_pdf = COALESCE(VALUES(current_training_pdf), current_training_pdf),
         current_nutrition_pdf = COALESCE(VALUES(current_nutrition_pdf), current_nutrition_pdf),
         previous_plan_pdf = COALESCE(VALUES(previous_plan_pdf), previous_plan_pdf),
         selected_package = VALUES(selected_package),
         payment_method = VALUES(payment_method),
         onboarding_completed = 1,
         completed_at = NOW()`,
      [
        req.user.id,
        goal,
        dateOfBirth || null,
        calculatedAge,
        parsedHeightCm,
        updateDay,
        occupationSchedule || null,
        healthProblem || null,
        injuries || null,
        cycleHistory || null,
        cardioSessionsPerWeek || null,
        sleepSchedule || null,
        req.files?.bloodTestsPdf?.[0]?.path.replace(/\\/g, '/') || null,
        currentTrainingPlan || null,
        currentNutritionPlan || null,
        previousPlanHistory || null,
        req.files?.trainingPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        req.files?.nutritionPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        req.files?.previousPlanPdf?.[0]?.path.replace(/\\/g, '/') || null,
        subscriptionPackage || null,
        paymentMethod || null
      ]
    );

    const links = normalizeSocialLinks(socialLinks);
    for (const link of links) {
      await connection.query(
        isPostgres
          ? `INSERT INTO social_links (user_id, platform, url)
             VALUES (?, ?, ?)
             ON CONFLICT (user_id, platform) DO UPDATE SET url = EXCLUDED.url`
          : `INSERT INTO social_links (user_id, platform, url)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE url = VALUES(url)`,
        [req.user.id, link.platform, link.url]
      );
    }

    if (coachId) {
      await connection.query(
        isPostgres
          ? `INSERT INTO coach_clients (coach_id, client_id, status)
             VALUES (?, ?, 'active')
             ON CONFLICT (coach_id, client_id) DO UPDATE SET status = 'active'`
          : `INSERT INTO coach_clients (coach_id, client_id, status)
             VALUES (?, ?, 'active')
             ON DUPLICATE KEY UPDATE status = 'active'`,
        [coachId, req.user.id]
      );

      await connection.query(
        isPostgres
          ? `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?)
             ON CONFLICT (coach_id, client_id) DO UPDATE
             SET frequency = EXCLUDED.frequency,
                 day_of_week = EXCLUDED.day_of_week,
                 reminder_enabled = 1,
                 next_due_date = EXCLUDED.next_due_date`
          : `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?)
             ON DUPLICATE KEY UPDATE
               day_of_week = VALUES(day_of_week),
               reminder_enabled = 1,
               next_due_date = VALUES(next_due_date)`,
        [coachId, req.user.id, updateDay, nextDateForWeekday(updateDay)]
      );
    }

    const [progressResult] = await connection.query(
      `INSERT INTO progress_updates (client_id, coach_id, weight_kg, notes)
       VALUES (?, ?, ?, ?)`,
      [
        req.user.id,
        coachId,
        parsedWeightKg,
        [
          `Στόχος: ${goal}`,
          currentTrainingPlan ? `Τρέχον πλάνο προπόνησης: ${currentTrainingPlan}` : '',
          currentNutritionPlan ? `Τρέχον πλάνο διατροφής: ${currentNutritionPlan}` : '',
          previousPlanHistory ? `Ιστορικό πλάνων: ${previousPlanHistory}` : ''
        ].filter(Boolean).join('\n')
      ]
    );

    const photoRows = [];
    const photoMap = [
      ['frontPhoto', 'front'],
      ['sidePhoto', 'side_left'],
      ['backPhoto', 'back']
    ];

    for (const [field, angle] of photoMap) {
      const file = req.files?.[field]?.[0];
      if (file) {
        photoRows.push([
          progressResult.insertId,
          req.user.id,
          file.path.replace(/\\/g, '/'),
          angle
        ]);
      }
    }

    if (photoRows.length) {
      await connection.query(
        'INSERT INTO progress_photos (progress_update_id, client_id, photo_url, angle) VALUES ?',
        [photoRows]
      );
    }

    await connection.commit();
    connection.release();
    res.status(201).json({ message: 'Το ερωτηματολόγιο αποθηκεύτηκε.' });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /clients/me/billing — select subscription package after onboarding
// GET /clients/me/profile — editable profile data for the logged-in client
router.get('/me/profile', authorizeRole(['client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureOnboardingSchema(connection);

    const [rows] = await connection.query(
      `SELECT u.id, u.email, u.full_name, u.profile_photo,
              c.phone, c.gender, c.date_of_birth, c.height_cm, c.weight_kg, c.fitness_goal,
              COALESCE(us.day_of_week, ofm.update_day) AS update_day,
              ofm.occupation_schedule, ofm.health_problem, ofm.injuries,
              ofm.cycle_history, ofm.cardio_sessions_per_week, ofm.sleep_schedule,
              ofm.current_training_plan, ofm.current_nutrition_plan, ofm.previous_plan_history
       FROM users u
       LEFT JOIN clients c ON c.user_id = u.id
       LEFT JOIN onboarding_forms ofm ON ofm.client_id = u.id
       LEFT JOIN update_schedule us ON us.client_id = u.id
       WHERE u.id = ? AND u.role = 'client'
       LIMIT 1`,
      [req.user.id]
    );

    if (!rows.length) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    const [socialRows] = await connection.query(
      'SELECT platform, url FROM social_links WHERE user_id = ? ORDER BY platform',
      [req.user.id]
    );

    const registrationBody = await getRegistrationBodyFallback(connection, req.user.id);

    connection.release();
    const row = rows[0];
    res.json({
      id: row.id,
      fullName: row.full_name || '',
      email: row.email || '',
      phone: row.phone || '',
      gender: row.gender || '',
      dateOfBirth: row.date_of_birth || '',
      age: calculateAge(row.date_of_birth),
      heightCm: row.height_cm || registrationBody.heightCm || '',
      weightKg: row.weight_kg || registrationBody.weightKg || '',
      goal: row.fitness_goal || registrationBody.goal || '',
      updateDay: row.update_day ?? '',
      occupationSchedule: row.occupation_schedule || '',
      healthProblem: row.health_problem || '',
      injuries: row.injuries || '',
      cycleHistory: row.cycle_history || '',
      cardioSessionsPerWeek: row.cardio_sessions_per_week || '',
      sleepSchedule: row.sleep_schedule || '',
      currentTrainingPlan: row.current_training_plan || '',
      currentNutritionPlan: row.current_nutrition_plan || '',
      previousPlanHistory: row.previous_plan_history || '',
      profilePhoto: row.profile_photo || '',
      socialLinks: socialRows
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /clients/me/profile — client can edit only their own personal details
router.put('/me/profile', authorizeRole(['client']), [
  body('email').isEmail().withMessage('Valid email required'),
  body('fullName').trim().notEmpty().withMessage('Full name required')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const {
    fullName,
    email,
    phone,
    gender,
    dateOfBirth,
    heightCm,
    weightKg,
    goal,
    updateDay,
    occupationSchedule,
    healthProblem,
    injuries,
    cycleHistory,
    cardioSessionsPerWeek,
    sleepSchedule,
    currentTrainingPlan,
    currentNutritionPlan,
    previousPlanHistory,
    socialLinks = []
  } = req.body;

  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    await ensureQuestionnaireSchema(connection);
    await connection.beginTransaction();

    const [existingEmail] = await connection.query(
      'SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1',
      [email, req.user.id]
    );
    if (existingEmail.length) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ message: 'Email already registered' });
    }

    const [[existingUser]] = await connection.query('SELECT email FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    if (existingUser?.email && String(email).trim().toLowerCase() !== String(existingUser.email).trim().toLowerCase()) {
      await connection.rollback();
      connection.release();
      return res.status(403).json({ message: 'Το email μπορεί να αλλάξει μόνο από Coach ή Admin.' });
    }

    const [[existingClient]] = await connection.query(
      isPostgres
        ? 'SELECT date_of_birth::text AS date_of_birth FROM clients WHERE user_id = ? LIMIT 1'
        : "SELECT DATE_FORMAT(date_of_birth, '%Y-%m-%d') AS date_of_birth FROM clients WHERE user_id = ? LIMIT 1",
      [req.user.id]
    );
    const storedDateOfBirth = existingClient?.date_of_birth || null;
    const requestedDateOfBirth = dateOfBirth ? String(dateOfBirth).slice(0, 10) : null;
    if (storedDateOfBirth && requestedDateOfBirth !== storedDateOfBirth) {
      await connection.rollback();
      connection.release();
      return res.status(403).json({ message: 'Η ημερομηνία γέννησης μπορεί να αλλάξει μόνο από Coach ή Admin.' });
    }
    const lockedDateOfBirth = storedDateOfBirth || requestedDateOfBirth;

    const parsedHeightCm = parseDecimalText(heightCm);
    const parsedWeightKg = parseDecimalText(weightKg);
    const calculatedAge = calculateAge(lockedDateOfBirth);

    await connection.query(
      'UPDATE users SET full_name = ?, email = ? WHERE id = ?',
      [fullName, email, req.user.id]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO clients (user_id, phone, gender, date_of_birth, height_cm, weight_kg, fitness_goal, medical_notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET
             phone = EXCLUDED.phone, gender = EXCLUDED.gender,
             date_of_birth = EXCLUDED.date_of_birth, height_cm = EXCLUDED.height_cm,
             weight_kg = EXCLUDED.weight_kg, fitness_goal = EXCLUDED.fitness_goal,
             medical_notes = EXCLUDED.medical_notes`
        : `INSERT INTO clients (user_id, phone, gender, date_of_birth, height_cm, weight_kg, fitness_goal, medical_notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             phone = VALUES(phone), gender = VALUES(gender),
             date_of_birth = VALUES(date_of_birth), height_cm = VALUES(height_cm),
             weight_kg = VALUES(weight_kg), fitness_goal = VALUES(fitness_goal),
             medical_notes = VALUES(medical_notes)`,
      [req.user.id, phone || null, gender || null, lockedDateOfBirth, parsedHeightCm, parsedWeightKg, goal || null, [healthProblem, injuries].filter(Boolean).join('\n\n') || null]
    );

    await connection.query(
      isPostgres
        ? `INSERT INTO onboarding_forms
           (client_id, goal, injuries, date_of_birth, age, height_cm, weight_kg, update_day,
            occupation_schedule, health_problem, cycle_history, cardio_sessions_per_week,
            sleep_schedule, current_training_plan, current_nutrition_plan, previous_plan_history, visible_to_client)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT (client_id) DO UPDATE SET
             goal = EXCLUDED.goal, injuries = EXCLUDED.injuries, date_of_birth = EXCLUDED.date_of_birth,
             age = EXCLUDED.age, height_cm = EXCLUDED.height_cm, weight_kg = EXCLUDED.weight_kg,
             update_day = EXCLUDED.update_day, occupation_schedule = EXCLUDED.occupation_schedule,
             health_problem = EXCLUDED.health_problem, cycle_history = EXCLUDED.cycle_history,
             cardio_sessions_per_week = EXCLUDED.cardio_sessions_per_week, sleep_schedule = EXCLUDED.sleep_schedule,
             current_training_plan = EXCLUDED.current_training_plan, current_nutrition_plan = EXCLUDED.current_nutrition_plan,
             previous_plan_history = EXCLUDED.previous_plan_history, visible_to_client = 0`
        : `INSERT INTO onboarding_forms
         (client_id, goal, injuries, date_of_birth, age, height_cm, weight_kg, update_day,
          occupation_schedule, health_problem, cycle_history, cardio_sessions_per_week,
          sleep_schedule, current_training_plan, current_nutrition_plan, previous_plan_history, visible_to_client)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE
         goal = VALUES(goal),
         injuries = VALUES(injuries),
         date_of_birth = VALUES(date_of_birth),
         age = VALUES(age),
         height_cm = VALUES(height_cm),
         weight_kg = VALUES(weight_kg),
         update_day = VALUES(update_day),
         occupation_schedule = VALUES(occupation_schedule),
         health_problem = VALUES(health_problem),
         cycle_history = VALUES(cycle_history),
         cardio_sessions_per_week = VALUES(cardio_sessions_per_week),
         sleep_schedule = VALUES(sleep_schedule),
         current_training_plan = VALUES(current_training_plan),
         current_nutrition_plan = VALUES(current_nutrition_plan),
         previous_plan_history = VALUES(previous_plan_history),
         visible_to_client = 0`,
      [
        req.user.id,
        goal || null,
        injuries || null,
        lockedDateOfBirth,
        calculatedAge,
        parsedHeightCm,
        parsedWeightKg,
        updateDay === '' || updateDay === null || updateDay === undefined ? null : Number(updateDay),
        occupationSchedule || null,
        healthProblem || null,
        cycleHistory || null,
        cardioSessionsPerWeek || null,
        sleepSchedule || null,
        currentTrainingPlan || null,
        currentNutritionPlan || null,
        previousPlanHistory || null
      ]
    );

    await connection.query('DELETE FROM social_links WHERE user_id = ?', [req.user.id]);
    const validLinks = Array.isArray(socialLinks) ? socialLinks.filter((item) => item.platform && item.url) : [];
    if (validLinks.length) {
      await connection.query(
        'INSERT INTO social_links (user_id, platform, url) VALUES ?',
        [validLinks.map((item) => [req.user.id, item.platform, item.url])]
      );
    }

    if (updateDay !== '' && updateDay !== null && updateDay !== undefined) {
      const normalizedUpdateDay = Number(updateDay);
      const coachId = await getDefaultCoachId(connection);
      await connection.query(
        isPostgres
          ? `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?)
             ON CONFLICT (coach_id, client_id) DO UPDATE
             SET frequency = EXCLUDED.frequency, day_of_week = EXCLUDED.day_of_week,
                 next_due_date = EXCLUDED.next_due_date, reminder_enabled = 1`
          : `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
             VALUES (?, ?, 'weekly', ?, 1, ?)
             ON DUPLICATE KEY UPDATE day_of_week = VALUES(day_of_week), next_due_date = VALUES(next_due_date), reminder_enabled = 1`,
        [coachId, req.user.id, normalizedUpdateDay, nextDateForWeekday(normalizedUpdateDay)]
      );
      await syncUpdateDayQuestionnaireAnswer(connection, req.user.id, normalizedUpdateDay);
    }

    await connection.commit();
    connection.release();

    res.json({
      message: 'Profile updated',
      user: { id: req.user.id, email, role: 'client', fullName, onboardingCompleted: true }
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /clients/me/profile-photo — compressed/cropped image from frontend, saved to Media Library
router.post('/me/profile-photo', authorizeRole(['client']), (req, res, next) => {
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
    const folderId = await ensureProfilePhotoFolder(connection);
    const [[existing]] = await connection.query('SELECT profile_photo FROM users WHERE id = ?', [req.user.id]);

    await connection.beginTransaction();
    await connection.query('UPDATE users SET profile_photo = ? WHERE id = ?', [url, req.user.id]);
    if (existing?.profile_photo) {
      await connection.query("DELETE FROM media_assets WHERE url = ? AND source = 'profile_photo'", [existing.profile_photo]);
    }
    await connection.query(
      "INSERT INTO media_assets (title, asset_type, url, source, folder_id) VALUES (?, 'photo', ?, 'profile_photo', ?)",
      [`Profile photo - client ${req.user.id}`, url, folderId]
    );
    await connection.commit();
    connection.release();

    if (existing?.profile_photo) deleteProfilePhotoFile(existing.profile_photo);

    res.status(201).json({ message: 'Profile photo uploaded', profilePhoto: url });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /clients/me/profile-photo — remove profile photo from user, delete
// the file from uploads/media and its Media Library entry, return to default avatar
router.delete('/me/profile-photo', authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const [[existing]] = await connection.query('SELECT profile_photo FROM users WHERE id = ?', [req.user.id]);
    await connection.query('UPDATE users SET profile_photo = NULL WHERE id = ?', [req.user.id]);
    if (existing?.profile_photo) {
      await connection.query("DELETE FROM media_assets WHERE url = ? AND source = 'profile_photo'", [existing.profile_photo]);
    }
    connection.release();

    if (existing?.profile_photo) deleteProfilePhotoFile(existing.profile_photo);

    res.json({ message: 'Profile photo removed', profilePhoto: null });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/me/billing', authorizeRole(['client']), [
  body('subscriptionPackage').optional().isString(),
  body('packageId').optional().isInt({ min: 1 }),
  body('durationMonths').optional().isInt({ min: 1, max: 12 }),
  body('paymentMethod').isIn(['bank_transfer', 'stripe_card', 'paypal', 'cash']).withMessage('Valid payment method required'),
  body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }).withMessage('Η σημείωση είναι πολύ μεγάλη.'),
  body('couponCode').optional({ nullable: true }).isString().isLength({ max: 64 }),
  body('privacyPolicyAccepted').custom((value) => value === true).withMessage('Η αποδοχή της Πολιτικής Απορρήτου είναι υποχρεωτική.')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const { subscriptionPackage, packageId, durationMonths, paymentMethod, note, couponCode } = req.body;
  if ((!packageId || !durationMonths) && !subscriptionPackage) {
    return res.status(400).json({ message: 'Επίλεξε πακέτο και διάρκεια.' });
  }
  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    await ensurePaymentSettingsSchema(connection);
    await ensurePackagesSchema(connection);
    await ensurePaymentProofColumns(connection);
    const { ensureSubscriptionPlanIdColumn } = await import('./register.js');
    await ensureSubscriptionPlanIdColumn(connection);
    const paymentSettings = await getPaymentSettings(connection, { publicOnly: true });
    if ((paymentMethod === 'bank_transfer' && !paymentSettings.bankTransferEnabled) || (paymentMethod === 'cash' && !paymentSettings.cashEnabled) || (paymentMethod === 'stripe_card' && !paymentSettings.stripeEnabled) || (paymentMethod === 'paypal' && !paymentSettings.paypalEnabled)) {
      return res.status(400).json({ message: 'Ο επιλεγμένος τρόπος πληρωμής δεν είναι διαθέσιμος.' });
    }
    const packageQuote = packageId && durationMonths
      ? await getPackageQuote(connection, Number(packageId), Number(durationMonths))
      : null;
    const selectedPackage = packageQuote
      ? {
          label: `${packageQuote.package.name} · ${packageQuote.duration.months} ${packageQuote.duration.months === 1 ? 'μήνας' : 'μήνες'}`,
          planId: null,
          packageId: packageQuote.package.id,
          months: packageQuote.duration.months,
          price: packageQuote.price,
          priceCents: packageQuote.priceCents,
          features: [...packageQuote.commonFeatures, ...packageQuote.features],
          points: packageQuote.points,
          currency: 'EUR',
        }
      : await getSelectedSubscriptionPlan(connection, subscriptionPackage);
    if (!selectedPackage) {
      connection.release();
      return res.status(400).json({ message: 'Μη έγκυρο πακέτο συνδρομής.' });
    }

    // Offers/coupons only apply to package+duration purchases, priced through
    // the same getPrice() the registration checkout and admin quote use.
    let priceQuote = null;
    if (packageQuote) {
      const { getPrice } = await import('../lib/pricing.js');
      priceQuote = await getPrice(connection, {
        clientId: req.user.id,
        email: req.user.email,
        packageId: selectedPackage.packageId,
        months: selectedPackage.months,
        couponCode: couponCode || null,
      });
      if (couponCode && priceQuote?.couponError) {
        connection.release();
        return res.status(400).json({ message: priceQuote.couponError });
      }
      if (priceQuote) {
        selectedPackage.price = priceQuote.finalCents / 100;
        selectedPackage.priceCents = priceQuote.finalCents;
        selectedPackage.points = priceQuote.pointsToEarn;
      }
    }

    await connection.beginTransaction();

    const coachId = await getDefaultCoachId(connection);
    // The subscription clock begins only after the coach approves the payment.
    const pendingDate = new Date().toISOString().slice(0, 10);
    const referenceNumber = `KAIZEN-${String(req.user.id).padStart(4, '0')}-${Date.now().toString().slice(-4)}`;

    await connection.query(
      `UPDATE onboarding_forms
       SET selected_package = ?, payment_method = ?
       WHERE client_id = ?`,
      [packageQuote ? String(packageQuote.package.id) : subscriptionPackage || null, paymentMethod, req.user.id]
    );
    await connection.query(
      `UPDATE client_onboarding
       SET selected_package = ?, payment_method = ?
       WHERE client_id = ?`,
      [packageQuote ? String(packageQuote.package.id) : subscriptionPackage || null, paymentMethod, req.user.id]
    );

    const [subscriptionResult] = await connection.query(
      `INSERT INTO subscriptions (client_id, coach_id, plan_id, plan_name, plan_type, price, currency, start_date, end_date, status, notes, package_id, duration_months, price_cents, package_name_snapshot, features_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?)`,
      [
        req.user.id,
        coachId,
        selectedPackage.planId || null,
        selectedPackage.label,
        selectedPackage.months === 3 ? 'quarterly' : selectedPackage.months === 6 ? 'semi_annual' : selectedPackage.months === 12 ? 'annual' : 'monthly',
        selectedPackage.price,
        selectedPackage.currency || 'EUR',
        pendingDate,
        pendingDate,
        paymentMethod === 'cash' ? 'Η πληρωμή με μετρητά αναμένει έγκριση coach.' : 'Η πληρωμή αναμένει επιβεβαίωση.',
        selectedPackage.packageId || null,
        selectedPackage.months || null,
        selectedPackage.priceCents || null,
        packageQuote?.package.name || null,
        selectedPackage.features ? JSON.stringify(selectedPackage.features) : null
      ]
    );

    const [paymentResult] = await connection.query(
      `INSERT INTO payments (client_id, coach_id, subscription_id, amount, currency, method, status, reference_number, notes, privacy_policy_accepted_at, privacy_policy_version, package_id, duration_months, price_cents, package_name_snapshot, features_snapshot, original_amount_cents, discount_amount_cents, offer_id, coupon_id)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user.id,
        coachId,
        subscriptionResult.insertId,
        selectedPackage.price,
        selectedPackage.currency || 'EUR',
        paymentMethod === 'stripe_card' ? 'stripe' : paymentMethod,
        referenceNumber,
        paymentMethod === 'cash' ? 'Αναμένεται επιβεβαίωση πληρωμής με μετρητά.' : paymentMethod === 'paypal' ? 'Αναμένεται επιβεβαίωση PayPal.' : paymentMethod === 'stripe_card' ? 'Αναμένεται επιβεβαίωση Stripe.' : ['Αναμένεται τραπεζικό έμβασμα.', String(note || '').trim()].filter(Boolean).join('\n'),
        process.env.PRIVACY_POLICY_VERSION || 'current',
        selectedPackage.packageId || null,
        selectedPackage.months || null,
        selectedPackage.priceCents || null,
        packageQuote?.package.name || null,
        selectedPackage.features ? JSON.stringify(selectedPackage.features) : null,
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
        clientId: req.user.id,
        email: req.user.email,
        packageId: selectedPackage.packageId,
        durationMonths: selectedPackage.months,
        paymentId: paymentResult.insertId,
        holdMinutes: holdMinutesForMethod(paymentMethod === 'stripe_card' ? 'stripe' : paymentMethod),
      });
    }

    // A renewal or plan change must never revoke an already valid subscription.
    // New clients (or clients whose access has expired) remain pending as before.
    const [activeSubscriptions] = await connection.query(
      `SELECT id
       FROM subscriptions
       WHERE client_id = ?
         AND status IN ('active', 'expiring_soon')
         AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
         AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
       LIMIT 1`,
      [req.user.id]
    );
    if (!activeSubscriptions.length) {
      await connection.query(
        "UPDATE users SET status = 'pending_payment', approved_at = NULL, approved_by = NULL WHERE id = ? AND role = 'client'",
        [req.user.id]
      );
    }

    const [[clientUser]] = await connection.query(
      'SELECT full_name, email FROM users WHERE id = ? LIMIT 1',
      [req.user.id]
    );
    const clientName = clientUser?.full_name || clientUser?.email || 'Client';

    if (paymentMethod === 'bank_transfer' || paymentMethod === 'cash') {
      await notifyCoaches(connection, {
        clientId: req.user.id,
        paymentId: paymentResult.insertId,
        type: 'payment_request_created',
        title: 'Νέο αίτημα πληρωμής',
        body: `${clientName} επέλεξε ${selectedPackage.label} με ποσό ${Number(selectedPackage.price || 0).toFixed(2)} ${selectedPackage.currency || 'EUR'} (${paymentMethod === 'cash' ? 'Μετρητά' : 'Τραπεζικό έμβασμα'}).`,
        linkUrl: `/clients/${req.user.id}`,
      });
    }

    await logActivity(connection, {
      clientId: req.user.id,
      category: 'payment',
      type: 'payment.requested',
      actor: 'client',
      actorUserId: req.user.id,
      title: `Payment request · ${selectedPackage.label}`,
      detail: `${paymentMethod} · ${Number(selectedPackage.price || 0).toFixed(2)} ${selectedPackage.currency || 'EUR'}`,
      status: 'pending',
      ref: { kind: 'payment', id: paymentResult.insertId },
      meta: { method: paymentMethod, amount: selectedPackage.price, currency: selectedPackage.currency || 'EUR' },
    });

    await connection.commit();
    connection.release();

    res.status(201).json({
      message: 'Η πληρωμή καταχωρήθηκε ως εκκρεμής.',
      paymentId: paymentResult.insertId,
      paymentStatus: 'pending',
      paymentMethod,
      referenceNumber,
      amount: selectedPackage.price,
      currency: selectedPackage.currency || 'EUR',
      planName: selectedPackage.label
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Live price preview for the checkout UI — a coupon field "Εφαρμογή" button
// calls this before the client actually submits payment. Never trust a price
// computed on the client; /me/billing recomputes the same quote server-side.
router.post('/me/billing/quote', authorizeRole(['client']), [
  body('packageId').isInt({ min: 1 }),
  body('durationMonths').isInt({ min: 1 }),
  body('couponCode').optional({ nullable: true }).isString().isLength({ max: 64 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ message: 'Μη έγκυρο αίτημα τιμής.' });
  const connection = await pool.getConnection();
  try {
    const { getPrice } = await import('../lib/pricing.js');
    const quote = await getPrice(connection, {
      clientId: req.user.id,
      email: req.user.email,
      packageId: Number(req.body.packageId),
      months: Number(req.body.durationMonths),
      couponCode: req.body.couponCode || null,
    });
    if (!quote) return res.status(400).json({ message: 'Μη έγκυρο πακέτο ή διάρκεια.' });
    if (req.body.couponCode && quote.couponError) return res.status(400).json({ message: quote.couponError });
    res.json(quote);
  } catch (error) {
    console.error('Billing quote failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// Online providers are intentionally server-side only. The client receives a hosted URL;
// it never receives provider secret keys or calculates the amount itself.
router.post('/me/billing/:paymentId/stripe-checkout', authorizeRole(['client']), async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ message: 'Η πληρωμή με κάρτα δεν έχει ρυθμιστεί ακόμη.' });
  const paymentId = Number(req.params.paymentId);
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.query(
      `SELECT p.id, p.amount, p.currency, p.status, p.method, s.plan_name, u.email, u.status AS user_status
       FROM payments p JOIN subscriptions s ON s.id = p.subscription_id
       JOIN users u ON u.id = p.client_id
       WHERE p.id = ? AND p.client_id = ? LIMIT 1`,
      [paymentId, req.user.id]
    );
    const payment = rows[0];
    if (!payment || payment.status !== 'pending' || payment.method !== 'stripe') return res.status(400).json({ message: 'Η πληρωμή δεν είναι διαθέσιμη για Stripe Checkout.' });
    const returnUrl = payment.user_status === 'pending_payment' ? `${paymentFrontendUrl()}/client/pending` : `${paymentFrontendUrl()}/client-billing`;
    const params = new URLSearchParams({
      mode: 'payment',
      success_url: `${returnUrl}?stripe_payment_id=${payment.id}&stripe_session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnUrl}?payment=cancelled&payment_id=${payment.id}`,
      client_reference_id: `${payment.id}:${req.user.id}`,
      customer_email: payment.email || '',
      'line_items[0][price_data][currency]': String(payment.currency || 'EUR').toLowerCase(),
      'line_items[0][price_data][product_data][name]': payment.plan_name,
      'line_items[0][price_data][unit_amount]': String(Math.round(Number(payment.amount) * 100)),
      'line_items[0][quantity]': '1',
      'metadata[payment_id]': String(payment.id),
      'metadata[client_id]': String(req.user.id),
    });
    const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const stripeSession = await stripeResponse.json();
    if (!stripeResponse.ok || !stripeSession.url) {
      console.error('Stripe Checkout creation failed:', stripeSession);
      return res.status(502).json({ message: 'Δεν ήταν δυνατή η έναρξη της πληρωμής με κάρτα.' });
    }
    await connection.query('UPDATE payments SET reference_number = ? WHERE id = ?', [stripeSession.id, payment.id]);
    return res.json({ checkoutUrl: stripeSession.url });
  } catch (error) {
    console.error('Stripe Checkout error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally { connection.release(); }
});

router.post('/me/billing/:paymentId/stripe-confirm', authorizeRole(['client']), async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ message: 'Η πληρωμή με κάρτα δεν έχει ρυθμιστεί ακόμη.' });
  const paymentId = Number(req.params.paymentId);
  const sessionId = String(req.body?.sessionId || '');
  if (!paymentId || !sessionId.startsWith('cs_')) return res.status(400).json({ message: 'Μη έγκυρη συνεδρία πληρωμής.' });
  try {
    const stripeResponse = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` } });
    const session = await stripeResponse.json();
    if (!stripeResponse.ok || session.payment_status !== 'paid' || session.client_reference_id !== `${paymentId}:${req.user.id}`) return res.status(400).json({ message: 'Η πληρωμή δεν έχει επιβεβαιωθεί.' });
    await finalizeOnlinePayment(paymentId, session.id);
    return res.json({ success: true });
  } catch (error) {
    console.error('Stripe confirmation error:', error);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post('/me/billing/:paymentId/cancel-online', authorizeRole(['client']), async (req, res) => {
  const paymentId = Number(req.params.paymentId);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [payments] = await connection.query(
      `SELECT id, subscription_id FROM payments
       WHERE id = ? AND client_id = ? AND status = 'pending' AND method IN ('stripe', 'paypal') FOR UPDATE`,
      [paymentId, req.user.id]
    );
    if (!payments.length) {
      await connection.rollback();
      return res.status(400).json({ message: 'Δεν υπάρχει εκκρεμής online πληρωμή προς ακύρωση.' });
    }
    await connection.query("UPDATE payments SET status = 'failed', notes = CONCAT(COALESCE(notes, ''), '\nΑκυρώθηκε από τον πελάτη.') WHERE id = ?", [paymentId]);
    await connection.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'", [payments[0].subscription_id]);
    const [activeSubscriptions] = await connection.query(
      `SELECT id FROM subscriptions WHERE client_id = ? AND status IN ('active', 'expiring_soon')
       AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} LIMIT 1`,
      [req.user.id]
    );
    if (!activeSubscriptions.length) await connection.query("UPDATE users SET status = 'inactive' WHERE id = ? AND role = 'client'", [req.user.id]);
    await connection.commit();
    return res.json({ success: true });
  } catch (error) {
    await connection.rollback();
    console.error('Online payment cancellation error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally { connection.release(); }
});

// A client can withdraw an unpaid offline request. Accounting rows are retained;
// the failed status plus the cancellation note makes the action auditable.
router.post('/me/billing/:paymentId/cancel', authorizeRole(['client']), async (req, res) => {
  const paymentId = Number(req.params.paymentId);
  const connection = await pool.getConnection();
  try {
    await ensureNotificationsSchema(connection);
    await connection.beginTransaction();
    const [payments] = await connection.query(
      `SELECT p.id, p.subscription_id, p.amount, p.currency, p.method, s.plan_name
       FROM payments p
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
       WHERE p.id = ? AND p.client_id = ? AND p.status = 'pending'
         AND p.method IN ('cash', 'bank_transfer', 'bank')
       FOR UPDATE`,
      [paymentId, req.user.id]
    );
    const payment = payments[0];
    if (!payment) {
      await connection.rollback();
      return res.status(400).json({ message: 'Δεν υπάρχει εκκρεμές αίτημα που μπορεί να ακυρωθεί.' });
    }

    await connection.query(
      "UPDATE payments SET status = 'failed', notes = CONCAT(COALESCE(notes, ''), '\\nΑκυρώθηκε από τον πελάτη.') WHERE id = ?",
      [payment.id]
    );
    if (payment.subscription_id) {
      await connection.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'", [payment.subscription_id]);
    }
    await refreshClientPaymentStatus(connection, req.user.id);
    const [[client]] = await connection.query('SELECT full_name, email FROM users WHERE id = ? LIMIT 1', [req.user.id]);
    await notifyCoaches(connection, {
      clientId: req.user.id,
      paymentId: payment.id,
      type: 'payment_request_cancelled',
      title: 'Ακυρώθηκε αίτημα πληρωμής',
      body: `${client?.full_name || client?.email || 'Πελάτης'} ακύρωσε αίτημα ${payment.method === 'cash' ? 'μετρητών' : 'εμβάσματος'} ${Number(payment.amount || 0).toFixed(2)} ${payment.currency || 'EUR'}${payment.plan_name ? ` · ${payment.plan_name}` : ''}.`,
      linkUrl: `/clients/${req.user.id}`,
    });
    await connection.commit();
    return res.json({ success: true });
  } catch (error) {
    await connection.rollback();
    console.error('Offline payment cancellation error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

async function getPayPalAccessToken() {
  const mode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
  const baseUrl = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const response = await fetch(`${baseUrl}/v1/oauth2/token`, { method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' });
  const payload = await response.json();
  if (!response.ok || !payload.access_token) throw new Error('PayPal authentication failed');
  return { baseUrl, accessToken: payload.access_token };
}

router.post('/me/billing/:paymentId/paypal-order', authorizeRole(['client']), async (req, res) => {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) return res.status(503).json({ message: 'Το PayPal δεν έχει ρυθμιστεί ακόμη.' });
  const paymentId = Number(req.params.paymentId);
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.query(
      `SELECT p.id, p.amount, p.currency, p.status, p.method, s.plan_name, u.status AS user_status
       FROM payments p JOIN subscriptions s ON s.id = p.subscription_id
       JOIN users u ON u.id = p.client_id
       WHERE p.id = ? AND p.client_id = ? LIMIT 1`, [paymentId, req.user.id]
    );
    const payment = rows[0];
    if (!payment || payment.status !== 'pending' || payment.method !== 'paypal') return res.status(400).json({ message: 'Η πληρωμή δεν είναι διαθέσιμη για PayPal.' });
    const { baseUrl, accessToken } = await getPayPalAccessToken();
    const returnUrl = payment.user_status === 'pending_payment' ? `${paymentFrontendUrl()}/client/pending` : `${paymentFrontendUrl()}/client-billing`;
    const response = await fetch(`${baseUrl}/v2/checkout/orders`, {
      method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'PayPal-Request-Id': `payment-${payment.id}` },
      body: JSON.stringify({ intent: 'CAPTURE', purchase_units: [{ reference_id: String(payment.id), description: payment.plan_name, amount: { currency_code: String(payment.currency || 'EUR').toUpperCase(), value: Number(payment.amount).toFixed(2) } }], application_context: { return_url: `${returnUrl}?paypal_payment_id=${payment.id}`, cancel_url: `${returnUrl}?payment=cancelled&payment_id=${payment.id}`, user_action: 'PAY_NOW' } }),
    });
    const order = await response.json();
    const approvalUrl = order.links?.find((link) => link.rel === 'approve')?.href;
    if (!response.ok || !order.id || !approvalUrl) return res.status(502).json({ message: 'Δεν ήταν δυνατή η έναρξη της πληρωμής PayPal.' });
    await connection.query('UPDATE payments SET reference_number = ? WHERE id = ?', [order.id, payment.id]);
    return res.json({ checkoutUrl: approvalUrl });
  } catch (error) {
    console.error('PayPal order error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally { connection.release(); }
});

router.post('/me/billing/:paymentId/paypal-capture', authorizeRole(['client']), async (req, res) => {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) return res.status(503).json({ message: 'Το PayPal δεν έχει ρυθμιστεί ακόμη.' });
  const paymentId = Number(req.params.paymentId);
  const orderId = String(req.body?.orderId || '');
  if (!paymentId || !orderId) return res.status(400).json({ message: 'Μη έγκυρη παραγγελία PayPal.' });
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.query("SELECT id FROM payments WHERE id = ? AND client_id = ? AND status = 'pending' AND method = 'paypal' AND reference_number = ? LIMIT 1", [paymentId, req.user.id, orderId]);
    if (!rows.length) return res.status(400).json({ message: 'Η παραγγελία PayPal δεν βρέθηκε.' });
    const { baseUrl, accessToken } = await getPayPalAccessToken();
    const response = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } });
    const order = await response.json();
    if (!response.ok || order.status !== 'COMPLETED') return res.status(400).json({ message: 'Η πληρωμή PayPal δεν ολοκληρώθηκε.' });
    await finalizeOnlinePayment(paymentId, orderId);
    return res.json({ success: true });
  } catch (error) {
    console.error('PayPal capture error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally { connection.release(); }
});

// GET /clients — coaches see their own clients, admins see all
// POST /clients/me/billing-proof — upload bank transfer proof for latest pending payment
router.post('/me/billing-proof', authorizeRole(['client']), (req, res, next) => {
  paymentProofUpload.single('proof')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    next();
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: 'Payment proof required' });
  }

  // Images are decoded by Sharp before being trusted, then rewritten as WebP.
  // This strips EXIF/GPS metadata and rejects a file that merely claims to be
  // an image through its extension or MIME type. PDF proofs remain unchanged.
  if (req.file.mimetype !== 'application/pdf') {
    try {
      await optimizeUploadedImage(req.file, { maxWidth: 1600, quality: 82 });
    } catch {
      try { fs.unlinkSync(req.file.path); } catch { /* best-effort cleanup */ }
      return res.status(400).json({ message: 'Invalid payment proof image' });
    }
  }

  const proofUrl = req.file.path.replace(/\\/g, '/');
  const connection = await pool.getConnection();

  try {
    await ensurePaymentProofColumns(connection);

    const [payments] = await connection.query(
      `SELECT id, reference_number, amount, currency
       FROM payments
       WHERE client_id = ? AND method = 'bank_transfer' AND status = 'pending'
       ORDER BY created_at DESC
       LIMIT 1`,
      [req.user.id]
    );

    if (!payments.length) {
      connection.release();
      return res.status(404).json({ message: 'No pending bank transfer payment found' });
    }

    const clientNote = String(req.body?.note || '').trim().slice(0, 500);
    await connection.query(
      `UPDATE payments
       SET proof_url = ?, proof_uploaded_at = NOW(), notes = CONCAT(COALESCE(notes, ''), ?, '\nΑνέβηκε αποδεικτικό πληρωμής.')
       WHERE id = ?`,
      [proofUrl, clientNote ? `\nΣημείωση πελάτη: ${clientNote}` : '', payments[0].id]
    );

    const [[clientUser]] = await connection.query(
      'SELECT full_name, email FROM users WHERE id = ? LIMIT 1',
      [req.user.id]
    );
    const clientName = clientUser?.full_name || clientUser?.email || 'Πελάτης';
    const paymentProofFolderId = await ensurePaymentProofMediaFolder(connection, req.user.id, clientName);
    const proofTitle = `${clientName} - Αποδεικτικό πληρωμής - ${path.basename(proofUrl)}`.slice(0, 255);
    await connection.query(
      `INSERT INTO media_assets (title, asset_type, url, source, folder_id)
       SELECT ?, 'photo', ?, 'payment_proof', ?
       WHERE NOT EXISTS (
         SELECT 1 FROM media_assets WHERE source = 'payment_proof' AND url = ?
       )`,
      [proofTitle, proofUrl, paymentProofFolderId, proofUrl]
    );

    await notifyCoaches(connection, {
      clientId: req.user.id,
      paymentId: payments[0].id,
      type: 'payment_proof_uploaded',
      title: 'Νέα πληρωμή με τραπεζικό έμβασμα',
      body: `${clientName} ανέβασε αποδεικτικό πληρωμής ${Number(payments[0].amount || 0).toFixed(2)} ${payments[0].currency || 'EUR'}. Χρειάζεται manual έγκριση.`,
      linkUrl: `/clients/${req.user.id}`,
    });

    await notifyUser(connection, req.user.id, {
      clientId: req.user.id,
      paymentId: payments[0].id,
      type: 'payment_proof_uploaded',
      title: 'Το αποδεικτικό πληρωμής στάλθηκε',
      body: 'Ο coach θα ελέγξει την πληρωμή σου και θα ενεργοποιήσει τη συνδρομή σου.',
      linkUrl: '/client-billing',
    });

    await logActivity(connection, {
      clientId: req.user.id,
      category: 'payment',
      type: 'payment.proof_uploaded',
      actor: 'client',
      actorUserId: req.user.id,
      title: 'Payment proof uploaded',
      detail: clientNote || null,
      status: 'pending',
      ref: { kind: 'payment', id: payments[0].id },
    });

    connection.release();
    res.status(201).json({
      message: 'Payment proof uploaded',
      paymentId: payments[0].id,
      referenceNumber: payments[0].reference_number,
      proofUrl
    });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureOnboardingSchema(connection);
    await ensureClientSoftDeleteColumns(connection);
    const search = String(req.query.search || '').trim();
    const searchLimit = search ? ' LIMIT 12' : '';
    const currentDate = isPostgres ? 'CURRENT_DATE' : 'CURDATE()';
    const nextUpdateFallback = isPostgres
      ? "(CURRENT_DATE + (((ofm.update_day - EXTRACT(DOW FROM CURRENT_DATE)::int + 7) % 7) * INTERVAL '1 day'))"
      : 'DATE_ADD(CURDATE(), INTERVAL ((ofm.update_day - DAYOFWEEK(CURDATE()) + 1 + 7) % 7) DAY)';
    const expiringSoonEnd = isPostgres ? "CURRENT_DATE + INTERVAL '7 days'" : 'DATE_ADD(CURDATE(), INTERVAL 7 DAY)';

    let rows;
    if (req.user.role === 'admin' || req.user.role === 'moderator' || req.user.role === 'coach') {
      const filters = ["u.role = 'client'", 'c.deleted_at IS NULL'];
      const values = [];

      if (search) {
        filters.push('(u.full_name LIKE ? OR u.email LIKE ? OR c.phone LIKE ?)');
        values.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }

      [rows] = await connection.query(
        `SELECT u.id, u.email, u.full_name, u.profile_photo, u.is_active, u.status AS user_status,
                u.created_at, u.last_seen_at,
                CASE WHEN u.last_seen_at >= ${isPostgres ? "CURRENT_TIMESTAMP - INTERVAL '15 minutes'" : 'DATE_SUB(NOW(), INTERVAL 15 MINUTE)'} THEN 1 ELSE 0 END AS is_online,
                c.phone, c.gender, c.date_of_birth, c.height_cm, c.weight_kg, c.fitness_goal, c.coach_notes,
                cc.status AS coaching_status, cc.coach_id,
                COALESCE(us.day_of_week, ofm.update_day) AS update_day,
                COALESCE(us.next_due_date, CASE WHEN ofm.update_day IS NOT NULL THEN ${nextUpdateFallback} ELSE NULL END) AS next_update_date,
                ofm.submitted_at AS onboarding_submitted_at,
                wu.weight_kg AS latest_update_weight,
                wu.submitted_at AS latest_update_at,
                lp.status AS payment_status,
                lp.method AS payment_method,
                s.status AS subscription_status,
                s.end_date AS subscription_end_date,
                CASE
                  WHEN s.end_date IS NOT NULL AND s.end_date >= ${currentDate} AND s.end_date <= ${expiringSoonEnd} THEN 1
                  ELSE 0
                END AS is_expiring_soon,
                CASE
                  WHEN u.is_active = 0 THEN 'inactive'
                  WHEN u.status = 'pending_payment' THEN 'pending'
                  WHEN s.status IN ('active', 'expiring_soon') THEN 'active'
                  WHEN lp.status = 'pending' THEN 'pending'
                  ELSE 'inactive'
                END AS client_status_key
         FROM users u
         LEFT JOIN clients c ON c.user_id = u.id
         LEFT JOIN coach_clients cc ON cc.client_id = u.id
         LEFT JOIN onboarding_forms ofm ON ofm.client_id = u.id
         LEFT JOIN update_schedule us ON us.client_id = u.id
         LEFT JOIN subscriptions s ON s.client_id = u.id AND s.id = (
           SELECT s2.id
           FROM subscriptions s2
           WHERE s2.client_id = u.id
             AND s2.status IN ('active', 'expiring_soon')
             AND s2.start_date <= ${currentDate}
             AND s2.end_date >= ${currentDate}
           ORDER BY s2.end_date DESC
           LIMIT 1
         )
         LEFT JOIN payments lp ON lp.client_id = u.id AND lp.id = (
           SELECT p2.id FROM payments p2 WHERE p2.client_id = u.id ORDER BY p2.created_at DESC LIMIT 1
         )
         LEFT JOIN (
           SELECT w1.client_id, NULL AS weight_kg, w1.submitted_at
           FROM weekly_updates w1
           INNER JOIN (
             SELECT client_id, MAX(submitted_at) AS submitted_at
             FROM weekly_updates
             GROUP BY client_id
           ) w2 ON w2.client_id = w1.client_id AND w2.submitted_at = w1.submitted_at
         ) wu ON wu.client_id = u.id
         WHERE ${filters.join(' AND ')}
         ORDER BY u.full_name
         ${searchLimit}`,
        values
      );
    } else {
      const filters = ["u.role = 'client'", "u.is_active = 1", 'c.deleted_at IS NULL'];
      const values = [req.user.id];

      if (search) {
        filters.push('(u.full_name LIKE ? OR u.email LIKE ? OR c.phone LIKE ?)');
        values.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }

      [rows] = await connection.query(
        `SELECT u.id, u.email, u.full_name, u.profile_photo, u.is_active, u.status AS user_status,
                u.created_at, u.last_seen_at,
                CASE WHEN u.last_seen_at >= ${isPostgres ? "CURRENT_TIMESTAMP - INTERVAL '15 minutes'" : 'DATE_SUB(NOW(), INTERVAL 15 MINUTE)'} THEN 1 ELSE 0 END AS is_online,
                c.phone, c.gender, c.date_of_birth, c.height_cm, c.weight_kg, c.fitness_goal,
                cc.status AS coaching_status,
                COALESCE(us.day_of_week, ofm.update_day) AS update_day,
                COALESCE(us.next_due_date, CASE WHEN ofm.update_day IS NOT NULL THEN ${nextUpdateFallback} ELSE NULL END) AS next_update_date,
                ofm.submitted_at AS onboarding_submitted_at,
                wu.weight_kg AS latest_update_weight,
                wu.submitted_at AS latest_update_at,
                lp.status AS payment_status,
                lp.method AS payment_method,
                s.status AS subscription_status,
                s.end_date AS subscription_end_date,
                CASE
                  WHEN s.end_date IS NOT NULL AND s.end_date >= ${currentDate} AND s.end_date <= ${expiringSoonEnd} THEN 1
                  ELSE 0
                END AS is_expiring_soon,
                CASE
                  WHEN u.status = 'pending_payment' THEN 'pending'
                  WHEN s.status IN ('active', 'expiring_soon') THEN 'active'
                  WHEN lp.status = 'pending' THEN 'pending'
                  ELSE 'inactive'
                END AS client_status_key
         FROM users u
         INNER JOIN coach_clients cc ON cc.client_id = u.id AND cc.coach_id = ?
         LEFT JOIN clients c ON c.user_id = u.id
         LEFT JOIN onboarding_forms ofm ON ofm.client_id = u.id
         LEFT JOIN update_schedule us ON us.client_id = u.id
         LEFT JOIN subscriptions s ON s.client_id = u.id AND s.id = (
           SELECT s2.id
           FROM subscriptions s2
           WHERE s2.client_id = u.id
             AND s2.status IN ('active', 'expiring_soon')
             AND s2.start_date <= ${currentDate}
             AND s2.end_date >= ${currentDate}
           ORDER BY s2.end_date DESC
           LIMIT 1
         )
         LEFT JOIN payments lp ON lp.client_id = u.id AND lp.id = (
           SELECT p2.id FROM payments p2 WHERE p2.client_id = u.id ORDER BY p2.created_at DESC LIMIT 1
         )
         LEFT JOIN (
           SELECT w1.client_id, NULL AS weight_kg, w1.submitted_at
           FROM weekly_updates w1
           INNER JOIN (
             SELECT client_id, MAX(submitted_at) AS submitted_at
             FROM weekly_updates
             GROUP BY client_id
           ) w2 ON w2.client_id = w1.client_id AND w2.submitted_at = w1.submitted_at
         ) wu ON wu.client_id = u.id
         WHERE ${filters.join(' AND ')}
         ORDER BY u.full_name
         ${searchLimit}`,
        values
      );
    }

    connection.release();
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/trash', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureClientSoftDeleteColumns(connection);
    const [rows] = await connection.query(
      `SELECT u.id, u.email, u.full_name, u.profile_photo,
              c.deleted_at, c.deleted_by,
              COALESCE(deleted_by_user.full_name, deleted_by_user.email) AS deleted_by_name
       FROM clients c
       INNER JOIN users u ON u.id = c.user_id AND u.role = 'client'
       LEFT JOIN users deleted_by_user ON deleted_by_user.id = c.deleted_by
       WHERE c.deleted_at IS NOT NULL
       ORDER BY c.deleted_at DESC, u.full_name ASC`
    );

    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// GET /clients/admin/notifications — notifications for coach/admin
router.get('/admin/notifications', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureNotificationsSchema(connection);

    const recentOnly = req.query.recent === 'true';
    const [rows] = await connection.query(
      `SELECT n.*, u.full_name AS client_name, u.email AS client_email
       FROM notifications n
       LEFT JOIN users u ON u.id = n.client_id
       WHERE n.user_id = ?
         ${recentOnly ? `AND (n.created_at >= ${isPostgres ? "NOW() - INTERVAL '30 days'" : 'DATE_SUB(NOW(), INTERVAL 30 DAY)'} OR n.read_at IS NULL)` : ''}
       ORDER BY n.created_at DESC
       LIMIT ${recentOnly ? 10 : 100}`,
      [req.user.id]
    );

    connection.release();
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /clients/:id — full profile
router.get('/notifications/unread-count', authorizeRole(['coach', 'admin', 'moderator', 'client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureNotificationsSchema(connection);
    const [[row]] = await connection.query(
      'SELECT COUNT(id) AS unread FROM notifications WHERE user_id = ? AND read_at IS NULL',
      [req.user.id]
    );
    connection.release();
    res.json({ unread: Number(row?.unread || 0) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/notifications/read', authorizeRole(['coach', 'admin', 'moderator', 'client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureNotificationsSchema(connection);
    await connection.query(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE user_id = ? AND read_at IS NULL',
      [req.user.id]
    );
    connection.release();
    res.json({ unread: 0 });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Mark one notification as read. The ownership condition is intentional: a
// notification can only be read by the user it was delivered to.
router.post('/notifications/:notificationId/read', authorizeRole(['coach', 'admin', 'moderator', 'client']), async (req, res) => {
  const notificationId = Number(req.params.notificationId);
  if (!Number.isInteger(notificationId) || notificationId <= 0) {
    return res.status(400).json({ message: 'Invalid notification id' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureNotificationsSchema(connection);
    const [result] = await connection.query(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = ? AND user_id = ?',
      [notificationId, req.user.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Notification not found' });

    const [[count]] = await connection.query(
      'SELECT COUNT(id) AS unread FROM notifications WHERE user_id = ? AND read_at IS NULL',
      [req.user.id]
    );
    res.json({ id: notificationId, unread: Number(count?.unread || 0) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/me/notification-preferences', authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureNotificationsSchema(connection);
    const [rows] = await connection.query(
      'SELECT category, push_enabled, email_enabled FROM notification_preferences WHERE user_id = ?',
      [req.user.id],
    );
    const stored = new Map(rows.map((row) => [row.category, row]));
    const preferences = defaultNotificationPreferences().map((fallback) => {
      const row = stored.get(fallback.category);
      return {
        category: fallback.category,
        pushEnabled: row ? Boolean(row.push_enabled) : fallback.pushEnabled,
        emailEnabled:
          fallback.category === 'payments' &&
          (row ? Boolean(row.email_enabled) : fallback.emailEnabled),
      };
    });
    res.json({ preferences });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/me/notification-preferences', authorizeRole(['client']), async (req, res) => {
  const preferences = Array.isArray(req.body?.preferences) ? req.body.preferences : [];
  const sanitized = preferences
    .filter((item) => item && notificationPreferenceCategories.has(String(item.category)))
    .map((item) => ({
      category: String(item.category),
      pushEnabled: Boolean(item.pushEnabled),
      emailEnabled: String(item.category) === 'payments' && Boolean(item.emailEnabled),
    }));

  if (!sanitized.length) return res.status(400).json({ message: 'Δεν υπάρχουν έγκυρες προτιμήσεις ειδοποιήσεων.' });

  const connection = await pool.getConnection();
  try {
    await ensureNotificationsSchema(connection);
    for (const preference of sanitized) {
      await connection.query(
        isPostgres
          ? `INSERT INTO notification_preferences (user_id, category, push_enabled, email_enabled)
             VALUES (?, ?, ?, ?) ON CONFLICT (user_id, category) DO UPDATE SET push_enabled = EXCLUDED.push_enabled, email_enabled = EXCLUDED.email_enabled`
          : `INSERT INTO notification_preferences (user_id, category, push_enabled, email_enabled)
             VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE push_enabled = VALUES(push_enabled), email_enabled = VALUES(email_enabled)`,
        [req.user.id, preference.category, preference.pushEnabled ? 1 : 0, preference.emailEnabled ? 1 : 0],
      );
    }
    res.json({ preferences: sanitized });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/me/notifications', authorizeRole(['client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureNotificationsSchema(connection);
    await ensurePaymentProofColumns(connection);

    const recentOnly = req.query.recent === 'true';
    const [notificationRows] = await connection.query(
      `SELECT * FROM notifications
       WHERE user_id = ? ${recentOnly ? `AND (created_at >= ${isPostgres ? "NOW() - INTERVAL '30 days'" : 'DATE_SUB(NOW(), INTERVAL 30 DAY)'} OR read_at IS NULL)` : ''}
       ORDER BY created_at DESC LIMIT ${recentOnly ? 10 : 100}`,
      [req.user.id]
    );
    const [paymentRows] = await connection.query(
      'SELECT id, subscription_id, amount, currency, method, status, reference_number, proof_url, proof_uploaded_at, paid_at, created_at FROM payments WHERE client_id = ? ORDER BY created_at DESC LIMIT 20',
      [req.user.id]
    );
    const [subscriptionRows] = await connection.query(
      'SELECT * FROM subscriptions WHERE client_id = ? ORDER BY created_at DESC LIMIT 1',
      [req.user.id]
    );

    const paymentApproved = paymentRows.some((payment) => payment.status === 'completed') || req.user.status === 'active';

    connection.release();
    res.json({
      notifications: notificationRows,
      payments: paymentRows,
      subscription: subscriptionRows[0] || null,
      paymentApproved,
      unreadNotifications: notificationRows.filter((item) => !item.read_at).length,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

async function ensurePushSubscriptionsSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      endpoint VARCHAR(500) NOT NULL,
      p256dh VARCHAR(255) NOT NULL,
      auth VARCHAR(255) NOT NULL,
      user_agent VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE KEY unique_endpoint (endpoint),
      INDEX idx_user_id (user_id)
    )
  `);
}

// Public VAPID key so the frontend can call PushManager.subscribe(). 404 when push isn't configured.
router.get('/push/vapid-public-key', async (req, res) => {
  const publicKey = getVapidPublicKey();
  if (!publicKey) {
    return res.status(404).json({ message: 'Push notifications are not configured' });
  }
  res.json({ publicKey });
});

router.post('/push/subscribe', [
  body('endpoint').isString().notEmpty(),
  body('keys.p256dh').isString().notEmpty(),
  body('keys.auth').isString().notEmpty()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();
  try {
    await ensurePushSubscriptionsSchema(connection);
    const { endpoint, keys, userAgent } = req.body;
    await connection.query(
      isPostgres
        ? `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent`
        : `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
           VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth), user_agent = VALUES(user_agent)`,
      [req.user.id, endpoint, keys.p256dh, keys.auth, userAgent || null]
    );
    res.status(201).json({ message: 'Subscribed to push notifications' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/push/unsubscribe', [
  body('endpoint').isString().notEmpty()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();
  try {
    await ensurePushSubscriptionsSchema(connection);
    await connection.query(
      'DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?',
      [req.body.endpoint, req.user.id]
    );
    res.json({ message: 'Unsubscribed from push notifications' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/push/subscriptions', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensurePushSubscriptionsSchema(connection);
    const [rows] = await connection.query(
      'SELECT id, endpoint, user_agent, created_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.delete('/push/subscriptions/:id', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensurePushSubscriptionsSchema(connection);
    const [result] = await connection.query(
      'DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?',
      [req.params.id, req.user.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Subscription not found' });
    }
    res.json({ message: 'Subscription removed' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

async function canAccessClientActivity(connection, user, clientId) {
  const [clients] = await connection.query(
    "SELECT id FROM users WHERE id = ? AND role = 'client' LIMIT 1",
    [clientId]
  );
  if (!clients.length) return { allowed: false, status: 404, message: 'Client not found' };

  if (user.role === 'coach') {
    const [access] = await connection.query(
      'SELECT id FROM coach_clients WHERE coach_id = ? AND client_id = ? LIMIT 1',
      [user.id, clientId]
    );
    if (!access.length) return { allowed: false, status: 403, message: 'Access denied' };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Profile tab — aggregated read model + settings/profile mutations.
// Everything here reads from the models above (registration questionnaire,
// onboarding_forms, clients/users, update_schedule, activity_events); none of
// it introduces a second copy of client data.
// ---------------------------------------------------------------------------

const UPDATE_DAY_LABELS = { 1: 'Δευτέρα', 2: 'Τρίτη', 3: 'Τετάρτη', 4: 'Πέμπτη', 5: 'Παρασκευή', 6: 'Σάββατο' };
function updateDayLabel(day) {
  return UPDATE_DAY_LABELS[Number(day)] || 'Δεν ορίστηκε';
}

const PROFILE_FIELD_LABELS = {
  fullName: 'Ονοματεπώνυμο',
  email: 'Email',
  phone: 'Τηλέφωνο',
  dateOfBirth: 'Ημερομηνία γέννησης',
  gender: 'Φύλο',
  city: 'Πόλη',
  discordId: 'Discord',
  fitnessGoal: 'Κύριος στόχος',
};

const NEGATIVE_HEALTH_ANSWERS = new Set(['οχι', 'όχι', 'oxi', 'καμια', 'καμία', 'κανενα', 'κανένα', 'κανεις', 'κανείς', 'τιποτα', 'τίποτα', 'no', 'none', 'n/a', '-']);

function isFlaggedHealthAnswer(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  return !NEGATIVE_HEALTH_ANSWERS.has(text.toLocaleLowerCase('el-GR'));
}

function calculateBmi(heightCm, weightKg) {
  const height = Number(heightCm);
  const weight = Number(weightKg);
  if (!Number.isFinite(height) || height <= 0 || !Number.isFinite(weight) || weight <= 0) return null;
  const meters = height / 100;
  return Math.round((weight / (meters * meters)) * 10) / 10;
}

// The coach questionnaire (questionnaire_questions/answers) has no grouping
// column by default. We classify the current fixed question set once so the
// Profile tab can group answers into Προπόνηση / Διατροφή / Υγεία & lifestyle
// without guessing at render time, and tag the three health-related ones with
// the existing standard_key mechanism (already used for update_day) so the
// health banner can look them up reliably.
async function ensureProfileQuestionnaireCategories(connection) {
  if (isPostgres) return;
  try {
    await connection.query("ALTER TABLE questionnaire_questions ADD COLUMN category ENUM('training', 'nutrition', 'health') NULL");
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }

  const classification = [
    ['Υπάρχει κάποιο πρόβλημα υγείας, τραυματισμός ή πόνος;', 'health', 'health_injury'],
    ['Παίρνεις κάποια φαρμακευτική αγωγή;', 'health', 'health_medication'],
    ['Έχεις κάνει ή κάνεις χρήση αναβολικών ή άλλων ουσιών ενίσχυσης απόδοσης;', 'health', null],
    ['Έχεις αλλεργίες, δυσανεξίες ή τροφές που αποφεύγεις;', 'nutrition', 'health_allergy'],
    ['Πώς είναι περίπου η διατροφή σου τώρα;', 'nutrition', null],
    ['Πώς προπονείσαι τώρα και πόσο καιρό;', 'training', null],
    ['Πώς είναι ο ύπνος σου;', 'health', null],
    ['Πώς είναι η εργασία και η καθημερινότητά σου;', 'health', null],
    ['Πώς μας βρήκες και τι σε έκανε να επιλέξεις εμένα για τη συνεργασία;', null, 'how_found_us'],
    ['Υπάρχει κάτι άλλο που πρέπει να γνωρίζω;', 'health', null],
  ];
  for (const [question, category, standardKey] of classification) {
    if (category) {
      await connection.query('UPDATE questionnaire_questions SET category = ? WHERE question = ? AND category IS NULL', [category, question]);
    }
    if (standardKey) {
      await connection.query('UPDATE questionnaire_questions SET standard_key = ? WHERE question = ? AND standard_key IS NULL', [standardKey, question]);
    }
  }
}

// Shared by the Profile tab banner and (separately, not wired up yet) the
// training/nutrition plan builders, so both read the exact same flags.
export async function getClientHealthFlags(connection, clientId) {
  await ensureQuestionnaireSchema(connection);
  await ensureProfileQuestionnaireCategories(connection);

  const [questionRows] = await connection.query(
    `SELECT qq.standard_key, qa.answer
     FROM questionnaire_questions qq
     LEFT JOIN questionnaire_answers qa ON qa.question_id = qq.id AND qa.client_id = ?
     WHERE qq.is_active = 1 AND qq.standard_key IN ('health_injury', 'health_medication', 'health_allergy')`,
    [clientId]
  );
  const byKey = Object.fromEntries(questionRows.map((row) => [row.standard_key, row.answer]));

  let onboarding = null;
  try {
    const [rows] = await connection.query('SELECT injuries, health_problem FROM onboarding_forms WHERE client_id = ? LIMIT 1', [clientId]);
    onboarding = rows[0] || null;
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }

  const flags = [];
  const injuryAnswer = byKey.health_injury || onboarding?.injuries || onboarding?.health_problem;
  if (isFlaggedHealthAnswer(injuryAnswer)) flags.push({ type: 'injury', label: 'Τραυματισμός', detail: String(injuryAnswer).trim() });
  if (isFlaggedHealthAnswer(byKey.health_allergy)) flags.push({ type: 'allergy', label: 'Αλλεργία', detail: String(byKey.health_allergy).trim() });
  if (isFlaggedHealthAnswer(byKey.health_medication)) flags.push({ type: 'medication', label: 'Φάρμακα', detail: String(byKey.health_medication).trim() });
  return flags;
}

// Extracted from the (pre-existing) GET /:id/files handler so the Profile
// tab's "Αρχεία & φωτογραφίες" card and the messages attachment picker read
// from the exact same aggregation instead of two copies of this query.
async function getClientFiles(connection, clientId) {
  const files = [];
  const addRows = (rows, type, section, source) => rows.forEach((row) => {
    if (!row.url) return;
    const resolvedType = row.file_type === 'video' ? 'video' : row.file_type === 'pdf' ? 'other' : type;
    files.push({
      id: `${section}-${row.id}`,
      type: resolvedType,
      section: resolvedType === 'other' && section !== 'payment-proof' ? 'document' : section === 'intake' ? 'registration' : section === 'payment-proof' ? 'document' : 'update',
      source: section === 'payment-proof' ? 'payment' : 'coach',
      url: row.url.startsWith('/') ? row.url : `/${row.url}`,
      name: row.name || row.original_name || null,
      createdAt: row.created_at || row.submitted_at || null,
      updateId: row.update_id || null,
      paymentId: row.payment_id || null,
      weightKg: row.weight_kg ?? null,
      linkUrl: type === 'proof' ? `/clients/${clientId}?tab=payments` : `/clients/${clientId}?tab=progress`,
    });
  });

  try {
    const [rows] = await connection.query(
      `SELECT wuf.id, wuf.file_url AS url, wuf.file_type, wuf.original_name, wuf.created_at, wuf.update_id,
              wu.submitted_at
       FROM weekly_update_files wuf
       LEFT JOIN weekly_updates wu ON wu.id = wuf.update_id
       WHERE wu.client_id = ?
       ORDER BY wuf.created_at DESC`,
      [clientId]
    );
    addRows(rows, 'photo', 'update-file');
  } catch (error) { if (error.code !== 'ER_NO_SUCH_TABLE') throw error; }

  try {
    const [rows] = await connection.query(
      `SELECT pp.id, pp.photo_url AS url, pp.created_at, pp.progress_update_id AS update_id,
              pu.submitted_at, pu.weight_kg
       FROM progress_photos pp
       LEFT JOIN progress_updates pu ON pu.id = pp.progress_update_id
       WHERE pp.client_id = ?
       ORDER BY pp.created_at DESC`,
      [clientId]
    );
    addRows(rows, 'photo', 'progress-photo');
  } catch (error) { if (error.code !== 'ER_NO_SUCH_TABLE') throw error; }

  try {
    await ensurePaymentProofColumns(connection);
    const [rows] = await connection.query(
      `SELECT id, proof_url AS url, proof_uploaded_at AS created_at, id AS payment_id
       FROM payments WHERE client_id = ? AND proof_url IS NOT NULL AND TRIM(proof_url) <> ''
       ORDER BY proof_uploaded_at DESC`,
      [clientId]
    );
    addRows(rows, 'proof', 'payment-proof');
  } catch (error) { if (error.code !== 'ER_NO_SUCH_TABLE') throw error; }

  try {
    const [rows] = await connection.query(
      `SELECT id, file_url AS url, file_type, original_name, created_at
       FROM client_intake_files WHERE client_id = ? ORDER BY created_at DESC`,
      [clientId]
    );
    // Most intake rows are photos (registration/progress); file_type still
    // forces 'pdf' or 'video' to the right bucket via the ternary above.
    addRows(rows, 'photo', 'intake');
  } catch (error) { if (error.code !== 'ER_NO_SUCH_TABLE') throw error; }

  const seen = new Set();
  return files.filter((file) => !seen.has(file.url) && seen.add(file.url)).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

async function logProfileChange(connection, { clientId, performedBy, title, detail, type = 'profile.updated' }) {
  const [rows] = performedBy ? await connection.query('SELECT role FROM users WHERE id = ? LIMIT 1', [performedBy]) : [[]];
  const actor = rows[0]?.role === 'client' ? 'client' : 'coach';
  await logActivity(connection, { clientId, actor, actorUserId: performedBy || null, category: 'account', type, title, detail });
}

export async function getClientProfile(clientIdInput, options = {}) {
  const clientId = Number(clientIdInput);
  const connection = options.connection || await pool.getConnection();
  try {
    await ensureOnboardingSchema(connection);
    await ensureQuestionnaireSchema(connection);
    await ensureClientDetailColumns(connection);
    await ensureDiscordSchema(connection);
    await ensureProfileQuestionnaireCategories(connection);

    const [[row]] = await connection.query(
      `SELECT u.id, u.email, u.full_name, u.created_at, u.last_seen_at, u.is_active,
              u.privacy_accepted_at, u.terms_accepted_at,
              u.discord_username AS discord_oauth_username,
              c.phone, c.date_of_birth, c.gender, c.city, c.discord_id,
              c.fitness_goal, c.target_weight_kg, c.weight_kg, c.height_cm,
              c.eshop_access, c.cycle_protocol_visible_to_client, c.deleted_at,
              cc.coach_id, coach.full_name AS coach_name
       FROM users u
       LEFT JOIN clients c ON c.user_id = u.id
       LEFT JOIN coach_clients cc ON cc.client_id = u.id AND cc.status = 'active'
       LEFT JOIN users coach ON coach.id = cc.coach_id
       WHERE u.id = ? AND u.role = 'client'
       LIMIT 1`,
      [clientId]
    );
    if (!row) return null;

    const registrationBody = await getRegistrationBodyFallback(connection, clientId);
    const [scheduleRows] = await connection.query(
      'SELECT day_of_week, reminder_enabled FROM update_schedule WHERE client_id = ? LIMIT 1',
      [clientId]
    );
    const [weeklyRows] = await connection.query(
      'SELECT weight_kg, submitted_at FROM progress_updates WHERE client_id = ? AND weight_kg IS NOT NULL ORDER BY submitted_at DESC LIMIT 1',
      [clientId]
    );
    const [firstWeightRows] = await connection.query(
      `SELECT weight_kg, submitted_at FROM progress_updates WHERE client_id = ? AND weight_kg IS NOT NULL
       ORDER BY submitted_at ASC LIMIT 1`,
      [clientId]
    );
    const [onboardingRows] = await connection.query('SELECT * FROM onboarding_forms WHERE client_id = ? LIMIT 1', [clientId]);
    const onboarding = onboardingRows[0] || null;

    const [questionRows] = await connection.query(
      `SELECT qq.id AS question_id, qq.question, qq.type, qq.options, qq.category, qq.standard_key, qa.answer
       FROM questionnaire_questions qq
       LEFT JOIN questionnaire_answers qa ON qa.question_id = qq.id AND qa.client_id = ?
       WHERE qq.is_active = 1
       ORDER BY qq.sort_order ASC, qq.id ASC`,
      [clientId]
    );
    const howFoundUsAnswer = questionRows.find((q) => q.standard_key === 'how_found_us')?.answer || null;
    const questionnaire = questionRows
      .filter((q) => q.standard_key !== 'update_day' && q.standard_key !== 'how_found_us')
      .map((q) => ({
        questionId: q.question_id,
        question: q.question,
        answer: q.answer,
        type: q.type,
        category: q.category || 'health',
      }));

    let referral = null;
    try {
      const [referralRows] = await connection.query(
        `SELECT description FROM points_transactions
         WHERE client_id = ? AND type = 'earned' AND (description LIKE '%σύστασ%' OR description LIKE '%σύσταση%' OR description LIKE '%referral%')
         ORDER BY created_at DESC LIMIT 1`,
        [clientId]
      );
      referral = referralRows[0]?.description || null;
    } catch (error) { if (error.code !== 'ER_NO_SUCH_TABLE') throw error; }

    const heightCm = row.height_cm || registrationBody.heightCm || null;
    const currentWeightKg = row.weight_kg ?? weeklyRows[0]?.weight_kg ?? registrationBody.weightKg ?? null;
    const initialWeightKg = firstWeightRows[0]?.weight_kg ?? registrationBody.weightKg ?? row.weight_kg ?? null;
    const targetWeightKg = row.target_weight_kg ?? registrationBody.targetWeightKg ?? null;

    const healthFlags = await getClientHealthFlags(connection, clientId);
    const [auditRows] = await connection.query(
      `SELECT id, title AS action, actor_user_id AS performedBy, detail AS details,
              category, type, actor, created_at AS createdAt
       FROM activity_events
       WHERE client_id = ? AND category = 'account'
       ORDER BY created_at DESC, id DESC
       LIMIT 20`,
      [clientId]
    );

    return {
      basic: {
        fullName: row.full_name,
        email: row.email,
        phone: row.phone,
        dateOfBirth: row.date_of_birth,
        age: calculateAge(row.date_of_birth),
        gender: row.gender,
        city: row.city,
        discordId: row.discord_id,
        discordConnected: Boolean(row.discord_oauth_username),
        howFoundUs: howFoundUsAnswer || onboarding?.selected_package || null,
        referral,
      },
      body: {
        heightCm,
        bmi: calculateBmi(heightCm, currentWeightKg),
        initialWeightKg,
        initialWeightDate: firstWeightRows[0]?.submitted_at || null,
        currentWeightKg,
        currentWeightDate: weeklyRows[0]?.submitted_at || null,
        weightDeltaFromInitial: Number.isFinite(Number(currentWeightKg)) && Number.isFinite(Number(initialWeightKg))
          ? Math.round((Number(currentWeightKg) - Number(initialWeightKg)) * 10) / 10
          : null,
      },
      goal: {
        fitnessGoal: row.fitness_goal || registrationBody.goal || null,
        targetWeightKg,
        remainingToGoalKg: Number.isFinite(Number(currentWeightKg)) && Number.isFinite(Number(targetWeightKg))
          ? Math.round((Number(currentWeightKg) - Number(targetWeightKg)) * 10) / 10
          : null,
        activityLevel: [onboarding?.occupation_schedule, onboarding?.cardio_sessions_per_week ? `${onboarding.cardio_sessions_per_week} cardio/εβδ.` : null]
          .filter(Boolean).join(' · ') || null,
        // Not tracked anywhere in the data model today (no questionnaire question or
        // column holds a goal "time horizon" or free-text motivation) — surfaced as
        // null rather than guessed. Add a question/column first if these are needed.
        timeHorizon: null,
        motivation: null,
      },
      questionnaire,
      healthFlags,
      settings: {
        updateDayOfWeek: scheduleRows[0]?.day_of_week ?? onboarding?.update_day ?? null,
        reminderEnabled: scheduleRows[0]?.reminder_enabled === undefined ? true : Boolean(scheduleRows[0]?.reminder_enabled),
        coachId: row.coach_id || null,
        coachName: row.coach_name || null,
        cycleProtocolVisible: Boolean(row.cycle_protocol_visible_to_client),
        eshopAccess: Boolean(row.eshop_access),
      },
      files: await getClientFiles(connection, clientId),
      account: {
        memberSince: row.created_at,
        lastLoginAt: row.last_seen_at,
        // No device/user-agent is captured anywhere in the app today (only the
        // last_seen_at timestamp) — left null rather than fabricated.
        lastLoginDevice: null,
        privacyAcceptedAt: row.privacy_accepted_at || null,
        termsAcceptedAt: row.terms_accepted_at || null,
        isActive: Boolean(row.is_active),
        deletedAt: row.deleted_at,
      },
      audit: auditRows,
    };
  } finally {
    if (!options.connection) connection.release();
  }
}

router.get('/:id/log', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensureClientActivityLogSchema(connection);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const category = ['update', 'workout', 'payment', 'points', 'plan', 'account'].includes(String(req.query.category))
      ? String(req.query.category)
      : null;
    const [rows] = await connection.query(
      `SELECT id, title AS action, actor_user_id AS performedBy, detail AS details,
              category, type, actor, status, ref_kind AS refKind, ref_id AS refId, meta,
              created_at AS createdAt
       FROM activity_events
       WHERE client_id = ? AND category <> 'message' ${category ? 'AND category = ?' : ''}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      category ? [clientId, category, limit, offset] : [clientId, limit, offset]
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:id/log', authorizeRole(['coach', 'admin', 'moderator']), [
  body('action').trim().isLength({ min: 1, max: 255 }),
  body('details').optional().isString(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await logClientActivity(connection, {
      clientId,
      action: req.body.action,
      performedBy: req.user.id,
      details: req.body.details || null,
    });
    res.status(201).json({ message: 'Activity logged' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id/questionnaire-answers', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureQuestionnaireSchema(connection);
    const [rows] = await connection.query(
      `SELECT qq.id AS question_id, qq.question, qq.type, qq.options, qq.sort_order, qq.placeholder, qa.answer
       FROM questionnaire_questions qq
       LEFT JOIN questionnaire_answers qa ON qa.question_id = qq.id AND qa.client_id = ?
       WHERE qq.is_active = 1
       ORDER BY qq.sort_order ASC, qq.id ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/:id/questionnaire-answers', authorizeRole(['coach', 'admin', 'moderator']), [
  body('answers').isArray(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();

  try {
    await ensureQuestionnaireSchema(connection);
    const clientId = req.params.id;
    const { answers } = req.body;

    await connection.beginTransaction();

    for (const entry of answers || []) {
      if (!entry || entry.question_id === undefined) continue;
      const value = Array.isArray(entry.answer) || (entry.answer && typeof entry.answer === 'object')
        ? JSON.stringify(entry.answer)
        : (entry.answer ?? '');
      await connection.query('DELETE FROM questionnaire_answers WHERE client_id = ? AND question_id = ?', [clientId, entry.question_id]);
      if (String(value).trim() !== '') {
        await connection.query(
          'INSERT INTO questionnaire_answers (client_id, question_id, answer) VALUES (?, ?, ?)',
          [clientId, entry.question_id, String(value)]
        );
      }
    }

    await connection.commit();
    res.json({ message: 'Οι απαντήσεις αποθηκεύτηκαν.' });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// GET /:id/progress?range=4w|3m|all
// A single, read-only progress projection. The coach UI intentionally reads
// every widget from this response so registration, weekly updates and workout
// history cannot drift into separate versions of the client's progress.
router.get('/:id/progress', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const range = ['4w', '3m', 'all'].includes(String(req.query.range)) ? String(req.query.range) : '4w';
    const requestedFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : null;
    const requestedTo = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? String(req.query.to) : null;
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensureOnboardingSchema(connection);
    const { ensureWeeklyUpdateSchema } = await import('./weekly-updates.js');
    const { ensureWorkoutSchema } = await import('./client.js');
    await ensureWeeklyUpdateSchema(connection);
    await ensureWorkoutSchema(connection);
    await registerWeeklyUpdatePhotos(connection, clientId);
    await registerClientIntakePhotos(connection, clientId);

    const json = (value, fallback = {}) => {
      if (value === null || value === undefined || value === '') return fallback;
      if (typeof value === 'object') return value;
      try { return JSON.parse(value); } catch { return fallback; }
    };
    const number = (value) => {
      if (value === null || value === undefined || value === '') return null;
      const parsed = Number(String(value).replace(',', '.'));
      return Number.isFinite(parsed) ? parsed : null;
    };
    const dateOnly = (value) => {
      if (!value) return null;
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
    };
    const addDays = (iso, days) => {
      const parsed = new Date(`${iso}T12:00:00Z`);
      parsed.setUTCDate(parsed.getUTCDate() + days);
      return parsed.toISOString().slice(0, 10);
    };
    const mondayFor = (iso) => {
      const parsed = new Date(`${iso}T12:00:00Z`);
      const day = parsed.getUTCDay() || 7;
      parsed.setUTCDate(parsed.getUTCDate() - day + 1);
      return parsed.toISOString().slice(0, 10);
    };
    const normalize = (value) => String(value || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('el-GR');
    const angle = (value) => {
      const raw = String(value || '').toLowerCase();
      if (raw.includes('front') || raw.includes('μπροσ')) return 'front';
      if (raw.includes('side') || raw.includes('πλαι')) return 'side';
      if (raw.includes('back') || raw.includes('πισω')) return 'back';
      return 'other';
    };

    const [[profile]] = await connection.query(
      `SELECT u.created_at, c.weight_kg, c.target_weight_kg
       FROM users u
       LEFT JOIN clients c ON c.user_id = u.id
       WHERE u.id = ? LIMIT 1`,
      [clientId]
    );
    const [[onboarding]] = await connection.query(
      'SELECT update_day, completed_at, created_at FROM client_onboarding WHERE client_id = ? LIMIT 1',
      [clientId]
    );
    const [[schedule]] = await connection.query(
      'SELECT frequency, day_of_week FROM update_schedule WHERE client_id = ? LIMIT 1',
      [clientId]
    );
    const registration = await getRegistrationBodyFallback(connection, clientId);
    const registrationDate = dateOnly(onboarding?.completed_at || onboarding?.created_at || profile?.created_at) || dateOnly(new Date());
    const today = dateOnly(new Date());
    const currentMonday = mondayFor(today);
    const rangeStart = requestedFrom || (range === '4w'
      ? addDays(currentMonday, -21)
      : range === '3m'
        ? addMonths(new Date(`${today}T12:00:00Z`), -3)
        : registrationDate);
    const startDate = dateOnly(rangeStart) || registrationDate;
    const endDate = requestedTo && requestedTo < today ? requestedTo : today;
    const endMonday = mondayFor(endDate);
    const scheduledDay = Math.min(6, Math.max(1, Number(schedule?.day_of_week ?? onboarding?.update_day ?? 1)));

    const [updateRows] = await connection.query(
      `SELECT wu.id, wu.week_start, wu.submitted_at, wu.answers, wu.auto_snapshot,
              wu.form_id, wu.score, wu.weekly_score, wu.score_tier_title, wu.on_time,
              form.definition AS form_definition
       FROM weekly_updates wu
       LEFT JOIN update_forms form ON form.id = wu.form_id
       WHERE wu.client_id = ? AND wu.status = 'submitted'
       ORDER BY wu.week_start ASC, wu.submitted_at ASC`,
      [clientId]
    );
    const updateIds = updateRows.map((row) => row.id);
    const [weeklyFiles] = updateIds.length
      ? await connection.query(
        `SELECT id, update_id, file_url, angle, created_at
         FROM weekly_update_files WHERE update_id IN (?) AND file_type = 'photo'
         ORDER BY created_at ASC`,
        [updateIds]
      )
      : [[]];
    const photosByUpdate = new Map();
    for (const file of weeklyFiles) {
      const files = photosByUpdate.get(file.update_id) || [];
      files.push(file);
      photosByUpdate.set(file.update_id, files);
    }

    const valueFor = (answers, definition, ids, labelTerms = []) => {
      for (const id of ids) if (answers[id] !== undefined && answers[id] !== null && answers[id] !== '') return answers[id];
      for (const step of definition?.steps || []) {
        for (const question of step.questions || []) {
          const label = normalize(`${question.label || ''} ${question.shortLabel || ''}`);
          if (labelTerms.some((term) => label.includes(term)) && answers[question.id] !== undefined) return answers[question.id];
        }
      }
      return null;
    };
    const textFor = (answers, definition) => {
      for (const step of definition?.steps || []) {
        for (const question of step.questions || []) {
          const value = answers[question.id];
          if (question.type === 'text' && typeof value === 'string' && value.trim()) return value.trim();
          if (question.type === 'chips' && value?.text && typeof value.text === 'string') return value.text.trim();
        }
      }
      return null;
    };

    const submittedByMonday = new Map();
    for (const row of updateRows) {
      const answers = json(row.answers, {});
      const definition = json(row.form_definition, {});
      const coachAnswers = (definition?.steps || []).flatMap((step) => (step.questions || [])
        .filter((question) => answers[question.id] !== undefined && answers[question.id] !== null && answers[question.id] !== '')
        .map((question) => ({ step: step.title || 'Update', label: question.label || question.shortLabel || question.id, type: question.type || 'text', value: answers[question.id] })));
      const weight = number(valueFor(answers, definition, ['weight_kg', 'weight'], ['βαρ']));
      const ratings = {
        diet: number(valueFor(answers, definition, ['diet_score', 'nutrition_score'], ['συνεπης', 'διατροφ'])),
        training: number(valueFor(answers, definition, ['training_score'], ['προπονησ'])),
        sleep: number(valueFor(answers, definition, ['sleep_quality', 'sleep_score'], ['υπν'])),
        recovery: number(valueFor(answers, definition, ['recovery'], ['αποκαταστ'])),
      };
      const updatePhotos = (photosByUpdate.get(row.id) || []).map((file) => ({
        id: file.id,
        url: file.file_url,
        angle: angle(file.angle),
        date: dateOnly(row.submitted_at) || dateOnly(row.week_start),
        weight,
        source: 'update',
        updateId: row.id,
      }));
      const weekStart = dateOnly(row.week_start) || mondayFor(dateOnly(row.submitted_at));
      submittedByMonday.set(weekStart, {
        updateId: row.id,
        submittedAt: row.submitted_at,
        weight,
        score: number(row.score ?? row.weekly_score),
        ratings,
        photos: updatePhotos,
        note: textFor(answers, definition),
        answers: coachAnswers,
        onTime: row.on_time === null || row.on_time === undefined ? null : Boolean(row.on_time),
      });
    }

    const [initialRows] = await connection.query(
      `SELECT id, submitted_at, weight_kg
       FROM progress_updates WHERE client_id = ? ORDER BY submitted_at ASC, id ASC LIMIT 1`,
      [clientId]
    );
    const initialProgress = initialRows[0] || null;
    const [initialProgressPhotos] = initialProgress
      ? await connection.query(
        'SELECT id, photo_url, angle, created_at FROM progress_photos WHERE progress_update_id = ? ORDER BY created_at ASC',
        [initialProgress.id]
      )
      : [[]];
    let intakeFiles = [];
    try {
      [intakeFiles] = await connection.query(
        `SELECT id, file_url, angle, created_at FROM client_intake_files
         WHERE client_id = ? AND file_type = 'photo' ORDER BY created_at ASC`,
        [clientId]
      );
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
    }
    const registrationWeight = number(initialProgress?.weight_kg) ?? number(profile?.weight_kg) ?? registration.weightKg;
    const registrationPhotos = [...initialProgressPhotos, ...intakeFiles].map((file) => ({
      id: `registration-${file.id}`,
      url: file.photo_url || file.file_url,
      angle: angle(file.angle),
      date: registrationDate,
      weight: registrationWeight,
      source: 'registration',
      updateId: null,
    }));
    const weeks = [{
      date: registrationDate,
      status: 'reg',
      weight: registrationWeight,
      score: null,
      ratings: {},
      photos: registrationPhotos,
      note: null,
      updateId: null,
      submittedAt: initialProgress?.submitted_at || onboarding?.completed_at || null,
    }];
    const firstDueMonday = mondayFor(startDate > registrationDate ? startDate : registrationDate);
    for (let weekStart = firstDueMonday; weekStart <= endMonday; weekStart = addDays(weekStart, 7)) {
      const dueDate = addDays(weekStart, scheduledDay - 1);
      const submitted = submittedByMonday.get(weekStart);
      if (submitted) {
        const submittedDate = dateOnly(submitted.submittedAt);
        const isLate = submitted.onTime === false || (submitted.onTime === null && submittedDate > dueDate);
        weeks.push({ date: dueDate, status: isLate ? 'late' : 'on', ...submitted });
      } else if (dueDate < today && dueDate <= endDate) {
        weeks.push({ date: dueDate, status: 'miss', weight: null, score: null, ratings: {}, photos: [], note: null, updateId: null, submittedAt: null });
      }
    }
    // Keep any submitted update whose historical date predates the selected
    // schedule/registration record instead of silently dropping real history.
    for (const [weekStart, submitted] of submittedByMonday) {
      const dueDate = addDays(weekStart, scheduledDay - 1);
      if (dueDate >= startDate && dueDate <= endDate && !weeks.some((week) => week.updateId === submitted.updateId)) {
        weeks.push({ date: dueDate, status: submitted.onTime === false ? 'late' : 'on', ...submitted });
      }
    }
    weeks.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const visibleWeeks = weeks.filter((week) => week.status === 'reg' || (week.date >= startDate && week.date <= endDate));
    // Photo comparison is intentionally independent from the selected chart
    // period: any available registration or submitted-update photo can be
    // picked for a before/after comparison.
    const allPhotos = [
      ...registrationPhotos,
      ...[...submittedByMonday.values()].flatMap((update) => update.photos || []),
    ].sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const [workoutRows] = await connection.query(
      `SELECT wl.id, wl.completed_at, ws.exercise_name, ws.weight_kg, ws.reps_completed
       FROM workout_logs wl
       LEFT JOIN workout_set_logs ws ON ws.workout_log_id = wl.id
       WHERE wl.client_id = ? AND wl.completed_at IS NOT NULL AND DATE(wl.completed_at) BETWEEN ? AND ?
       ORDER BY wl.completed_at ASC, ws.weight_kg ASC`,
      [clientId, startDate, endDate]
    );
    const completedWorkoutIds = new Set(workoutRows.map((row) => row.id));
    const recordsByExercise = new Map();
    const trainingMonthsByKey = new Map();
    for (const row of workoutRows) {
      const month = dateOnly(row.completed_at)?.slice(0, 7);
      if (month) {
        const summary = trainingMonthsByKey.get(month) || { month, volumeKg: 0, workoutIds: new Set() };
        summary.volumeKg += (number(row.weight_kg) || 0) * (number(row.reps_completed) || 0);
        summary.workoutIds.add(row.id);
        trainingMonthsByKey.set(month, summary);
      }
      if (!row.exercise_name || number(row.weight_kg) === null) continue;
      const key = row.exercise_name;
      const current = recordsByExercise.get(key);
      const candidate = { exercise: key, weightKg: number(row.weight_kg), reps: number(row.reps_completed), date: dateOnly(row.completed_at) };
      if (!current || candidate.weightKg > current.weightKg || (candidate.weightKg === current.weightKg && (candidate.reps || 0) > (current.reps || 0))) {
        recordsByExercise.set(key, candidate);
      }
    }
    const prs = [...recordsByExercise.values()].sort((a, b) => b.weightKg - a.weightKg).slice(0, 12);
    const trainingMonths = [...trainingMonthsByKey.values()].map(({ month, volumeKg, workoutIds }) => ({ month, volumeKg: Math.round(volumeKg), completedWorkouts: workoutIds.size })).slice(-3);
    const expectedUpdates = visibleWeeks.filter((week) => week.status !== 'reg').length;
    const submittedUpdates = visibleWeeks.filter((week) => week.status === 'on' || week.status === 'late').length;
    const periodDays = Math.max(1, Math.ceil((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / 86400000) + 1);
    const latestUpdate = [...visibleWeeks].reverse().find((week) => week.status === 'on' || week.status === 'late') || null;

    res.json({
      range,
      weeks: visibleWeeks,
      // Kept as an empty legacy field so existing clients do not break while
      // body-measurement tracking is retired from the product.
      measurements: [],
      photos: allPhotos,
      prs,
      trainingMonths,
      stats: {
        targetWeight: number(profile?.target_weight_kg),
        completedWorkouts: completedWorkoutIds.size,
        averageWorkoutsPerWeek: Number((completedWorkoutIds.size / (periodDays / 7)).toFixed(1)),
        expectedUpdates,
        submittedUpdates,
        latestUpdate,
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id/weekly-updates', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const { ensureWeeklyUpdateSchema } = await import('./weekly-updates.js');
    await ensureWeeklyUpdateSchema(connection);
    await registerWeeklyUpdatePhotos(connection, clientId);
    await registerClientIntakePhotos(connection, clientId);

    // New updates keep the answers with the exact form version that was used
    // on submission. Materialise them here so the client profile never needs
    // to guess labels from the current questionnaire.
    const [versionedRows] = await connection.query(
      `SELECT wu.id, wu.submitted_at, wu.week_start, wu.is_read, wu.answers, wu.auto_snapshot,
              wu.form_id, COALESCE(wu.score, wu.weekly_score) AS score, wu.score_tier_title,
              form.definition AS form_definition
       FROM weekly_updates wu
       LEFT JOIN update_forms form ON form.id = wu.form_id
       WHERE wu.client_id = ? AND wu.status = 'submitted'
       ORDER BY wu.submitted_at DESC`,
      [clientId]
    );
    {
      const parseJson = (value, fallback) => {
        if (!value) return fallback;
        if (typeof value === 'object') return value;
        try { return JSON.parse(value); } catch { return fallback; }
      };
      const toNumber = (value) => {
        const number = Number(String(value ?? '').replace(',', '.'));
        return Number.isFinite(number) ? number : null;
      };
      const updates = versionedRows.map((row) => {
        const document = parseJson(row.answers, {});
        const definition = parseJson(row.form_definition, null);
        const answers = definition?.steps?.flatMap((step) => (step.questions || [])
          .filter((question) => question.showToCoach !== false && document[question.id] !== undefined && document[question.id] !== null && document[question.id] !== '')
          .map((question) => ({
            questionId: question.id,
            question: question.label,
            shortLabel: question.shortLabel || null,
            step: step.title,
            type: question.type,
            answer: document[question.id],
            standardKey: question.id,
          }))) || [];
        const answerFor = (key) => answers.find((answer) => answer.standardKey === key)?.answer;
        return {
          id: row.id,
          submittedAt: row.submitted_at,
          weekStart: row.week_start,
          isRead: Boolean(row.is_read),
          score: toNumber(row.score),
          scoreTierTitle: row.score_tier_title || null,
          autoSnapshot: parseJson(row.auto_snapshot, {}),
          answers,
          weight: toNumber(answerFor('weight_kg')),
          trainingRating: toNumber(answerFor('training_score')),
          nutritionRating: toNumber(answerFor('diet_score')),
          generalRating: toNumber(answerFor('general_score')),
          notes: typeof answers.find((answer) => answer.type === 'textarea')?.answer === 'string'
            ? answers.find((answer) => answer.type === 'textarea').answer : null,
          photos: [],
          photoDetails: [],
        };
      });
      const updateIds = updates.map((update) => update.id);
      const fileRows = updateIds.length
        ? (await connection.query(
          `SELECT update_id, file_url, angle FROM weekly_update_files
           WHERE update_id IN (?) AND file_type = 'photo' ORDER BY created_at DESC`,
          [updateIds]
        ))[0]
        : [];
      const photosByUpdateId = new Map();
      for (const file of fileRows) {
        const photos = photosByUpdateId.get(file.update_id) || [];
        photos.push({ url: file.file_url, angle: file.angle || 'other' });
        photosByUpdateId.set(file.update_id, photos);
      }
      for (const update of updates) {
        update.photoDetails = photosByUpdateId.get(update.id) || [];
        update.photos = update.photoDetails.map((photo) => photo.url);
      }
      if (!isPostgres) {
        try {
          await connection.query("ALTER TABLE client_intake_files ADD COLUMN angle ENUM('front', 'side', 'back', 'other') NOT NULL DEFAULT 'other' AFTER original_name");
        } catch (error) {
          if (error.code !== 'ER_DUP_FIELDNAME') throw error;
        }
      }
      const [intakePhotos] = await connection.query(
        `SELECT file_url, angle, created_at FROM client_intake_files
         WHERE client_id = ? AND file_type = 'photo' ORDER BY created_at ASC, id ASC`,
        [clientId],
      );
      if (intakePhotos.length) {
        updates.push({
          id: `intake-${clientId}`,
          submittedAt: intakePhotos[0].created_at,
          weekStart: null,
          isRead: true,
          score: null,
          scoreTierTitle: null,
          autoSnapshot: {},
          answers: [],
          weight: null,
          trainingRating: null,
          nutritionRating: null,
          generalRating: null,
          notes: null,
          photos: intakePhotos.map((photo) => photo.file_url),
          photoDetails: intakePhotos.map((photo) => ({ url: photo.file_url, angle: photo.angle || 'other' })),
        });
      }
      return res.json(updates);
    }

    const [answerRows] = await connection.query(
      `SELECT wu.id, wu.submitted_at, wu.week_start, wu.is_read,
              wua.answer, wuq.question, wuq.type, wuq.sort_order, wuq.standard_key
       FROM weekly_updates wu
       LEFT JOIN weekly_update_answers wua ON wua.update_id = wu.id
       LEFT JOIN update_questions wuq ON wuq.id = wua.question_id
       WHERE wu.client_id = ?
       ORDER BY wu.submitted_at DESC, wuq.sort_order ASC`,
      [clientId]
    );
    const updatesById = new Map();
    for (const row of answerRows) {
      if (!updatesById.has(row.id)) {
        updatesById.set(row.id, {
          id: row.id,
          submittedAt: row.submitted_at,
          weekStart: row.week_start,
          isRead: Boolean(row.is_read),
          weight: null,
          trainingRating: null,
          nutritionRating: null,
          generalRating: null,
          notes: null,
          photos: [],
        });
      }

      if (!row.question || row.answer === null || row.answer === undefined || row.answer === '') continue;

      const update = updatesById.get(row.id);
      const question = String(row.question)
        .toLocaleLowerCase('el-GR')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const value = Number(String(row.answer).replace(',', '.'));

      if (row.standard_key === 'weight_kg' && Number.isFinite(value)) {
        update.weight = value;
      } else if (row.type === 'rating' && question.includes('προπον') && Number.isFinite(value)) {
        update.trainingRating = value;
      } else if (row.type === 'rating' && question.includes('διατροφ') && Number.isFinite(value)) {
        update.nutritionRating = value;
      } else if (row.type === 'rating' && question.includes('εβδομαδ') && Number.isFinite(value)) {
        update.generalRating = value;
      } else if (row.type === 'textarea' && !update.notes) {
        update.notes = row.answer;
      }
    }

    const updates = [...updatesById.values()];
    if (updates.length) {
      const [fileRows] = await connection.query(
        `SELECT update_id, file_url
         FROM weekly_update_files
         WHERE update_id IN (?) AND file_type = 'photo'
         ORDER BY created_at DESC`,
        [updates.map((update) => update.id)]
      );
      const photosByUpdateId = new Map();
      for (const file of fileRows) {
        const photos = photosByUpdateId.get(file.update_id) || [];
        photos.push(file.file_url);
        photosByUpdateId.set(file.update_id, photos);
      }
      for (const update of updates) update.photos = photosByUpdateId.get(update.id) || [];
    }

    res.json(updates);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// GET /:id/workouts — completed workout sessions with the client's own
// post-workout feeling/notes, for the coach's Πρόοδος tab.
router.get('/:id/workouts', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const { ensureWorkoutSchema } = await import('./client.js');
    await ensureWorkoutSchema(connection);

    const [workouts] = await connection.query(
      `SELECT id, day_name, completed_at, duration_seconds, total_sets_completed, total_volume_kg, workout_feeling, notes
       FROM workout_logs
       WHERE client_id = ? AND completed_at IS NOT NULL
       ORDER BY completed_at DESC
       LIMIT 20`,
      [clientId]
    );
    res.json(workouts);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

export async function ensureSupplementsSchema(connection) {
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_supplements (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      coach_id INT NOT NULL,
      name VARCHAR(255) NOT NULL,
      link VARCHAR(500) NULL,
      notes TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    )
  `);
  for (const statement of [
    "ALTER TABLE client_supplements ADD COLUMN dose_amount DECIMAL(8,2) NULL",
    "ALTER TABLE client_supplements ADD COLUMN dose_unit ENUM('ml', 'gr', 'mg') NOT NULL DEFAULT 'mg'",
    'ALTER TABLE client_supplements ADD COLUMN times_per_day INT NULL',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
  for (const statement of [
    'ALTER TABLE clients ADD COLUMN supplements_notes TEXT NULL',
    'ALTER TABLE clients ADD COLUMN supplements_enabled TINYINT(1) NOT NULL DEFAULT 1',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

function optionalText(value, maxLength) {
  if (value === undefined || value === null || value === '') return null;
  return String(value).trim().slice(0, maxLength) || null;
}

function optionalNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

const SUPPLEMENT_COLUMNS = 'id, name, dose_amount, dose_unit, times_per_day, link, created_at, updated_at';
const DOSE_UNITS = ['ml', 'gr', 'mg'];

async function notifySupplementChange(connection, clientId, change, supplementName) {
  const messages = {
    added: { title: 'Νέο συμπλήρωμα', body: `Ο coach πρόσθεσε «${supplementName}» στα συμπληρώματά σου.` },
    updated: { title: 'Ενημέρωση συμπληρώματος', body: `Ο coach ενημέρωσε το «${supplementName}».` },
    removed: { title: 'Αφαίρεση συμπληρώματος', body: `Ο coach αφαίρεσε το «${supplementName}» από τα συμπληρώματά σου.` },
  };
  try {
    await notifyUser(connection, clientId, {
      clientId,
      type: 'supplement_updated',
      ...messages[change],
      linkUrl: '/client-nutrition',
    });
  } catch (error) {
    console.error('Supplement notification failed:', error);
  }
}

router.get('/:id/supplements', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const [items] = await connection.query(
      `SELECT ${SUPPLEMENT_COLUMNS} FROM client_supplements WHERE client_id = ? ORDER BY created_at ASC, id ASC`,
      [clientId]
    );
    const [[clientRow]] = await connection.query('SELECT supplements_notes, supplements_enabled FROM clients WHERE user_id = ?', [clientId]);
    res.json({
      items,
      generalNotes: clientRow?.supplements_notes || '',
      enabled: Boolean(clientRow?.supplements_enabled ?? true),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.patch('/:id/supplements/toggle', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const enabled = req.body.enabled ? 1 : 0;
    await connection.query('UPDATE clients SET supplements_enabled = ? WHERE user_id = ?', [enabled, clientId]);
    await logActivity(connection, {
      clientId, category: 'plan', type: 'supplements.toggled', actor: 'coach', actorUserId: req.user.id,
      title: enabled ? 'Ενεργοποιήθηκαν τα συμπληρώματα' : 'Απενεργοποιήθηκαν τα συμπληρώματα',
      detail: enabled ? 'Ο πελάτης βλέπει ξανά την ενότητα συμπληρωμάτων' : 'Η ενότητα συμπληρωμάτων κρύφτηκε από τον πελάτη',
      meta: { planType: 'supplements' },
    });

    try {
      await notifyUser(connection, clientId, {
        clientId,
        type: 'supplement_updated',
        title: enabled ? 'Τα συμπληρώματα ενεργοποιήθηκαν' : 'Τα συμπληρώματα απενεργοποιήθηκαν',
        body: enabled
          ? 'Ο coach ενεργοποίησε την ενότητα συμπληρωμάτων σου.'
          : 'Ο coach απενεργοποίησε την ενότητα συμπληρωμάτων σου.',
        linkUrl: '/client-nutrition',
      });
    } catch (error) {
      console.error('Supplement section notification failed:', error);
    }

    res.json({ enabled: Boolean(enabled) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/:id/supplements/notes', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const generalNotes = optionalText(req.body.generalNotes, 4000);
    await connection.query('UPDATE clients SET supplements_notes = ? WHERE user_id = ?', [generalNotes, clientId]);
    await logActivity(connection, {
      clientId, category: 'plan', type: 'supplements.notes_changed', actor: 'coach', actorUserId: req.user.id,
      title: 'Ενημερώθηκαν οι οδηγίες συμπληρωμάτων',
      detail: generalNotes ? 'Άλλαξαν οι γενικές οδηγίες' : 'Αφαιρέθηκαν οι γενικές οδηγίες',
      meta: { planType: 'supplements' },
    });
    res.json({ generalNotes: generalNotes || '' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:id/supplements', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const name = optionalText(req.body.name, 255);
    if (!name) return res.status(400).json({ message: 'Το όνομα του συμπληρώματος είναι υποχρεωτικό.' });
    const doseUnit = DOSE_UNITS.includes(req.body.doseUnit) ? req.body.doseUnit : 'mg';
    const doseAmount = optionalNumber(req.body.doseAmount);
    const timesPerDay = optionalNumber(req.body.timesPerDay);
    const link = optionalText(req.body.link, 500);

    const [result] = await connection.query(
      `INSERT INTO client_supplements (client_id, coach_id, name, dose_amount, dose_unit, times_per_day, link)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [clientId, req.user.id, name, doseAmount, doseUnit, timesPerDay, link]
    );
    const [[supplement]] = await connection.query(`SELECT ${SUPPLEMENT_COLUMNS} FROM client_supplements WHERE id = ?`, [result.insertId]);
    await logActivity(connection, {
      clientId, category: 'plan', type: 'supplements.added', actor: 'coach', actorUserId: req.user.id,
      title: 'Προστέθηκε συμπλήρωμα', detail: supplementDetail('added', name),
      ref: { kind: 'plan', id: supplement.id }, meta: { planType: 'supplements' },
    });
    await notifySupplementChange(connection, clientId, 'added', name);
    res.status(201).json(supplement);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/:id/supplements/:supplementId', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const [[previousSupplement]] = await connection.query(`SELECT ${SUPPLEMENT_COLUMNS} FROM client_supplements WHERE id = ? AND client_id = ?`, [req.params.supplementId, clientId]);
    const name = optionalText(req.body.name, 255);
    if (!name) return res.status(400).json({ message: 'Το όνομα του συμπληρώματος είναι υποχρεωτικό.' });
    const doseUnit = DOSE_UNITS.includes(req.body.doseUnit) ? req.body.doseUnit : 'mg';
    const doseAmount = optionalNumber(req.body.doseAmount);
    const timesPerDay = optionalNumber(req.body.timesPerDay);
    const link = optionalText(req.body.link, 500);

    const [result] = await connection.query(
      `UPDATE client_supplements SET name = ?, dose_amount = ?, dose_unit = ?, times_per_day = ?, link = ?
       WHERE id = ? AND client_id = ?`,
      [name, doseAmount, doseUnit, timesPerDay, link, req.params.supplementId, clientId]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Το συμπλήρωμα δεν βρέθηκε.' });

    const [[supplement]] = await connection.query(`SELECT ${SUPPLEMENT_COLUMNS} FROM client_supplements WHERE id = ?`, [req.params.supplementId]);
    await logActivity(connection, {
      clientId, category: 'plan', type: 'supplements.changed', actor: 'coach', actorUserId: req.user.id,
      title: 'Ενημερώθηκε συμπλήρωμα', detail: supplementDetail('updated', name, previousSupplement, { name, doseAmount, doseUnit, timesPerDay, link }),
      ref: { kind: 'plan', id: supplement.id }, meta: { planType: 'supplements' },
    });
    await notifySupplementChange(connection, clientId, 'updated', name);
    res.json(supplement);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.delete('/:id/supplements/:supplementId', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSupplementsSchema(connection);
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const [[existing]] = await connection.query('SELECT name FROM client_supplements WHERE id = ? AND client_id = ?', [req.params.supplementId, clientId]);
    if (!existing) return res.status(404).json({ message: 'Το συμπλήρωμα δεν βρέθηκε.' });

    await connection.query('DELETE FROM client_supplements WHERE id = ? AND client_id = ?', [req.params.supplementId, clientId]);
    await logActivity(connection, {
      clientId, category: 'plan', type: 'supplements.removed', actor: 'coach', actorUserId: req.user.id,
      title: 'Αφαιρέθηκε συμπλήρωμα', detail: supplementDetail('removed', existing.name),
      ref: { kind: 'plan', id: req.params.supplementId }, meta: { planType: 'supplements' },
    });
    await notifySupplementChange(connection, clientId, 'removed', existing.name);
    res.json({ message: 'Deleted' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id/payments', authorizeRoleOrPermission(['coach', 'admin'], 'view_payments'), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensurePaymentProofColumns(connection);

    const [payments] = await connection.query(
      `SELECT id, subscription_id, amount, currency, method, status, notes, reference_number,
              proof_url, proof_uploaded_at, paid_at, created_at
       FROM payments
       WHERE client_id = ?
       ORDER BY created_at DESC`,
      [clientId]
    );
    res.json(payments);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensureOnboardingSchema(connection);
    await ensureQuestionnaireSchema(connection);
    await ensurePaymentProofColumns(connection);
    await ensureClientDetailColumns(connection);
    await ensureClientSoftDeleteColumns(connection);
    await ensureDiscordSchema(connection);
    await ensurePackagesSchema(connection);
    await ensureMaintenanceSchema(connection);

    const birthDateProjection = isPostgres ? 'c.date_of_birth::text AS date_of_birth' : "DATE_FORMAT(c.date_of_birth, '%Y-%m-%d') AS date_of_birth";
    const [rows] = await connection.query(
      `SELECT u.id, u.email, u.full_name, u.profile_photo, u.bio, u.is_active,
              u.status AS user_status, u.created_at, u.last_seen_at, u.maintenance_access,
              u.discord_id AS discord_oauth_id, u.discord_username AS discord_oauth_username,
              ${birthDateProjection}, c.gender, c.phone, c.height_cm, c.weight_kg, c.target_weight_kg, c.is_demo, c.demo_updates_enabled,
              c.progress_photo_social_consent, c.progress_photo_social_consent_at,
              c.fitness_goal, c.medical_notes, c.coach_notes, c.discord_id,
              c.emergency_contact_name, c.emergency_contact_phone, c.deleted_at, c.deleted_by,
              cc.status AS coaching_status, cc.coach_id
       FROM users u
       LEFT JOIN clients c ON c.user_id = u.id
       LEFT JOIN coach_clients cc ON cc.client_id = u.id
       WHERE u.id = ? AND u.role = 'client'`,
      [req.params.id]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    // The current admin/coach role owns the coach panel and can inspect all clients.

    const [onboardingRows] = await connection.query(
      'SELECT * FROM onboarding_forms WHERE client_id = ?',
      [req.params.id]
    );
    const [socialRows] = await connection.query(
      'SELECT platform, url FROM social_links WHERE user_id = ? ORDER BY platform',
      [req.params.id]
    );
    let intakeFileRows = [];
    try {
      [intakeFileRows] = await connection.query(
        `SELECT id, file_url, file_type, original_name, created_at
         FROM client_intake_files
         WHERE client_id = ?
         ORDER BY created_at ASC, id ASC`,
        [req.params.id]
      );
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
    }
    const registrationBody = await getRegistrationBodyFallback(connection, req.params.id);
    const currentDate = isPostgres ? 'CURRENT_DATE' : 'CURDATE()';
    const daysRemaining = isPostgres ? '(end_date - CURRENT_DATE)' : 'DATEDIFF(end_date, CURDATE())';
    const [subscriptionRows] = await connection.query(
      `SELECT id, plan_name, price, currency, start_date, end_date, status, package_id, duration_months,
              ${daysRemaining} AS days_remaining
       FROM subscriptions
       WHERE client_id = ?
         AND status IN ('active', 'expiring_soon', 'paused', 'cancelled', 'expired')
       ORDER BY
         CASE WHEN status IN ('active', 'expiring_soon') AND start_date <= ${currentDate} AND end_date >= ${currentDate} THEN 0 ELSE 1 END,
         end_date DESC
       LIMIT 1`,
      [req.params.id]
    );
    const [upcomingSubscriptionRows] = await connection.query(
      `SELECT s.id, s.plan_name, s.price, s.currency, s.start_date, s.end_date, s.status
       FROM subscriptions s
       INNER JOIN payments p ON p.subscription_id = s.id AND p.status = 'completed'
       WHERE s.client_id = ?
         AND s.status = 'active'
         AND s.start_date > ${currentDate}
       ORDER BY s.start_date ASC`,
      [req.params.id]
    );
    const [scheduleRows] = await connection.query(
      'SELECT * FROM update_schedule WHERE client_id = ? ORDER BY updated_at DESC LIMIT 1',
      [req.params.id]
    );
    const [progressRows] = await connection.query(
      'SELECT * FROM progress_updates WHERE client_id = ? ORDER BY submitted_at DESC LIMIT 5',
      [req.params.id]
    );
    const [paymentRows] = await connection.query(
      'SELECT id, subscription_id, amount, currency, method, status, notes, reference_number, proof_url, proof_uploaded_at, paid_at, created_at FROM payments WHERE client_id = ? ORDER BY created_at DESC',
      [req.params.id]
    );
    const [weeklyRows] = await connection.query(
      'SELECT id, submitted_at, week_start FROM weekly_updates WHERE client_id = ? ORDER BY submitted_at DESC LIMIT 12',
      [req.params.id]
    );

    if (progressRows.length > 0) {
      const progressIds = progressRows.map((row) => row.id);
      const [photoRows] = await connection.query(
        'SELECT * FROM progress_photos WHERE progress_update_id IN (?) ORDER BY created_at DESC',
        [progressIds]
      );
      const photoMap = {};
      photoRows.forEach((photo) => {
        if (!photoMap[photo.progress_update_id]) photoMap[photo.progress_update_id] = [];
        photoMap[photo.progress_update_id].push(photo);
      });
      progressRows.forEach((row) => {
        row.photos = photoMap[row.id] || [];
      });
    }

    connection.release();
    res.json({
      ...rows[0],
      height_cm: rows[0].height_cm || registrationBody.heightCm || null,
      weight_kg: rows[0].weight_kg || registrationBody.weightKg || null,
      target_weight_kg: rows[0].target_weight_kg ?? registrationBody.targetWeightKg ?? null,
      fitness_goal: rows[0].fitness_goal || registrationBody.goal || null,
      onboarding: onboardingRows[0] || null,
      socialLinks: socialRows,
      intakeFiles: intakeFileRows,
      subscription: subscriptionRows[0]
        ? { ...subscriptionRows[0], daysRemaining: subscriptionRows[0].days_remaining }
        : null,
      upcomingSubscriptions: upcomingSubscriptionRows,
      upcomingSubscription: upcomingSubscriptionRows[0] || null,
      payments: paymentRows,
      updateSchedule: scheduleRows[0] || null,
      progressUpdates: progressRows,
      weeklyUpdates: weeklyRows
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /clients/:id/details — coach edits a client's personal info / coach-only notes
router.put('/:id/details', authorizeRole(['coach', 'admin', 'moderator']), [
  body('fullName').optional().notEmpty(),
  body('email').optional().isEmail(),
  body('phone').optional({ nullable: true }).isString(),
  body('dateOfBirth').optional({ nullable: true }).isString(),
  body('gender').optional({ nullable: true, checkFalsy: true }).isIn(['male', 'female', 'other']),
  body('heightCm').optional({ nullable: true, checkFalsy: true }).isNumeric(),
  body('weightKg').optional({ nullable: true, checkFalsy: true }).isNumeric(),
  body('fitnessGoal').optional({ nullable: true }).isString(),
  body('medicalNotes').optional({ nullable: true }).isString(),
  body('emergencyContactName').optional({ nullable: true }).isString(),
  body('emergencyContactPhone').optional({ nullable: true }).isString(),
  body('discordId').optional({ nullable: true }).isString(),
  body('coachNotes').optional({ nullable: true }).isString()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  if (req.body.dateOfBirth !== undefined) {
    const normalizedDateOfBirth = normalizeDateOfBirth(req.body.dateOfBirth);
    if (req.body.dateOfBirth !== '' && req.body.dateOfBirth !== null && !normalizedDateOfBirth) {
      return res.status(400).json({ message: 'Date of birth must use dd/mm/yyyy or yyyy-mm-dd.' });
    }
    req.body.dateOfBirth = normalizedDateOfBirth;
  }

  const connection = await pool.getConnection();
  try {
    await ensureClientDetailColumns(connection);

    const userUpdates = [];
    const userValues = [];
    if (req.body.fullName !== undefined) {
      userUpdates.push('full_name = ?');
      userValues.push(req.body.fullName);
    }
    if (req.body.email !== undefined) {
      userUpdates.push('email = ?');
      userValues.push(req.body.email);
    }
    if (userUpdates.length) {
      userValues.push(req.params.id);
      await connection.query(`UPDATE users SET ${userUpdates.join(', ')} WHERE id = ? AND role = 'client'`, userValues);
    }

    const fieldMap = {
      phone: 'phone',
      dateOfBirth: 'date_of_birth',
      gender: 'gender',
      heightCm: 'height_cm',
      weightKg: 'weight_kg',
      fitnessGoal: 'fitness_goal',
      medicalNotes: 'medical_notes',
      emergencyContactName: 'emergency_contact_name',
      emergencyContactPhone: 'emergency_contact_phone',
      discordId: 'discord_id',
      coachNotes: 'coach_notes'
    };

    const updates = [];
    const values = [];
    for (const [bodyKey, column] of Object.entries(fieldMap)) {
      if (req.body[bodyKey] !== undefined) {
        updates.push(`${column} = ?`);
        values.push(req.body[bodyKey] === '' ? null : req.body[bodyKey]);
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ message: 'No updates provided' });
    }

    values.push(req.params.id);
    const [result] = await connection.query(`UPDATE clients SET ${updates.join(', ')} WHERE user_id = ?`, values);

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: 'Client not found' });
    }

    await logClientActivity(connection, {
      clientId: Number(req.params.id),
      action: 'Personal information updated',
      performedBy: req.user.id,
    });

    res.json({ message: 'Client details updated' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// POST /clients/:id/payments — record a manual payment (Coach/Admin only)
router.post('/:id/payments', authorizeRole(['coach', 'admin']), [
  body('amount').isFloat({ gt: 0 }).withMessage('Amount must be greater than 0'),
  body('method').isIn(['cash', 'bank_transfer', 'card', 'stripe']),
  body('planId').optional({ nullable: true }).isInt({ gt: 0 }),
  body('startDate').isISO8601().withMessage('Valid start date required'),
  body('endDate').isISO8601().withMessage('Valid end date required'),
  body('notes').optional({ nullable: true }).isString()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const { amount, method, planId, startDate, endDate, notes } = req.body;
    const start = new Date(`${startDate}T00:00:00`);
    const end = new Date(`${endDate}T00:00:00`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
      return res.status(400).json({ message: 'End date must be on or after start date' });
    }

    await ensurePricingPlansSchema(connection);
    const { ensureSubscriptionPlanIdColumn } = await import('./register.js');
    await ensureSubscriptionPlanIdColumn(connection);
    let plan = null;
    if (planId) {
      const [plans] = await connection.query(
        'SELECT id, name, price, currency, period FROM pricing_plans WHERE id = ? AND is_active = 1 LIMIT 1',
        [planId]
      );
      if (!plans.length) return res.status(400).json({ message: 'Selected plan is not available' });
      plan = plans[0];
    }

    await connection.beginTransaction();

    const [clientRows] = await connection.query(
      "SELECT id FROM users WHERE id = ? AND role = 'client' LIMIT 1",
      [clientId]
    );
    if (!clientRows.length) {
      await connection.rollback();
      return res.status(404).json({ message: 'Client not found' });
    }

    const planMonths = plan ? monthsFromPeriod(plan.period) : 1;
    const planType = planMonths === 1 ? 'monthly' : planMonths === 3 ? 'quarterly' : planMonths === 6 ? 'semi_annual' : planMonths === 12 ? 'annual' : 'custom';
    const planName = plan?.name || 'Χειροκίνητη συνδρομή';
    const planPrice = plan ? Number(plan.price) : Number(amount);
    const currency = plan?.currency || 'EUR';
    const [existingSubscriptions] = await connection.query(
      'SELECT id FROM subscriptions WHERE client_id = ? ORDER BY created_at DESC LIMIT 1',
      [clientId]
    );

    let subscriptionId;
    if (existingSubscriptions.length) {
      subscriptionId = existingSubscriptions[0].id;
      await connection.query(
        `UPDATE subscriptions
         SET coach_id = ?, plan_id = ?, plan_name = ?, plan_type = ?, price = ?, currency = ?,
             start_date = ?, end_date = ?, status = 'active', notes = ?
         WHERE id = ?`,
        [req.user.id, plan?.id || null, planName, planType, planPrice, currency, startDate, endDate, notes || null, subscriptionId]
      );
    } else {
      const [subscriptionResult] = await connection.query(
        `INSERT INTO subscriptions
           (client_id, coach_id, plan_id, plan_name, plan_type, price, currency, start_date, end_date, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)${isPostgres ? ' RETURNING id' : ''}`,
        [clientId, req.user.id, plan?.id || null, planName, planType, planPrice, currency, startDate, endDate, notes || null]
      );
      subscriptionId = subscriptionResult.insertId;
    }

    const [paymentResult] = await connection.query(
      `INSERT INTO payments (client_id, coach_id, subscription_id, amount, currency, method, status, notes, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, NOW())${isPostgres ? ' RETURNING id' : ''}`,
      [clientId, req.user.id, subscriptionId, amount, currency, method, notes || null]
    );

    await connection.query(
      "UPDATE users SET status = 'active', approved_at = COALESCE(approved_at, NOW()), approved_by = COALESCE(approved_by, ?) WHERE id = ? AND role = 'client'",
      [req.user.id, clientId]
    );
    await logClientActivity(connection, {
      clientId,
      action: `Χειροκίνητη πληρωμή €${Number(amount).toFixed(2)} - Συνδρομή ενεργοποιήθηκε`,
      performedBy: req.user.id,
      details: { paymentId: paymentResult.insertId, subscriptionId, planName },
    });

    await connection.commit();
    try {
      await syncDiscordSubscriptionRole(connection, clientId);
    } catch (discordError) {
      console.error('Discord role sync after manual payment failed:', discordError.message);
    }
    if (plan?.id) await awardPoints(connection, { clientId, planId: plan.id, paymentId: paymentResult.insertId });
    await issueReceiptBestEffort(paymentResult.insertId);
    res.status(201).json({ message: 'Payment and subscription recorded', id: paymentResult.insertId, subscriptionId });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// --- Νέα πληρωμή (package-based): createManualPayment ---------------------------------

async function ensurePaymentActionColumns(connection) {
  if (isPostgres) return;
  for (const statement of [
    'ALTER TABLE payments ADD COLUMN idempotency_key VARCHAR(64) NULL',
    'ALTER TABLE payments ADD UNIQUE KEY idx_payments_idempotency (idempotency_key)',
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME' && error.code !== 'ER_DUP_KEYNAME') throw error;
    }
  }
}

function planTypeForMonths(months) {
  return months === 3 ? 'quarterly' : months === 6 ? 'semi_annual' : months === 12 ? 'annual' : months === 1 ? 'monthly' : 'custom';
}

// "Μετά τη λήξη της τρέχουσας" chains behind the furthest end_date among the
// client's active/expiring_soon subscriptions (so it also queues behind an
// already-queued upcoming payment). "Από σήμερα" starts immediately and
// forfeits any remaining days on the current subscription(s).
// Dates are kept as plain 'YYYY-MM-DD' strings from MySQL's own DATE_FORMAT
// the whole way through. Round-tripping a DATE column through `new Date(...)
// .toISOString()` shifts the value by a day on any server whose local
// timezone is ahead of UTC (e.g. Europe/Athens, UTC+2), since mysql2 returns
// DATE values at local midnight but toISOString() always renders in UTC.
async function resolvePaymentStartDate(connection, clientId, startMode) {
  const [[todayRow]] = await connection.query(isPostgres
    ? "SELECT CURRENT_DATE::text AS today"
    : "SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today");
  const today = todayRow.today;
  if (startMode === 'from_today') {
    await connection.query(
      `UPDATE subscriptions SET end_date = ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
       WHERE client_id = ? AND status IN ('active', 'expiring_soon') AND end_date > ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}`,
      [clientId]
    );
    return { startDate: today, startsImmediately: true };
  }
  const [[anchor]] = await connection.query(
    isPostgres
      ? `SELECT MAX(end_date)::text AS end_date FROM subscriptions
         WHERE client_id = ? AND status IN ('active', 'expiring_soon') AND end_date >= CURRENT_DATE`
      : `SELECT DATE_FORMAT(MAX(end_date), '%Y-%m-%d') AS end_date FROM subscriptions
         WHERE client_id = ? AND status IN ('active', 'expiring_soon') AND end_date >= CURDATE()`,
    [clientId]
  );
  const startDate = anchor?.end_date || today;
  return { startDate, startsImmediately: startDate <= today };
}

const paymentActionValidators = [
  body('packageId').isInt({ gt: 0 }).withMessage('Package id required'),
  body('months').isInt({ min: 1, max: 12 }).withMessage('Valid duration required'),
  body('startMode').isIn(['after_current', 'from_today']).withMessage('Valid start mode required'),
  body('customAmount').optional({ nullable: true, checkFalsy: true }).isFloat({ gt: 0 }).withMessage('Custom amount must be greater than 0'),
  body('reason').custom((value, { req }) => {
    const hasCustomAmount = req.body.customAmount != null && req.body.customAmount !== '';
    if (hasCustomAmount && !String(value || '').trim()) throw new Error('Reason required for a custom amount');
    return true;
  }),
  body('idempotencyKey').isString().isLength({ min: 8, max: 64 }).withMessage('Idempotency key required'),
];

// POST /clients/:id/payments/manual — coach/admin records a payment already
// received (cash or bank transfer) and activates the subscription immediately.
router.post('/:id/payments/manual', authorizeRoleOrPermission(['coach', 'admin'], 'approve_payments'), (req, res, next) => {
  paymentProofUpload.single('proof')(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.message });
    next();
  });
}, [
  ...paymentActionValidators,
  body('method').isIn(['cash', 'bank', 'bank_transfer']).withMessage('Valid payment method required'),
  body('paidAt').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('Valid paid date required'),
  body('note').optional({ nullable: true, checkFalsy: true }).isString().trim().isLength({ max: 500 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const { packageId, startMode, customAmount, reason, idempotencyKey, paidAt, note } = req.body;
    const durationMonths = Number(req.body.months);
    const method = req.body.method === 'bank' ? 'bank_transfer' : req.body.method;
    const hasCustomAmount = customAmount != null && customAmount !== '';

    const [clientRows] = await connection.query("SELECT id FROM users WHERE id = ? AND role = 'client' LIMIT 1", [clientId]);
    if (!clientRows.length) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    if (req.file?.mimetype !== 'application/pdf') {
      try {
        await optimizeUploadedImage(req.file, { maxWidth: 1600, quality: 82 });
      } catch {
        try { if (req.file?.path) fs.unlinkSync(req.file.path); } catch { /* best-effort cleanup */ }
        connection.release();
        return res.status(400).json({ message: 'Invalid payment proof image' });
      }
    }

    await ensurePackagesSchema(connection);
    await ensurePaymentProofColumns(connection);
    await ensurePaymentActionColumns(connection);

    const [[existing]] = await connection.query(
      'SELECT id, subscription_id FROM payments WHERE client_id = ? AND idempotency_key = ? LIMIT 1',
      [clientId, idempotencyKey]
    );
    if (existing) {
      connection.release();
      return res.status(200).json({ message: 'Η πληρωμή είχε ήδη καταχωρηθεί.', id: existing.id, subscriptionId: existing.subscription_id, idempotent: true });
    }

    const quote = await getPackageQuote(connection, Number(packageId), durationMonths);
    if (!quote) {
      connection.release();
      return res.status(400).json({ message: 'Μη έγκυρο πακέτο ή διάρκεια.' });
    }

    const amount = hasCustomAmount ? Number(customAmount) : quote.price;
    const priceCents = hasCustomAmount ? Math.round(Number(customAmount) * 100) : quote.priceCents;
    const planName = `${quote.package.name} · ${durationMonths === 1 ? '1 μήνας' : `${durationMonths} μήνες`}`;
    const features = [...quote.commonFeatures, ...quote.features];
    const coachId = req.user.id;

    await connection.beginTransaction();

    const { startDate, startsImmediately } = await resolvePaymentStartDate(connection, clientId, startMode);
    const [[period]] = await connection.query(
      isPostgres
        ? "SELECT (?::date + (? * INTERVAL '1 month'))::date::text AS end_date"
        : "SELECT DATE_FORMAT(DATE_ADD(?, INTERVAL ? MONTH), '%Y-%m-%d') AS end_date",
      [startDate, durationMonths]
    );
    const endDate = period.end_date;

    const [subscriptionResult] = await connection.query(
      `INSERT INTO subscriptions
         (client_id, coach_id, plan_id, plan_name, plan_type, price, currency, start_date, end_date, status,
          package_id, duration_months, price_cents, package_name_snapshot, features_snapshot)
       VALUES (?, ?, NULL, ?, ?, ?, 'EUR', ?, ?, 'active', ?, ?, ?, ?, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [clientId, coachId, planName, planTypeForMonths(durationMonths), amount, startDate, endDate,
        quote.package.id, durationMonths, priceCents, quote.package.name, JSON.stringify(features)]
    );

    const noteLines = [];
    if (note) noteLines.push(note);
    if (hasCustomAmount) noteLines.push(`Άλλο ποσό: ${reason}`);
    noteLines.push('Καταχωρήθηκε ως εγκεκριμένη από coach/admin (Παρελήφθη).');
    const proofUrl = req.file ? req.file.path.replace(/\\/g, '/') : null;

    const [paymentResult] = await connection.query(
      `INSERT INTO payments
         (client_id, coach_id, subscription_id, amount, currency, method, status, notes, paid_at,
          proof_url, proof_uploaded_at, package_id, duration_months, price_cents, package_name_snapshot, features_snapshot, idempotency_key)
       VALUES (?, ?, ?, ?, 'EUR', ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [clientId, coachId, subscriptionResult.insertId, amount, method, noteLines.join('\n'),
        paidAt || new Date(), proofUrl, proofUrl ? new Date() : null,
        quote.package.id, durationMonths, priceCents, quote.package.name, JSON.stringify(features), idempotencyKey]
    );

    await connection.query(
      "UPDATE users SET status = 'active', approved_at = COALESCE(approved_at, NOW()), approved_by = COALESCE(approved_by, ?) WHERE id = ? AND role = 'client'",
      [req.user.id, clientId]
    );

    await logClientActivity(connection, {
      clientId,
      action: `Χειροκίνητη πληρωμή €${amount.toFixed(2)} (${method === 'cash' ? 'Μετρητά' : 'Τραπεζικό έμβασμα'}) - ${planName}`,
      performedBy: req.user.id,
      details: { paymentId: paymentResult.insertId, subscriptionId: subscriptionResult.insertId, packageId: quote.package.id, durationMonths, startDate, endDate },
    });

    await connection.commit();

    try {
      await syncDiscordSubscriptionRole(connection, clientId);
    } catch (error) {
      console.error('Discord role sync after manual payment failed:', error.message);
    }
    await awardPoints(connection, { clientId, paymentId: paymentResult.insertId, planNameOverride: quote.package.name });
    await notifyUser(connection, clientId, {
      clientId,
      paymentId: paymentResult.insertId,
      type: 'payment_approved',
      title: 'Η πληρωμή σου καταχωρήθηκε',
      body: `${planName} · ${amount.toFixed(2)} € — η συνδρομή σου ${startsImmediately ? 'είναι ενεργή' : `ξεκινά στις ${new Date(startDate).toLocaleDateString('el-GR')}`}.`,
      linkUrl: '/client-billing',
    });
    connection.release();

    await issueReceiptBestEffort(paymentResult.insertId);

    res.status(201).json({
      message: 'Η πληρωμή καταχωρήθηκε',
      id: paymentResult.insertId,
      subscriptionId: subscriptionResult.insertId,
      startDate,
      endDate,
      status: 'completed',
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});


// Payments are accounting history. They are never deleted; use approve/reject for pending payments.
router.delete('/:id/payments/:paymentId', authorizeRole(['coach', 'admin']), async (_req, res) => {
  res.status(405).json({ message: 'Payments cannot be deleted. Use approval or rejection for pending payments.' });
});

router.delete('/:id/payments/:paymentId', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const [payments] = await connection.query(
      'SELECT id, amount FROM payments WHERE id = ? AND client_id = ? LIMIT 1',
      [paymentId, clientId]
    );
    if (!payments.length) return res.status(404).json({ message: 'Payment not found' });

    await connection.beginTransaction();
    await connection.query('DELETE FROM payments WHERE id = ? AND client_id = ?', [paymentId, clientId]);
    await logClientActivity(connection, {
      clientId,
      action: `Διαγραφή πληρωμής €${Number(payments[0].amount).toFixed(2)}`,
      performedBy: req.user.id,
      details: { paymentId },
    });
    await connection.commit();

    res.json({ message: 'Payment deleted' });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// GET/POST /clients/me/messages — client-side view/send for their own thread
// (declared before the /:id/messages wildcard routes below so "me" is never
// captured as an :id value)
router.get('/messages/inbox', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const isAssignedCoach = req.user.role === 'coach';
    const [rows] = await connection.query(
      `SELECT u.id AS client_id, u.full_name AS client_name, u.email AS client_email, u.profile_photo,
              MAX(m.created_at) AS last_message_at,
              ${isPostgres ? "(ARRAY_AGG(m.body ORDER BY m.created_at DESC))[1]" : "SUBSTRING_INDEX(GROUP_CONCAT(m.body ORDER BY m.created_at DESC SEPARATOR '\\n'), '\\n', 1)"} AS last_message,
              SUM(CASE WHEN m.sender_role = 'client' AND m.read_at IS NULL THEN 1 ELSE 0 END) AS unread_count
       FROM coach_clients cc
       INNER JOIN users u ON u.id = cc.client_id AND u.role = 'client'
       LEFT JOIN messages m ON m.client_id = u.id
       ${isAssignedCoach ? 'WHERE cc.coach_id = ?' : ''}
       GROUP BY u.id, u.full_name, u.email, u.profile_photo
       HAVING MAX(m.created_at) IS NOT NULL
       ${isPostgres
         ? "ORDER BY SUM(CASE WHEN m.sender_role = 'client' AND m.read_at IS NULL THEN 1 ELSE 0 END) DESC, MAX(m.created_at) DESC"
         : 'ORDER BY unread_count DESC, last_message_at DESC'}`,
      isAssignedCoach ? [req.user.id] : []
    );
    res.json(rows.map((row) => ({ ...row, unread_count: Number(row.unread_count || 0) })));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/me/messages', authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [rows] = await connection.query(
      'SELECT id, sender_role, body, read_at, created_at FROM messages WHERE client_id = ? ORDER BY created_at ASC',
      [req.user.id]
    );
    await connection.query(
      "UPDATE messages SET read_at = COALESCE(read_at, NOW()) WHERE client_id = ? AND sender_role = 'coach' AND read_at IS NULL",
      [req.user.id]
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/me/messages/unread-count', authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [[row]] = await connection.query(
      "SELECT COUNT(*) AS unread FROM messages WHERE client_id = ? AND sender_role = 'coach' AND read_at IS NULL",
      [req.user.id]
    );
    res.json({ unread: Number(row?.unread || 0) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/me/messages/coach', authorizeRole(['client']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [rows] = await connection.query(
      `SELECT u.id, u.full_name, u.email, u.profile_photo
       FROM coach_clients cc
       INNER JOIN users u ON u.id = cc.coach_id
       WHERE cc.client_id = ?
       ORDER BY cc.created_at DESC
       LIMIT 1`,
      [req.user.id]
    );
    res.json(rows[0] || null);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/me/messages/typing', authorizeRole(['client']), (req, res) => {
  setMessageTyping(req.user.id, {
    role: 'client',
    name: String(req.body?.name || 'Ο πελάτης').trim().slice(0, 100),
    isTyping: Boolean(req.body?.isTyping),
  });
  res.json({ ok: true });
});

router.get('/me/messages/typing', authorizeRole(['client']), (req, res) => {
  res.json({ typer: getMessageTyper(req.user.id, 'coach') });
});

router.post('/me/messages', authorizeRole(['client']), [
  body('message').isString().trim().isLength({ min: 1, max: 2000 })
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }
  if (req.files?.length || req.file || ['attachment', 'attachments', 'file', 'files', 'image', 'images'].some((key) => req.body?.[key] !== undefined)) {
    return res.status(400).json({ message: 'Οι πελάτες δεν μπορούν να στείλουν αρχεία στα μηνύματα.' });
  }
  if (/(data:image\/|<img\b|base64,)/i.test(req.body.message)) {
    return res.status(400).json({ message: 'Images are not supported in messages' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [coachRows] = await connection.query(
      'SELECT coach_id FROM coach_clients WHERE client_id = ? ORDER BY created_at DESC LIMIT 1',
      [req.user.id]
    );
    if (coachRows.length === 0) {
      return res.status(400).json({ message: 'No coach assigned yet' });
    }
    const coachId = coachRows[0].coach_id;
    const [[clientRow]] = await connection.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const clientName = clientRow?.full_name || 'πελάτη';

    const [messageResult] = await connection.query(
      `INSERT INTO messages (client_id, coach_id, sender_role, body) VALUES (?, ?, 'client', ?)`,
      [req.user.id, coachId, req.body.message.trim()]
    );
    await logActivity(connection, {
      clientId: req.user.id, category: 'message', type: 'message.received', actor: 'client', actorUserId: req.user.id,
      title: 'Νέο μήνυμα', status: 'pending', ref: { kind: 'message', id: messageResult.insertId },
    });
    await notifyUser(connection, coachId, {
      clientId: req.user.id,
      type: 'client_message',
      title: 'Νέο μήνυμα από πελάτη',
      body: req.body.message.trim(),
      title: `Μήνυμα από τον/την ${clientName}`,
      linkUrl: `/clients/${req.user.id}?tab=messages`
    });
    const [adminRows] = await connection.query(
      "SELECT id FROM users WHERE role = 'admin' AND is_active = 1 AND id <> ?",
      [coachId]
    );
    await Promise.all(adminRows.map((admin) => notifyUser(connection, admin.id, {
      clientId: req.user.id,
      type: 'client_message',
      title: 'Νέο μήνυμα από πελάτη',
      body: req.body.message.trim(),
      title: `Μήνυμα από τον/την ${clientName}`,
      linkUrl: `/clients/${req.user.id}?tab=messages`
    })));

    res.status(201).json({ message: 'Message sent' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// GET/POST /clients/:id/messages — coach-side view/send for one client's thread
// Files are collected by reference from the existing upload tables. Nothing is
// copied into messages, and this route is intentionally unavailable to clients.
router.get('/:id/files', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    res.json(await getClientFiles(connection, clientId));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// POST /clients/:id/files — coach/admin uploads a document or photo into this
// client's folder (same uploads/media/... convention used for registration
// and weekly-update intake files). The client cannot reach this endpoint —
// uploading from the Profile tab is coach/admin-only, per spec.
const profileDocumentUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = path.join('uploads', 'media', 'documents', String(req.params.id));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e6)}${ext}`);
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const isPhoto = /^image\/(jpeg|png|webp)$/.test(file.mimetype);
    const isPdf = file.mimetype === 'application/pdf';
    (isPhoto || isPdf) ? cb(null, true) : cb(new Error('Only JPG/PNG/WEBP or a PDF are allowed'));
  },
}).single('file');

router.post('/:id/files', authorizeRole(['coach', 'admin']), (req, res) => {
  profileDocumentUpload(req, res, async (uploadError) => {
    if (uploadError) return res.status(400).json({ message: uploadError.message || 'Upload failed' });
    if (!req.file) return res.status(400).json({ message: 'No file provided' });

    const connection = await pool.getConnection();
    try {
      const clientId = Number(req.params.id);
      const access = await canAccessClientActivity(connection, req.user, clientId);
      if (!access.allowed) return res.status(access.status).json({ message: access.message });

      if (req.file.mimetype !== 'application/pdf') {
        try {
          await optimizeUploadedImage(req.file, { maxWidth: 1600, quality: 82 });
        } catch {
          try { fs.unlinkSync(req.file.path); } catch { /* best-effort cleanup */ }
          return res.status(400).json({ message: 'Invalid image file' });
        }
      }

      const fileType = req.file.mimetype === 'application/pdf' ? 'pdf' : 'photo';
      const fileUrl = `/${path.join('uploads', 'media', 'documents', String(clientId), req.file.filename).replace(/\\/g, '/')}`;
      await connection.query(
        'INSERT INTO client_intake_files (client_id, file_url, file_type, original_name) VALUES (?, ?, ?, ?)',
        [clientId, fileUrl, fileType, req.file.originalname]
      );
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'profile.file_uploaded',
        title: 'Νέο αρχείο ανέβηκε', detail: req.file.originalname,
      });
      res.status(201).json({ message: 'Το αρχείο ανέβηκε.' });
    } catch (error) {
      console.error(error);
      res.status(500).json({ message: 'Server error' });
    } finally {
      connection.release();
    }
  });
});

// GET /clients/:id/profile — aggregated read model for the Profile tab.
router.get('/:id/profile', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    const profile = await getClientProfile(clientId, { connection });
    if (!profile) return res.status(404).json({ message: 'Client not found' });
    res.json(profile);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// PUT /clients/:id/profile — updateClientProfile: personal info + goal/target
// weight. Every changed field is written to the activity/audit log with its
// old → new value.
// Plan editors use this focused read model. Allergies belong to nutrition;
// injuries/pain belong to training. Medication stays on the profile only.
router.get('/:id/health-flags', authorizeRole(['coach', 'admin', 'moderator']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });
    res.json({ flags: await getClientHealthFlags(connection, clientId) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/:id/profile', authorizeRole(['coach', 'admin', 'moderator']), [
  body('fullName').optional().notEmpty(),
  body('email').optional().isEmail(),
  body('phone').optional({ nullable: true }).isString(),
  body('dateOfBirth').optional({ nullable: true }).isString(),
  body('gender').optional({ nullable: true, checkFalsy: true }).isIn(['male', 'female', 'other']),
  body('city').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('discordId').optional({ nullable: true }).isString(),
  body('fitnessGoal').optional({ nullable: true }).isString(),
  body('targetWeightKg').optional({ nullable: true, checkFalsy: true }).isNumeric(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  if (req.body.dateOfBirth !== undefined) {
    const normalized = normalizeDateOfBirth(req.body.dateOfBirth);
    if (req.body.dateOfBirth !== '' && req.body.dateOfBirth !== null && !normalized) {
      return res.status(400).json({ message: 'Date of birth must use dd/mm/yyyy or yyyy-mm-dd.' });
    }
    req.body.dateOfBirth = normalized;
  }

  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensureClientDetailColumns(connection);
    const before = await getClientProfile(clientId, { connection });
    if (!before) return res.status(404).json({ message: 'Client not found' });

    const userUpdates = [];
    const userValues = [];
    if (req.body.fullName !== undefined) { userUpdates.push('full_name = ?'); userValues.push(req.body.fullName); }
    if (req.body.email !== undefined) { userUpdates.push('email = ?'); userValues.push(req.body.email); }
    if (userUpdates.length) {
      userValues.push(clientId);
      await connection.query(`UPDATE users SET ${userUpdates.join(', ')} WHERE id = ? AND role = 'client'`, userValues);
    }

    const fieldMap = {
      phone: 'phone', dateOfBirth: 'date_of_birth', gender: 'gender', city: 'city',
      discordId: 'discord_id', fitnessGoal: 'fitness_goal', targetWeightKg: 'target_weight_kg',
    };
    const updates = [];
    const values = [];
    for (const [bodyKey, column] of Object.entries(fieldMap)) {
      if (req.body[bodyKey] !== undefined) {
        updates.push(`${column} = ?`);
        values.push(req.body[bodyKey] === '' ? null : req.body[bodyKey]);
      }
    }
    if (!updates.length && !userUpdates.length) return res.status(400).json({ message: 'No updates provided' });
    if (updates.length) {
      values.push(clientId);
      await connection.query(`UPDATE clients SET ${updates.join(', ')} WHERE user_id = ?`, values);
    }

    const beforeByField = {
      fullName: before.basic.fullName, email: before.basic.email, phone: before.basic.phone,
      dateOfBirth: before.basic.dateOfBirth, gender: before.basic.gender, city: before.basic.city,
      discordId: before.basic.discordId, fitnessGoal: before.goal.fitnessGoal, targetWeightKg: before.goal.targetWeightKg,
    };
    for (const key of ['fullName', 'email', ...Object.keys(fieldMap)]) {
      if (req.body[key] === undefined) continue;
      const oldValue = beforeByField[key];
      const newValue = req.body[key] === '' ? null : req.body[key];
      if (String(oldValue ?? '') === String(newValue ?? '')) continue;
      if (key === 'targetWeightKg') {
        await logProfileChange(connection, {
          clientId, performedBy: req.user.id, type: 'profile.goal_weight',
          title: `Στόχος βάρους: ${oldValue ?? '—'} → ${newValue ?? '—'} kg`,
        });
      } else {
        await logProfileChange(connection, {
          clientId, performedBy: req.user.id, type: `profile.${key}`,
          title: `${PROFILE_FIELD_LABELS[key] || key} ενημερώθηκε`,
          detail: `${oldValue ?? '—'} → ${newValue ?? '—'}`,
        });
      }
    }

    res.json({ message: 'Το προφίλ ενημερώθηκε.', profile: await getClientProfile(clientId, { connection }) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// PUT /clients/:id/settings — updateClientSettings: update day, coach,
// reminders, cycle-protocol visibility, eshop access. Saves immediately;
// every changed field is written to the audit log.
router.put('/:id/settings', authorizeRole(['coach', 'admin', 'moderator']), [
  body('updateDay').optional({ nullable: true }).isInt({ min: 1, max: 6 }),
  body('coachId').optional({ nullable: true }).isInt(),
  body('reminderEnabled').optional().isBoolean(),
  body('cycleProtocolVisible').optional().isBoolean(),
  body('eshopAccess').optional().isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensureClientDetailColumns(connection);
    const before = await getClientProfile(clientId, { connection });
    if (!before) return res.status(404).json({ message: 'Client not found' });

    if (req.body.updateDay !== undefined && Number(req.body.updateDay) !== Number(before.settings.updateDayOfWeek)) {
      const day = Number(req.body.updateDay);
      await connection.query(
        isPostgres
          ? `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, next_due_date)
             VALUES (?, ?, 'weekly', ?, ?)
             ON CONFLICT (coach_id, client_id) DO UPDATE
             SET coach_id = EXCLUDED.coach_id,
                 frequency = EXCLUDED.frequency,
                 day_of_week = EXCLUDED.day_of_week,
                 next_due_date = EXCLUDED.next_due_date`
          : `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, next_due_date)
             VALUES (?, ?, 'weekly', ?, ?)
             ON DUPLICATE KEY UPDATE day_of_week = VALUES(day_of_week), next_due_date = VALUES(next_due_date)`,
        [before.settings.coachId || req.user.id, clientId, day, nextDateForWeekday(day)]
      );
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'settings.update_day',
        title: `Ημέρα update: ${updateDayLabel(before.settings.updateDayOfWeek)} → ${updateDayLabel(day)}`,
      });
    }

    if (req.body.reminderEnabled !== undefined && Boolean(req.body.reminderEnabled) !== Boolean(before.settings.reminderEnabled)) {
      await connection.query(
        isPostgres
          ? `INSERT INTO update_schedule (coach_id, client_id, frequency, reminder_enabled)
             VALUES (?, ?, 'weekly', ?)
             ON CONFLICT (coach_id, client_id) DO UPDATE
             SET coach_id = EXCLUDED.coach_id,
                 frequency = EXCLUDED.frequency,
                 reminder_enabled = EXCLUDED.reminder_enabled`
          : `INSERT INTO update_schedule (coach_id, client_id, frequency, reminder_enabled)
             VALUES (?, ?, 'weekly', ?)
             ON DUPLICATE KEY UPDATE reminder_enabled = VALUES(reminder_enabled)`,
        [before.settings.coachId || req.user.id, clientId, req.body.reminderEnabled ? 1 : 0]
      );
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'settings.reminder',
        title: `Υπενθύμιση update: ${req.body.reminderEnabled ? 'Ενεργή' : 'Ανενεργή'}`,
      });
    }

    if (req.body.coachId !== undefined && Number(req.body.coachId) !== Number(before.settings.coachId)) {
      const [[newCoach]] = await connection.query("SELECT full_name FROM users WHERE id = ? AND role IN ('coach', 'admin') LIMIT 1", [req.body.coachId]);
      if (!newCoach) return res.status(400).json({ message: 'Coach not found' });
      await connection.query("UPDATE coach_clients SET status = 'inactive' WHERE client_id = ? AND status = 'active'", [clientId]);
      await connection.query(
        isPostgres
          ? `INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, 'active')
             ON CONFLICT (coach_id, client_id) DO UPDATE SET status = 'active'`
          : `INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, 'active')
             ON DUPLICATE KEY UPDATE status = 'active'`,
        [req.body.coachId, clientId]
      );
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'settings.coach',
        title: `Coach: ${before.settings.coachName || '—'} → ${newCoach.full_name}`,
      });
    }

    if (req.body.cycleProtocolVisible !== undefined && Boolean(req.body.cycleProtocolVisible) !== Boolean(before.settings.cycleProtocolVisible)) {
      await connection.query('UPDATE clients SET cycle_protocol_visible_to_client = ? WHERE user_id = ?', [req.body.cycleProtocolVisible ? 1 : 0, clientId]);
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'settings.cycle_protocol_visible',
        title: `Cycle Protocol ορατό στον πελάτη: ${req.body.cycleProtocolVisible ? 'Ναι' : 'Όχι'}`,
      });
    }

    if (req.body.eshopAccess !== undefined && Boolean(req.body.eshopAccess) !== Boolean(before.settings.eshopAccess)) {
      await connection.query('UPDATE clients SET eshop_access = ? WHERE user_id = ?', [req.body.eshopAccess ? 1 : 0, clientId]);
      await logProfileChange(connection, {
        clientId, performedBy: req.user.id, type: 'settings.eshop_access',
        title: `Πρόσβαση στο eshop: ${req.body.eshopAccess ? 'Ναι' : 'Όχι'}`,
      });
    }

    res.json({ message: 'Οι ρυθμίσεις αποθηκεύτηκαν.', profile: await getClientProfile(clientId, { connection }) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id/messages', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [rows] = await connection.query(
      'SELECT id, sender_role, body, read_at, created_at FROM messages WHERE client_id = ? ORDER BY created_at ASC',
      [req.params.id]
    );
    await connection.query(
      "UPDATE messages SET read_at = COALESCE(read_at, NOW()) WHERE client_id = ? AND sender_role = 'client' AND read_at IS NULL",
      [req.params.id]
    );
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/:id/messages/unread-count', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [[row]] = await connection.query(
      "SELECT COUNT(*) AS unread FROM messages WHERE client_id = ? AND sender_role = 'client' AND read_at IS NULL",
      [req.params.id]
    );
    res.json({ unread: Number(row?.unread || 0) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:id/messages/typing', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), (req, res) => {
  setMessageTyping(req.params.id, {
    role: 'coach',
    name: String(req.body?.name || 'Ο coach').trim().slice(0, 100),
    isTyping: Boolean(req.body?.isTyping),
  });
  res.json({ ok: true });
});

router.get('/:id/messages/typing', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), (req, res) => {
  res.json({ typer: getMessageTyper(req.params.id, 'client') });
});

router.post('/:id/messages', authorizeRoleOrPermission(['coach', 'admin'], 'messages'), [
  body('message').isString().trim().isLength({ min: 1, max: 2000 })
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }
  if (/(data:image\/|<img\b|base64,)/i.test(req.body.message)) {
    return res.status(400).json({ message: 'Images are not supported in messages' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureMessagesSchema(connection);
    const [[coachRow]] = await connection.query('SELECT full_name FROM users WHERE id = ?', [req.user.id]);
    const coachName = coachRow?.full_name || 'coach';
    const [messageResult] = await connection.query(
      `INSERT INTO messages (client_id, coach_id, sender_role, body) VALUES (?, ?, 'coach', ?)`,
      [req.params.id, req.user.id, req.body.message.trim()]
    );
    await logActivity(connection, {
      clientId: Number(req.params.id), category: 'message', type: 'message.sent', actor: 'coach', actorUserId: req.user.id,
      title: 'Απάντηση coach', status: 'done', ref: { kind: 'message', id: messageResult.insertId },
    });
    await connection.query(
      `UPDATE activity_events
       SET status = 'done'
       WHERE client_id = ? AND category = 'message' AND status = 'pending'`,
      [req.params.id],
    );
    await notifyUser(connection, req.params.id, {
      type: 'coach_message',
      title: 'Νέο μήνυμα από τον coach',
      body: req.body.message.trim(),
      title: `Μήνυμα από τον/την ${coachName}`,
      linkUrl: '/client-messages'
    });

    res.status(201).json({ message: 'Message sent' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// POST /clients/:id/assign-training-template — copy a template into this client's
// active plan. The template itself is only ever read here, never modified.
router.post('/:id/assign-training-template', authorizeRole(['coach', 'admin']), [
  body('templateId').isInt()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    const template = await getFullTrainingTemplate(connection, req.body.templateId);
    if (!template) return res.status(404).json({ message: 'Template not found' });

    const [clientRows] = await connection.query('SELECT full_name FROM users WHERE id = ?', [req.params.id]);
    if (!clientRows.length) return res.status(404).json({ message: 'Client not found' });
    const clientName = clientRows[0].full_name || '';

    await connection.beginTransaction();

    const [existing] = await connection.query(
      "SELECT id FROM training_plans WHERE client_id = ? AND status = 'active' ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      [req.params.id]
    );
    if (existing[0]?.id) {
      await connection.query("UPDATE training_plans SET status = 'archived' WHERE id = ?", [existing[0].id]);
    }

    const [result] = await connection.query(
      `INSERT INTO training_plans
        (coach_id, client_id, template_id, title, description, duration_weeks, difficulty, is_template, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active')`,
      [
        req.user.id,
        req.params.id,
        template.id,
        clientName ? `${template.title} - ${clientName}` : template.title,
        template.description || null,
        template.days_per_week || null,
        template.level || 'intermediate',
      ]
    );

    await insertTrainingPlanDays(connection, result.insertId, template.days || []);
    await logClientActivity(connection, {
      clientId: Number(req.params.id),
      action: 'Training plan assigned',
      performedBy: req.user.id,
      details: `Template: ${template.title}`,
    });

    await connection.commit();
    res.status(201).json({ message: 'Template assigned', planId: result.insertId });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// POST /clients/:id/assign-nutrition-template — same as above, for nutrition
router.post('/:id/assign-nutrition-template', authorizeRole(['coach', 'admin']), [
  body('templateId').isInt()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    const template = await getFullNutritionTemplate(connection, req.body.templateId);
    if (!template) return res.status(404).json({ message: 'Template not found' });

    const [clientRows] = await connection.query('SELECT full_name FROM users WHERE id = ?', [req.params.id]);
    if (!clientRows.length) return res.status(404).json({ message: 'Client not found' });
    const clientName = clientRows[0].full_name || '';

    await connection.beginTransaction();

    const [existing] = await connection.query(
      "SELECT id FROM nutrition_plans WHERE client_id = ? AND status = 'active' ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      [req.params.id]
    );
    if (existing[0]?.id) {
      await connection.query("UPDATE nutrition_plans SET status = 'archived' WHERE id = ?", [existing[0].id]);
    }

    const [result] = await connection.query(
      `INSERT INTO nutrition_plans
        (coach_id, client_id, template_id, title, description, daily_calories, protein_g, carbs_g, fat_g, is_template, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active')`,
      [
        req.user.id,
        req.params.id,
        template.id,
        clientName ? `${template.title} - ${clientName}` : template.title,
        template.description || null,
        template.daily_calories || null,
        template.protein_g || null,
        template.carbs_g || null,
        template.fat_g || null,
      ]
    );

    await insertNutritionPlanMeals(connection, result.insertId, template.meals || []);
    await logClientActivity(connection, {
      clientId: Number(req.params.id),
      action: 'Nutrition plan assigned',
      performedBy: req.user.id,
      details: `Template: ${template.title}`,
    });

    await connection.commit();
    res.status(201).json({ message: 'Template assigned', planId: result.insertId });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// POST /clients — create client and optionally assign to coach
router.post('/', authorizeRole(['coach', 'admin']), [
  body('email').isEmail().withMessage('Valid email required'),
  body('password').isLength({ min: 6 }).withMessage('Password min 6 characters'),
  body('fullName').notEmpty().withMessage('Full name required')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const {
    email, password, fullName,
    phone, gender, dateOfBirth, heightCm, weightKg,
    fitnessGoal, medicalNotes,
    emergencyContactName, emergencyContactPhone
  } = req.body;

  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    await connection.beginTransaction();

    const [existing] = await connection.query(
      'SELECT id FROM users WHERE email = ?', [email]
    );
    if (existing.length > 0) {
      await connection.rollback();
      connection.release();
      return res.status(400).json({ message: 'Email already registered' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const [userResult] = await connection.query(
      'INSERT INTO users (email, password, full_name, role) VALUES (?, ?, ?, "client")',
      [email, hashedPassword, fullName]
    );
    const userId = userResult.insertId;

    await connection.query(
      `INSERT INTO clients
         (user_id, phone, gender, date_of_birth, height_cm, weight_kg,
          fitness_goal, medical_notes, emergency_contact_name, emergency_contact_phone)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, phone || null, gender || null, dateOfBirth || null,
       heightCm || null, weightKg || null, fitnessGoal || null,
       medicalNotes || null, emergencyContactName || null, emergencyContactPhone || null]
    );

    // Auto-assign to the creating coach
    if (req.user.role === 'coach') {
      await connection.query(
        'INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, "active")',
        [req.user.id, userId]
      );
    }

    await logClientActivity(connection, {
      clientId: userId,
      action: 'Client created',
      performedBy: req.user.id,
      details: `Client: ${fullName}`,
    });

    await connection.commit();
    connection.release();

    res.status(201).json({ message: 'Client created successfully', id: userId });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// Creates one reusable test account. It remains clearly marked as demo and is never
// included in the normal client-registration flow.
router.post('/demo', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();
  const email = 'demo.client@coachapp.test';
  const password = 'Demo123!';
  try {
    await ensureClientDetailColumns(connection);
    await ensureOnboardingSchema(connection);
    await connection.beginTransaction();
    const [existing] = await connection.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    let clientId = existing[0]?.id;
    if (!clientId) {
      const passwordHash = await bcrypt.hash(password, 10);
      const [created] = await connection.query(
        "INSERT INTO users (email, password, full_name, role, is_active, status) VALUES (?, ?, ?, 'client', 1, 'active')",
        [email, passwordHash, 'Demo Client']
      );
      clientId = created.insertId;
    } else {
      await connection.query("UPDATE users SET full_name = ?, is_active = 1, status = 'active' WHERE id = ?", ['Demo Client', clientId]);
    }
    await connection.query(
      isPostgres
        ? `INSERT INTO clients
           (user_id, phone, date_of_birth, height_cm, weight_kg, target_weight_kg, fitness_goal, medical_notes, is_demo, demo_updates_enabled)
           VALUES (?, '+30 690 000 0000', '1992-06-15', 178, 75, 70, 'Fat loss', 'Demo profile for testing', 1, 1)
           ON CONFLICT (user_id) DO UPDATE SET
             phone = EXCLUDED.phone, date_of_birth = EXCLUDED.date_of_birth,
             height_cm = EXCLUDED.height_cm, weight_kg = EXCLUDED.weight_kg,
             target_weight_kg = EXCLUDED.target_weight_kg, fitness_goal = EXCLUDED.fitness_goal,
             medical_notes = EXCLUDED.medical_notes, is_demo = 1, demo_updates_enabled = 1`
        : `INSERT INTO clients
         (user_id, phone, date_of_birth, height_cm, weight_kg, target_weight_kg, fitness_goal, medical_notes, is_demo, demo_updates_enabled)
       VALUES (?, '+30 690 000 0000', '1992-06-15', 178, 75, 70, 'Απώλεια λίπους', 'Demo profile for testing', 1, 1)
       ON DUPLICATE KEY UPDATE
         phone = VALUES(phone), date_of_birth = VALUES(date_of_birth), height_cm = VALUES(height_cm),
         weight_kg = VALUES(weight_kg), target_weight_kg = VALUES(target_weight_kg),
         fitness_goal = VALUES(fitness_goal), medical_notes = VALUES(medical_notes),
         is_demo = 1, demo_updates_enabled = 1`,
      [clientId]
    );
    await connection.query(
      isPostgres
        ? `INSERT INTO onboarding_forms
           (client_id, goal, level, available_days, injuries, dietary_restrictions, additional_notes,
            date_of_birth, age, height_cm, weight_kg, update_day, submitted_at)
           VALUES (?, 'Fat loss', 'Intermediate', '3-4', 'None', 'None', 'Demo profile for testing',
                   '1992-06-15', 34, 178, 75, 1, NOW())
           ON CONFLICT (client_id) DO UPDATE SET
             goal = EXCLUDED.goal, level = EXCLUDED.level, available_days = EXCLUDED.available_days,
             injuries = EXCLUDED.injuries, dietary_restrictions = EXCLUDED.dietary_restrictions,
             additional_notes = EXCLUDED.additional_notes, date_of_birth = EXCLUDED.date_of_birth,
             age = EXCLUDED.age, height_cm = EXCLUDED.height_cm, weight_kg = EXCLUDED.weight_kg,
             update_day = EXCLUDED.update_day, submitted_at = NOW()`
        : `INSERT INTO onboarding_forms
         (client_id, goal, level, available_days, injuries, dietary_restrictions, additional_notes,
          date_of_birth, age, height_cm, weight_kg, update_day, submitted_at)
       VALUES (?, 'Απώλεια λίπους', 'Μέτριος', '3-4', 'Καμία', 'Καμία', 'Demo στοιχεία για δοκιμές.',
               '1992-06-15', 34, 178, 75, 1, NOW())
       ON DUPLICATE KEY UPDATE
         goal = VALUES(goal), level = VALUES(level), available_days = VALUES(available_days),
         injuries = VALUES(injuries), dietary_restrictions = VALUES(dietary_restrictions),
         additional_notes = VALUES(additional_notes), date_of_birth = VALUES(date_of_birth), age = VALUES(age),
         height_cm = VALUES(height_cm), weight_kg = VALUES(weight_kg), update_day = VALUES(update_day), submitted_at = NOW()`,
      [clientId]
    );
    await connection.query(
      isPostgres
        ? `INSERT INTO client_onboarding
           (client_id, goal, date_of_birth, age, height_cm, update_day, onboarding_completed, completed_at)
           VALUES (?, 'Fat loss', '1992-06-15', 34, 178, 1, 1, NOW())
           ON CONFLICT (client_id) DO UPDATE SET
             goal = EXCLUDED.goal, date_of_birth = EXCLUDED.date_of_birth, age = EXCLUDED.age,
             height_cm = EXCLUDED.height_cm, update_day = EXCLUDED.update_day,
             onboarding_completed = 1, completed_at = NOW()`
        : `INSERT INTO client_onboarding
         (client_id, goal, date_of_birth, age, height_cm, update_day, onboarding_completed, completed_at)
       VALUES (?, 'Απώλεια λίπους', '1992-06-15', 34, 178, 1, 1, NOW())
       ON DUPLICATE KEY UPDATE
         goal = VALUES(goal), date_of_birth = VALUES(date_of_birth), age = VALUES(age), height_cm = VALUES(height_cm),
         update_day = VALUES(update_day), onboarding_completed = 1, completed_at = NOW()`,
      [clientId]
    );
    const coachId = req.user.role === 'coach' ? req.user.id : await getDefaultCoachId(connection);
    if (coachId) await connection.query(
      isPostgres
        ? "INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, 'active') ON CONFLICT (coach_id, client_id) DO UPDATE SET status = 'active'"
        : 'INSERT INTO coach_clients (coach_id, client_id, status) VALUES (?, ?, "active") ON DUPLICATE KEY UPDATE coach_id = VALUES(coach_id), status = "active"',
      [coachId, clientId]
    );
    if (coachId) await connection.query(
      isPostgres
        ? `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
           VALUES (?, ?, 'weekly', 1, 0, CURRENT_DATE)
           ON CONFLICT (coach_id, client_id) DO UPDATE SET day_of_week = 1, reminder_enabled = 0, next_due_date = CURRENT_DATE`
        : `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
           VALUES (?, ?, 'weekly', 1, 0, CURDATE())
           ON DUPLICATE KEY UPDATE coach_id = VALUES(coach_id), day_of_week = 1, reminder_enabled = 0`,
      [coachId, clientId]
    );
    await connection.commit();
    res.status(201).json({ id: clientId, email, password, message: 'Demo client is ready.' });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ message: 'Could not create demo client.' });
  } finally {
    connection.release();
  }
});

// POST /clients/:id/approve-payment — manual bank transfer approval
router.post('/:id/approve-payment', authorizeRoleOrPermission(['coach', 'admin'], 'approve_payments'), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureNotificationsSchema(connection);
    await ensurePaymentProofColumns(connection);
    const { ensureSubscriptionPlanIdColumn } = await import('./register.js');
    await ensureSubscriptionPlanIdColumn(connection);

    const clientId = Number(req.params.id);
    const paymentId = req.body?.paymentId ? Number(req.body.paymentId) : null;
    const [clients] = await connection.query(
      "SELECT id, full_name, email FROM users WHERE id = ? AND role = 'client' LIMIT 1",
      [clientId]
    );

    if (!clients.length) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    const [payments] = await connection.query(
      `SELECT p.id, p.subscription_id, p.amount, p.currency, p.method, p.status, p.proof_url, p.package_id, p.duration_months, p.price_cents, p.package_name_snapshot,
              p.offer_id, p.coupon_id, p.discount_amount_cents, s.plan_type, s.plan_id
       FROM payments p
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
       WHERE p.client_id = ? AND p.status = 'pending' AND (? IS NULL OR p.id = ?)
       ORDER BY p.proof_uploaded_at DESC, p.created_at DESC
       LIMIT 1`,
      [clientId, paymentId, paymentId]
    );

    if (!payments.length) {
      connection.release();
      return res.status(400).json({ message: 'Δεν υπάρχει εκκρεμής πληρωμή για έγκριση.' });
    }

    await connection.beginTransaction();

    await connection.query(
      `UPDATE payments
       SET status = 'completed', paid_at = NOW(), notes = CONCAT(COALESCE(notes, ''), '\nΕγκρίθηκε χειροκίνητα από coach/admin.')
       WHERE id = ?`,
      [payments[0].id]
    );

    if (payments[0].offer_id || payments[0].coupon_id) {
      const { confirmOfferAndCouponForPayment } = await import('../lib/offer-reservations.js');
      await confirmOfferAndCouponForPayment(connection, { ...payments[0], client_id: clientId, client_email: clients[0].email });
    }

    if (payments[0].subscription_id) {
      const monthsByPlanType = { monthly: 1, quarterly: 3, semi_annual: 6, annual: 12, custom: 1 };
      const months = Number(payments[0].duration_months) || monthsByPlanType[payments[0].plan_type] || 1;
      const [currentSubscriptions] = await connection.query(
        `SELECT end_date
         FROM subscriptions
         WHERE client_id = ?
           AND id <> ?
           AND status IN ('active', 'expiring_soon')
           AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
           AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
         ORDER BY end_date DESC
         LIMIT 1`,
        [clientId, payments[0].subscription_id]
      );
      const currentEndDate = currentSubscriptions[0]?.end_date || null;
      await connection.query(
        isPostgres
          ? `UPDATE subscriptions
             SET start_date = CASE WHEN ? IS NULL THEN CURRENT_DATE ELSE (?::date + INTERVAL '1 day')::date END,
                 end_date = (CASE WHEN ? IS NULL THEN CURRENT_DATE ELSE (?::date + INTERVAL '1 day')::date END + (? * INTERVAL '1 month'))::date,
                 status = 'active'
             WHERE id = ?`
          : `UPDATE subscriptions
             SET start_date = CASE WHEN ? IS NULL THEN CURDATE() ELSE DATE_ADD(?, INTERVAL 1 DAY) END,
                 end_date = DATE_ADD(CASE WHEN ? IS NULL THEN CURDATE() ELSE DATE_ADD(?, INTERVAL 1 DAY) END, INTERVAL ? MONTH),
                 status = 'active'
             WHERE id = ?`,
        [currentEndDate, currentEndDate, currentEndDate, currentEndDate, months, payments[0].subscription_id]
      );
    }

    await connection.query(
      "UPDATE users SET status = 'active', approved_at = NOW(), approved_by = ? WHERE id = ?",
      [req.user.id, clientId]
    );

    await notifyUser(connection, clientId, {
      clientId,
      paymentId: payments[0].id,
      type: 'payment_approved',
      title: 'Η πληρωμή σου εγκρίθηκε',
      body: 'Η συνδρομή σου είναι ενεργή. Τα προγράμματα και το progress ξεκλειδώθηκαν.',
      linkUrl: '/client-dashboard',
    });

    await notifyCoaches(connection, {
      clientId,
      paymentId: payments[0].id,
      type: 'payment_approved',
      title: 'Πληρωμή εγκρίθηκε',
      body: `${clients[0].full_name || clients[0].email} ενεργοποιήθηκε χειροκίνητα.`,
      linkUrl: `/clients/${clientId}`,
    });

    await connection.query(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE client_id = ? AND payment_id = ? AND type IN (?, ?)',
      [clientId, payments[0].id, 'payment_proof_uploaded', 'payment_request_created']
    );
    await logClientActivity(connection, {
      clientId,
      action: 'Payment approved',
      performedBy: req.user.id,
      details: `Payment #${payments[0].id} approved`,
    });
    await connection.query(
      `UPDATE activity_events
       SET status = 'done'
       WHERE client_id = ? AND category = 'payment' AND ref_kind = 'payment' AND ref_id = ? AND status = 'pending'`,
      [clientId, String(payments[0].id)],
    );

    await connection.commit();
    try {
      await syncDiscordSubscriptionRole(connection, clientId);
    } catch (discordError) {
      console.error('Discord role sync after payment approval failed:', discordError.message);
    }
    if (payments[0].package_id) {
      const quote = await getPackageQuote(connection, payments[0].package_id, payments[0].duration_months, { visibleOnly: false, includeDeleted: true });
      if (quote) {
        const { getPointsPerEuro } = await import('../lib/pricing.js');
        const pointsPerEuro = await getPointsPerEuro(connection);
        const points = payments[0].price_cents ? Math.round((Number(payments[0].price_cents) / 100) * pointsPerEuro) : quote.points;
        await awardPoints(connection, { clientId, paymentId: payments[0].id, pointsOverride: points, planNameOverride: payments[0].package_name_snapshot || quote.package.name });
      }
    } else if (payments[0].plan_id) await awardPoints(connection, { clientId, planId: payments[0].plan_id, paymentId: payments[0].id });
    connection.release();

    await issueReceiptBestEffort(payments[0].id);

    res.json({
      message: 'Η πληρωμή εγκρίθηκε και ο πελάτης ενεργοποιήθηκε.',
      clientId,
      paymentId: payments[0].id,
      status: 'active',
    });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /clients/:id — update client profile
router.post('/:id/reject-payment', authorizeRoleOrPermission(['coach', 'admin'], 'approve_payments'), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureNotificationsSchema(connection);
    await ensurePaymentProofColumns(connection);

    const clientId = Number(req.params.id);
    const paymentId = Number(req.body?.paymentId);
    if (!paymentId) {
      connection.release();
      return res.status(400).json({ message: 'Payment id required' });
    }

    const [clients] = await connection.query(
      "SELECT id, full_name, email FROM users WHERE id = ? AND role = 'client' LIMIT 1",
      [clientId]
    );
    if (!clients.length) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    const [payments] = await connection.query(
      `SELECT id, subscription_id, amount, currency, method, status
       FROM payments
       WHERE id = ? AND client_id = ? AND status = 'pending'
       LIMIT 1`,
      [paymentId, clientId]
    );
    if (!payments.length) {
      connection.release();
      return res.status(400).json({ message: 'Δεν υπάρχει εκκρεμής πληρωμή για απόρριψη.' });
    }

    await connection.beginTransaction();

    await connection.query(
      `UPDATE payments
       SET status = 'failed', notes = CONCAT(COALESCE(notes, ''), '\nΑπορρίφθηκε χειροκίνητα από coach/admin.')
       WHERE id = ?`,
      [paymentId]
    );

    if (payments[0].subscription_id) {
      await connection.query(
        "UPDATE subscriptions SET status = 'cancelled' WHERE id = ?",
        [payments[0].subscription_id]
      );
    }

    await refreshClientPaymentStatus(connection, clientId);

    await notifyUser(connection, clientId, {
      clientId,
      paymentId,
      type: 'payment_rejected',
      title: 'Η πληρωμή σου απορρίφθηκε',
      body: 'Ο coach απέρριψε την πληρωμή. Μπορείς να ανεβάσεις νέο αποδεικτικό ή να επικοινωνήσεις μαζί του για διόρθωση.',
      linkUrl: '/client-billing',
    });

    await notifyCoaches(connection, {
      clientId,
      paymentId,
      type: 'payment_rejected',
      title: 'Πληρωμή απορρίφθηκε',
      body: `${clients[0].full_name || clients[0].email} παραμένει σε κατάσταση πληρωμής μετά την απόρριψη.`,
      linkUrl: `/clients/${clientId}`,
    });

    await connection.query(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE client_id = ? AND payment_id = ? AND type IN (?, ?)',
      [clientId, paymentId, 'payment_proof_uploaded', 'payment_request_created']
    );
    await logClientActivity(connection, {
      clientId,
      action: 'Payment rejected',
      performedBy: req.user.id,
      details: `Payment #${paymentId} rejected`,
    });
    await connection.query(
      `UPDATE activity_events
       SET status = 'problem'
       WHERE client_id = ? AND category = 'payment' AND ref_kind = 'payment' AND ref_id = ? AND status = 'pending'`,
      [clientId, String(paymentId)],
    );

    await connection.commit();
    connection.release();

    res.json({ message: 'Η πληρωμή απορρίφθηκε.', clientId, paymentId });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

async function changeSubscriptionLifecycle(req, res, action) {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const access = await canAccessClientActivity(connection, req.user, clientId);
    if (!access.allowed) return res.status(access.status).json({ message: access.message });

    await ensureSubscriptionPauseSchema(connection);
    const [[subscription]] = await connection.query(
      `SELECT id, status, end_date, paused_remaining_days
       FROM subscriptions
       WHERE client_id = ? AND status IN ('active', 'expiring_soon', 'paused')
       ORDER BY created_at DESC LIMIT 1`,
      [clientId]
    );
    if (!subscription) return res.status(404).json({ message: 'No active or paused subscription found.' });

    if (action === 'pause') {
      if (!['active', 'expiring_soon'].includes(subscription.status)) return res.status(400).json({ message: 'Only an active subscription can be paused.' });
      const [[remaining]] = await connection.query(
        isPostgres
          ? "SELECT GREATEST(0, (?::date - CURRENT_DATE)) AS days"
          : 'SELECT GREATEST(0, DATEDIFF(?, CURDATE())) AS days',
        [subscription.end_date]
      );
      await connection.query(
        `UPDATE subscriptions
         SET status = 'paused', paused_at = NOW(), paused_remaining_days = ?
         WHERE id = ?`,
        [Number(remaining?.days || 0), subscription.id]
      );
    }

    if (action === 'resume') {
      if (subscription.status !== 'paused') return res.status(400).json({ message: 'Only a paused subscription can be resumed.' });
      const days = Math.max(0, Number(subscription.paused_remaining_days || 0));
      await connection.query(
        isPostgres
          ? `UPDATE subscriptions
             SET status = 'active', start_date = CURRENT_DATE, end_date = (CURRENT_DATE + (? * INTERVAL '1 day'))::date,
                 paused_at = NULL, paused_remaining_days = NULL
             WHERE id = ?`
          : `UPDATE subscriptions
             SET status = 'active', start_date = CURDATE(), end_date = DATE_ADD(CURDATE(), INTERVAL ? DAY),
                 paused_at = NULL, paused_remaining_days = NULL
             WHERE id = ?`,
        [days, subscription.id]
      );
    }

    if (action === 'cancel') {
      await connection.query(
        `UPDATE subscriptions
         SET status = 'cancelled', cancelled_at = NOW(), paused_at = NULL, paused_remaining_days = NULL
         WHERE id = ?`,
        [subscription.id]
      );
    }

    await refreshClientPaymentStatus(connection, clientId);
    const lifecycleCopy = action === 'pause'
      ? { title: 'Η συνδρομή σου μπήκε σε πάγωμα', body: 'Οι υπόλοιπες ημέρες διατηρούνται και η πρόσβαση θα επανέλθει μόλις ο coach την ενεργοποιήσει ξανά.' }
      : action === 'resume'
        ? { title: 'Η συνδρομή σου ενεργοποιήθηκε ξανά', body: 'Η πρόσβαση στα προγράμματά σου είναι διαθέσιμη.' }
        : { title: 'Η συνδρομή σου διακόπηκε', body: 'Η πρόσβαση στα προγράμματά σου έχει τεθεί σε παύση. Μπορείς να δεις τις διαθέσιμες επιλογές ανανέωσης.' };
    await notifyUser(connection, clientId, {
      clientId,
      type: `subscription_${action}`,
      title: lifecycleCopy.title,
      body: lifecycleCopy.body,
      linkUrl: '/client-billing',
    });
    await logClientActivity(connection, {
      clientId,
      action: action === 'pause' ? 'Subscription paused' : action === 'resume' ? 'Subscription resumed' : 'Subscription cancelled',
      performedBy: req.user.id,
      details: { subscriptionId: subscription.id },
    });
    try {
      await syncDiscordSubscriptionRole(connection, clientId);
    } catch (discordError) {
      console.error(`Discord sync after subscription ${action} failed:`, discordError.message);
    }
    res.json({ success: true, status: action === 'pause' ? 'paused' : action === 'resume' ? 'active' : 'cancelled' });
  } catch (error) {
    console.error(`Subscription ${action} failed:`, error);
    res.status(500).json({ message: 'Could not update subscription.' });
  } finally {
    connection.release();
  }
}

router.post('/:id/subscription/cancel', authorizeRole(['coach', 'admin']), (req, res) => changeSubscriptionLifecycle(req, res, 'cancel'));

router.put('/:id/demo-mode', authorizeRole(['coach', 'admin']), [
  body('enabled').isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureClientDetailColumns(connection);
    const [rows] = await connection.query(
      `SELECT c.is_demo, cc.coach_id, u.discord_id
       FROM clients c
       INNER JOIN users u ON u.id = c.user_id
       LEFT JOIN coach_clients cc ON cc.client_id = c.user_id
       WHERE c.user_id = ? LIMIT 1`,
      [req.params.id]
    );
    if (!rows.length || !rows[0].is_demo) return res.status(404).json({ message: 'Demo client not found.' });
    if (req.user.role === 'coach' && Number(rows[0].coach_id) !== Number(req.user.id)) return res.status(403).json({ message: 'Access denied.' });
    const enabled = req.body.enabled === true;
    await connection.query('UPDATE clients SET demo_updates_enabled = ? WHERE user_id = ?', [enabled ? 1 : 0, req.params.id]);
    res.json({ enabled, message: enabled ? 'Demo updates enabled.' : 'Demo updates disabled.' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Could not update demo mode.' });
  } finally {
    connection.release();
  }
});

// Lets an admin individually let a client through the maintenance-mode gate
// (e.g. during an emergency "coming soon" window) without granting them any
// other staff-only access.
router.put('/:id/maintenance-access', authorizeRole(['admin']), [
  body('enabled').isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureMaintenanceSchema(connection);
    const enabled = req.body.enabled === true;
    const [result] = await connection.query(
      "UPDATE users SET maintenance_access = ? WHERE id = ? AND role = 'client'",
      [enabled ? 1 : 0, req.params.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Client not found.' });
    res.json({ enabled });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Could not update maintenance access.' });
  } finally {
    connection.release();
  }
});

// Demo-only control for testing the expired-subscription experience without
// affecting any real client account.
router.post('/:id/demo-subscription/expire', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureClientDetailColumns(connection);
    await ensureClientActivityLogSchema(connection);
    const clientId = Number(req.params.id);
    const [rows] = await connection.query(
      `SELECT c.is_demo, cc.coach_id, u.discord_id
       FROM clients c
       INNER JOIN users u ON u.id = c.user_id
       LEFT JOIN coach_clients cc ON cc.client_id = c.user_id
       WHERE c.user_id = ? LIMIT 1`,
      [clientId]
    );
    if (!rows.length || !rows[0].is_demo) return res.status(404).json({ message: 'Demo client not found.' });
    if (req.user.role === 'coach' && Number(rows[0].coach_id) !== Number(req.user.id)) return res.status(403).json({ message: 'Access denied.' });

    const [result] = await connection.query(
      `UPDATE subscriptions
       SET status = 'expired', end_date = ${isPostgres ? "CURRENT_DATE - INTERVAL '1 day'" : 'DATE_SUB(CURDATE(), INTERVAL 1 DAY)'}
       WHERE client_id = ? AND status IN ('active', 'expiring_soon')
         AND start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}`,
      [clientId]
    );
    await connection.query(
      "UPDATE users SET status = 'expired' WHERE id = ? AND role = 'client'",
      [clientId]
    );
    let discordRoleRemoved = false;
    if (rows[0].discord_id) {
      try {
        const roleId = await getActiveRoleId();
        if (roleId) {
          await removeRole(rows[0].discord_id, roleId);
          discordRoleRemoved = true;
        }
      } catch (discordError) {
        console.error('Demo subscription Discord role removal failed:', discordError.message);
      }
    }

    await logClientActivity(connection, {
      clientId,
      action: result.affectedRows ? 'Demo subscription expired' : 'Demo Discord access synced',
      performedBy: req.user.id,
      details: result.affectedRows ? 'Expired manually for subscription-state testing.' : 'Removed active Discord role for expired demo subscription.',
    });
    res.json({ success: true, expired: Boolean(result.affectedRows), discordRoleRemoved, message: result.affectedRows ? 'Demo subscription is now expired.' : 'Demo Discord access was synced.' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Could not expire demo subscription.' });
  } finally {
    connection.release();
  }
});

router.post('/:id/demo-subscription/sync-discord', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const clientId = Number(req.params.id);
    const [rows] = await connection.query(
      `SELECT c.is_demo, cc.coach_id
       FROM clients c
       LEFT JOIN coach_clients cc ON cc.client_id = c.user_id
       WHERE c.user_id = ? LIMIT 1`,
      [clientId]
    );
    if (!rows.length || !rows[0].is_demo) return res.status(404).json({ message: 'Demo client not found.' });
    if (req.user.role === 'coach' && Number(rows[0].coach_id) !== Number(req.user.id)) return res.status(403).json({ message: 'Access denied.' });

    const result = await syncDiscordSubscriptionRole(connection, clientId);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Demo Discord access sync failed:', error);
    res.status(500).json({ message: 'Could not sync demo Discord access.' });
  } finally {
    connection.release();
  }
});

router.put('/:id', authorizeRole(['coach', 'admin', 'moderator']), [
  body('email').optional().isEmail(),
  body('fullName').optional().notEmpty()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    // Verify client exists and coach has access
    const [rows] = await connection.query(
      `SELECT u.id, u.is_active, cc.coach_id
       FROM users u
       LEFT JOIN coach_clients cc ON cc.client_id = u.id
       WHERE u.id = ? AND u.role = 'client'`,
      [req.params.id]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    if (req.user.role === 'coach' && rows[0].coach_id !== req.user.id) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    await connection.beginTransaction();

    const { fullName, email, bio, isActive } = req.body;

    if (fullName || email || bio !== undefined || isActive !== undefined) {
      const updates = [];
      const values = [];

      if (fullName) { updates.push('full_name = ?'); values.push(fullName); }
      if (email)    { updates.push('email = ?');     values.push(email); }
      if (bio !== undefined) { updates.push('bio = ?'); values.push(bio); }
      if (isActive !== undefined) { updates.push('is_active = ?'); values.push(isActive ? 1 : 0); }

      if (updates.length > 0) {
        values.push(req.params.id);
        await connection.query(
          `UPDATE users SET ${updates.join(', ')} WHERE id = ?`, values
        );
      }
    }

    const {
      phone, gender, dateOfBirth, heightCm, weightKg,
      fitnessGoal, medicalNotes, coachNotes, emergencyContactName, emergencyContactPhone
    } = req.body;

    await connection.query(
      `INSERT INTO clients (user_id, phone, gender, date_of_birth, height_cm, weight_kg,
         fitness_goal, medical_notes, coach_notes, emergency_contact_name, emergency_contact_phone)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         phone = COALESCE(VALUES(phone), phone),
         gender = COALESCE(VALUES(gender), gender),
         date_of_birth = COALESCE(VALUES(date_of_birth), date_of_birth),
         height_cm = COALESCE(VALUES(height_cm), height_cm),
         weight_kg = COALESCE(VALUES(weight_kg), weight_kg),
         fitness_goal = COALESCE(VALUES(fitness_goal), fitness_goal),
         medical_notes = COALESCE(VALUES(medical_notes), medical_notes),
         coach_notes = COALESCE(VALUES(coach_notes), coach_notes),
         emergency_contact_name = COALESCE(VALUES(emergency_contact_name), emergency_contact_name),
         emergency_contact_phone = COALESCE(VALUES(emergency_contact_phone), emergency_contact_phone)`,
      [req.params.id, phone || null, gender || null, dateOfBirth || null,
       heightCm || null, weightKg || null, fitnessGoal || null,
       medicalNotes || null, coachNotes || null, emergencyContactName || null, emergencyContactPhone || null]
    );

    const clientId = Number(req.params.id);
    if (isActive !== undefined && Boolean(rows[0].is_active) !== Boolean(isActive)) {
      await logClientActivity(connection, {
        clientId,
        action: 'Client status changed',
        performedBy: req.user.id,
        details: isActive ? 'Status: active' : 'Status: inactive',
      });
    }

    if ([fullName, email, bio, phone, gender, dateOfBirth, heightCm, weightKg, fitnessGoal, medicalNotes, coachNotes, emergencyContactName, emergencyContactPhone].some((value) => value !== undefined)) {
      await logClientActivity(connection, {
        clientId,
        action: 'Personal information updated',
        performedBy: req.user.id,
      });
    }

    const justDeactivated = isActive !== undefined && Boolean(rows[0].is_active) !== Boolean(isActive) && !isActive;
    let discordIdToRevoke = null;
    if (justDeactivated) {
      const [discordRows] = await connection.query('SELECT discord_id FROM users WHERE id = ?', [clientId]);
      discordIdToRevoke = discordRows[0]?.discord_id || null;
    }

    await connection.commit();
    connection.release();

    if (discordIdToRevoke) {
      try {
        const roleId = await getActiveRoleId();
        if (roleId) await removeRole(discordIdToRevoke, roleId);
      } catch (error) {
        console.error('Discord role removal on deactivate failed:', error.message);
      }
    }

    res.json({ message: 'Client updated successfully' });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// PUT /clients/:id/update-day — update weekly check-in day from admin/coach
router.put('/:id/update-day', authorizeRole(['coach', 'admin']), [
  body('updateDay').isInt({ min: 0, max: 6 }).withMessage('Valid update day required')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    await ensureQuestionnaireSchema(connection);
    const clientId = Number(req.params.id);
    const updateDay = Number(req.body.updateDay);

    const [rows] = await connection.query(
      `SELECT u.id, COALESCE(cc.coach_id, us.coach_id, ?) AS coach_id
       FROM users u
       LEFT JOIN coach_clients cc ON cc.client_id = u.id
       LEFT JOIN update_schedule us ON us.client_id = u.id
       WHERE u.id = ? AND u.role = 'client'
       LIMIT 1`,
      [req.user.id, clientId]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    if (req.user.role === 'coach' && rows[0].coach_id !== req.user.id) {
      connection.release();
      return res.status(403).json({ message: 'Access denied' });
    }

    const coachId = rows[0].coach_id || req.user.id;
    const nextDueDate = nextDateForWeekday(updateDay);

    await connection.beginTransaction();
    await connection.query(
      `INSERT INTO onboarding_forms (client_id, update_day)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE update_day = VALUES(update_day)`,
      [clientId, updateDay]
    );
    await connection.query(
      `INSERT INTO update_schedule (coach_id, client_id, frequency, day_of_week, reminder_enabled, next_due_date)
       VALUES (?, ?, 'weekly', ?, 1, ?)
       ON DUPLICATE KEY UPDATE day_of_week = VALUES(day_of_week), next_due_date = VALUES(next_due_date), reminder_enabled = 1`,
      [coachId, clientId, updateDay, nextDueDate]
    );
    await syncUpdateDayQuestionnaireAnswer(connection, clientId, updateDay);
    await connection.commit();
    connection.release();

    res.json({ message: 'Update day changed', updateDay, nextUpdateDate: nextDueDate });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /clients/:id — admin only, permanent delete of client and related data
router.delete('/:id', authorizeRole(['admin']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureClientSoftDeleteColumns(connection);
    const clientId = Number(req.params.id);
    const [rows] = await connection.query(
      `SELECT u.id, c.deleted_at
       FROM users u
       LEFT JOIN clients c ON c.user_id = u.id
       WHERE u.id = ? AND u.role = 'client'`,
      [clientId]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Client not found' });
    }

    if (rows[0].deleted_at) {
      connection.release();
      return res.status(400).json({ message: 'Client is already in trash' });
    }

    await connection.beginTransaction();
    const [updateResult] = await connection.query(
      `UPDATE clients
       SET deleted_at = NOW(), deleted_by = ?
       WHERE user_id = ? AND deleted_at IS NULL`,
      [req.user.id, clientId]
    );

    // Some legacy client users predate the clients profile row. Create the
    // minimal profile record so they follow the same soft-delete lifecycle.
    if (updateResult.affectedRows === 0) {
      await connection.query(
        `INSERT INTO clients (user_id, deleted_at, deleted_by)
         VALUES (?, NOW(), ?)`,
        [clientId, req.user.id]
      );
    }
    await logClientActivity(connection, {
      clientId,
      action: 'Μεταφορά στον Κάδο',
      performedBy: req.user.id,
    });

    await connection.commit();
    connection.release();
    res.json({ message: 'Client moved to trash' });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/:id/restore', authorizeRole(['coach', 'admin']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureClientSoftDeleteColumns(connection);
    const clientId = Number(req.params.id);
    const [result] = await connection.query(
      `UPDATE clients
       SET deleted_at = NULL, deleted_by = NULL
       WHERE user_id = ? AND deleted_at IS NOT NULL`,
      [clientId]
    );

    if (result.affectedRows === 0) {
      connection.release();
      return res.status(404).json({ message: 'Trashed client not found' });
    }

    await logClientActivity(connection, {
      clientId,
      action: 'Επαναφορά από τον Κάδο',
      performedBy: req.user.id,
    });

    connection.release();
    res.json({ message: 'Client restored from trash' });
  } catch (error) {
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.delete('/:id/permanent', authorizeRole(['admin']), async (req, res) => {
  const connection = await pool.getConnection();

  try {
    await ensureOnboardingSchema(connection);
    await ensureClientSoftDeleteColumns(connection);
    const clientId = Number(req.params.id);

    const [rows] = await connection.query(
      `SELECT u.id
       FROM users u
       INNER JOIN clients c ON c.user_id = u.id
       WHERE u.id = ? AND u.role = 'client' AND c.deleted_at IS NOT NULL`,
      [clientId]
    );

    if (rows.length === 0) {
      connection.release();
      return res.status(404).json({ message: 'Trashed client not found' });
    }

    const ignoreDelete = async (sql, values) => {
      try {
        await connection.query(sql, values);
      } catch (error) {
        if (!['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error.code)) throw error;
      }
    };

    await connection.beginTransaction();

    await logClientActivity(connection, {
      clientId,
      action: 'Client deleted',
      performedBy: req.user.id,
      details: 'Permanent deletion requested',
    });

    await ignoreDelete('DELETE FROM weekly_update_photos WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM progress_photos WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM payments WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM subscriptions WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM weekly_updates WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM progress_updates WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM update_schedule WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM onboarding_forms WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM client_onboarding WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM coach_clients WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM social_links WHERE user_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM training_plans WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM nutrition_plans WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM workout_logs WHERE client_id = ?', [clientId]);
    await ignoreDelete('DELETE FROM notifications WHERE user_id = ? OR client_id = ?', [clientId, clientId]);
    await ignoreDelete('DELETE FROM clients WHERE user_id = ?', [clientId]);
    await connection.query("DELETE FROM users WHERE id = ? AND role = 'client'", [clientId]);

    await connection.commit();
    connection.release();
    res.json({ message: 'Client permanently deleted' });
  } catch (error) {
    await connection.rollback();
    connection.release();
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

export default router;
