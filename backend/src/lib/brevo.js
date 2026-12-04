// Thin fetch-based client for the Brevo (Sendinblue) v3 REST API. No SDK —
// the waitlist feature deliberately avoids adding a new dependency.
const BREVO_API_BASE = 'https://api.brevo.com/v3';

function brevoHeaders() {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY is not configured');
  return { 'api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' };
}

export function isBrevoConfigured() {
  return Boolean(process.env.BREVO_API_KEY && process.env.BREVO_WAITLIST_LIST_ID);
}

// Create-or-update ("upsert") a contact and add it to the waitlist list.
// updateEnabled lets this double as the retry path for pending entries.
export async function upsertBrevoContact({ email, firstName, phone, marketingOptin, listId }) {
  const attributes = { MARKETING_OPTIN: Boolean(marketingOptin), WAITLIST_DATE: new Date().toISOString().slice(0, 10) };
  if (firstName) attributes.FIRSTNAME = firstName;
  if (phone) attributes.SMS = phone;

  const response = await fetch(`${BREVO_API_BASE}/contacts`, {
    method: 'POST',
    headers: brevoHeaders(),
    body: JSON.stringify({ email, attributes, listIds: [Number(listId)], updateEnabled: true }),
  });
  if (!response.ok && response.status !== 204) {
    const text = await response.text().catch(() => '');
    throw new Error(`Brevo contact upsert failed (${response.status}): ${text}`);
  }
  return true;
}

// Unassigns the contact from the given list. A 404 (contact never existed)
// is treated as "nothing to remove", not an error.
export async function removeBrevoContactFromList({ email, listId }) {
  const response = await fetch(`${BREVO_API_BASE}/contacts/${encodeURIComponent(email)}`, {
    method: 'PUT',
    headers: brevoHeaders(),
    body: JSON.stringify({ unlinkListIds: [Number(listId)] }),
  });
  if (response.status === 404) return false;
  if (!response.ok && response.status !== 204) {
    const text = await response.text().catch(() => '');
    throw new Error(`Brevo contact list removal failed (${response.status}): ${text}`);
  }
  return true;
}

export async function getBrevoContactByEmail(email) {
  const response = await fetch(`${BREVO_API_BASE}/contacts/${encodeURIComponent(email)}`, { headers: brevoHeaders() });
  if (response.status === 404) return null;
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Brevo contact lookup failed (${response.status}): ${text}`);
  }
  return response.json();
}

export async function getBrevoListSubscriberCount(listId) {
  const response = await fetch(`${BREVO_API_BASE}/contacts/lists/${Number(listId)}`, { headers: brevoHeaders() });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Brevo list lookup failed (${response.status}): ${text}`);
  }
  const data = await response.json();
  return Number(data.totalSubscribers ?? data.uniqueSubscribers ?? 0);
}
