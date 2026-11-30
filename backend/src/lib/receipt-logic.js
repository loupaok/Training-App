export function formatReceiptNumber(prefix, year, sequence) {
  const safePrefix = String(prefix || 'SPT-').trim() || 'SPT-';
  return `${safePrefix}${Number(year)}-${String(Math.max(1, Number(sequence) || 1)).padStart(4, '0')}`;
}

export function nextReceiptSequence(settings, year) {
  const reset = Boolean(settings?.yearly_reset);
  const storedYear = Number(settings?.sequence_year) || null;
  const sequence = reset && storedYear !== Number(year) ? 1 : Math.max(1, Number(settings?.next_number) || 1);
  return { year: Number(year), sequence, nextNumber: sequence + 1 };
}

export function canIssueReceiptForPayment(status) {
  return status === 'completed';
}
