import cron from 'node-cron';
import fs from 'fs';
import { pool } from './index.js';
import { isPostgres } from './database/pool.js';
import { getEmailTemplate, sendMail } from './lib/mailer.js';
import { updateReminderEmail } from './lib/email-templates.js';
import { ensureSettingsSchema } from './routes/settings.js';
import { notifyUser } from './routes/clients.js';
import { awardBirthdayPoints, awardLoyaltyMilestones, ensurePointsSchema } from './routes/points.js';
import { ensureClientActivityLogSchema, logActivity } from './lib/client-activity-log.js';
import { ensureMonthlyReviewSchema } from './routes/weekly-updates.js';

const MONTHLY_REVIEW_URL = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/client/monthly-review`;
// All managed jobs below use PostgreSQL-compatible SQL. Set this explicitly
// to "false" only during maintenance; PostgreSQL runs them by default.
const postgresCronsEnabled = process.env.POSTGRES_ENABLE_CRONS !== 'false';
const photoCleanupEnabled = process.env.ENABLE_PHOTO_CLEANUP_CRON === 'true';

function scheduleWhenReady(...args) {
  if (!postgresCronsEnabled) return { stop() {} };
  return cron.schedule(...args);
}

function formatGreekDate(value) {
  return new Intl.DateTimeFormat('el-GR', { day: 'numeric', month: 'long' }).format(new Date(value));
}

async function sendMonthlyReviewEmail(client, { reminder = false, dueAt }) {
  const subject = reminder
    ? 'Υπενθύμιση: η μηνιαία ανασκόπησή σου λήγει σύντομα'
    : 'Η μηνιαία ανασκόπησή σου είναι έτοιμη';
  const body = reminder
    ? `Γεια σου ${client.full_name || ''},\n\nΣτείλε τη μηνιαία ανασκόπησή σου έως ${formatGreekDate(dueAt)}.\n\n${MONTHLY_REVIEW_URL}`
    : `Γεια σου ${client.full_name || ''},\n\nΗ μηνιαία ανασκόπησή σου είναι έτοιμη. Θα μας βοηθήσει να καθορίσουμε τα επόμενα βήματα της συνεργασίας σας.\n\n${MONTHLY_REVIEW_URL}`;
  await sendMail({ to: client.email, subject, html: `<p>${body.replace(/\n/g, '<br>')}</p>` });
}

async function notifyMonthlyReviewReady(connection, review, client) {
  await notifyUser(connection, client.id, {
    clientId: client.id,
    type: 'monthly_review_ready',
    title: 'Η μηνιαία ανασκόπησή σου είναι έτοιμη',
    body: `Ο κύκλος ${review.cycleNo} ολοκληρώθηκε. Στείλε την ανασκόπησή σου έως ${formatGreekDate(review.dueAt)}.`,
    linkUrl: '/client/monthly-review',
  });
  await sendMonthlyReviewEmail(client, { dueAt: review.dueAt });
  await logActivity(connection, {
    clientId: client.id,
    category: 'update',
    type: 'monthly_review.opened',
    actor: 'system',
    title: 'Άνοιξε μηνιαία ανασκόπηση',
    detail: `Κύκλος ${review.cycleNo} · προθεσμία ${formatGreekDate(review.dueAt)}`,
    status: 'pending',
    ref: { kind: 'update', id: review.id },
    meta: { cycleNo: review.cycleNo, dueAt: review.dueAt },
  });
}

async function createMonthlyReview(connection, client, { cycleNo, periodStart, periodEnd, dueAt }) {
  const [[form]] = await connection.query(
    "SELECT id FROM update_forms WHERE kind = 'monthly' AND status = 'published' ORDER BY version DESC LIMIT 1",
  );
  if (!form) throw new Error('Δεν υπάρχει δημοσιευμένη φόρμα μηνιαίας ανασκόπησης.');
  const [created] = await connection.query(
    isPostgres
      ? `INSERT INTO monthly_reviews
          (client_id, cycle_no, period_start, period_end, form_version_id, answers, status, due_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'open', ?) ON CONFLICT (client_id, cycle_no) DO NOTHING RETURNING id`
      : `INSERT IGNORE INTO monthly_reviews
          (client_id, cycle_no, period_start, period_end, form_version_id, answers, status, due_at)
         VALUES (?, ?, ?, ?, ?, '{}', 'open', ?)`,
    [client.id, cycleNo, periodStart, periodEnd, form.id, dueAt],
  );
  if (!created.affectedRows) return null;
  return { id: created.insertId, cycleNo, dueAt };
}

// Daily lifecycle for the second, monthly form of the update system. A normal
// review opens the day after the fourth submitted weekly update of a 28-day
// subscription cycle. The final subscription review is forced open seven days
// before expiry so a renewal conversation has time to happen.
export async function runMonthlyReviewLifecycle() {
  console.log('[CRON] Running monthly review lifecycle...');
  let connection;
  try {
    connection = await pool.getConnection();
    await ensureMonthlyReviewSchema(connection);
    await ensureClientActivityLogSchema(connection);

    const currentDate = isPostgres ? 'CURRENT_DATE' : 'CURDATE()';
    const [clients] = await connection.query(`
      SELECT subscription.client_id AS id, client_user.email, client_user.full_name,
             subscription.start_date, subscription.end_date
      FROM subscriptions subscription
      INNER JOIN (
        SELECT client_id, MAX(end_date) AS end_date
        FROM subscriptions
        WHERE status IN ('active', 'expiring_soon')
          AND start_date <= ${currentDate} AND end_date >= ${currentDate}
        GROUP BY client_id
      ) active ON active.client_id = subscription.client_id AND active.end_date = subscription.end_date
      INNER JOIN users client_user ON client_user.id = subscription.client_id
      WHERE client_user.role = 'client' AND client_user.is_active = 1
    `);

    let opened = 0;
    for (const client of clients) {
      const [completedCycles] = await connection.query(isPostgres
        ? `SELECT FLOOR((weekly.week_start - ?::date) / 28) + 1 AS cycle_no,
                  (?::date + (FLOOR((weekly.week_start - ?::date) / 28) * 28) * INTERVAL '1 day')::date AS period_start,
                  LEAST((?::date + (FLOOR((weekly.week_start - ?::date) / 28) * 28 + 27) * INTERVAL '1 day')::date, ?::date) AS period_end,
                  MAX(weekly.submitted_at) AS fourth_update_at, COUNT(*) AS updates_count
           FROM weekly_updates weekly
           WHERE weekly.client_id = ? AND weekly.status = 'submitted' AND weekly.week_start >= ?::date AND weekly.week_start <= ?::date
           GROUP BY cycle_no, period_start, period_end
           HAVING COUNT(*) >= 4 AND MAX(weekly.submitted_at) + INTERVAL '1 day' <= NOW()`
        : `SELECT FLOOR(DATEDIFF(weekly.week_start, ?) / 28) + 1 AS cycle_no,
                  DATE_ADD(?, INTERVAL (FLOOR(DATEDIFF(weekly.week_start, ?) / 28) * 28) DAY) AS period_start,
                  LEAST(DATE_ADD(?, INTERVAL (FLOOR(DATEDIFF(weekly.week_start, ?) / 28) * 28 + 27) DAY), ?) AS period_end,
                  MAX(weekly.submitted_at) AS fourth_update_at, COUNT(*) AS updates_count
           FROM weekly_updates weekly
           WHERE weekly.client_id = ? AND weekly.status = 'submitted' AND weekly.week_start >= ? AND weekly.week_start <= ?
           GROUP BY cycle_no, period_start, period_end
           HAVING updates_count >= 4 AND DATE_ADD(fourth_update_at, INTERVAL 1 DAY) <= NOW()`,
        [client.start_date, client.start_date, client.start_date, client.start_date, client.start_date, client.end_date, client.id, client.start_date, client.end_date]);

      for (const cycle of completedCycles) {
        const [[due]] = await connection.query(
          isPostgres
            ? "SELECT (CURRENT_DATE + INTERVAL '5 days' + INTERVAL '23 hours 59 minutes') AS due_at"
            : "SELECT TIMESTAMP(DATE_ADD(CURDATE(), INTERVAL 5 DAY), '23:59:00') AS due_at",
        );
        const review = await createMonthlyReview(connection, client, {
          cycleNo: Number(cycle.cycle_no),
          periodStart: cycle.period_start,
          periodEnd: cycle.period_end,
          dueAt: due.due_at,
        });
        if (review) {
          await notifyMonthlyReviewReady(connection, review, client);
          opened += 1;
        }
      }

      const [[finalWindow]] = await connection.query(
        isPostgres
          ? `SELECT CURRENT_DATE >= (?::date - INTERVAL '7 days') AS should_open,
                    GREATEST(1, FLOOR((?::date - ?::date) / 28) + 1) AS cycle_no,
                    GREATEST(?::date, (?::date - INTERVAL '27 days')::date) AS period_start`
          : `SELECT CURDATE() >= DATE_SUB(?, INTERVAL 7 DAY) AS should_open,
                    GREATEST(1, FLOOR(DATEDIFF(?, ?) / 28) + 1) AS cycle_no,
                    GREATEST(?, DATE_SUB(?, INTERVAL 27 DAY)) AS period_start`,
        [client.end_date, client.end_date, client.start_date, client.start_date, client.end_date],
      );
      if (Number(finalWindow?.should_open)) {
        const [[due]] = await connection.query(
          isPostgres
            ? "SELECT LEAST(CURRENT_DATE + INTERVAL '5 days' + INTERVAL '23 hours 59 minutes', ?::date + INTERVAL '23 hours 59 minutes') AS due_at"
            : "SELECT LEAST(TIMESTAMP(DATE_ADD(CURDATE(), INTERVAL 5 DAY), '23:59:00'), TIMESTAMP(?, '23:59:00')) AS due_at",
          [client.end_date],
        );
        const review = await createMonthlyReview(connection, client, {
          cycleNo: Number(finalWindow.cycle_no),
          periodStart: finalWindow.period_start,
          periodEnd: client.end_date,
          dueAt: due.due_at,
        });
        if (review) {
          await notifyMonthlyReviewReady(connection, review, client);
          opened += 1;
        }
      }
    }

    const [expired] = await connection.query(
      "UPDATE monthly_reviews SET status = 'expired' WHERE status IN ('open', 'draft') AND due_at < NOW()",
    );

    const [reminders] = await connection.query(`
      SELECT review.id, review.cycle_no, review.due_at, client_user.id AS client_id, client_user.email, client_user.full_name
      FROM monthly_reviews review
      INNER JOIN users client_user ON client_user.id = review.client_id
      WHERE review.status IN ('open', 'draft')
        AND DATE(review.due_at) = ${isPostgres ? "(CURRENT_DATE + INTERVAL '2 days')::date" : 'DATE_ADD(CURDATE(), INTERVAL 2 DAY)'}
        AND NOT EXISTS (
          SELECT 1 FROM monthly_review_deliveries delivery
          WHERE delivery.review_id = review.id AND delivery.delivery_type = 'reminder'
        )
    `);
    for (const reminder of reminders) {
      await notifyUser(connection, reminder.client_id, {
        clientId: reminder.client_id,
        type: 'monthly_review_reminder',
        title: 'Η μηνιαία ανασκόπησή σου λήγει σε 2 ημέρες',
        body: `Στείλε την ανασκόπησή σου έως ${formatGreekDate(reminder.due_at)}.`,
        linkUrl: '/client/monthly-review',
      });
      await sendMonthlyReviewEmail(reminder, { reminder: true, dueAt: reminder.due_at });
      await connection.query(isPostgres
        ? "INSERT INTO monthly_review_deliveries (review_id, delivery_type) VALUES (?, 'reminder') ON CONFLICT (review_id, delivery_type) DO NOTHING"
        : "INSERT IGNORE INTO monthly_review_deliveries (review_id, delivery_type) VALUES (?, 'reminder')", [reminder.id]);
    }
    console.log(`[CRON] Monthly reviews — opened: ${opened}, reminders: ${reminders.length}, expired: ${expired.affectedRows}`);
  } catch (error) {
    console.error('[CRON] Monthly review lifecycle failed:', error.message);
  } finally {
    connection?.release();
  }
}

// ─── CRON 1 ──────────────────────────────────────────────────────────────────
// Daily 00:05 — update subscription statuses
// active → expiring_soon (≤7 days left)
// active/expiring_soon → expired (end_date passed)
async function runSubscriptionStatus() {
  console.log('[CRON] Running subscription status update...');
  let connection;
  try {
    connection = await pool.getConnection();

    // Mark expired
    const currentDate = isPostgres ? 'CURRENT_DATE' : 'CURDATE()';
    const [expired] = await connection.query(
      `UPDATE subscriptions
       SET status = 'expired'
       WHERE end_date < ${currentDate}
         AND status IN ('active', 'expiring_soon')`
    );

    // Mark expiring soon (within 7 days)
    const [expiring] = await connection.query(
      `UPDATE subscriptions
       SET status = 'expiring_soon'
       WHERE end_date BETWEEN ${currentDate} AND ${isPostgres ? "(CURRENT_DATE + INTERVAL '7 days')::date" : 'DATE_ADD(CURDATE(), INTERVAL 7 DAY)'}
         AND status = 'active'`
    );

    // Keep client access status aligned with the subscription that is active today.
    // Account records remain intact; only premium access becomes expired.
    await connection.query(
      `UPDATE users u
       SET status = 'expired'
       WHERE u.role = 'client'
         AND u.status = 'active'
         AND EXISTS (
           SELECT 1 FROM subscriptions expired_subscription
           WHERE expired_subscription.client_id = u.id AND expired_subscription.status = 'expired'
         )
         AND NOT EXISTS (
           SELECT 1 FROM subscriptions active_subscription
           WHERE active_subscription.client_id = u.id
             AND active_subscription.status IN ('active', 'expiring_soon')
             AND active_subscription.start_date <= ${currentDate}
             AND active_subscription.end_date >= ${currentDate}
         )`
    );

    const [loyaltyClients] = await connection.query(
      `SELECT DISTINCT client_id FROM subscriptions
       WHERE status IN ('active', 'expiring_soon', 'expired')`
    );
    for (const { client_id } of loyaltyClients) {
      await awardLoyaltyMilestones(connection, client_id);
    }

    await connection.query(
      `UPDATE cron_settings SET last_run = NOW() WHERE job_key = 'subscription_status'`
    );
    console.log(`[CRON] Subscriptions — expired: ${expired.affectedRows}, expiring_soon: ${expiring.affectedRows}`);
  } catch (err) {
    console.error('[CRON] Subscription status update failed:', err.message);
  } finally {
    connection?.release();
  }
}

// ─── CRON 2 ──────────────────────────────────────────────────────────────────
// Daily 01:00 — keep only the 3 most recent progress updates worth of photos per client
scheduleWhenReady('0 1 * * *', async () => {
  if (!photoCleanupEnabled) {
    console.log('[CRON] Photo cleanup skipped (ENABLE_PHOTO_CLEANUP_CRON is not enabled).');
    return;
  }
  console.log('[CRON] Running photo cleanup...');
  try {
    const connection = await pool.getConnection();

    // Get all clients that have progress photos
    const [clients] = await connection.query(
      `SELECT DISTINCT client_id FROM progress_updates`
    );

    let totalDeleted = 0;

    for (const { client_id } of clients) {
      // Get all progress_update ids for this client ordered newest first
      const [updates] = await connection.query(
        `SELECT id FROM progress_updates WHERE client_id = ? ORDER BY submitted_at DESC`,
        [client_id]
      );

      // Keep the 3 most recent, delete photos from the rest
      const toDelete = updates.slice(3).map(u => u.id);
      if (toDelete.length === 0) continue;

      // Fetch photo paths before deleting
      const [photos] = await connection.query(
        `SELECT photo_url FROM progress_photos WHERE progress_update_id IN (?)`,
        [toDelete]
      );

      // Delete physical files
      photos.forEach(p => {
        if (fs.existsSync(p.photo_url)) {
          fs.unlinkSync(p.photo_url);
        }
      });

      // Delete DB rows (cascade from progress_updates not triggered — delete directly)
      if (photos.length > 0) {
        await connection.query(
          `DELETE FROM progress_photos WHERE progress_update_id IN (?)`,
          [toDelete]
        );
        totalDeleted += photos.length;
      }
    }

    connection.release();
    console.log(`[CRON] Photo cleanup — deleted ${totalDeleted} photo(s)`);
  } catch (err) {
    console.error('[CRON] Photo cleanup failed:', err.message);
  }
});

// ─── CRON 3 ──────────────────────────────────────────────────────────────────
// Daily 09:00 — coach reminder for subscriptions expiring in 3 days.
// Client reminders are managed by the configurable subscription_expiry job,
// which respects the client's Push/Email preferences.
scheduleWhenReady('0 9 * * *', async () => {
  console.log('[CRON] Running expiry notifications...');
  try {
    const connection = await pool.getConnection();

    // Subscriptions expiring in exactly 3 days → notify coach
    const [coachSubs] = await connection.query(
      `SELECT s.id, s.plan_name, s.end_date,
              uc.full_name AS client_name,
              uco.email AS coach_email, uco.full_name AS coach_name
       FROM subscriptions s
       JOIN users uc  ON uc.id  = s.client_id
       JOIN users uco ON uco.id = s.coach_id
       WHERE s.end_date = ${isPostgres ? "(CURRENT_DATE + INTERVAL '3 days')::date" : 'DATE_ADD(CURDATE(), INTERVAL 3 DAY)'}
         AND s.status IN ('active', 'expiring_soon')`
    );

    for (const sub of coachSubs) {
      await sendMail(
        sub.coach_email,
        `Client subscription expiring in 3 days — ${sub.client_name}`,
        `<p>Hi ${sub.coach_name},</p>
         <p>Your client <strong>${sub.client_name}</strong>'s <strong>${sub.plan_name}</strong> subscription expires on <strong>${new Date(sub.end_date).toLocaleDateString('el-GR')}</strong>.</p>
         <p>You may want to reach out to arrange a renewal.</p>`
      );
      console.log(`[CRON] Expiry email sent to coach: ${sub.coach_email}`);
    }

    connection.release();
    console.log(`[CRON] Expiry notifications — coaches: ${coachSubs.length}`);
  } catch (err) {
    console.error('[CRON] Expiry notifications failed:', err.message);
  }
});

// ─── CRON 4 ──────────────────────────────────────────────────────────────────
// Daily 09:00 — remind clients whose weekly-update day is today and who
// haven't submitted a weekly update yet this week.
function getCurrentWeekStart() {
  const current = new Date();
  const day = current.getDay();
  const diff = current.getDate() - day + (day === 0 ? -6 : 1);
  current.setDate(diff);
  const year = current.getFullYear();
  const month = String(current.getMonth() + 1).padStart(2, '0');
  const dayOfMonth = String(current.getDate()).padStart(2, '0');
  return `${year}-${month}-${dayOfMonth}`;
}

async function runUpdateReminder() {
  console.log('[CRON] Running weekly update reminders...');
  let connection;
  try {
    connection = await pool.getConnection();
    await ensureClientActivityLogSchema(connection);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const todayDayOfWeek = yesterday.getDay();
    const weekStart = getCurrentWeekStart();

    const [dueClients] = await connection.query(
      `SELECT u.id, u.email, u.full_name
       FROM users u
       JOIN update_schedule us ON us.client_id = u.id
       WHERE u.role = 'client' AND u.is_active = 1
         AND us.day_of_week = ?
         AND NOT EXISTS (
           SELECT 1 FROM weekly_updates wu WHERE wu.client_id = u.id AND wu.week_start = ?
         )`,
      [todayDayOfWeek, weekStart]
    );

    for (const client of dueClients) {
      const name = client.full_name || client.email;
      const [[alreadyLogged]] = await connection.query(
        `SELECT id FROM activity_events WHERE client_id = ? AND type = 'update.missed' AND ref_id = ? LIMIT 1`,
        [client.id, weekStart],
      );
      if (!alreadyLogged) {
        await logActivity(connection, {
          clientId: client.id, category: 'update', type: 'update.missed', actor: 'system',
          title: 'Δεν έστειλε update', status: 'problem', ref: { kind: 'update', id: weekStart }, meta: { weekStart },
        });
      }
      // /client/update (a dedicated submission page) doesn't exist yet — this
      // build never included one, so the reminder links to the real client
      // dashboard instead of a route that would 404.
      const dashboardUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/client-dashboard`;
      try {
        const template = await getEmailTemplate('update_reminder', {
          clientName: name,
          submitUrl: dashboardUrl,
        }, connection);
        await sendMail({
          to: client.email,
          ...(template || updateReminderEmail(name, dashboardUrl)),
        });
        console.log(`Reminder sent to ${name}`);
      } catch (e) {
        console.error('Email failed', e);
      }
    }

    await connection.query(
      `UPDATE cron_settings SET last_run = NOW() WHERE job_key = 'update_reminder'`
    );
    console.log('Update reminders sent');
  } catch (e) {
    console.error('Cron error:', e);
  } finally {
    connection?.release();
  }
}

