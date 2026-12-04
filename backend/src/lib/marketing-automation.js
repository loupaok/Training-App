import { isPostgres } from '../database/pool.js';
import { ensureMarketingSchema } from './marketing-schema.js';

// Thin reader for the 4 toggles on the Marketing page's "Αυτοματοποιήσεις"
// card. Each cron/points call checks its own flag before doing anything.
export async function getMarketingAutomationSettings(connection) {
  await ensureMarketingSchema(connection);
  const [[row]] = await connection.query('SELECT * FROM marketing_automation_settings WHERE id = 1');
  return {
    winBackEnabled: Boolean(row?.win_back_enabled),
    abandonedCheckoutEnabled: Boolean(row?.abandoned_checkout_enabled),
    offerStartNotifyEnabled: Boolean(row?.offer_start_notify_enabled),
    doublePointsEnabled: Boolean(row?.double_points_enabled),
  };
}

export async function isDoublePointsActive(connection) {
  const settings = await getMarketingAutomationSettings(connection);
  return settings.doublePointsEnabled;
}

// Win-back: one-time reminder exactly 7 days after a subscription expires,
// same "exact date match" idiom as the existing +7-day expiry reminder — no
// dedup column needed since a client only ever matches this on that one day.
export async function sendWinBackReminders(connection) {
  const settings = await getMarketingAutomationSettings(connection);
  if (!settings.winBackEnabled) return 0;

  const { notifyUser } = await import('../routes/clients.js');
  const [lapsedClients] = await connection.query(
    `SELECT s.client_id, s.plan_name
     FROM subscriptions s
     JOIN users uc ON uc.id = s.client_id
     WHERE s.status = 'expired'
       AND s.end_date = ${isPostgres ? "(CURRENT_DATE - INTERVAL '7 days')::date" : 'DATE_SUB(CURDATE(), INTERVAL 7 DAY)'}
       AND uc.role = 'client' AND uc.is_active = 1
       AND NOT EXISTS (
         SELECT 1 FROM subscriptions s2
         WHERE s2.client_id = s.client_id AND s2.status IN ('active', 'expiring_soon', 'pending_payment')
       )`
  );

  for (const client of lapsedClients) {
    await notifyUser(connection, client.client_id, {
      clientId: client.client_id,
      type: 'subscription_win_back',
      title: 'Σου λείπουμε! 👋',
      body: `Το πλάνο «${client.plan_name}» έληξε πριν μια εβδομάδα. Ανανέωσε σήμερα και συνέχισε την προπόνησή σου.`,
      linkUrl: '/client-billing',
    });
  }
  return lapsedClients.length;
}

// Abandoned checkout: a registration or renewal left in pending_payment
// (bank transfer / cash / card never confirmed) for over 2 hours gets one
// reminder, tracked via abandoned_checkout_notified_at so it never repeats.
export async function sendAbandonedCheckoutReminders(connection) {
  const settings = await getMarketingAutomationSettings(connection);
  if (!settings.abandonedCheckoutEnabled) return 0;

  const { notifyUser } = await import('../routes/clients.js');
  const [pendingSubs] = await connection.query(
    `SELECT s.id, s.client_id, s.plan_name
     FROM subscriptions s
     JOIN users uc ON uc.id = s.client_id
     WHERE s.status = 'pending_payment'
       AND s.abandoned_checkout_notified_at IS NULL
       AND s.created_at <= ${isPostgres ? "NOW() - INTERVAL '2 hours'" : 'DATE_SUB(NOW(), INTERVAL 2 HOUR)'}
       AND uc.role = 'client' AND uc.is_active = 1`
  );

  for (const sub of pendingSubs) {
    await notifyUser(connection, sub.client_id, {
      clientId: sub.client_id,
      type: 'payment_abandoned_checkout',
      title: 'Η εγγραφή σου δεν ολοκληρώθηκε',
      body: `Το πλάνο «${sub.plan_name}» περιμένει ακόμα την πληρωμή σου. Ολοκλήρωσέ την για να ξεκινήσεις.`,
      linkUrl: '/client/pending',
    });
    await connection.query('UPDATE subscriptions SET abandoned_checkout_notified_at = CURRENT_TIMESTAMP WHERE id = ?', [sub.id]);
  }
  return pendingSubs.length;
}

// Offer-start notification: fires once per offer, only for offers the coach
// explicitly left "Ειδοποίηση πελατών όταν ξεκινά" (notify_clients) on.
// Audience 'new' has no existing client to notify in-app, so it's skipped —
// that audience is reached through the waitlist/landing pages instead.
export async function notifyOfferStart(connection) {
  const settings = await getMarketingAutomationSettings(connection);
  if (!settings.offerStartNotifyEnabled) return 0;

  const { notifyUser } = await import('../routes/clients.js');
  const [startedOffers] = await connection.query(
    `SELECT id, name, description, discount_type, discount_value_cents, audience
     FROM offers
     WHERE is_active = TRUE AND notify_clients = TRUE AND start_notified_at IS NULL
       AND starts_at <= CURRENT_TIMESTAMP
       AND (ends_at IS NULL OR ends_at > CURRENT_TIMESTAMP)`
  );

  let notified = 0;
  for (const offer of startedOffers) {
    if (offer.audience === 'new') {
      await connection.query('UPDATE offers SET start_notified_at = CURRENT_TIMESTAMP WHERE id = ?', [offer.id]);
      continue;
    }
    const discountLabel = offer.discount_type === 'percent'
      ? `${(Number(offer.discount_value_cents) / 100).toFixed(0)}%`
      : `€${(Number(offer.discount_value_cents) / 100).toFixed(2)}`;
    const [clients] = await connection.query(
      `SELECT id FROM users WHERE role = 'client' AND is_active = 1 AND status IN ('active', 'expiring_soon')`
    );
    for (const client of clients) {
      await notifyUser(connection, client.id, {
        clientId: client.id,
        type: 'offer_started',
        title: `Νέα προσφορά: ${offer.name}`,
        body: `Έκπτωση ${discountLabel}${offer.description ? ` — ${offer.description}` : ''}. Ισχύει για περιορισμένο χρόνο!`,
        linkUrl: '/client-billing',
      });
      notified += 1;
    }
    await connection.query('UPDATE offers SET start_notified_at = CURRENT_TIMESTAMP WHERE id = ?', [offer.id]);
  }
  return notified;
}
