import express from 'express';
import { pool } from '../index.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';

const router = express.Router();
router.use(authenticateToken, authorizeRole(['coach']));

// ---------------------------------------------------------------------------
// Date helpers — all range math is done in JS on UTC-midnight Date objects
// and passed to SQL as plain Date/ISO params, so the same code works whether
// the pool is MySQL or Postgres (see database/pool.js compatibility layer).
// ---------------------------------------------------------------------------
const MS_DAY = 86400000;
const MAX_RANGE_DAYS = 731; // ~24 months, per spec

function parseDateOnly(value) {
  if (!value || typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmt(d) {
  return d.toISOString().slice(0, 10);
}

function addDays(d, n) {
  return new Date(d.getTime() + n * MS_DAY);
}

function todayUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function daysBetween(from, to) {
  return Math.round((to.getTime() - from.getTime()) / MS_DAY) + 1;
}

// Resolves the requested range, defaulting to the trailing 30 days (today
// inclusive) and enforcing the spec's validation rules.
function resolveRange(query) {
  const today = todayUTC();
  let from = parseDateOnly(query.from);
  let to = parseDateOnly(query.to);
  let usedDefault = false;
  if (!from || !to) {
    to = today;
    from = addDays(today, -29);
    usedDefault = true;
  }
  if (to.getTime() > today.getTime()) to = today;
  if (from.getTime() > to.getTime()) [from, to] = [to, from];
  if (daysBetween(from, to) > MAX_RANGE_DAYS) from = addDays(to, -(MAX_RANGE_DAYS - 1));
  return { from, to, usedDefault, isDefaultThirtyDays: usedDefault || (daysBetween(from, to) === 30 && !query.from && !query.to) };
}

function previousRange({ from, to }) {
  const length = daysBetween(from, to);
  return { from: addDays(from, -length), to: addDays(from, -1) };
}

// ---------------------------------------------------------------------------
// Coach scoping. `coach_clients` is the live active-assignment table (see
// weekly-updates.js fetchScopedMonthlyReviewRows for the same pattern).
// Tables that already carry their own coach_id (payments, subscriptions) are
// scoped directly instead of via the join.
// ---------------------------------------------------------------------------
async function resolveCoachScope(req, connection) {
  const isAdmin = req.user.role === 'admin';
  const requestedCoachId = isAdmin && req.query.coachId && req.query.coachId !== 'all'
    ? Number(req.query.coachId)
    : null;
  const coachId = isAdmin ? requestedCoachId : req.user.id;
  let coachList = null;
  if (isAdmin) {
    const [rows] = await connection.query(
      `SELECT id, full_name AS name FROM users WHERE role = 'coach' ORDER BY full_name ASC`
    );
    coachList = rows.map((r) => ({ id: r.id, name: r.name }));
  }
  return { isAdmin, coachId, coachList };
}

function directCoachClause(coachId) {
  return coachId ? { sql: 'AND coach_id = ?', params: [coachId] } : { sql: '', params: [] };
}

async function coachScopedClientIds(connection, coachId) {
  if (!coachId) return null; // null => no restriction
  const [rows] = await connection.query(
    `SELECT client_id FROM coach_clients WHERE coach_id = ? AND status = 'active'`,
    [coachId]
  );
  return rows.map((r) => r.client_id);
}

function inClause(ids) {
  if (!ids) return { sql: '', params: [] };
  if (ids.length === 0) return { sql: 'AND 1 = 0', params: [] };
  return { sql: `AND client_id IN (${ids.map(() => '?').join(',')})`, params: ids };
}

// ---------------------------------------------------------------------------
// Labeling helpers
// ---------------------------------------------------------------------------
const PACKAGE_COLORS = { 'Βασικό': '#D9D9D4', 'Plus': '#B0F90C', 'Premium': '#6FA300', 'Direct': '#0B0B0B' };
const FALLBACK_PALETTE = ['#A3A3A0', '#8FB300', '#4D7A00', '#3A3A3A'];

function packageColor(label, index) {
  return PACKAGE_COLORS[label] || FALLBACK_PALETTE[index % FALLBACK_PALETTE.length];
}

// "Xμ" tenure shown next to a client's plan (attention/expirations cards):
// 1-indexed month of the subscription the client is currently in.
function monthsElapsedSince(startDate, today) {
  if (!startDate) return null;
  const days = Math.max(0, Math.round((today.getTime() - new Date(startDate).getTime()) / MS_DAY));
  return Math.floor(days / 30) + 1;
}

function methodBucket(method) {
  const m = String(method || '').toLowerCase();
  if (m.includes('stripe') || m.includes('card')) return 'Κάρτα (Stripe)';
  if (m.includes('paypal')) return 'PayPal';
  if (m.includes('bank') || m.includes('transfer')) return 'Τραπεζικό έμβασμα';
  if (m.includes('cash')) return 'Μετρητά';
  return 'Άλλο';
}

function parseJsonValue(value, fallback = null) {
  if (!value) return fallback;
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return fallback; }
}

function chipValues(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray(value.chips)) return value.chips;
  return value ? [value] : [];
}

