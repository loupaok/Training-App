import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { canIssueReceiptForPayment, formatReceiptNumber, nextReceiptSequence } from './receipt-logic.js';
import { generateReceiptPdf } from './receipt-pdf.js';
import { sendMail } from './mailer.js';

const DEFAULT_FOOTER = 'Ευχαριστούμε για την εμπιστοσύνη! Για οποιαδήποτε απορία, στείλε μας μήνυμα μέσα από την εφαρμογή.';
const DEFAULT_SMALL_NOTE = 'Το παρόν αποτελεί απόδειξη πληρωμής συνδρομής και δεν αποτελεί φορολογικό παραστατικό.';
let schemaReady = false;

export { canIssueReceiptForPayment, formatReceiptNumber, nextReceiptSequence } from './receipt-logic.js';

export async function ensureReceiptSchema(connection) {
  if (isPostgres) {
    schemaReady = true;
    return;
  }
  if (schemaReady) return;
  await connection.query(`CREATE TABLE IF NOT EXISTS business_settings (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    business_name VARCHAR(255) NULL, trade_name VARCHAR(255) NULL, legal_form VARCHAR(120) NULL,
    vat_number VARCHAR(32) NULL, tax_office VARCHAR(120) NULL, gemi_number VARCHAR(64) NULL,
    activity_description VARCHAR(500) NULL, street VARCHAR(160) NULL, street_number VARCHAR(32) NULL,
    city VARCHAR(120) NULL, postal_code VARCHAR(24) NULL, country VARCHAR(120) NULL DEFAULT 'Ελλάδα',
    contact_email VARCHAR(255) NULL, phone VARCHAR(64) NULL, website VARCHAR(500) NULL, instagram VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);
  await connection.query(`CREATE TABLE IF NOT EXISTS receipt_settings (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY, logo_light_url VARCHAR(500) NULL, logo_dark_url VARCHAR(500) NULL,
    prefix VARCHAR(20) NOT NULL DEFAULT 'SPT-', yearly_reset TINYINT(1) NOT NULL DEFAULT 1,
    next_number INT UNSIGNED NOT NULL DEFAULT 1, sequence_year SMALLINT UNSIGNED NULL,
    show_period TINYINT(1) NOT NULL DEFAULT 1, show_method TINYINT(1) NOT NULL DEFAULT 1,
    show_points TINYINT(1) NOT NULL DEFAULT 1, show_client_vat TINYINT(1) NOT NULL DEFAULT 1,
    show_package_features TINYINT(1) NOT NULL DEFAULT 0, footer_text TEXT NULL, small_note TEXT NULL,
    email_enabled TINYINT(1) NOT NULL DEFAULT 0, email_subject VARCHAR(255) NULL, email_body TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);
  await connection.query(`CREATE TABLE IF NOT EXISTS receipts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, number VARCHAR(64) NOT NULL, payment_id INT NOT NULL,
    client_id INT NOT NULL, status ENUM('issued', 'void') NOT NULL DEFAULT 'issued', version INT UNSIGNED NOT NULL DEFAULT 1,
    snapshot JSON NOT NULL, issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, voided_at TIMESTAMP NULL,
    void_reason TEXT NULL, replaced_by_id BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_receipts_number (number), KEY idx_receipts_payment (payment_id),
    KEY idx_receipts_client_issued (client_id, issued_at DESC),
    CONSTRAINT fk_receipts_payment FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT,
    CONSTRAINT fk_receipts_client FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE RESTRICT,
    CONSTRAINT fk_receipts_replaced_by FOREIGN KEY (replaced_by_id) REFERENCES receipts(id) ON DELETE SET NULL
  )`);
  await connection.query(`CREATE TABLE IF NOT EXISTS receipt_revisions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, receipt_id BIGINT UNSIGNED NOT NULL,
    version INT UNSIGNED NOT NULL, changed_by INT NULL, changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    change_type ENUM('created', 'edited', 'voided', 'reissued', 'emailed') NOT NULL DEFAULT 'created',
    diff JSON NULL, emailed TINYINT(1) NOT NULL DEFAULT 0,
    KEY idx_receipt_revisions_receipt (receipt_id, version),
    CONSTRAINT fk_receipt_revisions_receipt FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE,
    CONSTRAINT fk_receipt_revisions_user FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
  )`);
  try { await connection.query('ALTER TABLE receipts DROP INDEX uq_receipts_payment'); }
  catch (error) { if (!['ER_CANT_DROP_FIELD_OR_KEY', 'ER_DROP_INDEX_FK'].includes(error.code)) throw error; }
  try { await connection.query('ALTER TABLE receipts ADD KEY idx_receipts_payment (payment_id)'); }
  catch (error) { if (error.code !== 'ER_DUP_KEYNAME') throw error; }
  await connection.query("INSERT IGNORE INTO business_settings (id, country) VALUES (1, 'Ελλάδα')");
  await connection.query(`INSERT IGNORE INTO receipt_settings
    (id, prefix, yearly_reset, next_number, show_period, show_method, show_points, show_client_vat, show_package_features, footer_text, small_note)
    VALUES (1, 'SPT-', 1, 1, 1, 1, 1, 1, 0, ?, ?)`, [DEFAULT_FOOTER, DEFAULT_SMALL_NOTE]);
  schemaReady = true;
}

function toCents(value) { return Math.round((Number(value) || 0) * 100); }
function jsonValue(value) {
  if (value == null) return null;
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return value; } }
  return value;
}

