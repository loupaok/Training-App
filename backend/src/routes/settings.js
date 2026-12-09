import express from 'express';
import { body, validationResult } from 'express-validator';
import { pool } from '../index.js';
import { isPostgres } from '../database/pool.js';
import { authenticateToken, authorizeRole, getOptionalUser } from '../middleware/auth.js';
import { sendMail } from '../lib/mailer.js';
import { ensureSmtpSettingsSchema, getSmtpSettingsForAdmin, saveSmtpSettings } from '../lib/smtp-settings.js';
import { getStaffLoginSettings, saveStaffLoginSettings } from '../lib/staff-login-settings.js';
import { getRegistrationAccessSettings, saveRegistrationAccessSettings } from '../lib/registration-access-settings.js';
import { getMaintenanceSettings, getMaintenanceSettingsCached, computeMaintenanceBypass, saveMaintenanceSettings, MAINTENANCE_MODES } from '../lib/maintenance-settings.js';

const router = express.Router();

const cronSeeds = [
  ['update_reminder', 'Υπενθυμίσεις Update', 'Στέλνει email υπενθύμιση στους πελάτες που έχουν update σήμερα και δεν έχουν στείλει ακόμα.', 9, 0],
  ['subscription_expiry', 'Υπενθυμίσεις Λήξης Συνδρομής', 'Στέλνει email στους πελάτες που η συνδρομή λήγει σε 7 ημέρες.', 8, 0],
  ['subscription_status', 'Ενημέρωση Κατάστασης Συνδρομών', 'Ελέγχει και ενημερώνει αυτόματα το status όλων των συνδρομών.', 0, 0],
  ['monthly_review', 'Μηνιαίες Ανασκοπήσεις', 'Ανοίγει μηνιαίες ανασκοπήσεις, στέλνει υπενθυμίσεις δύο ημέρες πριν και λήγει όσες δεν υποβλήθηκαν.', 8, 10],
];

const emailTemplateSeeds = [
  [
    'update_reminder',
    'Υπενθύμιση Update',
    'Είναι η ώρα του update σου!',
    'Γεια {{clientName}},\n\nΣήμερα είναι η μέρα του εβδομαδιαίου update σου.\nΜπες στην εφαρμογή και στείλε το update σου!\n\n{{submitUrl}}',
    JSON.stringify(['clientName', 'submitUrl', 'coachName']),
  ],
  [
    'registration',
    'Επιβεβαίωση Εγγραφής',
    'Καλώς ήρθες! Η εγγραφή σου ολοκληρώθηκε',
    'Γεια {{clientName}},\n\nΗ εγγραφή σου ολοκληρώθηκε!\nΕπιλεγμένο πλάνο: {{planName}}\n\nΟ coach θα επικοινωνήσει εντός 24 ωρών.',
    JSON.stringify(['clientName', 'planName', 'coachName']),
  ],
  [
    'subscription_expiry',
    'Λήξη Συνδρομής',
    'Η συνδρομή σου λήγει σε {{daysLeft}} ημέρες',
    'Γεια {{clientName}},\n\nΗ συνδρομή σου λήγει σε {{daysLeft}} ημέρες.\nΑνανέωσε έγκαιρα για να συνεχίσεις!\n\n{{renewUrl}}',
    JSON.stringify(['clientName', 'daysLeft', 'renewUrl']),
  ],
  [
    'update_notification',
    'Νέο Update (προς Coach)',
    'Νέο update από {{clientName}}',
    'Ο/Η {{clientName}} έστειλε εβδομαδιαίο update.\n\nΒάρος: {{weight}}kg\nΠροπόνηση: {{trainingScore}}/5\nΔιατροφή: {{nutritionScore}}/5\n\n{{updateUrl}}',
    JSON.stringify(['clientName', 'weight', 'trainingScore', 'nutritionScore', 'updateUrl']),
  ],
];

