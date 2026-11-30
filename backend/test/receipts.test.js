import test from 'node:test';
import assert from 'node:assert/strict';
import { canIssueReceiptForPayment, formatReceiptNumber, nextReceiptSequence } from '../src/lib/receipt-logic.js';
import { generateReceiptPdf } from '../src/lib/receipt-pdf.js';

test('receipt number has its configured prefix and four-digit sequence', () => {
  assert.equal(formatReceiptNumber('SPT-', 2026, 1), 'SPT-2026-0001');
  assert.equal(formatReceiptNumber('SPT-', 2026, 42), 'SPT-2026-0042');
});

test('yearly receipt sequence resets only when enabled', () => {
  assert.deepEqual(nextReceiptSequence({ yearly_reset: 1, sequence_year: 2025, next_number: 42 }, 2026), { year: 2026, sequence: 1, nextNumber: 2 });
  assert.deepEqual(nextReceiptSequence({ yearly_reset: 0, sequence_year: 2025, next_number: 42 }, 2026), { year: 2026, sequence: 42, nextNumber: 43 });
});

test('only a completed payment can issue a receipt', () => {
  assert.equal(canIssueReceiptForPayment('completed'), true);
  for (const status of ['pending', 'failed', 'refunded', 'rejected', 'confirmed']) assert.equal(canIssueReceiptForPayment(status), false);
});

test('receipt PDF is generated with the immutable snapshot', async () => {
  const pdf = await generateReceiptPdf({
    number: 'SPT-2026-0001', issued_at: '2026-11-30T10:00:00Z',
    snapshot: { business: { name: 'SP TEAM' }, client: { name: 'Πελάτης' }, payment: { amountCents: 37500, currency: 'EUR', method: 'card' }, subscription: { packageName: 'Plus', periodStart: '2026-11-01', periodEnd: '2027-01-31' }, settings: { showPeriod: true, showMethod: true, showPoints: true, smallNote: 'Σημείωση', footerText: 'Ευχαριστούμε' }, pointsAwarded: 1875 },
  });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});
