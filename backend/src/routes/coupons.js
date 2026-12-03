import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';

const router = express.Router();

async function ensureCouponSchema(connection) {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS promo_coupons (
      id ${isPostgres ? 'SERIAL' : 'INT AUTO_INCREMENT'} PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      code VARCHAR(64) NOT NULL UNIQUE,
      discount_type VARCHAR(12) NOT NULL,
      discount_value_cents INT NOT NULL,
      starts_at TIMESTAMP NULL,
      expires_at TIMESTAMP NULL,
      usage_limit INT NOT NULL DEFAULT 1,
      usage_count INT NOT NULL DEFAULT 0,
      package_ids TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_by INT NULL
    )
  `);
}

function serializeCoupon(row) {
  return {
    ...row,
    id: Number(row.id),
    discountValue: Number(row.discount_value_cents) / 100,
    usageLimit: Number(row.usage_limit),
    usageCount: Number(row.usage_count),
    packageIds: String(row.package_ids || '')
      .split(',')
      .filter(Boolean)
      .map(Number),
    isActive: Boolean(row.is_active),
  };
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
  [
    body('name').trim().notEmpty(),
    body('code').trim().matches(/^[A-Za-z0-9_-]{3,64}$/),
    body('discountType').isIn(['percent', 'fixed']),
    body('discountValue').isFloat({ gt: 0 }),
    body('usageLimit').isInt({ min: 1 }),
  ],
  async (request, response) => {
    if (!validationResult(request).isEmpty()) {
      return response.status(400).json({ message: 'Μη έγκυρα στοιχεία κουπονιού.' });
    }

    const connection = await pool.getConnection();
    try {
      await ensureCouponSchema(connection);

      const discountValueCents = Math.round(Number(request.body.discountValue) * 100);
      if (request.body.discountType === 'percent' && discountValueCents > 10000) {
        return response.status(400).json({ message: 'Η μέγιστη έκπτωση είναι 100%.' });
      }

      const code = request.body.code.trim().toUpperCase();
      await connection.query(
        `INSERT INTO promo_coupons
          (name, code, discount_type, discount_value_cents, starts_at, expires_at, usage_limit, package_ids, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          request.body.name.trim(),
          code,
          request.body.discountType,
          discountValueCents,
          request.body.startsAt || null,
          request.body.expiresAt || null,
          Number(request.body.usageLimit),
          Array.isArray(request.body.packageIds) && request.body.packageIds.length
            ? request.body.packageIds.join(',')
            : null,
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