const legalDocumentSeeds = [
  [
    'privacy',
    'Πολιτική Απορρήτου',
    `Δεδομένα που επεξεργαζόμαστε\n\nΣυλλέγουμε τα στοιχεία λογαριασμού και επικοινωνίας, στοιχεία σώματος και στόχων, απαντήσεις σε ερωτηματολόγια, πλάνα, ενημερώσεις προόδου, φωτογραφίες ή αρχεία που επιλέγεις να ανεβάσεις, καθώς και στοιχεία πληρωμής ή συνδρομής.\n\nΓιατί τα χρησιμοποιούμε\n\nΤα δεδομένα χρησιμοποιούνται για την παροχή εξατομικευμένων υπηρεσιών coaching, την επικοινωνία με τον coach, την ασφάλεια του λογαριασμού, την υποστήριξη και την εκπλήρωση των νόμιμων υποχρεώσεών μας.\n\nΚοινοποίηση και αποθήκευση\n\nΤα δεδομένα είναι διαθέσιμα μόνο σε εξουσιοδοτημένους συνεργάτες που χρειάζονται πρόσβαση για τη λειτουργία της υπηρεσίας. Δεν πωλούμε προσωπικά δεδομένα.\n\nΔικαιώματά σου\n\nΜπορείς να ζητήσεις πρόσβαση, διόρθωση ή διαγραφή των δεδομένων σου, όπου αυτό επιτρέπεται από τον νόμο.`,
  ],
  [
    'terms',
    'Όροι Χρήσης',
    `Χρήση υπηρεσίας\n\nΧρησιμοποίησε την εφαρμογή μόνο με ακριβή στοιχεία και κράτησε τα στοιχεία σύνδεσής σου εμπιστευτικά. Δεν επιτρέπεται μη εξουσιοδοτημένη πρόσβαση ή χρήση που επηρεάζει την ασφάλεια της υπηρεσίας.\n\nΠρογράμματα coaching\n\nΤο περιεχόμενο παρέχεται για coaching και ενημερωτικούς σκοπούς και δεν αντικαθιστά ιατρική διάγνωση ή συμβουλή. Για τραυματισμό, πάθηση ή άλλο ζήτημα υγείας, συμβουλέψου κατάλληλο επαγγελματία υγείας.\n\nΣυνδρομές και λογαριασμός\n\nΗ πρόσβαση στα προγράμματα εξαρτάται από την κατάσταση της συνδρομής και τις διαδικασίες έγκρισης που εφαρμόζει ο coach.`,
  ],
];

const defaultMenuItems = [
  'dashboard',
  'clients',
  'updates',
  'monthly-reviews',
  'exercises',
  'templates',
  'foods',
  'exercise-media',
  'analytics',
  'notifications',
  'settings',
  'management',
];
const allowedMenuItems = [...new Set([
  ...defaultMenuItems,
  'messages',
  'admin-panel',
  'manual-notifications',
  'pages',
])];

