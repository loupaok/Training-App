import { ensureMarketingSchema } from './marketing-schema.js';

// Lazy import: routes/pricingPlans.js pulls in index.js (for `pool`), which
// would create a circular import at module-load time if this were a normal
// top-level import — exactly the trap the pure lib/*.js files avoid. Deferring
// it into the function body also keeps this file importable (and its pure
// helpers testable) without booting the whole server, same trick clients.js
// already uses for register.js.
async function loadPackageCatalogHelpers() {
  return import('../routes/pricingPlans.js');
}

function parseIdList(value) {
  return String(value || '')
    .split(',')
    .map((item) => Number(item))
    .filter((item) => Number.isInteger(item) && item > 0);
}

export function euroLabel(cents) {
  return `${(Number(cents) / 100).toFixed(2)}€`;
}

// discountValueCents means "cents" for a fixed discount, but basis points
// (percent * 100) for a percent discount — the same convention already used
// by offers.js / coupons.js for storage and validation.
export function applyDiscountCents(baseCents, discountType, discountValueCents) {
  if (discountType === 'percent') return Math.round(baseCents * (1 - discountValueCents / 10000));
  return baseCents - discountValueCents;
}

// Pure, DB-free combination rule — kept separate from getPrice() so it can be
// unit tested directly. offer/coupon are plain { discountType, discountValueCents,
// stackWithCoupons|stackWithOffer, name|code } objects, or null.
export function combineDiscounts(baseCents, offer, coupon) {
  const none = { finalCents: baseCents, appliedOffer: false, appliedCoupon: false, offerDiscountCents: 0, couponDiscountCents: 0, message: null };
  if (!offer && !coupon) return none;

  const offerCents = offer ? applyDiscountCents(baseCents, offer.discountType, offer.discountValueCents) : null;
  const couponCents = coupon ? applyDiscountCents(baseCents, coupon.discountType, coupon.discountValueCents) : null;

  if (offer && coupon) {
    const canStack = Boolean(offer.stackWithCoupons) && Boolean(coupon.stackWithOffer);
    if (canStack) {
      const stackedCents = applyDiscountCents(offerCents, coupon.discountType, coupon.discountValueCents);
      return {
        finalCents: stackedCents,
        appliedOffer: true,
        appliedCoupon: true,
        offerDiscountCents: baseCents - offerCents,
        couponDiscountCents: offerCents - stackedCents,
        message: null,
      };
    }
    const couponIsBetter = couponCents < offerCents;
    const message = `Το ${coupon.code || 'κουπόνι'} (−${euroLabel(baseCents - couponCents)}) δεν συνδυάζεται με ${offer.name || 'την ενεργή προσφορά'} (−${euroLabel(baseCents - offerCents)}). Κρατήσαμε την καλύτερη τιμή για σένα.`;
    return couponIsBetter
      ? { finalCents: couponCents, appliedOffer: false, appliedCoupon: true, offerDiscountCents: 0, couponDiscountCents: baseCents - couponCents, message }
      : { finalCents: offerCents, appliedOffer: true, appliedCoupon: false, offerDiscountCents: baseCents - offerCents, couponDiscountCents: 0, message };
  }

  if (offer) return { finalCents: offerCents, appliedOffer: true, appliedCoupon: false, offerDiscountCents: baseCents - offerCents, couponDiscountCents: 0, message: null };
  return { finalCents: couponCents, appliedOffer: false, appliedCoupon: true, offerDiscountCents: 0, couponDiscountCents: baseCents - couponCents, message: null };
}

export async function isNewCustomer(connection, clientId) {
  if (!clientId) return true;
  const [rows] = await connection.query("SELECT 1 FROM payments WHERE client_id = ? AND status = 'completed' LIMIT 1", [clientId]);
  return rows.length === 0;
}

// Seats already spoken for: confirmed redemptions plus still-live holds.
// Expired HELD rows are excluded here (not just by the release cron) to
// close the race window between a hold expiring and the cron catching up.
async function offerSeatsUsed(connection, offerId, redemptionsCount) {
  const [[row]] = await connection.query(
    "SELECT COUNT(*) AS held FROM offer_reservations WHERE offer_id = ? AND status = 'HELD' AND expires_at > NOW()",
    [offerId],
  );
  return Number(redemptionsCount || 0) + Number(row?.held || 0);
}

export async function findEligibleOffer(connection, { packageId, months, isNew }) {
  const [rows] = await connection.query(
    `SELECT * FROM offers WHERE is_active = TRUE
       AND (starts_at IS NULL OR starts_at <= NOW())
       AND (ends_at IS NULL OR ends_at >= NOW())
     ORDER BY starts_at DESC, id DESC`,
  );
  for (const row of rows) {
    const packageIds = parseIdList(row.package_ids);
    const durationMonths = parseIdList(row.duration_months);
    if (packageIds.length && !packageIds.includes(Number(packageId))) continue;
    if (durationMonths.length && !durationMonths.includes(Number(months))) continue;
    const audience = row.audience || 'all';
    if (audience === 'new' && !isNew) continue;
    if (audience === 'existing' && isNew) continue;
    const maxRedemptions = row.max_redemptions === null || row.max_redemptions === undefined ? null : Number(row.max_redemptions);
    let seatsRemaining = null;
    if (maxRedemptions !== null) {
      const seatsUsed = await offerSeatsUsed(connection, row.id, row.redemptions_count);
      if (seatsUsed >= maxRedemptions) continue;
      seatsRemaining = Math.max(0, maxRedemptions - seatsUsed);
    }
    return {
      id: Number(row.id),
      name: row.name,
      discountType: row.discount_type,
      discountValueCents: Number(row.discount_value_cents),
      stackWithCoupons: Boolean(row.stack_with_coupons),
      showCountdown: Boolean(row.show_countdown),
      endsAt: row.ends_at || null,
      maxRedemptions,
      redemptionsCount: Number(row.redemptions_count || 0),
      seatsRemaining,
    };
  }
  return null;
}

