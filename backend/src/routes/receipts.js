import express from 'express';
import { body, param, query, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { ensureReceiptSchema, issueReceipt, sendReceiptEmail, voidAndReissueReceipt } from '../lib/receipts.js';
import { generateReceiptPdf } from '../lib/receipt-pdf.js';

const router = express.Router();

router.use(authenticateToken);

const asBoolean = (value) => Boolean(value);
const jsonValue = (value, fallback = {}) => {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
};

function normalizeSettings(business, receipt) {
  return {
    business: {
      businessName: business?.business_name || '', tradeName: business?.trade_name || '', legalForm: business?.legal_form || '',
      vatNumber: business?.vat_number || '', taxOffice: business?.tax_office || '', gemiNumber: business?.gemi_number || '',
      activityDescription: business?.activity_description || '', street: business?.street || '', streetNumber: business?.street_number || '',
      city: business?.city || '', postalCode: business?.postal_code || '', country: business?.country || 'Ελλάδα',
      contactEmail: business?.contact_email || '', phone: business?.phone || '', website: business?.website || '', instagram: business?.instagram || '',
    },
    receipt: {
      logoLightUrl: receipt?.logo_light_url || '', logoDarkUrl: receipt?.logo_dark_url || '', prefix: receipt?.prefix || 'SPT-',
      yearlyReset: asBoolean(receipt?.yearly_reset), nextNumber: Number(receipt?.next_number) || 1,
      sequenceYear: receipt?.sequence_year ? Number(receipt.sequence_year) : null,
      showPeriod: asBoolean(receipt?.show_period), showMethod: asBoolean(receipt?.show_method),
      showPoints: asBoolean(receipt?.show_points), showClientVat: asBoolean(receipt?.show_client_vat),
      showPackageFeatures: asBoolean(receipt?.show_package_features), footerText: receipt?.footer_text || '',
      smallNote: receipt?.small_note || '', emailEnabled: asBoolean(receipt?.email_enabled),
      emailSubject: receipt?.email_subject || '', emailBody: receipt?.email_body || '',
    },
  };
}

function normalizeReceipt(row, includeSnapshot = false) {
  const receipt = {
    id: Number(row.id), number: row.number, paymentId: Number(row.payment_id), clientId: Number(row.client_id),
    clientName: row.client_name || null, clientEmail: row.client_email || null, status: row.status,
    version: Number(row.version), issuedAt: row.issued_at, voidedAt: row.voided_at || null,
    voidReason: row.void_reason || null, amountCents: Math.round((Number(row.amount) || 0) * 100),
    currency: row.currency || 'EUR', method: row.method || 'other', paidAt: row.paid_at || null,
  };
  if (includeSnapshot) receipt.snapshot = jsonValue(row.snapshot, {});
  return receipt;
}

async function canReadClient(connection, user, clientId) {
  if (user.role === 'admin' || Number(user.id) === Number(clientId)) return true;
  if (user.role !== 'coach') return false;
  const [[assignment]] = await connection.query(
    "SELECT id FROM coach_clients WHERE coach_id = ? AND client_id = ? AND status = 'active' LIMIT 1",
    [user.id, clientId],
  );
  return Boolean(assignment);
}

router.get('/settings', authorizeRole(['admin']), async (_req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const [[business]] = await connection.query('SELECT * FROM business_settings WHERE id = 1 LIMIT 1');
    const [[receipt]] = await connection.query('SELECT * FROM receipt_settings WHERE id = 1 LIMIT 1');
    return res.json(normalizeSettings(business, receipt));
  } catch (error) {
    console.error('Receipt settings load failed:', error);
    return res.status(500).json({ message: 'Could not load receipt settings.' });
  } finally { connection.release(); }
});

const settingsValidators = [
  body('business').isObject(), body('receipt').isObject(),
  body('business.businessName').optional().isString().isLength({ max: 255 }),
  body('business.tradeName').optional().isString().isLength({ max: 255 }),
  body('business.legalForm').optional().isString().isLength({ max: 120 }),
  body('business.vatNumber').optional().isString().isLength({ max: 32 }),
  body('business.taxOffice').optional().isString().isLength({ max: 120 }),
  body('business.gemiNumber').optional().isString().isLength({ max: 64 }),
  body('business.activityDescription').optional().isString().isLength({ max: 500 }),
  body('business.street').optional().isString().isLength({ max: 160 }),
  body('business.streetNumber').optional().isString().isLength({ max: 32 }),
  body('business.city').optional().isString().isLength({ max: 120 }),
  body('business.postalCode').optional().isString().isLength({ max: 24 }),
  body('business.country').optional().isString().isLength({ max: 120 }),
  body('business.contactEmail').optional({ checkFalsy: true }).isEmail().normalizeEmail(),
  body('business.phone').optional().isString().isLength({ max: 64 }),
  body('business.website').optional({ checkFalsy: true }).isURL({ protocols: ['https'], require_protocol: true }).isLength({ max: 500 }),
  body('business.instagram').optional({ checkFalsy: true }).isURL({ protocols: ['https'], require_protocol: true }).isLength({ max: 255 }),
  body('receipt.logoLightUrl').optional({ checkFalsy: true }).isString().isLength({ max: 500 }),
  body('receipt.logoDarkUrl').optional({ checkFalsy: true }).isString().isLength({ max: 500 }),
  body('receipt.prefix').optional().isString().trim().isLength({ min: 1, max: 20 }),
  body('receipt.yearlyReset').optional().isBoolean(),
  body('receipt.nextNumber').optional().isInt({ min: 1, max: 99999999 }),
  body('receipt.showPeriod').optional().isBoolean(), body('receipt.showMethod').optional().isBoolean(),
  body('receipt.showPoints').optional().isBoolean(), body('receipt.showClientVat').optional().isBoolean(),
  body('receipt.showPackageFeatures').optional().isBoolean(), body('receipt.emailEnabled').optional().isBoolean(),
  body('receipt.footerText').optional().isString().isLength({ max: 5000 }),
  body('receipt.smallNote').optional().isString().isLength({ max: 5000 }),
  body('receipt.emailSubject').optional().isString().isLength({ max: 255 }),
  body('receipt.emailBody').optional().isString().isLength({ max: 10000 }),
];

