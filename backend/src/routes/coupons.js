import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { ensureMarketingSchema } from '../lib/marketing-schema.js';

const router = express.Router();

const ensureCouponSchema = ensureMarketingSchema;

function parseIdList(value) {
  return String(value || '')
    .split(',')
    .filter(Boolean)
    .map(Number);
}

function serializeCoupon(row) {
  return {
    id: Number(row.id),
    name: row.name,
    code: row.code,
    discount_type: row.discount_type,
    discountValue: Number(row.discount_value_cents) / 100,
    startsAt: row.starts_at || null,
    expires_at: row.expires_at || null,
    usageLimit: Number(row.usage_limit),
    usageCount: Number(row.usage_count),
    packageIds: parseIdList(row.package_ids),
    durationMonths: parseIdList(row.duration_months),
    audience: row.audience || 'all',
    clientId: row.client_id ? Number(row.client_id) : null,
    clientEmail: row.client_email || null,
    perClientLimit: row.per_client_limit === null || row.per_client_limit === undefined ? null : Number(row.per_client_limit),
    stackWithOffer: Boolean(row.stack_with_offer),
    source: row.source || null,
    isActive: Boolean(row.is_active),
    is_active: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at || null,
  };
}

const couponValidators = [
  body('name').trim().notEmpty(),
  body('code').trim().matches(/^[A-Za-z0-9_-]{3,64}$/),
  body('discountType').isIn(['percent', 'fixed']),
  body('discountValue').isFloat({ gt: 0 }),
  body('usageLimit').isInt({ min: 1 }),
  body('audience').optional().isIn(['all', 'new', 'existing', 'client']),
  body('perClientLimit').optional({ nullable: true }).isInt({ min: 1 }),
  body('source').optional({ nullable: true }).isString().isLength({ max: 120 }),
];

async function resolveClientId(connection, email) {
  if (!email) return null;
  const [rows] = await connection.query("SELECT id FROM users WHERE email = ? AND role = 'client' LIMIT 1", [String(email).trim().toLowerCase()]);
  return rows[0]?.id || null;
}

router.use(authenticateToken, authorizeRole(['coach', 'admin']));

router.get('/', async (_request, response) => {
  const connection = await pool.getConnection();
  try {
    await ensureCouponSchema(connection);
    const [rows] = await connection.query('SELECT * FROM promo_coupons ORDER BY created_at DESC');
    response.json(rows.map(serializeCoupon));
  } finally {
    connection.release();
  }
});

