import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { ensureMarketingSchema } from '../lib/marketing-schema.js';
import { getPackageQuote } from './pricingPlans.js';

const router = express.Router();

function parseIdList(value) {
  return String(value || '')
    .split(',')
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item > 0);
}

function serializeOffer(row) {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description || null,
    discountType: row.discount_type,
    discountValue: Number(row.discount_value_cents) / 100,
    startsAt: row.starts_at || null,
    endsAt: row.ends_at || null,
    packageIds: parseIdList(row.package_ids),
    durationMonths: parseIdList(row.duration_months),
    audience: row.audience || 'all',
    maxRedemptions: row.max_redemptions === null || row.max_redemptions === undefined ? null : Number(row.max_redemptions),
    redemptionsCount: Number(row.redemptions_count || 0),
    stackWithCoupons: Boolean(row.stack_with_coupons),
    notifyClients: Boolean(row.notify_clients),
    showCountdown: Boolean(row.show_countdown),
    closeRegistrationsOnEnd: Boolean(row.close_registrations_on_end),
    registrationsClosedAt: row.registrations_closed_at || null,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function validateOfferPricing(connection, { discountType, discountValueCents, packageIds, durationMonths }, response) {
  for (const packageId of packageIds) {
    for (const months of durationMonths) {
      const quote = await getPackageQuote(connection, packageId, months, { visibleOnly: false });
      if (!quote) continue;
      const finalCents = discountType === 'percent'
        ? Math.round(quote.priceCents * (1 - discountValueCents / 10000))
        : quote.priceCents - discountValueCents;
      if (finalCents < 100) {
        response.status(400).json({ message: 'Η τελική τιμή μετά την έκπτωση πρέπει να είναι τουλάχιστον 1€ για όλους τους επιλεγμένους συνδυασμούς πακέτου/διάρκειας.' });
        return false;
      }
    }
  }
  return true;
}

async function validateNoOverlap(connection, { packageIds, durationMonths, excludeId }, response) {
  const [rows] = await connection.query(
    `SELECT id, package_ids, duration_months FROM offers WHERE is_active = TRUE ${excludeId ? 'AND id != ?' : ''}`,
    excludeId ? [excludeId] : [],
  );
  for (const row of rows) {
    const otherPackages = parseIdList(row.package_ids);
    const otherDurations = parseIdList(row.duration_months);
    const sharesPackage = packageIds.some((id) => otherPackages.includes(id));
    const sharesDuration = durationMonths.some((months) => otherDurations.includes(months));
    if (sharesPackage && sharesDuration) {
      response.status(409).json({ message: 'Υπάρχει ήδη ενεργή προσφορά για αυτόν τον συνδυασμό πακέτου και διάρκειας.' });
      return false;
    }
  }
  return true;
}

router.use(authenticateToken, authorizeRole(['coach', 'admin']));

router.get('/', async (_request, response) => {
  const connection = await pool.getConnection();
  try {
    await ensureMarketingSchema(connection);
    const [rows] = await connection.query('SELECT * FROM offers ORDER BY is_active DESC, starts_at DESC, created_at DESC');
    response.json(rows.map(serializeOffer));
  } catch (error) {
    console.error('Offers load failed:', error);
    response.status(500).json({ message: 'Δεν φορτώθηκαν οι προσφορές.' });
  } finally {
    connection.release();
  }
});

const offerValidators = [
  body('name').trim().notEmpty(),
  body('discountType').isIn(['percent', 'fixed']),
  body('discountValue').isFloat({ gt: 0 }),
  body('packageIds').isArray({ min: 1 }),
  body('durationMonths').isArray({ min: 1 }),
  body('startsAt').optional({ nullable: true }).isISO8601(),
  body('endsAt').optional({ nullable: true }).isISO8601(),
  body('audience').optional().isIn(['all', 'new', 'existing']),
  body('maxRedemptions').optional({ nullable: true }).isInt({ min: 1 }),
];

router.post('/', offerValidators, async (request, response) => {
  if (!validationResult(request).isEmpty()) {
    return response.status(400).json({ message: 'Μη έγκυρα στοιχεία προσφοράς.' });
  }

  const discountValueCents = Math.round(Number(request.body.discountValue) * 100);
  if (request.body.discountType === 'percent' && discountValueCents > 9000) {
    return response.status(400).json({ message: 'Η μέγιστη έκπτωση προσφοράς είναι 90%.' });
  }
  if (request.body.startsAt && request.body.endsAt && new Date(request.body.endsAt) <= new Date(request.body.startsAt)) {
    return response.status(400).json({ message: 'Η ημερομηνία λήξης πρέπει να είναι μετά την ημερομηνία έναρξης.' });
  }

  const packageIds = request.body.packageIds.map(Number).filter((id) => Number.isInteger(id) && id > 0);
  const durationMonths = request.body.durationMonths.map(Number).filter((months) => Number.isInteger(months) && months > 0);
  if (!packageIds.length || !durationMonths.length) {
    return response.status(400).json({ message: 'Επίλεξε τουλάχιστον ένα πακέτο και μία διάρκεια.' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureMarketingSchema(connection);

    if (!(await validateOfferPricing(connection, { discountType: request.body.discountType, discountValueCents, packageIds, durationMonths }, response))) return;
    if (request.body.isActive !== false) {
      if (!(await validateNoOverlap(connection, { packageIds, durationMonths }, response))) return;
    }

    const [result] = await connection.query(
      `INSERT INTO offers (name, description, discount_type, discount_value_cents, starts_at, ends_at, package_ids, duration_months,
        audience, max_redemptions, stack_with_coupons, notify_clients, show_countdown, close_registrations_on_end, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        request.body.name.trim(),
        request.body.description ? String(request.body.description).trim().slice(0, 2000) : null,
        request.body.discountType,
        discountValueCents,
        request.body.startsAt || null,
        request.body.endsAt || null,
        packageIds.join(','),
        durationMonths.join(','),
        request.body.audience || 'all',
        request.body.maxRedemptions ? Number(request.body.maxRedemptions) : null,
        Boolean(request.body.stackWithCoupons),
        request.body.notifyClients !== false,
        request.body.showCountdown !== false,
        request.body.closeRegistrationsOnEnd !== false,
        request.body.isActive !== false,
        request.user.id,
      ],
    );

    const [rows] = await connection.query('SELECT * FROM offers WHERE id = ?', [result.insertId]);
    response.status(201).json(serializeOffer(rows[0]));
  } catch (error) {
    console.error('Offer save failed:', error);
    response.status(500).json({ message: 'Δεν αποθηκεύτηκε η προσφορά.' });
  } finally {
    connection.release();
  }
});

router.put('/:offerId', offerValidators, async (request, response) => {
  const offerId = Number(request.params.offerId);
  if (!Number.isInteger(offerId) || offerId <= 0) {
    return response.status(400).json({ message: 'Μη έγκυρη προσφορά.' });
  }
  if (!validationResult(request).isEmpty()) {
    return response.status(400).json({ message: 'Μη έγκυρα στοιχεία προσφοράς.' });
  }

  const discountValueCents = Math.round(Number(request.body.discountValue) * 100);
  if (request.body.discountType === 'percent' && discountValueCents > 9000) {
    return response.status(400).json({ message: 'Η μέγιστη έκπτωση προσφοράς είναι 90%.' });
  }
  if (request.body.startsAt && request.body.endsAt && new Date(request.body.endsAt) <= new Date(request.body.startsAt)) {
    return response.status(400).json({ message: 'Η ημερομηνία λήξης πρέπει να είναι μετά την ημερομηνία έναρξης.' });
  }

  const packageIds = request.body.packageIds.map(Number).filter((id) => Number.isInteger(id) && id > 0);
  const durationMonths = request.body.durationMonths.map(Number).filter((months) => Number.isInteger(months) && months > 0);
  if (!packageIds.length || !durationMonths.length) {
    return response.status(400).json({ message: 'Επίλεξε τουλάχιστον ένα πακέτο και μία διάρκεια.' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureMarketingSchema(connection);

    const [existingRows] = await connection.query('SELECT id FROM offers WHERE id = ?', [offerId]);
    if (!existingRows.length) return response.status(404).json({ message: 'Η προσφορά δεν βρέθηκε.' });

    if (!(await validateOfferPricing(connection, { discountType: request.body.discountType, discountValueCents, packageIds, durationMonths }, response))) return;
    if (request.body.isActive !== false) {
      if (!(await validateNoOverlap(connection, { packageIds, durationMonths, excludeId: offerId }, response))) return;
    }

    await connection.query(
      `UPDATE offers SET name = ?, description = ?, discount_type = ?, discount_value_cents = ?, starts_at = ?, ends_at = ?,
        package_ids = ?, duration_months = ?, audience = ?, max_redemptions = ?, stack_with_coupons = ?, notify_clients = ?,
        show_countdown = ?, close_registrations_on_end = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [
        request.body.name.trim(),
        request.body.description ? String(request.body.description).trim().slice(0, 2000) : null,
        request.body.discountType,
        discountValueCents,
        request.body.startsAt || null,
        request.body.endsAt || null,
        packageIds.join(','),
        durationMonths.join(','),
        request.body.audience || 'all',
        request.body.maxRedemptions ? Number(request.body.maxRedemptions) : null,
        Boolean(request.body.stackWithCoupons),
        request.body.notifyClients !== false,
        request.body.showCountdown !== false,
        request.body.closeRegistrationsOnEnd !== false,
        request.body.isActive !== false,
        offerId,
      ],
    );

    // If the edit un-ends the offer (later end date, or a raised seat cap),
    // let it trigger an automatic registration closure again later.
    await connection.query(`
      UPDATE offers SET registrations_closed_at = NULL
      WHERE id = ? AND registrations_closed_at IS NOT NULL
        AND NOT (
          (ends_at IS NOT NULL AND ends_at <= NOW())
          OR (max_redemptions IS NOT NULL AND redemptions_count >= max_redemptions)
        )
    `, [offerId]);

    const [rows] = await connection.query('SELECT * FROM offers WHERE id = ?', [offerId]);
    response.json(serializeOffer(rows[0]));
  } catch (error) {
    console.error('Offer update failed:', error);
    response.status(500).json({ message: 'Δεν ενημερώθηκε η προσφορά.' });
  } finally {
    connection.release();
  }
});

router.delete('/:offerId', async (request, response) => {
  const offerId = Number(request.params.offerId);
  if (!Number.isInteger(offerId) || offerId <= 0) {
    return response.status(400).json({ message: 'Μη έγκυρη προσφορά.' });
  }

  const connection = await pool.getConnection();
  try {
    await ensureMarketingSchema(connection);
    const [result] = await connection.query('DELETE FROM offers WHERE id = ?', [offerId]);
    if (!result.affectedRows) {
      return response.status(404).json({ message: 'Η προσφορά δεν βρέθηκε.' });
    }
    response.json({ success: true });
  } catch (error) {
    console.error('Offer delete failed:', error);
    response.status(500).json({ message: 'Δεν διαγράφηκε η προσφορά.' });
  } finally {
    connection.release();
  }
});

export default router;