const SATISFACTION_SCALE_LABELS = ['Καθόλου', 'Λίγο', 'Μέτρια', 'Αρκετά', 'Πολύ'];
const COMMUNICATION_SCORE = { 'Πλήρως': 5, 'Σε μεγάλο βαθμό': 4, 'Μερικώς': 3, 'Χρειάζομαι περισσότερη υποστήριξη': 1 };

// ---------------------------------------------------------------------------
// Core data fetchers — each takes the resolved range + coach scope and
// returns plain numbers/strings (no currency/date formatting: the frontend
// formats with Intl.NumberFormat('el-GR', ...) per spec section 0).
// ---------------------------------------------------------------------------

async function fetchCompletedPayments(connection, from, to, coachId) {
  const coachClause = directCoachClause(coachId);
  const [rows] = await connection.query(
    `SELECT id, client_id, amount, method, paid_at, package_name_snapshot, duration_months
     FROM payments
     WHERE status = 'completed' AND paid_at >= ? AND paid_at < ? ${coachClause.sql}`,
    [from, addDays(to, 1), ...coachClause.params]
  );
  return rows;
}

async function fetchPendingPayments(connection, coachId) {
  const coachClause = directCoachClause(coachId);
  const [rows] = await connection.query(
    `SELECT id, client_id, amount, method FROM payments WHERE status = 'pending' ${coachClause.sql}`,
    coachClause.params
  );
  return rows;
}

function kpiRevenue(payments) {
  return payments.reduce((total, row) => total + Number(row.amount), 0);
}

async function fetchActiveSubscriptionCount(connection, asOfDate, coachId) {
  const coachClause = directCoachClause(coachId);
  const [[row]] = await connection.query(
    `SELECT COUNT(*) AS count FROM subscriptions
     WHERE status IN ('active', 'expiring_soon') AND start_date <= ? AND (end_date IS NULL OR end_date >= ?) ${coachClause.sql}`,
    [asOfDate, asOfDate, ...coachClause.params]
  );
  return Number(row.count) || 0;
}

async function fetchNewClientsCount(connection, from, to, coachId) {
  // "new client" = earliest completed payment falls inside the range.
  const coachClause = directCoachClause(coachId);
  const [[row]] = await connection.query(
    `SELECT COUNT(*) AS count FROM (
       SELECT client_id, MIN(paid_at) AS first_paid
       FROM payments WHERE status = 'completed' ${coachClause.sql}
       GROUP BY client_id
     ) first_payments
     WHERE first_paid >= ? AND first_paid < ?`,
    [...coachClause.params, from, addDays(to, 1)]
  );
  return Number(row.count) || 0;
}

async function fetchRenewalRate(connection, from, to, coachId) {
  const coachClause = directCoachClause(coachId);
  const [ended] = await connection.query(
    `SELECT id, client_id, end_date FROM subscriptions
     WHERE end_date >= ? AND end_date < ? ${coachClause.sql}`,
    [from, addDays(to, 1), ...coachClause.params]
  );
  if (ended.length === 0) return { percent: 0, total: 0, renewed: 0 };
  const clientIds = [...new Set(ended.map((r) => r.client_id))];
  const [renewalPayments] = await connection.query(
    `SELECT client_id, paid_at FROM payments
     WHERE status = 'completed' AND client_id IN (${clientIds.map(() => '?').join(',')})`,
    clientIds
  );
  let renewed = 0;
  for (const sub of ended) {
    const windowEnd = addDays(new Date(sub.end_date), 7);
    const hit = renewalPayments.some((p) => p.client_id === sub.client_id
      && new Date(p.paid_at).getTime() > new Date(sub.end_date).getTime()
      && new Date(p.paid_at).getTime() <= windowEnd.getTime());
    if (hit) renewed += 1;
  }
  return { percent: Math.round((renewed / ended.length) * 1000) / 10, total: ended.length, renewed };
}

