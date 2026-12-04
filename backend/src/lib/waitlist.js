import { isPostgres } from '../database/pool.js';
import { addColumns, ensureMarketingSchema } from './marketing-schema.js';
import { isBrevoConfigured, upsertBrevoContact, removeBrevoContactFromList, getBrevoListSubscriberCount } from './brevo.js';

let schemaReady = false;

export async function ensureWaitlistSchema(connection) {
  if (schemaReady) return;
  // marketing_automation_settings (holding waitlist_converted_count) is
  // created by ensureMarketingSchema, not here.
  await ensureMarketingSchema(connection);
  await connection.query(`
    CREATE TABLE IF NOT EXISTS pending_brevo_contacts (
      id ${isPostgres ? 'SERIAL' : 'INT AUTO_INCREMENT'} PRIMARY KEY,
      email VARCHAR(255) NOT NULL,
      first_name VARCHAR(160) NULL,
      phone VARCHAR(40) NULL,
      marketing_optin BOOLEAN NOT NULL DEFAULT FALSE,
      waitlist_date DATE NOT NULL,
      list_id VARCHAR(40) NOT NULL,
      attempts INT NOT NULL DEFAULT 0,
      last_attempt_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await addColumns(connection, 'marketing_automation_settings', ['waitlist_converted_count INT NOT NULL DEFAULT 0']);
  schemaReady = true;
}

// SMS attributes in Brevo expect an E.164-ish number. Greek mobiles are the
// overwhelmingly common case here, so a bare 10-digit number gets +30, same
// convention the registration form already applies for the countryCode field.
function normalizePhone(phone) {
  const trimmed = String(phone || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('+')) return trimmed.replace(/\s+/g, '');
  return `+30${trimmed.replace(/\D/g, '')}`;
}

export async function submitWaitlistEntry(connection, { email, firstName, phone, marketingOptin }) {
  await ensureWaitlistSchema(connection);
  const normalizedEmail = String(email).trim().toLowerCase();
  const listId = process.env.BREVO_WAITLIST_LIST_ID;
  const contact = {
    email: normalizedEmail,
    firstName: String(firstName || '').trim().slice(0, 160) || null,
    phone: normalizePhone(phone),
    marketingOptin: Boolean(marketingOptin),
    listId,
  };

  if (!isBrevoConfigured()) {
    await connection.query(
      'INSERT INTO pending_brevo_contacts (email, first_name, phone, marketing_optin, waitlist_date, list_id) VALUES (?, ?, ?, ?, CURRENT_DATE, ?)',
      [contact.email, contact.firstName, contact.phone, contact.marketingOptin, listId || ''],
    );
    return { stored: 'pending' };
  }

  try {
    await upsertBrevoContact(contact);
    return { stored: 'brevo' };
  } catch (error) {
    console.error('Waitlist: Brevo upsert failed, queued for retry:', error.message);
    await connection.query(
      'INSERT INTO pending_brevo_contacts (email, first_name, phone, marketing_optin, waitlist_date, list_id) VALUES (?, ?, ?, ?, CURRENT_DATE, ?)',
      [contact.email, contact.firstName, contact.phone, contact.marketingOptin, listId],
    );
    return { stored: 'pending' };
  }
}

// Cron entry point: flushes rows that failed at submit time because Brevo
// was unreachable. Rows are deleted once they make it to Brevo.
export async function retryPendingBrevoContacts(connection) {
  await ensureWaitlistSchema(connection);
  if (!isBrevoConfigured()) return 0;
  const [rows] = await connection.query('SELECT * FROM pending_brevo_contacts ORDER BY created_at ASC LIMIT 50');
  let succeeded = 0;
  for (const row of rows) {
    try {
      await upsertBrevoContact({
        email: row.email,
        firstName: row.first_name,
        phone: row.phone,
        marketingOptin: Boolean(row.marketing_optin),
        listId: row.list_id,
      });
      await connection.query('DELETE FROM pending_brevo_contacts WHERE id = ?', [row.id]);
      succeeded += 1;
    } catch (error) {
      console.error(`Waitlist: retry failed for pending contact ${row.id}:`, error.message);
      await connection.query('UPDATE pending_brevo_contacts SET attempts = attempts + 1, last_attempt_at = CURRENT_TIMESTAMP WHERE id = ?', [row.id]);
    }
  }
  return succeeded;
}

// Called once someone the waitlist knew about becomes an actual client
// (successful registration). Best-effort: a Brevo hiccup here must never
// fail the registration itself.
export async function removeFromWaitlistAndCountConversion(connection, email) {
  const listId = process.env.BREVO_WAITLIST_LIST_ID;
  if (!email || !isBrevoConfigured()) return;
  try {
    const removed = await removeBrevoContactFromList({ email: String(email).trim().toLowerCase(), listId });
    if (removed) {
      await addColumns(connection, 'marketing_automation_settings', ['waitlist_converted_count INT NOT NULL DEFAULT 0']);
      await connection.query('UPDATE marketing_automation_settings SET waitlist_converted_count = waitlist_converted_count + 1 WHERE id = 1');
    }
  } catch (error) {
    console.error('Waitlist: conversion cleanup failed:', error.message);
  }
}

const STATS_CACHE_MS = 10 * 60 * 1000;
let statsCache = { at: 0, count: null };

export async function getWaitlistStats(connection) {
  await ensureWaitlistSchema(connection);
  const [[row]] = await connection.query('SELECT waitlist_converted_count FROM marketing_automation_settings WHERE id = 1');
  const convertedCount = Number(row?.waitlist_converted_count || 0);
  const listId = process.env.BREVO_WAITLIST_LIST_ID;
  const listUrl = listId ? (process.env.BREVO_WAITLIST_LIST_URL || `https://app.brevo.com/contact/list/id/${listId}`) : null;

  if (!isBrevoConfigured()) return { count: null, listUrl, convertedCount };

  if (Date.now() - statsCache.at < STATS_CACHE_MS) {
    return { count: statsCache.count, listUrl, convertedCount };
  }
  try {
    const count = await getBrevoListSubscriberCount(listId);
    statsCache = { at: Date.now(), count };
    return { count, listUrl, convertedCount };
  } catch (error) {
    console.error('Waitlist: list stats fetch failed:', error.message);
    return { count: statsCache.count, listUrl, convertedCount };
  }
}