export async function ensureSettingsSchema(connection) {
  if (isPostgres) {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS cron_settings (
        id SERIAL PRIMARY KEY,
        job_key VARCHAR(50) UNIQUE NOT NULL,
        job_name VARCHAR(150) NOT NULL,
        description TEXT,
        hour INTEGER DEFAULT 9,
        minute INTEGER DEFAULT 0,
        is_active BOOLEAN DEFAULT TRUE,
        last_run TIMESTAMP NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await connection.query(
      `INSERT INTO cron_settings (job_key, job_name, description, hour, minute)
       VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)
       ON CONFLICT (job_key) DO UPDATE SET job_name = EXCLUDED.job_name, description = EXCLUDED.description`,
      cronSeeds.flat(),
    );
  }
  if (!isPostgres) {
    await connection.query(`
    CREATE TABLE IF NOT EXISTS cron_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      job_key VARCHAR(50) UNIQUE NOT NULL,
      job_name VARCHAR(150) NOT NULL,
      description TEXT,
      hour INT DEFAULT 9,
      minute INT DEFAULT 0,
      is_active BOOLEAN DEFAULT TRUE,
      last_run TIMESTAMP NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
    `);

    await connection.query(`
    CREATE TABLE IF NOT EXISTS email_templates (
      id INT AUTO_INCREMENT PRIMARY KEY,
      template_key VARCHAR(50) UNIQUE NOT NULL,
      template_name VARCHAR(150) NOT NULL,
      subject VARCHAR(255) NOT NULL,
      body TEXT NOT NULL,
      variables JSON,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
    `);

    await connection.query(`
    CREATE TABLE IF NOT EXISTS menu_settings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL UNIQUE,
      menu_config JSON NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
    `);

    await connection.query(
    `INSERT IGNORE INTO cron_settings (job_key, job_name, description, hour, minute)
     VALUES ?
     ON DUPLICATE KEY UPDATE
       job_name = VALUES(job_name),
       description = VALUES(description)`,
    [cronSeeds]
    );
    await connection.query(
    `INSERT IGNORE INTO email_templates (template_key, template_name, subject, body, variables)
     VALUES ?`,
    [emailTemplateSeeds]
    );
  }

  await connection.query(`
    CREATE TABLE IF NOT EXISTS legal_documents (
      document_key VARCHAR(30) PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      content TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_by INT NULL
    )
  `);
  await connection.query(
    isPostgres
      ? `INSERT INTO legal_documents (document_key, title, content)
         VALUES (?, ?, ?), (?, ?, ?)
         ON CONFLICT (document_key) DO NOTHING`
      : `INSERT IGNORE INTO legal_documents (document_key, title, content) VALUES ?`,
    isPostgres ? legalDocumentSeeds.flat() : [legalDocumentSeeds]
  );
}

function normalizeVariables(variables) {
  try {
    return typeof variables === 'string' ? JSON.parse(variables || '[]') : variables || [];
  } catch {
    return [];
  }
}

function normalizeCron(row) {
  return {
    jobKey: row.job_key,
    jobName: row.job_name,
    description: row.description || '',
    hour: Number(row.hour),
    minute: Number(row.minute),
    isActive: Boolean(row.is_active),
    lastRun: row.last_run,
    updatedAt: row.updated_at,
  };
}

function normalizeEmailTemplate(row) {
  return {
    key: row.template_key,
    name: row.template_name,
    subject: row.subject,
    body: row.body,
    variables: normalizeVariables(row.variables),
    updatedAt: row.updated_at,
  };
}

function normalizeLegalDocument(row) {
  return {
    key: row.document_key,
    title: row.title,
    content: sanitizeLegalContent(row.content),
    updatedAt: row.updated_at,
  };
}

function escapeLegalText(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sanitizeLegalContent(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!/<[a-z][\s\S]*>/i.test(raw)) {
    return raw.split(/\n{2,}/).map((paragraph) => `<p>${escapeLegalText(paragraph).replace(/\n/g, '<br>')}</p>`).join('');
  }
  const allowed = new Set(['p', 'h2', 'h3', 'strong', 'b', 'em', 'i', 'ul', 'ol', 'li', 'br', 'a']);
  return raw
    .replace(/<!--[\s\S]*?-->|<\s*\/?\s*(script|style)[^>]*>/gi, '')
    .replace(/<\s*(\/?)\s*([a-z0-9]+)([^>]*)>/gi, (_match, closing, tag, attributes) => {
      const name = String(tag).toLowerCase();
      if (!allowed.has(name)) return '';
      if (closing) return `</${name}>`;
      if (name !== 'a') return `<${name}>`;
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attributes)?.[1] || '';
      if (!/^(https?:|mailto:)/i.test(href)) return '<a>';
      return `<a href="${escapeLegalText(href)}" target="_blank" rel="noopener noreferrer">`;
    });
}

