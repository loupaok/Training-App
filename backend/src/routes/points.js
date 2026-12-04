import express from 'express';
import crypto from 'crypto';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { wcRequest, createCoupon, getCoupon, deleteCoupon } from '../lib/woocommerce.js';
import { sendMail } from '../lib/mailer.js';
import { logActivity } from '../lib/client-activity-log.js';
import { isDoublePointsActive } from '../lib/marketing-automation.js';

const router = express.Router();

export async function ensurePointsSchema(connection) {
  // PostgreSQL is provisioned by the one-time migration, not MySQL DDL.
  if (isPostgres) return;
  await connection.query(`
    CREATE TABLE IF NOT EXISTS points_settings (
      id INT DEFAULT 1 PRIMARY KEY,
      points_per_euro INT DEFAULT 100,
      euro_per_points INT DEFAULT 100,
      coupon_expiry_days INT DEFAULT 30,
      min_points_redeem INT DEFAULT 100,
      max_discount_percent INT DEFAULT 50,
      cashback_percent DECIMAL(5,2) NOT NULL DEFAULT 5.00,
      weekly_update_points INT NOT NULL DEFAULT 100,
      weekly_streak_bonus_points INT NOT NULL DEFAULT 200,
      early_renewal_days INT NOT NULL DEFAULT 7,
      early_renewal_points INT NOT NULL DEFAULT 1000,
      loyalty_3_month_points INT NOT NULL DEFAULT 600,
      loyalty_6_month_points INT NOT NULL DEFAULT 1200,
      loyalty_9_month_points INT NOT NULL DEFAULT 1800,
      loyalty_12_month_points INT NOT NULL DEFAULT 2400,
      birthday_points INT NOT NULL DEFAULT 1500,
      referral_points INT NOT NULL DEFAULT 1000,
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  await connection.query(
    'INSERT IGNORE INTO points_settings (id, points_per_euro, euro_per_points) VALUES (1, 1, 100)'
  );
  try {
    await connection.query('ALTER TABLE points_settings ADD COLUMN shop_url VARCHAR(500) NULL');
  } catch (error) {
    if (error.code !== 'ER_DUP_FIELDNAME') throw error;
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS client_points (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      total_points INT DEFAULT 0,
      used_points INT DEFAULT 0,
      available_points INT GENERATED ALWAYS AS (total_points - used_points) STORED,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE KEY unique_client (client_id)
    )
  `);

  await connection.query(`
    CREATE TABLE IF NOT EXISTS points_transactions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      client_id INT NOT NULL,
      type ENUM('earned', 'redeemed', 'expired', 'adjusted') NOT NULL,
      points INT NOT NULL,
      description VARCHAR(255),
      reference_id INT NULL,
      reference_type VARCHAR(50) NULL,
      coupon_code VARCHAR(100) NULL,
      wc_coupon_id INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  for (const statement of [
    'ALTER TABLE points_settings ADD COLUMN cashback_percent DECIMAL(5,2) NOT NULL DEFAULT 5.00',
    'ALTER TABLE points_settings ADD COLUMN weekly_update_points INT NOT NULL DEFAULT 100',
    'ALTER TABLE points_settings ADD COLUMN weekly_streak_bonus_points INT NOT NULL DEFAULT 200',
    'ALTER TABLE points_settings ADD COLUMN early_renewal_days INT NOT NULL DEFAULT 7',
    'ALTER TABLE points_settings ADD COLUMN early_renewal_points INT NOT NULL DEFAULT 1000',
    'ALTER TABLE points_settings ADD COLUMN loyalty_3_month_points INT NOT NULL DEFAULT 600',
    'ALTER TABLE points_settings ADD COLUMN loyalty_6_month_points INT NOT NULL DEFAULT 1200',
    'ALTER TABLE points_settings ADD COLUMN loyalty_9_month_points INT NOT NULL DEFAULT 1800',
    'ALTER TABLE points_settings ADD COLUMN loyalty_12_month_points INT NOT NULL DEFAULT 2400',
    'ALTER TABLE points_settings ADD COLUMN birthday_points INT NOT NULL DEFAULT 1500',
    'ALTER TABLE points_settings ADD COLUMN referral_points INT NOT NULL DEFAULT 1000',
    "ALTER TABLE points_transactions ADD COLUMN coupon_expires_at DATETIME NULL",
    "ALTER TABLE points_transactions ADD COLUMN coupon_status ENUM('active', 'used', 'expired', 'invalid') NULL",
    "ALTER TABLE points_transactions ADD COLUMN coupon_checked_at DATETIME NULL",
  ]) {
    try {
      await connection.query(statement);
    } catch (error) {
      if (error.code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
}

// Best-effort points award — called after a payment is recorded as completed
// (manual entry or bank-transfer approval). Never throws: a points-system
// hiccup must not undo or fail the payment it's attached to.
async function awardRulePoints(connection, { clientId, points, referenceType, referenceId, description, title = 'Κέρδισες πόντους!' }) {
  const doublePoints = await isDoublePointsActive(connection);
  const reward = Math.max(0, Math.round(Number(points) || 0)) * (doublePoints ? 2 : 1);
  if (!reward) return false;
  if (doublePoints) description = `${description} (x2 — ενεργή προσφορά διπλών πόντων)`;
  const [existing] = await connection.query(
    `SELECT id FROM points_transactions WHERE client_id = ? AND reference_type = ? AND reference_id ${isPostgres ? 'IS NOT DISTINCT FROM' : '<=>'} ? LIMIT 1`,
    [clientId, referenceType, referenceId ?? null],
  );
  if (existing.length) return false;
  if (isPostgres) {
    await connection.query(
      `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
       ON CONFLICT (client_id) DO UPDATE SET total_points = client_points.total_points + EXCLUDED.total_points`,
      [clientId, reward],
    );
  } else {
    await connection.query(
      `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE total_points = total_points + ?`,
      [clientId, reward, reward],
    );
  }
  await connection.query(
    `INSERT INTO points_transactions (client_id, type, points, description, reference_id, reference_type)
     VALUES (?, 'earned', ?, ?, ?, ?)`, [clientId, reward, description, referenceId ?? null, referenceType],
  );
  const { notifyUser } = await import('./clients.js');
  await notifyUser(connection, clientId, {
    clientId, type: 'points_earned', title: `🎯 ${title}`,
    body: `${description} +${reward} πόντοι.`, linkUrl: '/client-points',
  });
  await logActivity(connection, {
    clientId, category: 'points', type: 'points.awarded', actor: 'system',
    title: `+${reward} πόντοι`, detail: description, status: 'done',
    meta: { points: reward, referenceType, referenceId },
  });
  return true;
}

export async function awardLoyaltyMilestones(connection, clientId, settings = null) {
  if (!settings) {
    await ensurePointsSchema(connection);
    [[settings]] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
  }
  if (!settings?.is_active) return;
  const [subscriptions] = await connection.query(
    `SELECT start_date, end_date FROM subscriptions
     WHERE client_id = ? AND status IN ('active', 'expiring_soon', 'expired')
     ORDER BY start_date ASC, end_date ASC`, [clientId],
  );
  let chainStart = null;
  let chainEnd = null;
  for (const subscription of subscriptions) {
    const start = new Date(subscription.start_date);
    const end = new Date(Math.min(new Date(subscription.end_date).getTime(), Date.now()));
    if (!chainStart || start.getTime() > chainEnd.getTime() + 86400000) { chainStart = start; chainEnd = end; }
    else if (end > chainEnd) chainEnd = end;
  }
  if (!chainStart || !chainEnd) return;
  for (const [months, points] of [[3, settings.loyalty_3_month_points], [6, settings.loyalty_6_month_points], [9, settings.loyalty_9_month_points], [12, settings.loyalty_12_month_points]]) {
    const threshold = new Date(chainStart);
    threshold.setMonth(threshold.getMonth() + months);
    if (chainEnd >= threshold) await awardRulePoints(connection, {
      clientId, points, referenceType: `loyalty_milestone:${chainStart.toISOString().slice(0, 10)}`, referenceId: months,
      description: `Bonus συνέπειας ${months} μηνών χωρίς διακοπή`, title: 'Bonus συνέπειας!',
    });
  }
}

async function awardCashbackPoints(connection, { clientId, paymentId, planNameOverride = null }) {
  await ensurePointsSchema(connection);
  const [[settings]] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
  if (!settings?.is_active) return;
  const [[payment]] = await connection.query(
    `SELECT p.amount, p.created_at, p.subscription_id, s.plan_name
     FROM payments p LEFT JOIN subscriptions s ON s.id = p.subscription_id
     WHERE p.id = ? AND p.client_id = ? LIMIT 1`, [paymentId, clientId],
  );
  if (!payment) return;
  // One euro of cashback equals 100 points. For a percentage P this reduces
  // to amount × P: 105 € × 5 = 525 points.
  const reward = Math.round(Number(payment.amount || 0) * Number(settings.cashback_percent || 0));
  await awardRulePoints(connection, {
    clientId, points: reward, referenceType: 'payment', referenceId: paymentId,
    description: `Επιστροφή ${Number(settings.cashback_percent).toLocaleString('el-GR')}% από πληρωμή ${planNameOverride || payment.plan_name || 'συνδρομής'}`,
  });
  const [[previous]] = await connection.query(
    `SELECT end_date FROM subscriptions WHERE client_id = ? AND id <> ?
     AND status IN ('active', 'expiring_soon') ORDER BY end_date DESC LIMIT 1`,
    [clientId, payment.subscription_id || 0],
  );
  if (previous?.end_date) {
    const daysEarly = Math.floor((new Date(previous.end_date).getTime() - new Date(payment.created_at).getTime()) / 86400000);
    if (daysEarly >= Number(settings.early_renewal_days || 7)) await awardRulePoints(connection, {
      clientId, points: settings.early_renewal_points, referenceType: 'early_renewal', referenceId: paymentId,
      description: `Bonus έγκαιρης ανανέωσης (${daysEarly} ημέρες πριν τη λήξη)`, title: 'Έγκαιρη ανανέωση!',
    });
  }
  await awardLoyaltyMilestones(connection, clientId, settings);
}

export async function awardPoints(connection, { clientId, planId, paymentId, pointsOverride = null, planNameOverride = null }) {
  try {
    if (paymentId) {
      await awardCashbackPoints(connection, { clientId, paymentId, planNameOverride });
      return;
    }
    if (!planId && !Number.isFinite(Number(pointsOverride))) return;
    await ensurePointsSchema(connection);
    const [plans] = planId ? await connection.query('SELECT name, points_reward FROM pricing_plans WHERE id = ?', [planId]) : [[]];
    const baseReward = Number.isFinite(Number(pointsOverride)) ? Number(pointsOverride) : (Number(plans[0]?.points_reward) || 0);
    const doublePoints = await isDoublePointsActive(connection);
    const reward = baseReward * (doublePoints ? 2 : 1);
    if (reward <= 0) return;
    if (paymentId) {
      const [[existing]] = await connection.query(
        "SELECT id FROM points_transactions WHERE reference_type = 'payment' AND reference_id = ? LIMIT 1",
        [paymentId],
      );
      if (existing) return;
    }

    if (isPostgres) {
      await connection.query(
        `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
         ON CONFLICT (client_id) DO UPDATE SET total_points = client_points.total_points + EXCLUDED.total_points`,
        [clientId, reward]
      );
    } else {
      await connection.query(
        `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE total_points = total_points + ?`,
        [clientId, reward, reward]
      );
    }
    await connection.query(
      `INSERT INTO points_transactions (client_id, type, points, description, reference_id, reference_type)
       VALUES (?, 'earned', ?, ?, ?, 'payment')`,
      [clientId, reward, `Πληρωμή ${plans[0]?.name || ''}`.trim(), paymentId || null]
    );

    const { notifyUser } = await import('./clients.js');
    await notifyUser(connection, clientId, {
      clientId,
      type: 'points_earned',
      title: '🎯 Κέρδισες πόντους!',
      body: `Κέρδισες ${reward} πόντους από την πληρωμή "${plans[0]?.name || ''}".`.trim(),
      linkUrl: '/client-points',
    });
  } catch (error) {
    console.error('Points award failed:', error);
  }
}

export async function awardWeeklyUpdatePoints(connection, { clientId, updateId, weekStart, timely = false }) {
  try {
    // Late updates remain visible to the coach, but never earn points or add to a streak.
    if (!timely) return { awarded: false, points: 0, streak: 0, nextBonusIn: null, nextStreakBonusPoints: 0 };
    await ensurePointsSchema(connection);
    const [[settings]] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
    if (!settings?.is_active) return { awarded: false, points: 0, streak: 0, nextBonusIn: null, nextStreakBonusPoints: 0 };
    const [updates] = await connection.query(
      'SELECT id, week_start FROM weekly_updates WHERE client_id = ? AND is_timely = 1 ORDER BY week_start DESC, id DESC LIMIT 4',
      [clientId],
    );
    let streak = 0;
    let expected = new Date(weekStart);
    for (const update of updates) {
      const actual = new Date(update.week_start);
      if (actual.toISOString().slice(0, 10) !== expected.toISOString().slice(0, 10)) break;
      streak += 1;
      expected.setDate(expected.getDate() - 7);
    }
    const fourthInStreak = streak > 0 && streak % 4 === 0;
    const basePoints = Math.max(0, Number(settings.weekly_update_points) || 0);
    const bonusPoints = fourthInStreak ? Math.max(0, Number(settings.weekly_streak_bonus_points) || 0) : 0;
    const baseAwarded = await awardRulePoints(connection, {
      clientId,
      points: basePoints,
      referenceType: 'weekly_update', referenceId: updateId,
      description: 'Έγκαιρο και ολοκληρωμένο εβδομαδιαίο update',
      title: 'Το update σου ολοκληρώθηκε!',
    });
    const bonusAwarded = bonusPoints > 0 && await awardRulePoints(connection, {
      clientId,
      points: bonusPoints,
      referenceType: 'weekly_update_streak', referenceId: updateId,
      description: 'Bonus 4 συνεχόμενων έγκαιρων εβδομαδιαίων updates',
      title: 'Bonus συνέπειας!',
    });
    return {
      awarded: Boolean(baseAwarded || bonusAwarded),
      points: (baseAwarded ? basePoints : 0) + (bonusAwarded ? bonusPoints : 0),
      streak,
      nextBonusIn: fourthInStreak ? 4 : Math.max(0, 4 - (streak % 4)),
      nextStreakBonusPoints: Math.max(0, Number(settings.weekly_streak_bonus_points) || 0),
      bonusAwarded: Boolean(bonusAwarded),
    };
  } catch (error) {
    console.error('Weekly update points award failed:', error);
    return { awarded: false, points: 0, streak: 0, nextBonusIn: null, nextStreakBonusPoints: 0 };
  }
}

export async function awardBirthdayPoints(connection, { clientId, year }) {
  try {
    await ensurePointsSchema(connection);
    const [[settings]] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
    if (!settings?.is_active) return;
    await awardRulePoints(connection, {
      clientId, points: settings.birthday_points, referenceType: 'birthday', referenceId: year,
      description: 'Δώρο γενεθλίων από την SP Team', title: 'Χρόνια πολλά!',
    });
  } catch (error) { console.error('Birthday points award failed:', error); }
}

router.get('/settings', async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const [rows] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
    connection.release();
    res.json(rows[0] || null);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.put('/settings', authenticateToken, authorizeRole(['coach', 'admin']), [
  body('pointsPerEuro').optional().isInt({ min: 0 }),
  body('euroPerPoints').optional().isInt({ min: 1 }),
  body('couponExpiryDays').optional().isInt({ min: 1 }),
  body('minPointsRedeem').optional().isInt({ min: 0 }),
  body('maxDiscountPercent').optional().isInt({ min: 0, max: 100 }),
  body('isActive').optional().isBoolean(),
  body('shopUrl').optional({ nullable: true }).isString(),
  body('cashbackPercent').optional().isFloat({ min: 0, max: 100 }),
  body('weeklyUpdatePoints').optional().isInt({ min: 0 }),
  body('weeklyStreakBonusPoints').optional().isInt({ min: 0 }),
  body('earlyRenewalDays').optional().isInt({ min: 0 }),
  body('earlyRenewalPoints').optional().isInt({ min: 0 }),
  body('loyalty3MonthPoints').optional().isInt({ min: 0 }),
  body('loyalty6MonthPoints').optional().isInt({ min: 0 }),
  body('loyalty9MonthPoints').optional().isInt({ min: 0 }),
  body('loyalty12MonthPoints').optional().isInt({ min: 0 }),
  body('birthdayPoints').optional().isInt({ min: 0 }),
  body('referralPoints').optional().isInt({ min: 0 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const current = (await connection.query('SELECT * FROM points_settings WHERE id = 1'))[0][0];

    await connection.query(
      `UPDATE points_settings
       SET points_per_euro = ?, euro_per_points = ?, coupon_expiry_days = ?, min_points_redeem = ?,
           max_discount_percent = ?, is_active = ?, shop_url = ?, cashback_percent = ?,
           weekly_update_points = ?, weekly_streak_bonus_points = ?, early_renewal_days = ?, early_renewal_points = ?,
           loyalty_3_month_points = ?, loyalty_6_month_points = ?, loyalty_9_month_points = ?, loyalty_12_month_points = ?,
           birthday_points = ?, referral_points = ?
       WHERE id = 1`,
      [
        req.body.pointsPerEuro ?? current.points_per_euro,
        req.body.euroPerPoints ?? current.euro_per_points,
        req.body.couponExpiryDays ?? current.coupon_expiry_days,
        req.body.minPointsRedeem ?? current.min_points_redeem,
        req.body.maxDiscountPercent ?? current.max_discount_percent,
        req.body.isActive === undefined ? current.is_active : (req.body.isActive ? 1 : 0),
        req.body.shopUrl === undefined ? current.shop_url : (req.body.shopUrl || null),
        req.body.cashbackPercent ?? current.cashback_percent,
        req.body.weeklyUpdatePoints ?? current.weekly_update_points,
        req.body.weeklyStreakBonusPoints ?? current.weekly_streak_bonus_points,
        req.body.earlyRenewalDays ?? current.early_renewal_days,
        req.body.earlyRenewalPoints ?? current.early_renewal_points,
        req.body.loyalty3MonthPoints ?? current.loyalty_3_month_points,
        req.body.loyalty6MonthPoints ?? current.loyalty_6_month_points,
        req.body.loyalty9MonthPoints ?? current.loyalty_9_month_points,
        req.body.loyalty12MonthPoints ?? current.loyalty_12_month_points,
        req.body.birthdayPoints ?? current.birthday_points,
        req.body.referralPoints ?? current.referral_points,
      ]
    );

    const [rows] = await connection.query('SELECT * FROM points_settings WHERE id = 1');
    connection.release();
    res.json(rows[0]);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

async function getClientPointsPayload(connection, clientId, { limit = 50, offset = 0 } = {}) {
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
  const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

  await connection.query(
    `UPDATE points_transactions
     SET coupon_status = 'expired', description = 'Κουπόνι έληξε'
     WHERE client_id = ? AND type = 'redeemed' AND coupon_code IS NOT NULL
       AND (coupon_status IS NULL OR coupon_status = 'active')
       AND coupon_expires_at IS NOT NULL AND coupon_expires_at < NOW()`,
    [clientId]
  );
  const [pointsRows] = await connection.query('SELECT * FROM client_points WHERE client_id = ?', [clientId]);
  const [rows] = await connection.query(
    `SELECT * FROM points_transactions WHERE client_id = ? ORDER BY created_at DESC LIMIT ${safeLimit + 1} OFFSET ${safeOffset}`,
    [clientId]
  );
  const hasMore = rows.length > safeLimit;
  const transactions = hasMore ? rows.slice(0, safeLimit) : rows;
  const points = pointsRows[0] || { total_points: 0, used_points: 0, available_points: 0 };
  return {
    totalPoints: points.total_points,
    usedPoints: points.used_points,
    availablePoints: points.available_points,
    transactions,
    hasMore,
  };
}

function couponStatusFromLocal(transaction) {
  if (transaction.coupon_status === 'used' || transaction.coupon_status === 'invalid') return transaction.coupon_status;
  if (transaction.coupon_expires_at && new Date(transaction.coupon_expires_at).getTime() < Date.now()) return 'expired';
  return 'active';
}

const COUPON_STATUS_SYNC_INTERVAL_MS = Math.max(
  1,
  Number(process.env.COUPON_STATUS_SYNC_MINUTES || 10)
) * 60 * 1000;

function couponSyncIsDue(checkedAt) {
  if (!checkedAt) return true;
  const checkedAtMs = new Date(checkedAt).getTime();
  return !Number.isFinite(checkedAtMs) || Date.now() - checkedAtMs >= COUPON_STATUS_SYNC_INTERVAL_MS;
}

async function syncCouponStatus(connection, transaction) {
  let status = couponStatusFromLocal(transaction);
  let expiresAt = transaction.coupon_expires_at || null;
  const locallyExpired = status === 'expired';
  const shouldSyncRemotely = transaction.wc_coupon_id && status === 'active' && couponSyncIsDue(transaction.coupon_checked_at);

  if (shouldSyncRemotely) {
    const coupon = await getCoupon(transaction.wc_coupon_id);
    const remoteExpiry = coupon?.date_expires_gmt || coupon?.date_expires || null;
    expiresAt = remoteExpiry ? new Date(remoteExpiry) : expiresAt;
    const remoteExpired = expiresAt && new Date(expiresAt).getTime() < Date.now();
    const usageLimit = Number(coupon?.usage_limit || 0);
    const usageCount = Number(coupon?.usage_count || 0);
    status = remoteExpired ? 'expired' : usageLimit > 0 && usageCount >= usageLimit ? 'used' : 'active';
  }

  // Expired coupons are removed from WooCommerce; used coupons remain there
  // for audit and are shown as “used” in the client's points history.
  let expiredCouponHandled = !locallyExpired || !transaction.wc_coupon_id;
  if (locallyExpired && transaction.wc_coupon_id) {
    try {
      await deleteCoupon(transaction.wc_coupon_id);
      expiredCouponHandled = true;
    } catch (error) {
      console.warn(`Unable to delete expired WooCommerce coupon ${transaction.wc_coupon_id}:`, error.message);
    }
  }

  const localStatusChanged = status !== transaction.coupon_status || String(expiresAt || '') !== String(transaction.coupon_expires_at || '');
  if (shouldSyncRemotely || localStatusChanged || (locallyExpired && expiredCouponHandled)) {
    const description = status === 'used'
      ? 'Κουπόνι χρησιμοποιήθηκε'
      : status === 'expired'
        ? 'Κουπόνι έληξε'
        : transaction.description;
    await connection.query(
      'UPDATE points_transactions SET coupon_status = ?, coupon_expires_at = ?, description = ?, coupon_checked_at = CASE WHEN ? THEN NOW() ELSE coupon_checked_at END WHERE id = ?',
      [status, expiresAt || null, description, (shouldSyncRemotely || (locallyExpired && expiredCouponHandled)) ? 1 : 0, transaction.id]
    );
  }
  return { ...transaction, coupon_status: status, coupon_expires_at: expiresAt || null };
}

function syncClientCouponsInBackground(clientId) {
  void (async () => {
    let connection;
    try {
      connection = await pool.getConnection();
      const [transactions] = await connection.query(
        `SELECT id, coupon_code, wc_coupon_id, points, created_at, coupon_expires_at, coupon_status, coupon_checked_at
         FROM points_transactions
         WHERE client_id = ? AND type = 'redeemed' AND coupon_code IS NOT NULL
           AND (coupon_status IS NULL OR coupon_status = 'active' OR (coupon_status = 'expired' AND coupon_checked_at IS NULL))
         ORDER BY created_at DESC LIMIT 20`,
        [clientId]
      );
      await Promise.all(transactions.map((transaction) => syncCouponStatus(connection, transaction).catch((error) => {
        console.warn(`Coupon background sync failed for ${transaction.id}:`, error.message);
      })));
    } catch (error) {
      console.warn('Coupon background sync failed:', error.message);
    } finally {
      connection?.release();
    }
  })();
}

router.get('/my', authenticateToken, authorizeRole(['client']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const payload = await getClientPointsPayload(connection, req.user.id, { limit: req.query.limit, offset: req.query.offset });
    connection.release();
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.get('/my/coupons', authenticateToken, authorizeRole(['client']), async (req, res) => {
  let connection;
  try {
    connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    await connection.query(
      `UPDATE points_transactions
       SET coupon_status = 'expired', description = 'Κουπόνι έληξε'
       WHERE client_id = ? AND type = 'redeemed' AND coupon_code IS NOT NULL
         AND (coupon_status IS NULL OR coupon_status = 'active')
         AND coupon_expires_at IS NOT NULL AND coupon_expires_at < NOW()`,
      [req.user.id]
    );
    const [transactions] = await connection.query(
      `SELECT id, coupon_code, wc_coupon_id, points, created_at, coupon_expires_at, coupon_status, coupon_checked_at
       FROM points_transactions
       WHERE client_id = ?
         AND type = 'redeemed'
         AND coupon_code IS NOT NULL
         AND (coupon_status IS NULL OR coupon_status = 'active')
         AND (coupon_expires_at IS NULL OR coupon_expires_at >= NOW())
       ORDER BY created_at DESC
       LIMIT 20`,
      [req.user.id]
    );

    // Do not make the client wait for one WooCommerce request per coupon.
    // The current local status is safe to display; remote usage sync continues
    // independently and is reflected on the next load.
    const coupons = transactions.map((transaction) => ({ ...transaction, coupon_status: couponStatusFromLocal(transaction) }));
    res.json({ synced: false, coupons });
    syncClientCouponsInBackground(req.user.id);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection?.release();
  }
});

router.get('/client/:id', authenticateToken, authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const payload = await getClientPointsPayload(connection, Number(req.params.id));
    connection.release();
    res.json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/award', authenticateToken, authorizeRole(['coach', 'admin']), [
  body('clientId').isInt({ gt: 0 }),
  body('points').isInt().custom((value) => value !== 0),
  body('description').optional({ nullable: true }).isString(),
  body('notifyClient').optional().isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  try {
    const connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const { clientId, points, description, notifyClient } = req.body;

    // Manual removal may never take the balance below zero. The balance is a
    // generated value (total - used), so reduce total only after this check.
    const [[currentPoints]] = await connection.query(
      'SELECT total_points, used_points, available_points FROM client_points WHERE client_id = ? FOR UPDATE',
      [clientId]
    );
    if (points < 0 && (!currentPoints || Number(currentPoints.available_points) < Math.abs(points))) {
      connection.release();
      return res.status(400).json({ message: 'Δεν μπορείς να αφαιρέσεις περισσότερους πόντους από τους διαθέσιμους.' });
    }

    if (isPostgres) {
      await connection.query(
        `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
         ON CONFLICT (client_id) DO UPDATE SET total_points = client_points.total_points + EXCLUDED.total_points`,
        [clientId, points]
      );
    } else {
      await connection.query(
        `INSERT INTO client_points (client_id, total_points) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE total_points = total_points + ?`,
        [clientId, points, points]
      );
    }
    await connection.query(
      `INSERT INTO points_transactions (client_id, type, points, description)
       VALUES (?, 'adjusted', ?, ?)`,
      [clientId, points, description || (points > 0 ? 'Χειροκίνητη προσθήκη από coach' : 'Χειροκίνητη αφαίρεση από coach')]
    );

    if (notifyClient !== false) {
      const { notifyUser } = await import('./clients.js');
      await notifyUser(connection, clientId, {
        clientId,
        type: points > 0 ? 'points_earned' : 'points_adjusted',
        title: points > 0 ? '🎯 Κέρδισες πόντους!' : 'Ενημέρωση πόντων',
        body: points > 0
          ? (description ? `Κέρδισες ${points} πόντους: ${description}` : `Κέρδισες ${points} πόντους από τον coach σου.`)
          : (description ? `Αφαιρέθηκαν ${Math.abs(points)} πόντοι: ${description}` : `Αφαιρέθηκαν ${Math.abs(points)} πόντοι από τον coach σου.`),
        linkUrl: '/client-points',
      });
    }

    await logActivity(connection, {
      clientId,
      category: 'points',
      type: points > 0 ? 'points.adjusted_up' : 'points.adjusted_down',
      actor: 'coach',
      actorUserId: req.user.id,
      title: `${points > 0 ? '+' : ''}${points} points`,
      detail: description || null,
      status: 'done',
      meta: { points, manual: true },
    });

    const payload = await getClientPointsPayload(connection, clientId);
    connection.release();
    res.status(201).json(payload);
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  }
});

router.post('/redeem', authenticateToken, authorizeRole(['client']), [
  body('pointsToRedeem').isInt({ gt: 0 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensurePointsSchema(connection);
    const { pointsToRedeem } = req.body;
    // Lock the client's balance before the external coupon call. This keeps a
    // double click (or two browser tabs) from spending the same points twice.
    await connection.beginTransaction();

    const [settingsRows] = await connection.query('SELECT * FROM points_settings WHERE id = 1 FOR UPDATE');
    const settings = settingsRows[0];
    if (!settings?.is_active) {
      await connection.rollback();
      return res.status(400).json({ message: 'Το πρόγραμμα πόντων δεν είναι ενεργό.' });
    }
    if (pointsToRedeem < settings.min_points_redeem) {
      await connection.rollback();
      return res.status(400).json({ message: `Ελάχιστοι πόντοι για εξαργύρωση: ${settings.min_points_redeem}.` });
    }

    const [pointsRows] = await connection.query('SELECT * FROM client_points WHERE client_id = ? FOR UPDATE', [req.user.id]);
    const available = pointsRows[0]?.available_points || 0;
    if (available < pointsToRedeem) {
      await connection.rollback();
      return res.status(400).json({ message: 'Δεν έχεις αρκετούς διαθέσιμους πόντους.' });
    }

    const [userRows] = await connection.query('SELECT email, full_name FROM users WHERE id = ?', [req.user.id]);
    const client = userRows[0];

    const discount = Math.round((pointsToRedeem / settings.euro_per_points) * 100) / 100;
    const couponCode = `COACH-${req.user.id}-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    let coupon;
    try {
      coupon = await createCoupon({
        code: couponCode,
        amount: discount,
        clientEmail: client.email,
        expiryDays: settings.coupon_expiry_days,
      });
    } catch (wcError) {
      await connection.rollback();
      console.error('WooCommerce coupon creation failed:', wcError);
      return res.status(502).json({ message: `Δεν ήταν δυνατή η δημιουργία coupon: ${wcError.message}` });
    }

    await connection.query('UPDATE client_points SET used_points = used_points + ? WHERE client_id = ?', [pointsToRedeem, req.user.id]);
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + settings.coupon_expiry_days);
    await connection.query(
      `INSERT INTO points_transactions (client_id, type, points, description, coupon_code, wc_coupon_id, coupon_expires_at, coupon_status)
       VALUES (?, 'redeemed', ?, ?, ?, ?, ?, 'active')`,
      [req.user.id, pointsToRedeem, `Coupon ${couponCode}`, couponCode, coupon?.id || null, expiryDate]
    );
    await connection.commit();

    await logActivity(connection, {
      clientId: req.user.id,
      category: 'points',
      type: 'points.redeemed',
      actor: 'client',
      actorUserId: req.user.id,
      title: `Coupon redemption · ${pointsToRedeem} points`,
      detail: couponCode,
      status: 'done',
      meta: { points: pointsToRedeem, discount, couponCode },
    });

    try {
      await sendMail({
        to: client.email,
        subject: 'Το coupon έκπτωσης σου είναι έτοιμο! 🎁',
        html: `<p>Γεια σου ${client.full_name || ''},</p><p>Δημιουργήθηκε coupon έκπτωσης <strong>${discount}€</strong> από την εξαργύρωση των πόντων σου.</p><p>Κωδικός: <strong>${couponCode}</strong></p><p>Λήγει: ${expiryDate.toLocaleDateString('el-GR')}</p>`,
      });
    } catch (mailError) {
      console.error('Points redeem email failed:', mailError);
    }

    res.status(201).json({ couponCode, discount, expiryDate });
  } catch (error) {
    await connection.rollback().catch(() => {});
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/wc-test', authenticateToken, authorizeRole(['coach', 'admin']), async (req, res) => {
  try {
    const status = await wcRequest('GET', '/system_status');
    res.json({ connected: true, store: status?.environment?.site_url || 'WooCommerce' });
  } catch (error) {
    res.json({ connected: false, message: error.message });
  }
});

export default router;
