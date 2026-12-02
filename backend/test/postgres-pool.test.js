import test from 'node:test';
import assert from 'node:assert/strict';
import { assertPostgresCompatible, postgresPlaceholders, postgresQuery } from '../src/database/pool.js';

test('postgres adapter converts positional placeholders outside quoted text', () => {
  assert.equal(
    postgresPlaceholders("SELECT '?' AS literal, name FROM users WHERE id = ? AND note = ?"),
    "SELECT '?' AS literal, name FROM users WHERE id = $1 AND note = $2",
  );
});

test('postgres adapter converts mysql identifier quotes to PostgreSQL identifier quotes', () => {
  assert.equal(postgresPlaceholders('SELECT `full_name` FROM `users` WHERE `id` = ?'), 'SELECT "full_name" FROM "users" WHERE "id" = $1');
});

test('postgres adapter preserves camelCase result aliases', () => {
  assert.equal(
    postgresQuery('SELECT image_url AS imageUrl, folder_id AS folderId FROM media_assets').text,
    'SELECT image_url AS "imageUrl", folder_id AS "folderId" FROM media_assets',
  );
});

test('postgres adapter maps an array IN placeholder to PostgreSQL ANY', () => {
  assert.equal(
    postgresQuery('SELECT * FROM users WHERE id IN (?) AND role = ?', [[4, 9], 'client']).text,
    'SELECT * FROM users WHERE id = ANY($1) AND role = $2',
  );
});

test('postgres adapter expands mysql bulk VALUES placeholders', () => {
  const query = postgresQuery('INSERT INTO uploads (update_id, name) VALUES ?', [[[7, 'front.jpg'], [7, 'side.jpg']]]);
  assert.equal(query.text, 'INSERT INTO uploads (update_id, name) VALUES ($1, $2), ($3, $4)');
  assert.deepEqual(query.values, [7, 'front.jpg', 7, 'side.jpg']);
});

test('postgres adapter explains unsupported mysql-only syntax', () => {
  assert.throws(
    () => assertPostgresCompatible('INSERT INTO users (email) VALUES (?) ON DUPLICATE KEY UPDATE email = VALUES(email)'),
    /ON DUPLICATE KEY has not been ported yet/,
  );
});