async function fetchWeeklyUpdates(connection, from, to, coachId) {
  const clientIds = await coachScopedClientIds(connection, coachId);
  const clause = inClause(clientIds);
  const [rows] = await connection.query(
    `SELECT client_id, week_start, is_timely, score FROM weekly_updates
     WHERE status = 'submitted' AND week_start >= ? AND week_start <= ? ${clause.sql}`,
    [fmt(from), fmt(to), ...clause.params]
  );
  return rows;
}

async function fetchMonthlyReviews(connection, from, to, coachId) {
  const clientIds = await coachScopedClientIds(connection, coachId);
  const clause = inClause(clientIds);
  const [rows] = await connection.query(
    `SELECT client_id, cycle_no, period_start, period_end, submitted_at, answers
     FROM monthly_reviews
     WHERE status IN ('submitted', 'reviewed', 'replied') AND submitted_at >= ? AND submitted_at < ? ${clause.sql}`,
    [from, addDays(to, 1), ...clause.params]
  );
  return rows.map((r) => ({ ...r, answers: parseJsonValue(r.answers, {}) }));
}

async function fetchPointsTransactions(connection, from, to, coachId) {
  const clientIds = await coachScopedClientIds(connection, coachId);
  const clause = inClause(clientIds);
  const [rows] = await connection.query(
    `SELECT type, points, reference_type, coupon_code, created_at FROM points_transactions
     WHERE created_at >= ? AND created_at < ? ${clause.sql}`,
    [from, addDays(to, 1), ...clause.params]
  );
  return rows;
}

async function fetchPointsEuroRate(connection) {
  const [[row]] = await connection.query(`SELECT euro_per_points FROM points_settings LIMIT 1`);
  return row && Number(row.euro_per_points) > 0 ? Number(row.euro_per_points) : 100;
}