router.put('/settings', authorizeRole(['admin']), settingsValidators, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const business = req.body.business || {};
    const receipt = req.body.receipt || {};
    await connection.beginTransaction();
    await connection.query(
      `UPDATE business_settings SET business_name=?, trade_name=?, legal_form=?, vat_number=?, tax_office=?, gemi_number=?,
        activity_description=?, street=?, street_number=?, city=?, postal_code=?, country=?, contact_email=?, phone=?, website=?, instagram=? WHERE id=1`,
      [business.businessName || null, business.tradeName || null, business.legalForm || null, business.vatNumber || null,
        business.taxOffice || null, business.gemiNumber || null, business.activityDescription || null, business.street || null,
        business.streetNumber || null, business.city || null, business.postalCode || null, business.country || 'Ελλάδα',
        business.contactEmail || null, business.phone || null, business.website || null, business.instagram || null],
    );
    await connection.query(
      `UPDATE receipt_settings SET logo_light_url=?, logo_dark_url=?, prefix=?, yearly_reset=?, next_number=?,
        show_period=?, show_method=?, show_points=?, show_client_vat=?, show_package_features=?, footer_text=?, small_note=?,
        email_enabled=?, email_subject=?, email_body=? WHERE id=1`,
      [receipt.logoLightUrl || null, receipt.logoDarkUrl || null, receipt.prefix || 'SPT-', receipt.yearlyReset === false ? 0 : 1,
        Number(receipt.nextNumber) || 1, receipt.showPeriod === false ? 0 : 1, receipt.showMethod === false ? 0 : 1,
        receipt.showPoints === false ? 0 : 1, receipt.showClientVat === false ? 0 : 1,
        receipt.showPackageFeatures ? 1 : 0, receipt.footerText || null, receipt.smallNote || null,
        receipt.emailEnabled ? 1 : 0, receipt.emailSubject || null, receipt.emailBody || null],
    );
    await connection.commit();
    const [[savedBusiness]] = await connection.query('SELECT * FROM business_settings WHERE id = 1 LIMIT 1');
    const [[savedReceipt]] = await connection.query('SELECT * FROM receipt_settings WHERE id = 1 LIMIT 1');
    return res.json(normalizeSettings(savedBusiness, savedReceipt));
  } catch (error) {
    await connection.rollback();
    console.error('Receipt settings save failed:', error);
    return res.status(500).json({ message: 'Could not save receipt settings.' });
  } finally { connection.release(); }
});