router.post(
  '/',
  couponValidators,
  async (request, response) => {
    if (!validationResult(request).isEmpty()) {
      return response.status(400).json({ message: 'Μη έγκυρα στοιχεία κουπονιού.' });
    }
    if (request.body.audience === 'client' && !request.body.clientEmail) {
      return response.status(400).json({ message: 'Επίλεξε πελάτη για κουπόνι συγκεκριμένου πελάτη.' });
    }

    const connection = await pool.getConnection();
    try {
      await ensureCouponSchema(connection);

      const discountValueCents = Math.round(Number(request.body.discountValue) * 100);
      if (request.body.discountType === 'percent' && discountValueCents > 10000) {
        return response.status(400).json({ message: 'Η μέγιστη έκπτωση είναι 100%.' });
      }

      const audience = request.body.audience || 'all';
      const clientEmail = audience === 'client' ? String(request.body.clientEmail).trim().toLowerCase() : null;
      const clientId = clientEmail ? await resolveClientId(connection, clientEmail) : null;
      const packageIds = Array.isArray(request.body.packageIds) ? request.body.packageIds.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
      const durationMonths = Array.isArray(request.body.durationMonths) ? request.body.durationMonths.map(Number).filter((months) => Number.isInteger(months) && months > 0) : [];

      const code = request.body.code.trim().toUpperCase();
      await connection.query(
        `INSERT INTO promo_coupons
          (name, code, discount_type, discount_value_cents, starts_at, expires_at, usage_limit, package_ids, duration_months,
           audience, client_id, client_email, per_client_limit, stack_with_offer, source, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          request.body.name.trim(),
          code,
          request.body.discountType,
          discountValueCents,
          request.body.startsAt || null,
          request.body.expiresAt || null,
          Number(request.body.usageLimit),
          packageIds.length ? packageIds.join(',') : null,
          durationMonths.length ? durationMonths.join(',') : null,
          audience,
          clientId,
          clientEmail,
          request.body.perClientLimit ? Number(request.body.perClientLimit) : null,
          Boolean(request.body.stackWithOffer),
          request.body.source ? String(request.body.source).trim().slice(0, 120) : null,
          request.user.id,
        ],
      );

      // PostgreSQL does not provide MySQL's insertId without RETURNING. The code is unique,
      // so it is a reliable cross-database way to fetch the newly created coupon.
      const [rows] = await connection.query('SELECT * FROM promo_coupons WHERE code = ?', [code]);
      response.status(201).json(serializeCoupon(rows[0]));
    } catch (error) {
      console.error('Coupon save failed:', error);
      const duplicate = error.code === '23505' || error.code === 'ER_DUP_ENTRY';
      response.status(duplicate ? 409 : 500).json({
        message: duplicate ? 'Ο κωδικός υπάρχει ήδη.' : 'Δεν αποθηκεύτηκε το κουπόνι.',
      });
    } finally {
      connection.release();
    }
  },
);

router.put(
  '/:couponId',
  couponValidators,
  async (request, response) => {
    const couponId = Number(request.params.couponId);
    if (!Number.isInteger(couponId) || couponId <= 0) {
      return response.status(400).json({ message: 'Μη έγκυρο κουπόνι.' });
    }
    if (!validationResult(request).isEmpty()) {
      return response.status(400).json({ message: 'Μη έγκυρα στοιχεία κουπονιού.' });
    }
    if (request.body.audience === 'client' && !request.body.clientEmail) {
      return response.status(400).json({ message: 'Επίλεξε πελάτη για κουπόνι συγκεκριμένου πελάτη.' });
    }

    const connection = await pool.getConnection();
    try {
      await ensureCouponSchema(connection);

      const [existingRows] = await connection.query('SELECT id FROM promo_coupons WHERE id = ?', [couponId]);
      if (!existingRows.length) return response.status(404).json({ message: 'Το κουπόνι δεν βρέθηκε.' });

      const discountValueCents = Math.round(Number(request.body.discountValue) * 100);
      if (request.body.discountType === 'percent' && discountValueCents > 10000) {
        return response.status(400).json({ message: 'Η μέγιστη έκπτωση είναι 100%.' });
      }

      const audience = request.body.audience || 'all';
      const clientEmail = audience === 'client' ? String(request.body.clientEmail).trim().toLowerCase() : null;
      const clientId = clientEmail ? await resolveClientId(connection, clientEmail) : null;
      const packageIds = Array.isArray(request.body.packageIds) ? request.body.packageIds.map(Number).filter((id) => Number.isInteger(id) && id > 0) : [];
      const durationMonths = Array.isArray(request.body.durationMonths) ? request.body.durationMonths.map(Number).filter((months) => Number.isInteger(months) && months > 0) : [];
      const code = request.body.code.trim().toUpperCase();

      await connection.query(
        `UPDATE promo_coupons SET name = ?, code = ?, discount_type = ?, discount_value_cents = ?, starts_at = ?, expires_at = ?,
          usage_limit = ?, package_ids = ?, duration_months = ?, audience = ?, client_id = ?, client_email = ?,
          per_client_limit = ?, stack_with_offer = ?, source = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
          request.body.name.trim(),
          code,
          request.body.discountType,
          discountValueCents,
          request.body.startsAt || null,
          request.body.expiresAt || null,
          Number(request.body.usageLimit),
          packageIds.length ? packageIds.join(',') : null,
          durationMonths.length ? durationMonths.join(',') : null,
          audience,
          clientId,
          clientEmail,
          request.body.perClientLimit ? Number(request.body.perClientLimit) : null,
          Boolean(request.body.stackWithOffer),
          request.body.source ? String(request.body.source).trim().slice(0, 120) : null,
          request.body.isActive !== false,
          couponId,
        ],
      );

      const [rows] = await connection.query('SELECT * FROM promo_coupons WHERE id = ?', [couponId]);
      response.json(serializeCoupon(rows[0]));
    } catch (error) {
      console.error('Coupon update failed:', error);
      const duplicate = error.code === '23505' || error.code === 'ER_DUP_ENTRY';
      response.status(duplicate ? 409 : 500).json({
        message: duplicate ? 'Ο κωδικός υπάρχει ήδη.' : 'Δεν ενημερώθηκε το κουπόνι.',
      });
    } finally {
      connection.release();
    }
  },
);

router.delete('/:couponId', async (request, response) => {
  const couponId = Number(request.params.couponId);
  if (!Number.isInteger(couponId) || couponId <= 0) {
    return response.status(400).json({ message: 'Μη έγκυρο κουπόνι.' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureCouponSchema(connection);
    const [result] = await connection.query('DELETE FROM promo_coupons WHERE id = ?', [couponId]);
    if (!result.affectedRows) {
      return response.status(404).json({ message: 'Το κουπόνι δεν βρέθηκε.' });
    }
    response.json({ success: true });
  } catch (error) {
    console.error('Coupon delete failed:', error);
    response.status(500).json({ message: 'Δεν διαγράφηκε το κουπόνι.' });
  } finally {
    connection.release();
  }
});

export default router;
