-- Receipts Phase 1. The backend also applies this schema idempotently at startup.
CREATE TABLE IF NOT EXISTS business_settings (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  business_name VARCHAR(255) NULL, trade_name VARCHAR(255) NULL, legal_form VARCHAR(120) NULL,
  vat_number VARCHAR(32) NULL, tax_office VARCHAR(120) NULL, gemi_number VARCHAR(64) NULL,
  activity_description VARCHAR(500) NULL, street VARCHAR(160) NULL, street_number VARCHAR(32) NULL,
  city VARCHAR(120) NULL, postal_code VARCHAR(24) NULL, country VARCHAR(120) NULL DEFAULT 'Ελλάδα',
  contact_email VARCHAR(255) NULL, phone VARCHAR(64) NULL, website VARCHAR(500) NULL, instagram VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS receipt_settings (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY, logo_light_url VARCHAR(500) NULL, logo_dark_url VARCHAR(500) NULL,
  prefix VARCHAR(20) NOT NULL DEFAULT 'SPT-', yearly_reset TINYINT(1) NOT NULL DEFAULT 1,
  next_number INT UNSIGNED NOT NULL DEFAULT 1, sequence_year SMALLINT UNSIGNED NULL,
  show_period TINYINT(1) NOT NULL DEFAULT 1, show_method TINYINT(1) NOT NULL DEFAULT 1,
  show_points TINYINT(1) NOT NULL DEFAULT 1, show_client_vat TINYINT(1) NOT NULL DEFAULT 1,
  show_package_features TINYINT(1) NOT NULL DEFAULT 0, footer_text TEXT NULL, small_note TEXT NULL,
  email_enabled TINYINT(1) NOT NULL DEFAULT 0, email_subject VARCHAR(255) NULL, email_body TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS receipts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, number VARCHAR(64) NOT NULL, payment_id INT NOT NULL,
  client_id INT NOT NULL, status ENUM('issued', 'void') NOT NULL DEFAULT 'issued', version INT UNSIGNED NOT NULL DEFAULT 1,
  snapshot JSON NOT NULL, issued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, voided_at TIMESTAMP NULL,
  void_reason TEXT NULL, replaced_by_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_receipts_number (number), KEY idx_receipts_payment (payment_id),
  KEY idx_receipts_client_issued (client_id, issued_at DESC),
  CONSTRAINT fk_receipts_payment FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE RESTRICT,
  CONSTRAINT fk_receipts_client FOREIGN KEY (client_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_receipts_replaced_by FOREIGN KEY (replaced_by_id) REFERENCES receipts(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS receipt_revisions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, receipt_id BIGINT UNSIGNED NOT NULL,
  version INT UNSIGNED NOT NULL, changed_by INT NULL, changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  change_type ENUM('created', 'edited', 'voided', 'reissued', 'emailed') NOT NULL DEFAULT 'created',
  diff JSON NULL, emailed TINYINT(1) NOT NULL DEFAULT 0,
  KEY idx_receipt_revisions_receipt (receipt_id, version),
  CONSTRAINT fk_receipt_revisions_receipt FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE,
  CONSTRAINT fk_receipt_revisions_user FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
);

INSERT IGNORE INTO business_settings (id, country) VALUES (1, 'Ελλάδα');
INSERT IGNORE INTO receipt_settings
  (id, prefix, yearly_reset, next_number, show_period, show_method, show_points, show_client_vat, show_package_features, footer_text, small_note)
VALUES
  (1, 'SPT-', 1, 1, 1, 1, 1, 1, 0,
   'Ευχαριστούμε για την εμπιστοσύνη! Για οποιαδήποτε απορία, στείλε μας μήνυμα μέσα από την εφαρμογή.',
   'Το παρόν αποτελεί απόδειξη πληρωμής συνδρομής και δεν αποτελεί φορολογικό παραστατικό.');
