import PDFDocument from 'pdfkit';
import path from 'path';
import sharp from 'sharp';

const fontPath = path.resolve(process.cwd(), 'node_modules/@fontsource/noto-sans/files/noto-sans-greek-400-normal.woff');
const darkLogoPath = path.resolve(process.cwd(), '..', 'frontend', 'public', 'brand', 'sp-team-logo-black.svg');
const euro = (cents, currency = 'EUR') => new Intl.NumberFormat('el-GR', { style: 'currency', currency }).format((Number(cents) || 0) / 100);
const date = (value) => value ? new Intl.DateTimeFormat('el-GR', { dateStyle: 'medium' }).format(new Date(value)) : '—';

export async function generateReceiptPdf(receipt) {
  const snapshot = typeof receipt.snapshot === 'string' ? JSON.parse(receipt.snapshot) : receipt.snapshot;
  const chunks = [];
  const doc = new PDFDocument({ size: 'A4', margin: 52, info: { Title: `Απόδειξη ${receipt.number}`, Author: snapshot?.business?.name || 'SP Team' } });
  doc.registerFont('Noto', fontPath).font('Noto');
  doc.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
  const business = snapshot?.business || {}; const client = snapshot?.client || {}; const payment = snapshot?.payment || {}; const subscription = snapshot?.subscription || {}; const settings = snapshot?.settings || {};
  try {
    const logo = await sharp(darkLogoPath, { density: 240 }).png().toBuffer();
    doc.image(logo, 52, 48, { fit: [148, 48] });
  } catch {
    doc.fillColor('#0b0b0b').fontSize(11).text(business.tradeName || business.name || 'SP TEAM', { characterSpacing: 1 });
  }
  doc.fillColor('#0b0b0b');
  doc.y = 111;
  doc.moveDown(.4).fontSize(25).text('Απόδειξη πληρωμής');
  doc.fillColor('#6a6a6a').fontSize(10).text(`Αριθμός: ${receipt.number} · Έκδοση: ${date(receipt.issued_at)}`);
  doc.moveDown(1.5).fillColor('#0b0b0b').fontSize(12).text('Στοιχεία επιχείρησης').fontSize(10);
  [business.name, business.address, business.vatNumber ? `ΑΦΜ: ${business.vatNumber}` : null, business.contactEmail, business.phone].filter(Boolean).forEach((line) => doc.text(line));
  doc.moveDown().fontSize(12).text('Πελάτης').fontSize(10); [client.name, client.email].filter(Boolean).forEach((line) => doc.text(line));
  doc.moveDown().fontSize(12).text(subscription.packageName || 'Συνδρομή coaching').fontSize(10);
  if (settings.showPeriod && subscription.periodStart) doc.text(`Περίοδος: ${date(subscription.periodStart)} — ${date(subscription.periodEnd)}`);
  if (settings.showMethod) doc.text(`Τρόπος πληρωμής: ${payment.method || '—'}`);
  doc.moveDown(.8).moveTo(52, doc.y).lineTo(543, doc.y).strokeColor('#e6e6e2').stroke(); doc.moveDown(.8);
  doc.fillColor('#0b0b0b').fontSize(11).text('Σύνολο', 52, doc.y, { continued: true }).fontSize(22).text(euro(payment.amountCents, payment.currency), { align: 'right' });
  if (settings.showPoints && Number(snapshot?.pointsAwarded || 0) > 0) doc.moveDown(.5).fontSize(10).text(`Πόντοι που κερδήθηκαν: +${snapshot.pointsAwarded}`);
  doc.moveDown(2).fillColor('#6a6a6a').fontSize(9).text(settings.smallNote || '', { align: 'center' }); doc.moveDown(.5).text(settings.footerText || '', { align: 'center' });
  doc.end(); return done;
}
