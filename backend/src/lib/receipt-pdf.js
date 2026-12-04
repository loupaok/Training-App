import PDFDocument from 'pdfkit';
import path from 'path';
import sharp from 'sharp';

const assetsPath = path.resolve(process.cwd(), 'assets');
const regularFontPath = path.join(assetsPath, 'fonts', 'NotoSans-Regular.ttf');
const boldFontPath = path.join(assetsPath, 'fonts', 'NotoSans-Bold.ttf');
const darkLogoPath = path.resolve(process.cwd(), '..', 'frontend', 'public', 'brand', 'sp-team-logo-black.svg');
const left = 52;
const right = 543;

const euro = (cents, currency = 'EUR') => new Intl.NumberFormat('el-GR', {
  style: 'currency', currency,
}).format((Number(cents) || 0) / 100);

const dateTime = (value) => value
  ? new Intl.DateTimeFormat('el-GR', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
  : '—';

const date = (value) => value
  ? new Intl.DateTimeFormat('el-GR', { dateStyle: 'medium' }).format(new Date(value))
  : '—';

const paymentMethod = (method) => ({
  cash: 'Μετρητά', bank_transfer: 'Τραπεζικό έμβασμα', card: 'Κάρτα',
  paypal: 'PayPal', stripe: 'Κάρτα', other: 'Άλλος τρόπος',
}[String(method || '').toLowerCase()] || method || '—');

function addKeyValue(doc, label, value, y) {
  if (!value) return y;
  doc.font('Noto').fillColor('#6a6a6a').fontSize(9).text(label.toUpperCase(), left, y, { characterSpacing: 0.65 });
  doc.font('Noto-Bold').fillColor('#0b0b0b').fontSize(10.5)
    .text(value, left, y + 14, { width: right - left, lineGap: 2 });
  return doc.y + 12;
}

export async function generateReceiptPdf(receipt) {
  const snapshot = typeof receipt.snapshot === 'string' ? JSON.parse(receipt.snapshot) : receipt.snapshot;
  const business = snapshot?.business || {};
  const client = snapshot?.client || {};
  const payment = snapshot?.payment || {};
  const subscription = snapshot?.subscription || {};
  const settings = snapshot?.settings || {};
  const chunks = [];
  const doc = new PDFDocument({
    size: 'A4', margin: left,
    info: { Title: `Απόδειξη ${receipt.number}`, Author: business.tradeName || business.name || 'SP TEAM' },
  });

  doc.registerFont('Noto', regularFontPath);
  doc.registerFont('Noto-Bold', boldFontPath);
  doc.font('Noto');
  doc.on('data', (chunk) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  try {
    const logo = await sharp(darkLogoPath, { density: 240 }).png().toBuffer();
    doc.image(logo, left, 44, { fit: [164, 52] });
  } catch {
    doc.font('Noto-Bold').fillColor('#0b0b0b').fontSize(16).text(business.tradeName || business.name || 'SP TEAM', left, 57);
  }

  doc.fillColor('#0b0b0b').font('Noto-Bold').fontSize(28).text('Απόδειξη πληρωμής', left, 126);
  doc.font('Noto').fillColor('#6a6a6a').fontSize(10)
    .text(`Αριθμός ${receipt.number} · Έκδοση ${dateTime(receipt.issued_at || receipt.issuedAt)}`, left, 163);

  let y = 211;
  y = addKeyValue(doc, 'Στοιχεία επιχείρησης', [
    business.name || business.tradeName,
    business.address,
    business.vatNumber ? `ΑΦΜ ${business.vatNumber}` : null,
    business.taxOffice ? `ΔΟΥ ${business.taxOffice}` : null,
    business.contactEmail,
    business.phone,
  ].filter(Boolean).join('\n'), y);
  y = addKeyValue(doc, 'Πελάτης', [client.name, client.email, client.phone].filter(Boolean).join('\n'), y);

  const packageName = subscription.packageName || 'Συνδρομή coaching';
  doc.font('Noto-Bold').fillColor('#0b0b0b').fontSize(13).text(packageName, left, y);
  y = doc.y + 4;
  if (settings.showPeriod && subscription.periodStart) {
    doc.font('Noto').fillColor('#3a3a3a').fontSize(10.5)
      .text(`Περίοδος: ${date(subscription.periodStart)} — ${date(subscription.periodEnd)}`, left, y);
    y = doc.y + 3;
  }
  if (settings.showMethod) {
    doc.font('Noto').fillColor('#3a3a3a').fontSize(10.5)
      .text(`Τρόπος πληρωμής: ${paymentMethod(payment.method)}`, left, y);
    y = doc.y + 12;
  } else y += 12;

  doc.moveTo(left, y).lineTo(right, y).strokeColor('#e6e6e2').lineWidth(1).stroke();
  y += 18;

  const hasDiscount = Number(payment.discountAmountCents) > 0;
  if (hasDiscount) {
    doc.font('Noto').fillColor('#6a6a6a').fontSize(10.5)
      .text(euro(payment.originalAmountCents, payment.currency), left, y, { width: right - left, align: 'right', strike: true });
    y = doc.y + 3;
    const label = payment.discountLabel ? ` · ${payment.discountLabel}` : '';
    doc.font('Noto').fillColor('#1f7a4d').fontSize(10.5)
      .text(`Έκπτωση${label}: −${euro(payment.discountAmountCents, payment.currency)}`, left, y, { width: right - left, align: 'right' });
    y = doc.y + 10;
  }

  doc.font('Noto-Bold').fillColor('#0b0b0b').fontSize(11).text('Σύνολο', left, y);
  doc.font('Noto-Bold').fontSize(24).text(euro(payment.amountCents, payment.currency), left, y - 7, { width: right - left, align: 'right' });
  y += hasDiscount ? 54 : 48;

  if (settings.showPoints && Number(snapshot?.pointsAwarded || 0) > 0) {
    doc.font('Noto').fillColor('#0b0b0b').fontSize(10.5)
      .text(`Πόντοι που κερδήθηκαν: +${snapshot.pointsAwarded}`, left, y);
    y = doc.y + 30;
  }

  const footerY = Math.max(y, 648);
  doc.font('Noto').fillColor('#6a6a6a').fontSize(8.8)
    .text(settings.smallNote || 'Το παρόν αποτελεί απόδειξη πληρωμής συνδρομής και δεν αποτελεί φορολογικό παραστατικό.', left, footerY, { width: right - left, align: 'center', lineGap: 2 });
  doc.moveDown(0.6).text(settings.footerText || 'Ευχαριστούμε για την εμπιστοσύνη! Για οποιαδήποτε απορία, στείλε μας μήνυμα μέσα από την εφαρμογή.', { width: right - left, align: 'center', lineGap: 2 });

  doc.end();
  return done;
}
