import express from 'express';
import { pool } from '../index.js';
import { finalizeOnlinePayment } from './clients.js';

// Public router for coach-sent payment links. Unlike /api/clients/me/billing/*,
// these routes have no logged-in user — the link_token itself is the credential,
// so every query is scoped by it instead of req.user.id.
const router = express.Router();

const paymentFrontendUrl = () => (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');

async function getLinkPayment(connection, token) {
  const [rows] = await connection.query(
    `SELECT p.id, p.client_id, p.subscription_id, p.amount, p.currency, p.status, p.method, p.reference_number,
            p.duration_months, p.package_name_snapshot, p.link_expires_at,
            s.start_date, s.end_date,
            u.full_name AS client_name, u.email AS client_email
     FROM payments p
     LEFT JOIN subscriptions s ON s.id = p.subscription_id
     JOIN users u ON u.id = p.client_id
     WHERE p.link_token = ? LIMIT 1`,
    [token]
  );
  return rows[0] || null;
}

router.get('/:token', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    const payment = await getLinkPayment(connection, req.params.token);
    if (!payment) return res.status(404).json({ message: 'Το link πληρωμής δεν βρέθηκε.' });
    const expired = payment.status === 'pending' && payment.link_expires_at && new Date(payment.link_expires_at) < new Date();
    res.json({
      status: expired ? 'expired' : payment.status,
      amount: Number(payment.amount),
      currency: payment.currency,
      clientName: payment.client_name,
      planName: payment.package_name_snapshot,
      durationMonths: payment.duration_months,
      startDate: payment.start_date,
      endDate: payment.end_date,
      stripeEnabled: Boolean(process.env.STRIPE_SECRET_KEY),
      paypalEnabled: Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET),
    });
  } catch (error) {
    console.error('Payment link lookup error:', error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:token/stripe-checkout', async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ message: 'Η πληρωμή με κάρτα δεν έχει ρυθμιστεί ακόμη.' });
  const connection = await pool.getConnection();
  try {
    const payment = await getLinkPayment(connection, req.params.token);
    const expired = payment?.link_expires_at && new Date(payment.link_expires_at) < new Date();
    if (!payment || payment.status !== 'pending' || expired) {
      return res.status(400).json({ message: 'Το link πληρωμής δεν είναι πλέον διαθέσιμο.' });
    }
    const returnUrl = `${paymentFrontendUrl()}/pay/${req.params.token}`;
    const params = new URLSearchParams({
      mode: 'payment',
      success_url: `${returnUrl}?stripe_session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${returnUrl}?payment=cancelled`,
      client_reference_id: `${payment.id}:link`,
      customer_email: payment.client_email || '',
      'line_items[0][price_data][currency]': String(payment.currency || 'EUR').toLowerCase(),
      'line_items[0][price_data][product_data][name]': payment.package_name_snapshot || 'Συνδρομή',
      'line_items[0][price_data][unit_amount]': String(Math.round(Number(payment.amount) * 100)),
      'line_items[0][quantity]': '1',
      'metadata[payment_id]': String(payment.id),
      'metadata[link_token]': req.params.token,
    });
    const stripeResponse = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const stripeSession = await stripeResponse.json();
    if (!stripeResponse.ok || !stripeSession.url) {
      console.error('Stripe Checkout creation failed:', stripeSession);
      return res.status(502).json({ message: 'Δεν ήταν δυνατή η έναρξη της πληρωμής με κάρτα.' });
    }
    await connection.query("UPDATE payments SET method = 'stripe', reference_number = ? WHERE id = ?", [stripeSession.id, payment.id]);
    return res.json({ checkoutUrl: stripeSession.url });
  } catch (error) {
    console.error('Stripe Checkout error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:token/stripe-confirm', async (req, res) => {
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ message: 'Η πληρωμή με κάρτα δεν έχει ρυθμιστεί ακόμη.' });
  const sessionId = String(req.body?.sessionId || '');
  if (!sessionId.startsWith('cs_')) return res.status(400).json({ message: 'Μη έγκυρη συνεδρία πληρωμής.' });
  const connection = await pool.getConnection();
  try {
    const payment = await getLinkPayment(connection, req.params.token);
    if (!payment) return res.status(404).json({ message: 'Το link πληρωμής δεν βρέθηκε.' });
    const stripeResponse = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
    });
    const session = await stripeResponse.json();
    if (!stripeResponse.ok || session.payment_status !== 'paid' || session.client_reference_id !== `${payment.id}:link`) {
      return res.status(400).json({ message: 'Η πληρωμή δεν έχει επιβεβαιωθεί.' });
    }
    await finalizeOnlinePayment(payment.id, session.id);
    return res.json({ success: true });
  } catch (error) {
    console.error('Stripe link confirmation error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

async function getPayPalAccessToken() {
  const mode = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
  const baseUrl = mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const response = await fetch(`${baseUrl}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const payload = await response.json();
  if (!response.ok || !payload.access_token) throw new Error('PayPal authentication failed');
  return { baseUrl, accessToken: payload.access_token };
}

router.post('/:token/paypal-order', async (req, res) => {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) return res.status(503).json({ message: 'Το PayPal δεν έχει ρυθμιστεί ακόμη.' });
  const connection = await pool.getConnection();
  try {
    const payment = await getLinkPayment(connection, req.params.token);
    const expired = payment?.link_expires_at && new Date(payment.link_expires_at) < new Date();
    if (!payment || payment.status !== 'pending' || expired) {
      return res.status(400).json({ message: 'Το link πληρωμής δεν είναι πλέον διαθέσιμο.' });
    }
    const { baseUrl, accessToken } = await getPayPalAccessToken();
    const returnUrl = `${paymentFrontendUrl()}/pay/${req.params.token}`;
    const response = await fetch(`${baseUrl}/v2/checkout/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', 'PayPal-Request-Id': `payment-link-${payment.id}` },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [{
          reference_id: String(payment.id),
          description: payment.package_name_snapshot || 'Συνδρομή',
          amount: { currency_code: String(payment.currency || 'EUR').toUpperCase(), value: Number(payment.amount).toFixed(2) },
        }],
        application_context: { return_url: `${returnUrl}?paypal=success`, cancel_url: `${returnUrl}?payment=cancelled`, user_action: 'PAY_NOW' },
      }),
    });
    const order = await response.json();
    const approvalUrl = order.links?.find((link) => link.rel === 'approve')?.href;
    if (!response.ok || !order.id || !approvalUrl) return res.status(502).json({ message: 'Δεν ήταν δυνατή η έναρξη της πληρωμής PayPal.' });
    await connection.query("UPDATE payments SET method = 'paypal', reference_number = ? WHERE id = ?", [order.id, payment.id]);
    return res.json({ checkoutUrl: approvalUrl });
  } catch (error) {
    console.error('PayPal link order error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/:token/paypal-capture', async (req, res) => {
  if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_CLIENT_SECRET) return res.status(503).json({ message: 'Το PayPal δεν έχει ρυθμιστεί ακόμη.' });
  const orderId = String(req.body?.orderId || '');
  if (!orderId) return res.status(400).json({ message: 'Μη έγκυρη παραγγελία PayPal.' });
  const connection = await pool.getConnection();
  try {
    const [rows] = await connection.query(
      "SELECT id FROM payments WHERE link_token = ? AND status = 'pending' AND method = 'paypal' AND reference_number = ? LIMIT 1",
      [req.params.token, orderId]
    );
    if (!rows.length) return res.status(400).json({ message: 'Η παραγγελία PayPal δεν βρέθηκε.' });
    const { baseUrl, accessToken } = await getPayPalAccessToken();
    const response = await fetch(`${baseUrl}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    });
    const order = await response.json();
    if (!response.ok || order.status !== 'COMPLETED') return res.status(400).json({ message: 'Η πληρωμή PayPal δεν ολοκληρώθηκε.' });
    await finalizeOnlinePayment(rows[0].id, orderId);
    return res.json({ success: true });
  } catch (error) {
    console.error('PayPal link capture error:', error);
    return res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

export default router;