export async function sendReceiptEmail(receiptId, changedBy = null) {
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const [[receipt]] = await connection.query(
      `SELECT r.*, u.email, u.full_name FROM receipts r
       JOIN users u ON u.id = r.client_id WHERE r.id = ? LIMIT 1`, [receiptId]);
    if (!receipt) throw new Error(`Receipt ${receiptId} was not found`);
    if (!receipt.email) return { skipped: true, reason: 'missing_email' };
    const snapshot = jsonValue(receipt.snapshot) || {};
    const config = snapshot.settings || {};
    const pdf = await generateReceiptPdf(receipt);
    const subject = String(config.emailSubject || `Η απόδειξη πληρωμής σου ${receipt.number}`)
      .replace(/\{\{number\}\}/g, receipt.number)
      .replace(/\{\{clientName\}\}/g, receipt.full_name || '');
    const body = String(config.emailBody || 'Γεια σου {{clientName}},\n\nΕπισυνάπτεται η απόδειξη πληρωμής σου.')
      .replace(/\{\{number\}\}/g, receipt.number)
      .replace(/\{\{clientName\}\}/g, receipt.full_name || '');
    const mailResult = await sendMail({
      to: receipt.email, subject,
      html: `<p>${body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`,
      attachments: [{ filename: `receipt-${receipt.number}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });
    if (mailResult?.skipped) return mailResult;
    await connection.query(
      `INSERT INTO receipt_revisions (receipt_id, version, changed_by, change_type, emailed, diff)
       VALUES (?, ?, ?, 'emailed', 1, ${isPostgres ? '?::jsonb' : "JSON_OBJECT('email', ?)"})`,
      [receipt.id, receipt.version, changedBy, isPostgres ? JSON.stringify({ email: receipt.email }) : receipt.email],
    );
    return { sent: true, email: receipt.email, number: receipt.number };
  } finally { connection.release(); }
}

async function buildSnapshot(connection, payment, business, settings) {
  const [[client]] = await connection.query(
    `SELECT u.id, u.full_name, u.email, c.phone, c.city FROM users u
     LEFT JOIN clients c ON c.user_id = u.id WHERE u.id = ? LIMIT 1`, [payment.client_id]);
  const [[points]] = await connection.query(
    `SELECT COALESCE(SUM(points), 0) AS awarded_points FROM points_transactions
     WHERE client_id = ? AND reference_type = 'payment' AND reference_id = ? AND type = 'earned'`,
    [payment.client_id, payment.id]);
  return {
    schemaVersion: 1, issuedFromPaymentId: payment.id,
    business: { name: business?.business_name || null, tradeName: business?.trade_name || null,
      legalForm: business?.legal_form || null, vatNumber: business?.vat_number || null,
      taxOffice: business?.tax_office || null, gemiNumber: business?.gemi_number || null,
      activityDescription: business?.activity_description || null,
      address: [business?.street, business?.street_number, business?.city, business?.postal_code, business?.country].filter(Boolean).join(', ') || null,
      contactEmail: business?.contact_email || null, phone: business?.phone || null,
      website: business?.website || null, instagram: business?.instagram || null },
    client: { id: payment.client_id, name: client?.full_name || null, email: client?.email || null,
      phone: client?.phone || null, city: client?.city || null, vatNumber: null },
    payment: { id: payment.id, amountCents: toCents(payment.amount), currency: payment.currency || 'EUR',
      method: payment.method || 'other', paidAt: payment.paid_at || null, referenceNumber: payment.reference_number || null,
      originalAmountCents: payment.original_amount_cents != null ? Number(payment.original_amount_cents) : null,
      discountAmountCents: payment.discount_amount_cents != null ? Number(payment.discount_amount_cents) : null,
      discountLabel: payment.offer_name || payment.coupon_code || null },
    subscription: { id: payment.subscription_id || null,
      packageName: payment.package_name_snapshot || payment.plan_name || 'Συνδρομή coaching',
      durationMonths: payment.duration_months ? Number(payment.duration_months) : null,
      periodStart: payment.start_date || null, periodEnd: payment.end_date || null,
      features: jsonValue(payment.features_snapshot) || [] },
    pointsAwarded: Number(points?.awarded_points) || 0,
    settings: { showPeriod: Boolean(settings.show_period), showMethod: Boolean(settings.show_method),
      showPoints: Boolean(settings.show_points), showClientVat: Boolean(settings.show_client_vat),
      showPackageFeatures: Boolean(settings.show_package_features), footerText: settings.footer_text || DEFAULT_FOOTER,
      smallNote: settings.small_note || DEFAULT_SMALL_NOTE, logoLightUrl: settings.logo_light_url || null,
      logoDarkUrl: settings.logo_dark_url || null },
  };
}

export async function issueReceipt(paymentId) {
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    await connection.beginTransaction();
    const [[settings]] = await connection.query('SELECT * FROM receipt_settings WHERE id = 1 FOR UPDATE');
    const [[existing]] = await connection.query('SELECT id, number, status, version FROM receipts WHERE payment_id = ? FOR UPDATE', [paymentId]);
    if (existing) { await connection.commit(); return { ...existing, created: false }; }
    const [[payment]] = await connection.query(
      `SELECT p.*, s.plan_name, s.start_date, s.end_date, o.name AS offer_name, pc.code AS coupon_code
       FROM payments p
       LEFT JOIN subscriptions s ON s.id = p.subscription_id
       LEFT JOIN offers o ON o.id = p.offer_id
       LEFT JOIN promo_coupons pc ON pc.id = p.coupon_id
       WHERE p.id = ? FOR UPDATE`, [paymentId]);
    if (!payment) throw new Error(`Payment ${paymentId} was not found`);
    if (!canIssueReceiptForPayment(payment.status)) { await connection.commit(); return { created: false, skipped: true, reason: `payment_status_${payment.status}` }; }
    const [[yearRow]] = await connection.query(isPostgres ? 'SELECT EXTRACT(YEAR FROM CURRENT_DATE)::int AS year' : 'SELECT YEAR(CURDATE()) AS year');
    const allocation = nextReceiptSequence(settings, yearRow.year);
    const number = formatReceiptNumber(settings.prefix, allocation.year, allocation.sequence);
    const [[business]] = await connection.query('SELECT * FROM business_settings WHERE id = 1 LIMIT 1');
    const snapshot = await buildSnapshot(connection, payment, business, settings);
    const [created] = await connection.query(
      `INSERT INTO receipts (number, payment_id, client_id, status, version, snapshot) VALUES (?, ?, ?, 'issued', 1, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [number, payment.id, payment.client_id, JSON.stringify(snapshot)]);
    await connection.query('UPDATE receipt_settings SET next_number = ?, sequence_year = ? WHERE id = 1', [allocation.nextNumber, allocation.year]);
    await connection.query(`INSERT INTO receipt_revisions (receipt_id, version, change_type, diff)
      VALUES (?, 1, 'created', ${isPostgres ? '?::jsonb' : "JSON_OBJECT('number', ?, 'paymentId', ?)"})`,
    isPostgres
      ? [created.insertId, JSON.stringify({ number, paymentId: payment.id })]
      : [created.insertId, number, payment.id]);
    await connection.commit();
    const result = { id: created.insertId, number, status: 'issued', version: 1, created: true };
    if (Boolean(settings.email_enabled)) {
      try { await sendReceiptEmail(created.insertId); }
      catch (error) { console.error(`Receipt email failed for #${created.insertId}:`, error.message); }
    }
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

export async function voidAndReissueReceipt(receiptId, reason, changedBy) {
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    await connection.beginTransaction();
    const [[current]] = await connection.query('SELECT * FROM receipts WHERE id = ? FOR UPDATE', [receiptId]);
    if (!current) throw new Error('Receipt not found');
    if (current.status !== 'issued') throw new Error('Only issued receipts can be reissued');
    const [[settings]] = await connection.query('SELECT * FROM receipt_settings WHERE id = 1 FOR UPDATE');
    const [[yearRow]] = await connection.query(isPostgres ? 'SELECT EXTRACT(YEAR FROM CURRENT_DATE)::int AS year' : 'SELECT YEAR(CURDATE()) AS year');
    const allocation = nextReceiptSequence(settings, yearRow.year);
    const number = formatReceiptNumber(settings.prefix, allocation.year, allocation.sequence);
    const [replacement] = await connection.query(
      `INSERT INTO receipts (number, payment_id, client_id, status, version, snapshot)
       VALUES (?, ?, ?, 'issued', ?, ?)${isPostgres ? ' RETURNING id' : ''}`,
      [number, current.payment_id, current.client_id, Number(current.version) + 1, current.snapshot],
    );
    const note = String(reason || 'Επανέκδοση απόδειξης');
    await connection.query("UPDATE receipts SET status='void', voided_at=NOW(), void_reason=?, replaced_by_id=? WHERE id=?", [note, replacement.insertId, current.id]);
    await connection.query('UPDATE receipt_settings SET next_number=?, sequence_year=? WHERE id=1', [allocation.nextNumber, allocation.year]);
    await connection.query(`INSERT INTO receipt_revisions (receipt_id, version, changed_by, change_type, diff) VALUES (?, ?, ?, 'voided', ${isPostgres ? '?::jsonb' : "JSON_OBJECT('reason', ?, 'replacedById', ?)"})`,
      isPostgres ? [current.id, current.version, changedBy || null, JSON.stringify({ reason: note, replacedById: replacement.insertId })] : [current.id, current.version, changedBy || null, note, replacement.insertId]);
    await connection.query(`INSERT INTO receipt_revisions (receipt_id, version, changed_by, change_type, diff) VALUES (?, ?, ?, 'reissued', ${isPostgres ? '?::jsonb' : "JSON_OBJECT('replacesReceiptId', ?, 'reason', ?)"})`,
      isPostgres ? [replacement.insertId, Number(current.version) + 1, changedBy || null, JSON.stringify({ replacesReceiptId: current.id, reason: note })] : [replacement.insertId, Number(current.version) + 1, changedBy || null, current.id, note]);
    await connection.commit();
    return { id: replacement.insertId, number, version: Number(current.version) + 1, replacesReceiptId: current.id };
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}
