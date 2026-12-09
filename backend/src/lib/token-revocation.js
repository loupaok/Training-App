let schemaReady = false;
let schemaEnsuring = null;

// Epoch seconds everywhere (same unit as JWT iat/exp), which also keeps the
// DDL identical on MySQL and PostgreSQL.
export async function ensureTokenRevocationSchema(connection) {
  if (schemaReady) return;
  if (!schemaEnsuring) {
    schemaEnsuring = (async () => {
      await connection.query(`
        CREATE TABLE IF NOT EXISTS revoked_access_tokens (
          jti VARCHAR(64) PRIMARY KEY,
          expires_at BIGINT NOT NULL
        )
      `);
      await connection.query(`
        CREATE TABLE IF NOT EXISTS user_token_cutoffs (
          user_id INTEGER PRIMARY KEY,
          not_before BIGINT NOT NULL
        )
      `);
      schemaReady = true;
    })();
  }
  try {
    await schemaEnsuring;
  } finally {
    if (!schemaReady) schemaEnsuring = null;
  }
}

export async function revokeAccessToken(connection, jti, expiresAt) {
  if (!jti || !expiresAt) return;
  const now = Math.floor(Date.now() / 1000);
  await ensureTokenRevocationSchema(connection);
  await connection.query('DELETE FROM revoked_access_tokens WHERE expires_at < ? OR jti = ?', [now, jti]);
  await connection.query('INSERT INTO revoked_access_tokens (jti, expires_at) VALUES (?, ?)', [jti, expiresAt]);
}

// Invalidates every access token issued to the user before this second.
// A token issued in the same second (the caller's fresh one) stays valid.
export async function revokeAllUserTokens(connection, userId) {
  await ensureTokenRevocationSchema(connection);
  await connection.query('DELETE FROM user_token_cutoffs WHERE user_id = ?', [userId]);
  await connection.query('INSERT INTO user_token_cutoffs (user_id, not_before) VALUES (?, ?)', [userId, Math.floor(Date.now() / 1000)]);
}
