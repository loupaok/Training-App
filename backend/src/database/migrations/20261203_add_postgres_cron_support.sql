-- PostgreSQL support for configurable application cron jobs.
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
);

INSERT INTO cron_settings (job_key, job_name, description, hour, minute)
VALUES
  ('update_reminder', 'Υπενθυμίσεις Update', 'Στέλνει υπενθύμιση στους πελάτες που δεν έχουν στείλει update.', 9, 0),
  ('subscription_expiry', 'Υπενθυμίσεις λήξης συνδρομής', 'Ειδοποιεί για συνδρομές που λήγουν σε επτά ημέρες.', 8, 0),
  ('subscription_status', 'Ενημέρωση κατάστασης συνδρομών', 'Ενημερώνει αυτόματα την κατάσταση των συνδρομών.', 0, 0),
  ('monthly_review', 'Μηνιαίες ανασκοπήσεις', 'Ανοίγει και υπενθυμίζει μηνιαίες ανασκοπήσεις.', 8, 10)
ON CONFLICT (job_key) DO UPDATE
SET job_name = EXCLUDED.job_name, description = EXCLUDED.description;

CREATE TABLE IF NOT EXISTS birthday_notification_deliveries (
  id BIGSERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  birthday_year SMALLINT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (client_id, recipient_user_id, birthday_year)
);
