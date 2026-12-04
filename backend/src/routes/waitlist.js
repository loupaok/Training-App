import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { submitWaitlistEntry } from '../lib/waitlist.js';

const router = express.Router();

router.post('/', [
  body('firstName').trim().notEmpty().isLength({ max: 160 }),
  body('email').trim().isEmail().isLength({ max: 255 }),
  body('phone').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 40 }),
  body('marketingOptin').optional().isBoolean(),
  body('consent').custom((value) => value === true || value === 'true'),
  // Honeypot: a hidden field real visitors never fill in. Any value here
  // means a bot — silently pretend success instead of revealing the trap.
  body('website').optional({ nullable: true, checkFalsy: true }).isString(),
], async (request, response) => {
  if (String(request.body.website || '').trim()) {
    return response.json({ success: true });
  }
  const errors = validationResult(request);
  if (!errors.isEmpty()) {
    return response.status(400).json({ message: 'Συμπλήρωσε όνομα, έγκυρο email και αποδοχή του όρου.' });
  }

  const connection = await pool.getConnection();
  try {
    await submitWaitlistEntry(connection, {
      email: request.body.email,
      firstName: request.body.firstName,
      phone: request.body.phone || null,
      marketingOptin: Boolean(request.body.marketingOptin),
    });
    response.json({ success: true });
  } catch (error) {
    console.error('Waitlist submission failed:', error);
    response.status(500).json({ message: 'Δεν ήταν δυνατή η καταχώριση. Δοκίμασε ξανά.' });
  } finally {
    connection.release();
  }
});

export default router;
