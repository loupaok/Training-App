import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { authenticateToken, authorizeRole } from '../middleware/auth.js';
import { ensureMarketingSchema } from '../lib/marketing-schema.js';
import { getWaitlistStats } from '../lib/waitlist.js';

const router = express.Router();

function serializeAutomations(row) {
  return {
    winBackEnabled: Boolean(row?.win_back_enabled),
    abandonedCheckoutEnabled: Boolean(row?.abandoned_checkout_enabled),
    offerStartNotifyEnabled: Boolean(row?.offer_start_notify_enabled),
    doublePointsEnabled: Boolean(row?.double_points_enabled),
  };
}

router.use(authenticateToken, authorizeRole(['coach', 'admin']));

router.get('/automations', async (_request, response) => {
  const connection = await pool.getConnection();
  try {
    await ensureMarketingSchema(connection);
    const [[row]] = await connection.query('SELECT * FROM marketing_automation_settings WHERE id = 1');
    response.json(serializeAutomations(row));
  } catch (error) {
    console.error('Marketing automations load failed:', error);
    response.status(500).json({ message: 'Δεν φορτώθηκαν οι αυτοματισμοί.' });
  } finally {
    connection.release();
  }
});

router.put(
  '/automations',
  [
    body('winBackEnabled').optional().isBoolean(),
    body('abandonedCheckoutEnabled').optional().isBoolean(),
    body('offerStartNotifyEnabled').optional().isBoolean(),
    body('doublePointsEnabled').optional().isBoolean(),
  ],
  async (request, response) => {
    if (!validationResult(request).isEmpty()) {
      return response.status(400).json({ message: 'Μη έγκυρα στοιχεία αυτοματισμών.' });
    }
    const connection = await pool.getConnection();
    try {
      await ensureMarketingSchema(connection);
      const [[current]] = await connection.query('SELECT * FROM marketing_automation_settings WHERE id = 1');
      const next = {
        winBackEnabled: request.body.winBackEnabled ?? Boolean(current?.win_back_enabled),
        abandonedCheckoutEnabled: request.body.abandonedCheckoutEnabled ?? Boolean(current?.abandoned_checkout_enabled),
        offerStartNotifyEnabled: request.body.offerStartNotifyEnabled ?? Boolean(current?.offer_start_notify_enabled),
        doublePointsEnabled: request.body.doublePointsEnabled ?? Boolean(current?.double_points_enabled),
      };
      await connection.query(
        `UPDATE marketing_automation_settings SET win_back_enabled = ?, abandoned_checkout_enabled = ?,
          offer_start_notify_enabled = ?, double_points_enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1`,
        [next.winBackEnabled, next.abandonedCheckoutEnabled, next.offerStartNotifyEnabled, next.doublePointsEnabled],
      );
      response.json(next);
    } catch (error) {
      console.error('Marketing automations save failed:', error);
      response.status(500).json({ message: 'Δεν αποθηκεύτηκαν οι αυτοματισμοί.' });
    } finally {
      connection.release();
    }
  },
);

router.get('/waitlist-stats', async (_request, response) => {
  const connection = await pool.getConnection();
  try {
    response.json(await getWaitlistStats(connection));
  } catch (error) {
    console.error('Waitlist stats load failed:', error);
    response.status(500).json({ message: 'Δεν φορτώθηκαν τα στοιχεία λίστας αναμονής.' });
  } finally {
    connection.release();
  }
});

export default router;