// ─── CRON 5 ──────────────────────────────────────────────────────────────────
// Configurable daily reminder — clients whose subscription expires in exactly 7 days.
// notifyUser records the in-app notification and honours the client's Push/Email choices.
async function runSubscriptionExpiry() {
  console.log('[CRON] Running subscription expiry reminders...');
  let connection;
  try {
    connection = await pool.getConnection();
    await ensurePointsSchema(connection);
    const [[pointsSettings]] = await connection.query('SELECT early_renewal_days, early_renewal_points FROM points_settings WHERE id = 1');

    const [expiringSubs] = await connection.query(
      `SELECT uc.id AS client_id, uc.email AS client_email, uc.full_name AS client_name,
              s.plan_name, s.end_date
       FROM subscriptions s
       JOIN users uc ON uc.id = s.client_id
       WHERE s.end_date = ${isPostgres ? "(CURRENT_DATE + INTERVAL '7 days')::date" : 'DATE_ADD(CURDATE(), INTERVAL 7 DAY)'}
         AND s.status IN ('active', 'expiring_soon')`
    );

    for (const sub of expiringSubs) {
      try {
        await notifyUser(connection, sub.client_id, {
          clientId: sub.client_id,
          type: 'subscription_expiring',
          title: 'Η συνδρομή σου λήγει σε 7 ημέρες',
          body: `Το πλάνο «${sub.plan_name}» λήγει στις ${new Date(sub.end_date).toLocaleDateString('el-GR')}. Ανανέωσέ το τουλάχιστον ${pointsSettings?.early_renewal_days || 7} ημέρες πριν και κέρδισε ${pointsSettings?.early_renewal_points || 1000} πόντους.`,
          linkUrl: '/client-billing',
        });
      } catch (e) {
        console.error('Email failed', e);
      }
    }

    await connection.query(
      `UPDATE cron_settings SET last_run = NOW() WHERE job_key = 'subscription_expiry'`
    );
    console.log('Subscription expiry reminders sent');
  } catch (e) {
    console.error('Cron error:', e);
  } finally {
    connection?.release();
  }
}

