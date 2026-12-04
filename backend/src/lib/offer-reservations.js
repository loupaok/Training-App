import { isPostgres } from '../database/pool.js';
import { ensureMarketingSchema } from './marketing-schema.js';
import { ensureRegistrationAccessSchema } from './registration-access-settings.js';

export const CARD_HOLD_MINUTES = 15;
export const OFFLINE_HOLD_HOURS = 48;

export function holdMinutesForMethod(method) {
  return ['bank_transfer', 'cash', 'bank'].includes(method) ? OFFLINE_HOLD_HOURS * 60 : CARD_HOLD_MINUTES;
}

// Holds a seat against an offer's maxRedemptions while a checkout is in
// flight. Only called when getPrice() actually applied an offer that has a
// seat limit — unlimited offers never need a reservation row.
export async function createOfferReservation(connection, { offerId, clientId = null, email = null, packageId, durationMonths, paymentId, holdMinutes }) {
  await ensureMarketingSchema(connection);
  const expiresAtExpr = isPostgres ? "NOW() + (?::double precision * INTERVAL '1 minute')" : 'DATE_ADD(NOW(), INTERVAL ? MINUTE)';
  await connection.query(
    `INSERT INTO offer_reservations (offer_id, client_id, email, package_id, duration_months, payment_id, status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'HELD', ${expiresAtExpr})`,
    [offerId, clientId, email, packageId, durationMonths, paymentId, holdMinutes],
  );
}

// Transitions a payment's HELD reservation (if any) to CONFIRMED and records
// the coupon redemption (if any) — called inside the same transaction that
// marks the payment completed, with the offer row locked so concurrent
// confirmations can never push redemptions_count past max_redemptions.
export async function confirmOfferAndCouponForPayment(connection, payment) {
  if (payment.offer_id) {
    await connection.query('SELECT id FROM offers WHERE id = ? FOR UPDATE', [payment.offer_id]);
    const [result] = await connection.query(
      "UPDATE offer_reservations SET status = 'CONFIRMED', confirmed_at = NOW() WHERE payment_id = ? AND status = 'HELD'",
      [payment.id],
    );
    if (result.affectedRows) {
      await connection.query('UPDATE offers SET redemptions_count = redemptions_count + 1 WHERE id = ?', [payment.offer_id]);
    }
  }
  if (payment.coupon_id) {
    await connection.query(
      'INSERT INTO coupon_redemptions (coupon_id, client_id, email, payment_id, discount_amount_cents) VALUES (?, ?, ?, ?, ?)',
      [payment.coupon_id, payment.client_id || null, payment.client_email || null, payment.id, Number(payment.discount_amount_cents) || 0],
    );
    await connection.query('UPDATE promo_coupons SET usage_count = usage_count + 1 WHERE id = ?', [payment.coupon_id]);
  }
}

// Releases HELD reservations whose hold window has passed. Run frequently
// (every few minutes) so an abandoned checkout gives its seat back quickly;
// getPrice()'s own seat-availability check also excludes expired HELD rows
// directly, so this is cleanup rather than the only line of defense.
export async function releaseExpiredOfferReservations(connection) {
  await ensureMarketingSchema(connection);
  const [result] = await connection.query(
    "UPDATE offer_reservations SET status = 'RELEASED', released_at = NOW() WHERE status = 'HELD' AND expires_at <= NOW()",
  );
  return Number(result.affectedRows || 0);
}

// Edge-triggered: an offer only closes registrations once, the moment it
// ends (by time or by filling its seats) — registrations_closed_at marks
// that it already fired, so re-opening registrations manually afterwards
// sticks instead of being overridden again on the next cron tick. Editing
// the offer back open (later end date / higher seat cap) clears the flag,
// see offers.js's PUT handler.
export async function closeRegistrationsForEndedOffers(connection) {
  await ensureMarketingSchema(connection);
  await ensureRegistrationAccessSchema(connection);
  const [offers] = await connection.query(`
    SELECT id FROM offers
    WHERE close_registrations_on_end = TRUE AND registrations_closed_at IS NULL AND is_active = TRUE
      AND (
        (ends_at IS NOT NULL AND ends_at <= NOW())
        OR (max_redemptions IS NOT NULL AND redemptions_count >= max_redemptions)
      )
  `);
  if (!offers.length) return 0;
  await connection.query("UPDATE registration_access_settings SET mode = 'closed', updated_at = CURRENT_TIMESTAMP WHERE id = 1 AND mode = 'open'");
  for (const offer of offers) {
    await connection.query('UPDATE offers SET registrations_closed_at = NOW() WHERE id = ?', [offer.id]);
  }
  return offers.length;
}