// ---------------------------------------------------------------------------
// GET /api/analytics — the single combined payload for the dashboard.
// ---------------------------------------------------------------------------
router.get('/', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { from, to } = resolveRange(req.query);
    const compareEnabled = req.query.compare !== '0';
    const prev = previousRange({ from, to });
    const { isAdmin, coachId, coachList } = await resolveCoachScope(req, connection);

    const [
      currentPayments, previousPayments, pendingPayments,
      activeSubsNow, activeSubsPrev,
      newClientsCurrent, newClientsPrev,
      renewal, renewalPrev,
      weeklyUpdatesCurrent, weeklyUpdatesPrev,
      monthlyReviews,
      pointsTx,
      euroPerPoints,
    ] = await Promise.all([
      fetchCompletedPayments(connection, from, to, coachId),
      compareEnabled ? fetchCompletedPayments(connection, prev.from, prev.to, coachId) : Promise.resolve([]),
      fetchPendingPayments(connection, coachId),
      fetchActiveSubscriptionCount(connection, fmt(to), coachId),
      compareEnabled ? fetchActiveSubscriptionCount(connection, fmt(prev.to), coachId) : Promise.resolve(0),
      fetchNewClientsCount(connection, from, to, coachId),
      compareEnabled ? fetchNewClientsCount(connection, prev.from, prev.to, coachId) : Promise.resolve(0),
      fetchRenewalRate(connection, from, to, coachId),
      compareEnabled ? fetchRenewalRate(connection, prev.from, prev.to, coachId) : Promise.resolve({ percent: 0 }),
      fetchWeeklyUpdates(connection, from, to, coachId),
      compareEnabled ? fetchWeeklyUpdates(connection, prev.from, prev.to, coachId) : Promise.resolve([]),
      fetchMonthlyReviews(connection, from, to, coachId),
      fetchPointsTransactions(connection, from, to, coachId),
      fetchPointsEuroRate(connection),
    ]);

    // --- KPIs ---------------------------------------------------------
    const revenue = kpiRevenue(currentPayments);
    const revenuePrev = kpiRevenue(previousPayments);
    const updatesOnTimeCurrent = weeklyUpdatesCurrent.filter((r) => r.is_timely).length;
    const updatesOnTimePercent = weeklyUpdatesCurrent.length
      ? Math.round((updatesOnTimeCurrent / weeklyUpdatesCurrent.length) * 1000) / 10 : 0;
    const updatesOnTimePrevPercent = weeklyUpdatesPrev.length
      ? Math.round((weeklyUpdatesPrev.filter((r) => r.is_timely).length / weeklyUpdatesPrev.length) * 1000) / 10 : 0;
    const avgScore = weeklyUpdatesCurrent.length
      ? Math.round(weeklyUpdatesCurrent.reduce((t, r) => t + (Number(r.score) || 0), 0) / weeklyUpdatesCurrent.length) : 0;
    const avgScorePrev = weeklyUpdatesPrev.length
      ? Math.round(weeklyUpdatesPrev.reduce((t, r) => t + (Number(r.score) || 0), 0) / weeklyUpdatesPrev.length) : 0;

    const kpis = {
      revenue: { value: revenue, diff: compareEnabled ? revenue - revenuePrev : null, diffPercent: compareEnabled && revenuePrev > 0 ? Math.round(((revenue - revenuePrev) / revenuePrev) * 1000) / 10 : null },
      activeClients: { value: activeSubsNow, diff: compareEnabled ? activeSubsNow - activeSubsPrev : null },
      newClients: { value: newClientsCurrent, diff: compareEnabled ? newClientsCurrent - newClientsPrev : null },
      renewalRate: { value: renewal.percent, diffPoints: compareEnabled ? Math.round((renewal.percent - renewalPrev.percent) * 10) / 10 : null },
      updatesOnTime: { value: updatesOnTimePercent, diffPoints: compareEnabled ? Math.round((updatesOnTimePercent - updatesOnTimePrevPercent) * 10) / 10 : null },
      avgWeeklyScore: { value: avgScore, diff: compareEnabled ? avgScore - avgScorePrev : null },
    };

    // --- Revenue series (weekly if range <=31d, else monthly, last 6 buckets) ---
    const rangeDays = daysBetween(from, to);
    const useWeekly = rangeDays <= 31;
    const packageLabelFor = (row) => row.package_name_snapshot || 'Άλλο';
    const allPackageLabels = [...new Set(currentPayments.map(packageLabelFor))];
    const revenueSeries = [];
    if (useWeekly) {
      const weeks = Math.ceil(rangeDays / 7);
      for (let i = 0; i < weeks; i += 1) {
        const bucketStart = addDays(from, i * 7);
        const bucketEnd = addDays(bucketStart, 6) > to ? to : addDays(bucketStart, 6);
        const inBucket = currentPayments.filter((p) => {
          const d = new Date(p.paid_at);
          return d >= bucketStart && d <= addDays(bucketEnd, 1);
        });
        const byPackage = {};
        for (const label of allPackageLabels) byPackage[label] = 0;
        inBucket.forEach((p) => { byPackage[packageLabelFor(p)] = (byPackage[packageLabelFor(p)] || 0) + Number(p.amount); });
        revenueSeries.push({ label: `${bucketStart.getUTCDate()}/${bucketStart.getUTCMonth() + 1}`, total: inBucket.reduce((t, p) => t + Number(p.amount), 0), byPackage });
      }
    } else {
      const monthsBack = 6;
      const anchor = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
      const MONTH_SHORT = ['Ιαν', 'Φεβ', 'Μαρ', 'Απρ', 'Μαι', 'Ιουν', 'Ιουλ', 'Αυγ', 'Σεπ', 'Οκτ', 'Νοε', 'Δεκ'];
      const bucketStarts = [];
      for (let i = monthsBack - 1; i >= 0; i -= 1) bucketStarts.push(new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() - i, 1)));
      const wideFrom = bucketStarts[0];
      const widePayments = await fetchCompletedPayments(connection, wideFrom, to, coachId);
      const wideLabels = [...new Set(widePayments.map(packageLabelFor))];
      bucketStarts.forEach((bStart) => {
        const bEnd = new Date(Date.UTC(bStart.getUTCFullYear(), bStart.getUTCMonth() + 1, 1));
        const inBucket = widePayments.filter((p) => { const d = new Date(p.paid_at); return d >= bStart && d < bEnd; });
        const byPackage = {};
        for (const label of wideLabels) byPackage[label] = 0;
        inBucket.forEach((p) => { byPackage[packageLabelFor(p)] = (byPackage[packageLabelFor(p)] || 0) + Number(p.amount); });
        revenueSeries.push({ label: MONTH_SHORT[bStart.getUTCMonth()], total: inBucket.reduce((t, p) => t + Number(p.amount), 0), byPackage });
      });
    }

    // --- Packages breakdown (whole period) -----------------------------
    const packageStats = new Map();
    currentPayments.forEach((p) => {
      const label = packageLabelFor(p);
      const entry = packageStats.get(label) || { label, clients: new Set(), revenue: 0, count: 0, durationSum: 0 };
      entry.clients.add(p.client_id);
      entry.revenue += Number(p.amount);
      entry.count += 1;
      entry.durationSum += Number(p.duration_months) || 0;
      packageStats.set(label, entry);
    });
    const totalPackageRevenue = [...packageStats.values()].reduce((t, e) => t + e.revenue, 0) || 1;
    const packages = [...packageStats.values()]
      .sort((a, b) => b.revenue - a.revenue)
      .map((e, i) => ({
        label: e.label,
        color: packageColor(e.label, i),
        clients: e.clients.size,
        revenue: e.revenue,
        percentOfRevenue: Math.round((e.revenue / totalPackageRevenue) * 1000) / 10,
      }));
    const avgDurationMonths = currentPayments.length
      ? Math.round((currentPayments.reduce((t, p) => t + (Number(p.duration_months) || 0), 0) / currentPayments.length) * 10) / 10 : 0;
    const avgPaymentAmount = currentPayments.length ? Math.round(revenue / currentPayments.length) : 0;

    // --- Payment methods --------------------------------------------------
    const methodStats = new Map();
    currentPayments.forEach((p) => {
      const label = methodBucket(p.method);
      const entry = methodStats.get(label) || { label, amount: 0 };
      entry.amount += Number(p.amount);
      methodStats.set(label, entry);
    });
    const paymentMethods = ['Κάρτα (Stripe)', 'PayPal', 'Τραπεζικό έμβασμα', 'Μετρητά']
      .map((label) => ({ label, amount: methodStats.get(label)?.amount || 0 }))
      .map((m) => ({ ...m, percent: revenue > 0 ? Math.round((m.amount / revenue) * 1000) / 10 : 0 }));
    const pendingBankCash = pendingPayments.filter((p) => ['Τραπεζικό έμβασμα', 'Μετρητά'].includes(methodBucket(p.method)));
    const pending = {
      count: pendingBankCash.length,
      amount: pendingBankCash.reduce((t, p) => t + Number(p.amount), 0),
    };

    // --- Funnel (clients registered in the trailing 3 months — always this
    // fixed window, independent of the selected KPI period: conversion to
    // renewal needs more runway than a 7-day view to mean anything) --------
    const clientIdsScope = await coachScopedClientIds(connection, coachId);
    const scopeClause = inClause(clientIdsScope);
    const funnelWindowStart = addDays(todayUTC(), -89);
    const [registered] = await connection.query(
      `SELECT id FROM users WHERE role = 'client' AND created_at >= ? AND created_at < ? ${scopeClause.sql.replace('client_id', 'id')}`,
      [funnelWindowStart, addDays(todayUTC(), 1), ...scopeClause.params]
    );
    const registeredIds = registered.map((r) => r.id);
    let funnel = [
      { key: 'registered', label: 'Εγγραφές', count: registeredIds.length },
      { key: 'paid', label: 'Πλήρωσαν', count: 0 },
      { key: 'firstUpdate', label: '1ο update', count: 0 },
      { key: 'firstMonthDone', label: '1ος μήνας ολοκλ.', count: 0 },
      { key: 'renewed', label: 'Ανανέωσαν', count: 0 },
    ];
    if (registeredIds.length > 0) {
      const idsClause = registeredIds.map(() => '?').join(',');
      const [[paidRow]] = await connection.query(
        `SELECT COUNT(DISTINCT client_id) AS count FROM payments WHERE status = 'completed' AND client_id IN (${idsClause})`, registeredIds
      );
      const [[updateRow]] = await connection.query(
        `SELECT COUNT(DISTINCT client_id) AS count FROM weekly_updates WHERE status = 'submitted' AND client_id IN (${idsClause})`, registeredIds
      );
      const [[monthRow]] = await connection.query(
        `SELECT COUNT(DISTINCT client_id) AS count FROM monthly_reviews WHERE cycle_no = 1 AND status IN ('submitted','reviewed','replied') AND client_id IN (${idsClause})`, registeredIds
      );
      const [renewedCounts] = await connection.query(
        `SELECT client_id, COUNT(*) AS count FROM payments WHERE status = 'completed' AND client_id IN (${idsClause}) GROUP BY client_id HAVING COUNT(*) >= 2`, registeredIds
      );
      funnel = [
        { key: 'registered', label: 'Εγγραφές', count: registeredIds.length },
        { key: 'paid', label: 'Πλήρωσαν', count: Number(paidRow.count) || 0 },
        { key: 'firstUpdate', label: '1ο update', count: Number(updateRow.count) || 0 },
        { key: 'firstMonthDone', label: '1ος μήνας ολοκλ.', count: Number(monthRow.count) || 0 },
        { key: 'renewed', label: 'Ανανέωσαν', count: renewedCounts.length },
      ];
    }
    funnel = funnel.map((stage) => ({ ...stage, percentOfFirst: funnel[0].count > 0 ? Math.round((stage.count / funnel[0].count) * 1000) / 10 : 0 }));

    // --- Consistency (on-time / late / missed, ISO-week based) -----------
    const weekCount = Math.max(1, Math.round(rangeDays / 7));
    const onTime = weeklyUpdatesCurrent.filter((r) => r.is_timely).length;
    const late = weeklyUpdatesCurrent.filter((r) => !r.is_timely).length;
    const activeClientCount = clientIdsScope ? clientIdsScope.length : (await connection.query(
      `SELECT COUNT(*) AS count FROM users WHERE role = 'client'`
    ))[0][0].count;
    const expected = Math.max(weeklyUpdatesCurrent.length, activeClientCount * weekCount);
    const missed = Math.max(0, expected - onTime - late);
    const consistencyTotal = Math.max(1, onTime + late + missed);
    const consistency = {
      onTimePercent: Math.round((onTime / consistencyTotal) * 1000) / 10,
      latePercent: Math.round((late / consistencyTotal) * 1000) / 10,
      missedPercent: Math.round((missed / consistencyTotal) * 1000) / 10,
    };

    // --- Score series: trailing 12 weeks ending today (always "now") -----
    const twelveWeeksAgo = addDays(todayUTC(), -7 * 12);
    const scopeWU = inClause(clientIdsScope);
    const [scoreRows] = await connection.query(
      `SELECT week_start, score FROM weekly_updates WHERE status = 'submitted' AND week_start >= ? ${scopeWU.sql}`,
      [fmt(twelveWeeksAgo), ...scopeWU.params]
    );
    const scoreBuckets = [];
    for (let i = 0; i < 12; i += 1) {
      const wkStart = addDays(twelveWeeksAgo, i * 7);
      const wkEnd = addDays(wkStart, 7);
      const inWeek = scoreRows.filter((r) => { const d = new Date(r.week_start); return d >= wkStart && d < wkEnd; });
      const avg = inWeek.length ? Math.round(inWeek.reduce((t, r) => t + (Number(r.score) || 0), 0) / inWeek.length) : null;
      scoreBuckets.push(avg);
    }
    const scoreSeries = scoreBuckets;

    // --- Satisfaction ------------------------------------------------------
    const satisfactionFields = [
      { id: 'training_satisfaction', label: 'Προπονητικό πλάνο' },
      { id: 'nutrition_satisfaction', label: 'Διατροφικό πλάνο' },
      { id: 'consistency_satisfaction', label: 'Συνέπεια πελάτη' },
    ];
    const satisfactionBars = satisfactionFields.map((field) => {
      const values = monthlyReviews.map((r) => Number(r.answers?.[field.id])).filter((v) => Number.isInteger(v) && v >= 1 && v <= 5);
      const avg = values.length ? Math.round((values.reduce((t, v) => t + v, 0) / values.length) * 10) / 10 : 0;
      return { label: field.label, average: avg };
    });
    const commValues = monthlyReviews
      .map((r) => COMMUNICATION_SCORE[chipValues(r.answers?.communication_satisfaction)[0]])
      .filter((v) => Number.isInteger(v));
    satisfactionBars.push({
      label: 'Επικοινωνία',
      average: commValues.length ? Math.round((commValues.reduce((t, v) => t + v, 0) / commValues.length) * 10) / 10 : 0,
    });
    const focusCounts = new Map();
    monthlyReviews.forEach((r) => {
      [...chipValues(r.answers?.training_focus), ...chipValues(r.answers?.nutrition_focus)].forEach((chip) => {
        focusCounts.set(chip, (focusCounts.get(chip) || 0) + 1);
      });
    });
    const topFocus = [...focusCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([label, count]) => ({ label, count }));
    const satisfaction = { responses: monthlyReviews.length, bars: satisfactionBars, topFocus };

    // --- Points & coupons --------------------------------------------------
    const earned = pointsTx.filter((t) => t.type === 'earned');
    const redeemed = pointsTx.filter((t) => t.type === 'redeemed');
    const expired = pointsTx.filter((t) => t.type === 'expired');
    const earnedByRef = new Map();
    earned.forEach((t) => { const key = t.reference_type || 'other'; earnedByRef.set(key, (earnedByRef.get(key) || 0) + Number(t.points)); });
    const totalEarnedPoints = earned.reduce((t, r) => t + Number(r.points), 0) || 1;
    const REF_LABELS = { payment: 'πληρωμές', weekly_update: 'updates', early_renewal: 'πρόωρη ανανέωση', birthday: 'γενέθλια/συστάσεις', referral: 'γενέθλια/συστάσεις' };
    const sourceBreakdown = [...earnedByRef.entries()].map(([ref, points]) => ({
      label: REF_LABELS[ref] || ref,
      percent: Math.round((points / totalEarnedPoints) * 1000) / 10,
    }));
    const points = {
      given: earned.reduce((t, r) => t + Number(r.points), 0),
      givenEuro: Math.round(earned.reduce((t, r) => t + Number(r.points), 0) / euroPerPoints),
      redeemedPoints: redeemed.reduce((t, r) => t + Number(r.points), 0),
      redeemedCoupons: new Set(redeemed.map((r) => r.coupon_code).filter(Boolean)).size || redeemed.length,
      expiredPoints: expired.reduce((t, r) => t + Number(r.points), 0),
      expiredCoupons: new Set(expired.map((r) => r.coupon_code).filter(Boolean)).size || expired.length,
      sourceBreakdown,
    };

    res.json({
      meta: {
        from: fmt(from), to: fmt(to),
        compareFrom: fmt(prev.from), compareTo: fmt(prev.to),
        compareEnabled, isAdmin, coachId: coachId || null, coachList,
      },
      kpis, revenueSeries, packages, avgDurationMonths, avgPaymentAmount,
      paymentMethods, pending, funnel, consistency, scoreSeries, satisfaction, points,
    });
  } catch (error) {
    console.error('Analytics fetch failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// ---------------------------------------------------------------------------
// GET /api/analytics/attention — always "now", independent of selected range.
// ---------------------------------------------------------------------------
router.get('/attention', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { coachId } = await resolveCoachScope(req, connection);
    const clientIds = await coachScopedClientIds(connection, coachId);
    const scope = inClause(clientIds);
    const today = todayUTC();
    const fourWeeksAgo = addDays(today, -28);

    const [candidates] = await connection.query(
      `SELECT u.id, u.full_name, u.profile_photo,
              sub.plan_name, sub.start_date,
              (SELECT COUNT(*) FROM weekly_updates wu WHERE wu.client_id = u.id AND wu.status = 'submitted' AND wu.week_start >= ?) AS submitted_count,
              (SELECT AVG(wu2.score) FROM weekly_updates wu2 WHERE wu2.client_id = u.id AND wu2.status = 'submitted' AND wu2.week_start >= ?) AS avg_score,
              (SELECT COUNT(*) FROM monthly_reviews mr WHERE mr.client_id = u.id AND mr.status = 'open') AS open_reviews
       FROM users u
       LEFT JOIN subscriptions sub ON sub.client_id = u.id AND sub.status IN ('active', 'expiring_soon')
       WHERE u.role = 'client' ${scope.sql.replace('client_id', 'u.id')}`,
      [fmt(fourWeeksAgo), fmt(fourWeeksAgo), ...scope.params]
    );

    // Amber: score dropping 3 consecutive weeks (trend computed in JS over
    // the last 8 weeks of submitted scores per client).
    const eightWeeksAgo = addDays(today, -56);
    const [recentScores] = await connection.query(
      `SELECT client_id, week_start, score FROM weekly_updates
       WHERE status = 'submitted' AND week_start >= ? AND score IS NOT NULL ${scope.sql}`,
      [fmt(eightWeeksAgo), ...scope.params]
    );
    const scoresByClient = new Map();
    recentScores.forEach((r) => {
      const arr = scoresByClient.get(r.client_id) || [];
      arr.push({ week: r.week_start, score: Number(r.score) });
      scoresByClient.set(r.client_id, arr);
    });
    const decliningClientIds = new Set();
    scoresByClient.forEach((arr, clientId) => {
      arr.sort((a, b) => new Date(a.week).getTime() - new Date(b.week).getTime());
      const last3 = arr.slice(-3);
      if (last3.length === 3 && last3[0].score > last3[1].score && last3[1].score > last3[2].score) {
        decliningClientIds.add(clientId);
      }
    });

    const expectedUpdates = 4;
    const items = [];
    candidates.forEach((row) => {
      const missed = Math.max(0, expectedUpdates - Number(row.submitted_count || 0));
      const score = row.avg_score != null ? Math.round(Number(row.avg_score)) : null;
      const months = monthsElapsedSince(row.start_date, today);
      const base = { clientId: row.id, name: row.full_name, photo: row.profile_photo, plan: row.plan_name, months };

      const redReasons = [];
      if (missed >= 2) redReasons.push(`${missed} χαμένα updates`);
      if (score != null && score < 60) redReasons.push(`σκορ ${score}`);
      if (Number(row.open_reviews) > 0) redReasons.push('χωρίς ανασκόπηση');
      if (redReasons.length > 0) {
        const action = (missed >= 2 || (score != null && score < 60)) ? 'message' : 'reminder';
        items.push({ ...base, level: 'red', reason: redReasons.join(' · '), action });
      } else if (decliningClientIds.has(row.id)) {
        items.push({ ...base, level: 'amber', reason: 'σκορ πέφτει 3 εβδομάδες', action: 'message' });
      }
    });

    const [expiringSoon] = await connection.query(
      `SELECT sub.client_id, u.full_name, u.profile_photo, sub.plan_name, sub.start_date, sub.end_date
       FROM subscriptions sub JOIN users u ON u.id = sub.client_id
       WHERE sub.status IN ('active', 'expiring_soon') AND sub.end_date BETWEEN ? AND ? ${scope.sql.replace('client_id', 'sub.client_id')}`,
      [fmt(today), fmt(addDays(today, 7)), ...scope.params]
    );
    expiringSoon.forEach((row) => {
      const daysUntil = Math.max(0, Math.round((new Date(row.end_date).getTime() - today.getTime()) / MS_DAY));
      items.push({
        clientId: row.client_id, name: row.full_name, photo: row.profile_photo, plan: row.plan_name,
        months: monthsElapsedSince(row.start_date, today),
        level: 'amber', reason: `λήγει σε ${daysUntil} ημέρες`, action: 'renew',
      });
    });

    res.json({ items: items.slice(0, 50) });
  } catch (error) {
    console.error('Analytics attention list failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// ---------------------------------------------------------------------------
// GET /api/analytics/expirations?days=14 — always "now".
// ---------------------------------------------------------------------------
router.get('/expirations', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { coachId } = await resolveCoachScope(req, connection);
    const clientIds = await coachScopedClientIds(connection, coachId);
    const scope = inClause(clientIds);
    const days = Number(req.query.days) > 0 ? Number(req.query.days) : 14;
    const today = todayUTC();
    const [rows] = await connection.query(
      `SELECT sub.client_id, u.full_name, sub.plan_name, sub.start_date, sub.end_date, sub.price,
              (SELECT COUNT(*) FROM subscriptions next_sub
               WHERE next_sub.client_id = sub.client_id AND next_sub.id <> sub.id
                 AND next_sub.start_date >= sub.end_date) AS has_next_period
       FROM subscriptions sub JOIN users u ON u.id = sub.client_id
       WHERE sub.status IN ('active', 'expiring_soon') AND sub.end_date BETWEEN ? AND ? ${scope.sql.replace('client_id', 'sub.client_id')}
       ORDER BY sub.end_date ASC`,
      [fmt(today), fmt(addDays(today, days)), ...scope.params]
    );
    const items = rows.map((row) => {
      const daysUntil = Math.round((new Date(row.end_date).getTime() - today.getTime()) / MS_DAY);
      return {
        clientId: row.client_id, name: row.full_name, plan: row.plan_name,
        months: monthsElapsedSince(row.start_date, today),
        daysUntil, amount: Number(row.price) || 0,
        hasNextPayment: Number(row.has_next_period) > 0,
      };
    });
    res.json({
      count: items.length,
      potentialRevenue: items.reduce((t, i) => t + i.amount, 0),
      items,
    });
  } catch (error) {
    console.error('Analytics expirations failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

// ---------------------------------------------------------------------------
// GET /api/analytics/export — CSV, UTF-8 BOM, same range/scope as main call.
// ---------------------------------------------------------------------------
router.get('/export', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const { from, to } = resolveRange(req.query);
    const { coachId } = await resolveCoachScope(req, connection);
    const payments = await fetchCompletedPayments(connection, from, to, coachId);

    const lines = [];
    lines.push('Σύνολο εσόδων περιόδου;' + payments.reduce((t, p) => t + Number(p.amount), 0).toFixed(2));
    lines.push('');
    lines.push('Ημερομηνία;Πελάτης;Πακέτο;Ποσό;Τρόπος πληρωμής');
    payments.forEach((p) => {
      lines.push([
        new Date(p.paid_at).toISOString().slice(0, 10),
        `#${p.client_id}`,
        p.package_name_snapshot || 'Άλλο',
        Number(p.amount).toFixed(2),
        methodBucket(p.method),
      ].join(';'));
    });

    const csv = '﻿' + lines.join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="analytics-${fmt(from)}_${fmt(to)}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error('Analytics export failed:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

export default router;