export async function findEligibleCoupon(connection, { code, clientId, email, packageId, months, isNew }) {
  if (!code) return { coupon: null, error: null };
  const normalizedCode = String(code).trim().toUpperCase();
  const [rows] = await connection.query('SELECT * FROM promo_coupons WHERE code = ? AND is_active = TRUE LIMIT 1', [normalizedCode]);
  const row = rows[0];
  if (!row) return { coupon: null, error: 'Ο κωδικός δεν υπάρχει' };
  if (row.starts_at && new Date(row.starts_at).getTime() > Date.now()) return { coupon: null, error: 'Ο κωδικός δεν υπάρχει' };
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return { coupon: null, error: 'Έληξε' };
  if (Number(row.usage_count) >= Number(row.usage_limit)) return { coupon: null, error: 'Έχει χρησιμοποιηθεί ήδη' };

  const audience = row.audience || 'all';
  if (audience === 'new' && !isNew) return { coupon: null, error: 'Αυτό το κουπόνι είναι μόνο για νέους πελάτες' };
  if (audience === 'existing' && isNew) return { coupon: null, error: 'Αυτό το κουπόνι είναι μόνο για υπάρχοντες πελάτες' };
  if (audience === 'client') {
    const matchesClient = (row.client_id && clientId && Number(row.client_id) === Number(clientId))
      || (row.client_email && email && row.client_email.toLowerCase() === String(email).trim().toLowerCase());
    if (!matchesClient) return { coupon: null, error: 'Ο κωδικός δεν υπάρχει' };
  }

  const packageIds = parseIdList(row.package_ids);
  const durationMonths = parseIdList(row.duration_months);
  if (packageIds.length && !packageIds.includes(Number(packageId))) return { coupon: null, error: 'Δεν ισχύει για αυτό το πακέτο' };
  if (durationMonths.length && !durationMonths.includes(Number(months))) return { coupon: null, error: 'Δεν ισχύει για αυτό το πακέτο' };

  if (row.per_client_limit) {
    const [[usage]] = await connection.query(
      `SELECT COUNT(*) AS total FROM coupon_redemptions WHERE coupon_id = ? AND ((client_id IS NOT NULL AND client_id = ?) OR (email IS NOT NULL AND email = ?))`,
      [row.id, clientId || null, email ? String(email).trim().toLowerCase() : null],
    );
    if (Number(usage?.total || 0) >= Number(row.per_client_limit)) return { coupon: null, error: 'Έχει χρησιμοποιηθεί ήδη' };
  }

  return {
    coupon: {
      id: Number(row.id),
      code: row.code,
      discountType: row.discount_type,
      discountValueCents: Number(row.discount_value_cents),
      stackWithOffer: Boolean(row.stack_with_offer),
    },
    error: null,
  };
}

// Points are always earned on the amount actually charged, never the catalog
// base price — needed wherever a payment with a discount is confirmed.
export async function getPointsPerEuro(connection) {
  const { getPackageCatalog } = await loadPackageCatalogHelpers();
  const catalog = await getPackageCatalog(connection, { visibleOnly: false });
  return Number(catalog.pointsPerEuro || 0);
}

// The single server-side pricing function every checkout path must call —
// never computed on the client. clientId is null for brand-new registrants
// (they can't be an existing customer yet, so isNew is always true for them).
export async function getPrice(connection, { clientId = null, email = null, packageId, months, couponCode = null }) {
  await ensureMarketingSchema(connection);
  const { getPackageCatalog, getPackageQuote } = await loadPackageCatalogHelpers();
  const quote = await getPackageQuote(connection, packageId, months, { visibleOnly: false });
  if (!quote) return null;

  const isNew = await isNewCustomer(connection, clientId);
  const offer = await findEligibleOffer(connection, { packageId, months, isNew });
  const { coupon, error: couponError } = await findEligibleCoupon(connection, { code: couponCode, clientId, email, packageId, months, isNew });

  const combined = combineDiscounts(quote.priceCents, offer, coupon);
  const finalCents = Math.max(100, Math.round(combined.finalCents));
  const catalog = await getPackageCatalog(connection, { visibleOnly: false });
  const pointsToEarn = Math.round((finalCents / 100) * Number(catalog.pointsPerEuro || 0));

  return {
    package: quote.package,
    duration: quote.duration,
    features: quote.features,
    commonFeatures: quote.commonFeatures,
    originalCents: quote.priceCents,
    finalCents,
    discountCents: quote.priceCents - finalCents,
    pointsToEarn,
    isNew,
    // `offer` is shown for banner purposes whenever one is live for this
    // package+duration, even if the coupon ended up winning on price.
    offer,
    offerApplied: combined.appliedOffer,
    offerDiscountCents: combined.offerDiscountCents,
    appliedOfferId: combined.appliedOffer && offer ? offer.id : null,
    coupon,
    couponApplied: combined.appliedCoupon,
    couponDiscountCents: combined.couponDiscountCents,
    appliedCouponId: combined.appliedCoupon && coupon ? coupon.id : null,
    couponError,
    message: combined.message,
  };
}