// ─── CRON 6 ──────────────────────────────────────────────────────────────────
// Daily 00:00 — reconcile the Discord "Ενεργό Μέλος" role against subscription
// status for every client who has connected Discord.
// Daily 09:05 Athens — notify the assigned coach and active admins about
// client birthdays. Deliveries are recorded per recipient and year so a
// restart or repeated cron execution never creates duplicate reminders.
export async function runBirthdayNotifications() {
  console.log('[CRON] Running birthday notifications...');
  let connection;

  try {
    connection = await pool.getConnection();
    if (!isPostgres) await connection.query(`
      CREATE TABLE IF NOT EXISTS birthday_notification_deliveries (
        id INT AUTO_INCREMENT PRIMARY KEY,
        client_id INT NOT NULL,
        recipient_user_id INT NOT NULL,
        birthday_year SMALLINT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_birthday_delivery (client_id, recipient_user_id, birthday_year),
        FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    else await connection.query(`
      CREATE TABLE IF NOT EXISTS birthday_notification_deliveries (
        id BIGSERIAL PRIMARY KEY,
        client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        birthday_year SMALLINT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (client_id, recipient_user_id, birthday_year)
      )
    `);

    const athensParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Athens',
      month: 'numeric',
      day: 'numeric',
      year: 'numeric',
    }).formatToParts(new Date());
    const part = (type) => Number(athensParts.find((item) => item.type === type)?.value);
    const month = part('month');
    const day = part('day');
    const year = part('year');

    const [birthdayClients] = await connection.query(
      `SELECT u.id, u.full_name, u.email
       FROM users u
       INNER JOIN clients c ON c.user_id = u.id
       WHERE u.role = 'client'
         AND u.is_active = 1
         AND c.deleted_at IS NULL
         AND c.date_of_birth IS NOT NULL
         AND ${isPostgres ? 'EXTRACT(MONTH FROM c.date_of_birth)' : 'MONTH(c.date_of_birth)'} = ?
         AND ${isPostgres ? 'EXTRACT(DAY FROM c.date_of_birth)' : 'DAY(c.date_of_birth)'} = ?`,
      [month, day]
    );

    const { notifyUser } = await import('./routes/clients.js');
    let delivered = 0;

    for (const client of birthdayClients) {
      await awardBirthdayPoints(connection, { clientId: client.id, year });
      const [recipients] = await connection.query(
        `SELECT DISTINCT recipient_id
         FROM (
           SELECT cc.coach_id AS recipient_id
           FROM coach_clients cc
           INNER JOIN users coach ON coach.id = cc.coach_id
           WHERE cc.client_id = ? AND cc.status = 'active' AND coach.is_active = 1
           UNION
           SELECT id AS recipient_id FROM users WHERE role = 'admin' AND is_active = 1
         ) recipients`,
        [client.id]
      );

      for (const recipient of recipients) {
        const [result] = await connection.query(
          isPostgres
            ? `INSERT INTO birthday_notification_deliveries (client_id, recipient_user_id, birthday_year)
               VALUES (?, ?, ?) ON CONFLICT (client_id, recipient_user_id, birthday_year) DO NOTHING`
            : `INSERT IGNORE INTO birthday_notification_deliveries
               (client_id, recipient_user_id, birthday_year)
               VALUES (?, ?, ?)`,
          [client.id, recipient.recipient_id, year]
        );
        if (!result.affectedRows) continue;

        const clientName = client.full_name || client.email || 'Πελάτης';
        await notifyUser(connection, recipient.recipient_id, {
          clientId: client.id,
          type: 'client_birthday',
          title: 'Γενέθλια πελάτη σήμερα',
          body: `Ο/Η ${clientName} έχει γενέθλια σήμερα.`,
          linkUrl: `/clients/${client.id}`,
        });
        delivered += 1;
      }
    }

    console.log(`[CRON] Birthday notifications — clients: ${birthdayClients.length}, delivered: ${delivered}`);
  } catch (error) {
    console.error('[CRON] Birthday notifications failed:', error.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('5 9 * * *', () => { void runBirthdayNotifications(); }, { timezone: 'Europe/Athens' });

async function runDiscordRoleSync() {
  console.log('[CRON] Running Discord role sync...');
  let connection;
  try {
    connection = await pool.getConnection();
    const [rows] = await connection.query(`
      SELECT u.id, u.discord_id,
        (u.is_active = 1 AND EXISTS(
          SELECT 1 FROM subscriptions s
          WHERE s.client_id = u.id AND s.status IN ('active', 'expiring_soon')
            AND s.start_date <= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'} AND s.end_date >= ${isPostgres ? 'CURRENT_DATE' : 'CURDATE()'}
        )) AS is_active
      FROM users u
      WHERE u.discord_id IS NOT NULL
    `);

    if (!rows.length) return;

    const { getActiveRoleId, addRole, removeRole } = await import('./lib/discord.js');
    const roleId = await getActiveRoleId();
    if (!roleId) {
      console.error('[CRON] Discord role sync skipped: "Ενεργό Μέλος" role id unavailable.');
      return;
    }

    let updated = 0;
    for (const row of rows) {
      try {
        if (row.is_active) await addRole(row.discord_id, roleId);
        else await removeRole(row.discord_id, roleId);
        updated += 1;
      } catch (err) {
        console.error(`[CRON] Discord role sync failed for user ${row.id}:`, err.message);
      }
    }
    console.log(`[CRON] Discord role sync processed ${updated}/${rows.length} users`);
  } catch (err) {
    console.error('[CRON] Discord role sync failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('* * * * *', () => { void runDiscordRoleSync(); }, { timezone: 'Europe/Athens' });
scheduleWhenReady('10 8 * * *', () => { void runMonthlyReviewLifecycle(); }, { timezone: 'Europe/Athens' });

async function runReleaseExpiredOfferReservations() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { releaseExpiredOfferReservations } = await import('./lib/offer-reservations.js');
    const released = await releaseExpiredOfferReservations(connection);
    if (released) console.log(`[CRON] Released ${released} expired offer reservation(s)`);
  } catch (err) {
    console.error('[CRON] Release expired offer reservations failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('*/5 * * * *', () => { void runReleaseExpiredOfferReservations(); }, { timezone: 'Europe/Athens' });

async function runCloseRegistrationsForEndedOffers() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { closeRegistrationsForEndedOffers } = await import('./lib/offer-reservations.js');
    const closed = await closeRegistrationsForEndedOffers(connection);
    if (closed) console.log(`[CRON] Closed registrations: ${closed} offer(s) ended with closeRegistrationsOnEnd`);
  } catch (err) {
    console.error('[CRON] Close registrations for ended offers failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('*/5 * * * *', () => { void runCloseRegistrationsForEndedOffers(); }, { timezone: 'Europe/Athens' });

async function runRetryPendingBrevoContacts() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { retryPendingBrevoContacts } = await import('./lib/waitlist.js');
    const sent = await retryPendingBrevoContacts(connection);
    if (sent) console.log(`[CRON] Sent ${sent} pending waitlist contact(s) to Brevo`);
  } catch (err) {
    console.error('[CRON] Retry pending Brevo contacts failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('*/5 * * * *', () => { void runRetryPendingBrevoContacts(); }, { timezone: 'Europe/Athens' });

async function runWinBackReminders() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { sendWinBackReminders } = await import('./lib/marketing-automation.js');
    const sent = await sendWinBackReminders(connection);
    if (sent) console.log(`[CRON] Sent ${sent} win-back reminder(s)`);
  } catch (err) {
    console.error('[CRON] Win-back reminders failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('20 9 * * *', () => { void runWinBackReminders(); }, { timezone: 'Europe/Athens' });

async function runAbandonedCheckoutReminders() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { sendAbandonedCheckoutReminders } = await import('./lib/marketing-automation.js');
    const sent = await sendAbandonedCheckoutReminders(connection);
    if (sent) console.log(`[CRON] Sent ${sent} abandoned-checkout reminder(s)`);
  } catch (err) {
    console.error('[CRON] Abandoned checkout reminders failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('*/30 * * * *', () => { void runAbandonedCheckoutReminders(); }, { timezone: 'Europe/Athens' });

async function runNotifyOfferStart() {
  let connection;
  try {
    connection = await pool.getConnection();
    const { notifyOfferStart } = await import('./lib/marketing-automation.js');
    const notified = await notifyOfferStart(connection);
    if (notified) console.log(`[CRON] Notified ${notified} client(s) about a started offer`);
  } catch (err) {
    console.error('[CRON] Offer-start notification failed:', err.message);
  } finally {
    connection?.release();
  }
}

scheduleWhenReady('*/5 * * * *', () => { void runNotifyOfferStart(); }, { timezone: 'Europe/Athens' });

const cronJobs = new Map();
const managedCronJobs = new Map([
  ['update_reminder', runUpdateReminder],
  ['subscription_expiry', runSubscriptionExpiry],
  ['subscription_status', runSubscriptionStatus],
  ['monthly_review', runMonthlyReviewLifecycle],
]);

export async function rescheduleJob(jobKey, hour, minute, isActive, conn) {
  void conn;

  const existingJob = cronJobs.get(jobKey);
  if (existingJob) {
    existingJob.stop();
    cronJobs.delete(jobKey);
  }

  const runner = managedCronJobs.get(jobKey);
  if (!runner || !isActive) return;

  const schedule = `${Number(minute)} ${Number(hour)} * * *`;
  const task = scheduleWhenReady(schedule, () => {
    void runner();
  }, { timezone: 'Europe/Athens' });
  cronJobs.set(jobKey, task);
}

async function loadCronSchedules() {
  if (!postgresCronsEnabled) return;
  let connection;
  try {
    connection = await pool.getConnection();
    await ensureSettingsSchema(connection);
    const [schedules] = await connection.query(
      `SELECT job_key, hour, minute, is_active FROM cron_settings`
    );

    for (const schedule of schedules) {
      await rescheduleJob(
        schedule.job_key,
        schedule.hour,
        schedule.minute,
        Boolean(schedule.is_active),
        connection
      );
    }
    console.log(`[CRON] Loaded ${schedules.length} managed schedules from database`);
  } catch (error) {
    console.error('[CRON] Failed to load managed schedules:', error.message);
  } finally {
    connection?.release();
  }
}

void loadCronSchedules();
console.log(postgresCronsEnabled ? 'Cron jobs registered' : 'Cron jobs disabled by POSTGRES_ENABLE_CRONS=false');