function isLegalKey(key) {
  return key === 'privacy' || key === 'terms';
}

function renderTestTemplate(value) {
  const variables = {
    clientName: 'Δοκιμαστικός Πελάτης',
    coachName: 'CoachApp',
    submitUrl: 'https://example.com/client-dashboard',
    planName: 'Βασικό',
    daysLeft: '7',
    renewUrl: 'https://example.com/client-billing',
    weight: '75',
    trainingScore: '4',
    nutritionScore: '4',
    updateUrl: 'https://example.com/updates',
  };

  return String(value || '').replace(/\{\{([^}]+)\}\}/g, (_, key) => variables[key.trim()] || `{{${key}}}`);
}

function normalizeMenuItems(items) {
  if (!Array.isArray(items)) return null;
  const uniqueItems = [...new Set(items)];
  if (!uniqueItems.length || uniqueItems.some((item) => typeof item !== 'string' || !allowedMenuItems.includes(item))) {
    return null;
  }
  return uniqueItems;
}

function parseMenuItems(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return normalizeMenuItems(parsed) || defaultMenuItems;
  } catch {
    return defaultMenuItems;
  }
}

router.get('/legal/:key', async (req, res) => {
  if (!isLegalKey(req.params.key)) return res.status(404).json({ message: 'Legal document not found' });
  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [rows] = await connection.query(
      'SELECT document_key, title, content, updated_at FROM legal_documents WHERE document_key = ? LIMIT 1',
      [req.params.key]
    );
    if (!rows.length) return res.status(404).json({ message: 'Legal document not found' });
    res.json(normalizeLegalDocument(rows[0]));
  } catch (error) {
    console.error('Legal document load failed:', error);
    res.status(500).json({ message: 'Could not load legal document.' });
  } finally {
    connection.release();
  }
});

router.get('/registration-access', async (req, res) => {
  const viewer = await getOptionalUser(req);
  const isStaff = ['admin', 'coach', 'moderator'].includes(viewer?.role);
  const connection = await pool.getConnection();
  try {
    const { inviteEmails, ...publicSettings } = await getRegistrationAccessSettings(connection);
    // The invite list is personal data and tells a stranger which address to
    // register with, so only the team ever receives it.
    res.json(isStaff ? { ...publicSettings, inviteEmails } : publicSettings);
  } catch (error) {
    console.error('Registration access settings load failed:', error);
    res.status(500).json({ message: 'Could not load registration access settings.' });
  } finally {
    connection.release();
  }
});

// Public: the maintenance-mode gate (Next.js middleware) and the coming-soon
// page itself need this without being logged in.
router.get('/maintenance', async (_req, res) => {
  const connection = await pool.getConnection();
  try {
    res.json(await getMaintenanceSettings(connection));
  } catch (error) {
    console.error('Maintenance settings load failed:', error);
    res.status(500).json({ message: 'Could not load maintenance settings.' });
  } finally {
    connection.release();
  }
});

// The frontend gate asks this with the visitor's own cookies, so the decision
// rests on their verified session rather than on anything they can forge.
router.get('/maintenance/access', async (req, res) => {
  try {
    const settings = await getMaintenanceSettingsCached(pool);
    const viewer = settings.enabled ? await getOptionalUser(req) : null;
    res.json({
      enabled: settings.enabled,
      mode: settings.mode,
      allowed: !settings.enabled || computeMaintenanceBypass(viewer, settings.mode),
    });
  } catch (error) {
    console.error('Maintenance access check failed:', error);
    res.status(500).json({ message: 'Could not check maintenance access.' });
  }
});

router.use(authenticateToken, authorizeRole(['coach', 'admin']));

