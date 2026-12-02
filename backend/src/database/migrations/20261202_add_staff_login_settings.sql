CREATE TABLE IF NOT EXISTS staff_login_settings (
  id INTEGER PRIMARY KEY,
  slug VARCHAR(80) NOT NULL UNIQUE,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_by INTEGER NULL
);

INSERT INTO staff_login_settings (id, slug)
VALUES (1, 'team-access')
ON CONFLICT (id) DO NOTHING;