router.get('/', [query('clientId').optional().isInt({ gt: 0 }), query('limit').optional().isInt({ min: 1, max: 100 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const requestedClientId = req.query.clientId ? Number(req.query.clientId) : null;
    const clientId = req.user.role === 'client' ? req.user.id : requestedClientId;
    if (requestedClientId && !(await canReadClient(connection, req.user, requestedClientId))) return res.status(403).json({ message: 'Insufficient permissions' });
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const params = [];
    let where = '';
    if (clientId) { where = 'WHERE r.client_id = ?'; params.push(clientId); }
    else if (!['admin', 'coach'].includes(req.user.role)) return res.status(403).json({ message: 'Insufficient permissions' });
    if (req.user.role === 'coach' && !clientId) {
      where = "WHERE EXISTS (SELECT 1 FROM coach_clients cc WHERE cc.coach_id = ? AND cc.client_id = r.client_id AND cc.status = 'active')";
      params.push(req.user.id);
    }
    const [rows] = await connection.query(
      `SELECT r.*, p.amount, p.currency, p.method, p.paid_at, u.full_name AS client_name, u.email AS client_email
       FROM receipts r JOIN payments p ON p.id=r.payment_id JOIN users u ON u.id=r.client_id
       ${where} ORDER BY r.issued_at DESC LIMIT ?`, [...params, limit],
    );
    return res.json({ receipts: rows.map((row) => normalizeReceipt(row)), limit });
  } catch (error) {
    console.error('Receipt list failed:', error);
    return res.status(500).json({ message: 'Could not load receipts.' });
  } finally { connection.release(); }
});

router.get('/:id', [param('id').isInt({ gt: 0 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const [[row]] = await connection.query(
      `SELECT r.*, p.amount, p.currency, p.method, p.paid_at, u.full_name AS client_name, u.email AS client_email
       FROM receipts r JOIN payments p ON p.id=r.payment_id JOIN users u ON u.id=r.client_id WHERE r.id=? LIMIT 1`,
      [req.params.id],
    );
    if (!row) return res.status(404).json({ message: 'Receipt not found.' });
    if (!(await canReadClient(connection, req.user, row.client_id))) return res.status(403).json({ message: 'Insufficient permissions' });
    return res.json(normalizeReceipt(row, true));
  } catch (error) {
    console.error('Receipt read failed:', error);
    return res.status(500).json({ message: 'Could not load receipt.' });
  } finally { connection.release(); }
});

router.get('/:id/pdf', [param('id').isInt({ gt: 0 })], async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const [[receipt]] = await connection.query('SELECT * FROM receipts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found.' });
    if (!(await canReadClient(connection, req.user, receipt.client_id))) return res.status(403).json({ message: 'Insufficient permissions' });
    const pdf = await generateReceiptPdf(receipt);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="receipt-${receipt.number}.pdf"`);
    return res.send(pdf);
  } catch (error) {
    console.error('Receipt PDF failed:', error);
    return res.status(500).json({ message: 'Could not generate receipt PDF.' });
  } finally { connection.release(); }
});

router.post('/:id/email', authorizeRole(['coach', 'admin']), [param('id').isInt({ gt: 0 })], async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const [[receipt]] = await connection.query(`SELECT r.*, u.email, u.full_name FROM receipts r JOIN users u ON u.id=r.client_id WHERE r.id=? LIMIT 1`, [req.params.id]);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found.' });
    if (!(await canReadClient(connection, req.user, receipt.client_id))) return res.status(403).json({ message: 'Insufficient permissions' });
    return res.json(await sendReceiptEmail(receipt.id, req.user.id));
  } catch (error) {
    console.error('Receipt email failed:', error);
    return res.status(500).json({ message: 'Could not email receipt.' });
  } finally { connection.release(); }
});

router.post('/:id/reissue', authorizeRole(['coach', 'admin']), [param('id').isInt({ gt: 0 }), body('reason').optional().isString().isLength({ max: 1000 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    const [[receipt]] = await connection.query('SELECT client_id FROM receipts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!receipt) return res.status(404).json({ message: 'Receipt not found.' });
    if (!(await canReadClient(connection, req.user, receipt.client_id))) return res.status(403).json({ message: 'Insufficient permissions' });
  } finally { connection.release(); }
  try { return res.status(201).json(await voidAndReissueReceipt(Number(req.params.id), req.body.reason, req.user.id)); }
  catch (error) { console.error('Receipt reissue failed:', error); return res.status(400).json({ message: error.message || 'Could not reissue receipt.' }); }
});

router.post('/payments/:paymentId/ensure', authorizeRole(['coach', 'admin']), [param('paymentId').isInt({ gt: 0 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    const [[payment]] = await connection.query('SELECT client_id FROM payments WHERE id = ? LIMIT 1', [req.params.paymentId]);
    if (!payment) return res.status(404).json({ message: 'Payment not found.' });
    if (!(await canReadClient(connection, req.user, payment.client_id))) return res.status(403).json({ message: 'Insufficient permissions' });
  } catch (error) {
    console.error('Receipt ensure access failed:', error);
    return res.status(500).json({ message: 'Could not issue receipt.' });
  } finally { connection.release(); }
  try {
    return res.json(await issueReceipt(Number(req.params.paymentId)));
  } catch (error) {
    console.error('Receipt ensure failed:', error);
    return res.status(500).json({ message: 'Could not issue receipt.' });
  }
});

// Admin-only, idempotent migration aid for payments completed before receipts existed.
router.post('/backfill', authorizeRole(['admin']), [body('limit').optional().isInt({ min: 1, max: 500 })], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    await ensureReceiptSchema(connection);
    const limit = Math.min(Number(req.body.limit) || 500, 500);
    const [payments] = await connection.query(
      `SELECT p.id FROM payments p LEFT JOIN receipts r ON r.payment_id = p.id
       WHERE p.status = 'completed' AND r.id IS NULL ORDER BY p.paid_at ASC, p.id ASC LIMIT ?`, [limit]);
    const results = [];
    for (const payment of payments) {
      try { results.push(await issueReceipt(payment.id)); }
      catch (error) { results.push({ paymentId: payment.id, error: error.message }); }
    }
    return res.json({ processed: payments.length, created: results.filter((item) => item.created).length, results });
  } catch (error) {
    console.error('Receipt backfill failed:', error);
    return res.status(500).json({ message: 'Could not backfill receipts.' });
  } finally { connection.release(); }
});

export default router;