router.put('/maintenance', authorizeRole(['admin']), [
  body('enabled').isBoolean(),
  body('message').optional().isString().isLength({ max: 1000 }),
  body('mode').optional().isIn(MAINTENANCE_MODES),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    res.json(await saveMaintenanceSettings(connection, req.body, req.user.id));
  } catch (error) {
    console.error('Maintenance settings save failed:', error);
    res.status(500).json({ message: 'Could not save maintenance settings.' });
  } finally {
    connection.release();
  }
});

router.put('/registration-access', authorizeRole(['admin']), [
  body('mode').isIn(['open', 'invite_only', 'closed']),
  body('message').optional().isString().isLength({ max: 1000 }),
  body('inviteEmails').optional().isString().isLength({ max: 30000 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    res.json(await saveRegistrationAccessSettings(connection, req.body, req.user.id));
  } catch (error) {
    console.error('Registration access settings save failed:', error);
    res.status(500).json({ message: 'Could not save registration access settings.' });
  } finally {
    connection.release();
  }
});

router.get('/staff-login', authorizeRole(['admin']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    res.json(await getStaffLoginSettings(connection));
  } catch (error) {
    console.error('Staff login settings load failed:', error);
    res.status(500).json({ message: 'Δεν φορτώθηκαν οι ρυθμίσεις login προσωπικού.' });
  } finally {
    connection.release();
  }
});

router.put('/staff-login', authorizeRole(['admin']), async (req, res) => {
  const connection = await pool.getConnection();
  try {
    res.json(await saveStaffLoginSettings(connection, req.body.slug, req.user.id));
  } catch (error) {
    if (error.code === 'INVALID_STAFF_LOGIN_SLUG') return res.status(400).json({ message: error.message });
    console.error('Staff login settings save failed:', error);
    res.status(500).json({ message: 'Δεν αποθηκεύτηκαν οι ρυθμίσεις login προσωπικού.' });
  } finally {
    connection.release();
  }
});

router.put('/legal/:key', [
  body('title').trim().notEmpty().isLength({ max: 200 }),
  body('content').isString().trim().notEmpty().isLength({ max: 50000 }),
], async (req, res) => {
  if (!isLegalKey(req.params.key)) return res.status(404).json({ message: 'Legal document not found' });
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    await connection.query(
      `UPDATE legal_documents
       SET title = ?, content = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ?
       WHERE document_key = ?`,
      [req.body.title.trim(), sanitizeLegalContent(req.body.content), req.user.id, req.params.key]
    );
    const [rows] = await connection.query(
      'SELECT document_key, title, content, updated_at FROM legal_documents WHERE document_key = ? LIMIT 1',
      [req.params.key]
    );
    res.json(normalizeLegalDocument(rows[0]));
  } catch (error) {
    console.error('Legal document save failed:', error);
    res.status(500).json({ message: 'Could not save legal document.' });
  } finally {
    connection.release();
  }
});

