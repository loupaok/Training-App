import nodemailer from 'nodemailer';
import { getRuntimeSmtpSettings } from './smtp-settings.js';

function interpolateTemplate(value, variables) {
  return String(value || '').replace(/\{\{(\w+)\}\}/g, (_, key) => String(variables?.[key] ?? ''));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function wrapStoredTemplate(body) {
  return `
<div style="background:#f5f6fa;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;">
    <div style="padding:32px;color:#1f2430;line-height:1.6;white-space:pre-line;">
      ${escapeHtml(body).replace(/\n/g, '<br>')}
    </div>
    <div style="padding:16px 32px;background:#f5f6fa;text-align:center;">
      <p style="margin:0;font-size:12px;color:#9aa0a6;">${escapeHtml(process.env.EMAIL_FROM_NAME || 'CoachApp')}</p>
    </div>
  </div>
</div>`;
}

function asRecipients(value) {
  return String(value || '')
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean)
    .map((email) => ({ email }));
}

function brevoAttachments(attachments = []) {
  return attachments.map((attachment) => {
    if (!attachment?.content) return null;
    const content = Buffer.isBuffer(attachment.content)
      ? attachment.content.toString('base64')
      : Buffer.from(String(attachment.content)).toString('base64');
    return { name: attachment.filename || 'attachment', content };
  }).filter(Boolean);
}

async function sendWithBrevoApi({ smtp, to, subject, html, attachments }) {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': smtp.brevoApiKey,
    },
    body: JSON.stringify({
      sender: { email: smtp.fromEmail, ...(smtp.fromName ? { name: smtp.fromName } : {}) },
      to: asRecipients(to),
      subject,
      htmlContent: html,
      ...(attachments?.length ? { attachment: brevoAttachments(attachments) } : {}),
      tags: ['sp-team-app'],
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.message || `Brevo API request failed (${response.status})`);
  return { provider: 'brevo_api', messageId: result.messageId };
}

export async function getEmailTemplate(templateKey, variables, conn) {
  let connection = conn;
  let ownsConnection = false;

  try {
    if (!connection) {
      const { pool } = await import('../index.js');
      connection = await pool.getConnection();
      ownsConnection = true;
    }

    const [rows] = await connection.query(
      'SELECT subject, body FROM email_templates WHERE template_key = ? LIMIT 1',
      [templateKey]
    );
    if (!rows.length) return null;

    return {
      subject: interpolateTemplate(rows[0].subject, variables),
      html: wrapStoredTemplate(interpolateTemplate(rows[0].body, variables)),
    };
  } catch (error) {
    console.warn(`Email template lookup failed for ${templateKey}:`, error.message);
    return null;
  } finally {
    if (ownsConnection && connection) connection.release();
  }
}

// Accepts either sendMail({ to, subject, html }) or the legacy sendMail(to, subject, html).
export async function sendMail(arg1, arg2, arg3) {
  const { to, subject, html, attachments } = typeof arg1 === 'object' && arg1 !== null
    ? arg1
    : { to: arg1, subject: arg2, html: arg3 };

  const smtp = await getRuntimeSmtpSettings();
  if (smtp.deliveryProvider === 'brevo_api') {
    if (!smtp.brevoApiKey || !smtp.fromEmail) {
      console.warn('Brevo API not configured - skipping');
      return { skipped: true };
    }
    return sendWithBrevoApi({ smtp, to, subject, html, attachments });
  }

  if (!smtp.username || !smtp.password) {
    console.warn('Email not configured - skipping');
    return { skipped: true };
  }

  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: { user: smtp.username, pass: smtp.password },
    // Port 587 uses STARTTLS (Brevo and SMTP2GO). Do not permit the old SSLv3
    // cipher suite that was previously forced here.
    requireTLS: !smtp.secure,
    tls: { minVersion: 'TLSv1.2' },
  });
  const from = smtp.fromEmail || smtp.username;
  const fromName = smtp.fromName;
  return transporter.sendMail({
    from: fromName ? `"${fromName}" <${from}>` : from,
    to,
    subject,
    html,
    attachments,
  });
}