router.get('/menu', async (req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [rows] = await connection.query(
      'SELECT menu_config FROM menu_settings WHERE user_id = ? LIMIT 1',
      [req.user.id]
    );
    res.json({ items: rows.length ? parseMenuItems(rows[0].menu_config) : defaultMenuItems });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/menu', [body('items').isArray()], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const items = normalizeMenuItems(req.body.items);
  if (!items) return res.status(400).json({ message: 'Invalid menu items' });

  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    await connection.query(
      isPostgres
        ? `INSERT INTO menu_settings (user_id, menu_config)
           VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET menu_config = EXCLUDED.menu_config`
        : `INSERT INTO menu_settings (user_id, menu_config)
           VALUES (?, ?)
           ON DUPLICATE KEY UPDATE menu_config = VALUES(menu_config)`,
      [req.user.id, JSON.stringify(items)]
    );
    res.json({ items });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/crons', async (_req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [rows] = await connection.query('SELECT * FROM cron_settings ORDER BY id ASC');
    res.json(rows.map(normalizeCron));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.put('/crons/:jobKey', [
  body('hour').isInt({ min: 0, max: 23 }),
  body('minute').isInt({ min: 0, max: 59 }),
  body('isActive').isBoolean(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [result] = await connection.query(
      `UPDATE cron_settings
       SET hour = ?, minute = ?, is_active = ?
       WHERE job_key = ?`,
      [Number(req.body.hour), Number(req.body.minute), req.body.isActive ? 1 : 0, req.params.jobKey]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Cron setting not found' });

    const { rescheduleJob } = await import('../crons.js');
    await rescheduleJob(
      req.params.jobKey,
      Number(req.body.hour),
      Number(req.body.minute),
      req.body.isActive,
      connection
    );

    const [rows] = await connection.query('SELECT * FROM cron_settings WHERE job_key = ? LIMIT 1', [req.params.jobKey]);
    res.json(normalizeCron(rows[0]));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/email-templates', async (_req, res) => {
  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [rows] = await connection.query('SELECT * FROM email_templates ORDER BY id ASC');
    res.json(rows.map(normalizeEmailTemplate));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.get('/smtp', async (_req, res) => {
  const connection = await pool.getConnection();
  try {
    res.json(await getSmtpSettingsForAdmin(connection));
  } catch (error) {
    console.error('SMTP settings load failed:', error);
    res.status(500).json({ message: 'Could not load SMTP settings.' });
  } finally {
    connection.release();
  }
});

router.put('/smtp', [
  body('host').trim().notEmpty().isLength({ max: 255 }),
  body('port').isInt({ min: 1, max: 65535 }),
  body('secure').isBoolean(),
  body('username').trim().isLength({ max: 255 }),
  body('password').optional().isString().isLength({ max: 2000 }),
  body('deliveryProvider').optional().isIn(['smtp', 'brevo_api']),
  body('brevoApiKey').optional().isString().isLength({ max: 2000 }),
  body('fromEmail').trim().isEmail().isLength({ max: 255 }),
  body('fromName').trim().isLength({ max: 255 }),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });
  const connection = await pool.getConnection();
  try {
    await ensureSmtpSettingsSchema(connection);
    res.json(await saveSmtpSettings(connection, req.body, req.user.id));
  } catch (error) {
    console.error('SMTP settings save failed:', error);
    res.status(500).json({ message: 'Could not save SMTP settings.' });
  } finally {
    connection.release();
  }
});

router.put('/email-templates/:key', [
  body('subject').trim().notEmpty().isLength({ max: 255 }),
  body('body').isString().notEmpty(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [result] = await connection.query(
      'UPDATE email_templates SET subject = ?, body = ? WHERE template_key = ?',
      [req.body.subject.trim(), req.body.body, req.params.key]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Email template not found' });

    const [rows] = await connection.query('SELECT * FROM email_templates WHERE template_key = ? LIMIT 1', [req.params.key]);
    res.json(normalizeEmailTemplate(rows[0]));
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Server error' });
  } finally {
    connection.release();
  }
});

router.post('/email-templates/test', [
  body('templateKey').trim().notEmpty(),
  body('testEmail').isEmail(),
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

  const connection = await pool.getConnection();
  try {
    await ensureSettingsSchema(connection);
    const [rows] = await connection.query('SELECT * FROM email_templates WHERE template_key = ? LIMIT 1', [req.body.templateKey]);
    if (!rows.length) return res.status(404).json({ message: 'Email template not found' });

    const template = normalizeEmailTemplate(rows[0]);
    const subject = renderTestTemplate(template.subject);
    const html = `<div style="font-family:Arial,sans-serif;white-space:pre-line">${renderTestTemplate(template.body)}</div>`;
    const result = await sendMail({ to: req.body.testEmail, subject, html });
    res.json({ message: result?.skipped ? 'Email is not configured' : 'Test email sent', skipped: Boolean(result?.skipped) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: 'Unable to send test email' });
  } finally {
    connection.release();
  }
});

export default router;
