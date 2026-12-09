import jwt from 'jsonwebtoken';
import { pool } from '../index.js';
import { getMaintenanceSettingsCached, computeMaintenanceBypass } from '../lib/maintenance-settings.js';
import { ensureTokenRevocationSchema } from '../lib/token-revocation.js';

function readCookie(req, name) {
  const cookieHeader = req.headers.cookie || '';
  return cookieHeader
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function getRequestToken(req) {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
  return readCookie(req, 'accessToken') || bearerToken;
}

function wantsHtml(req) {
  // Uploaded media is fetched by <img>, PDF viewers and native clients.
  // Redirecting an unauthenticated media request to /login turns a clear 401
  // into a misleading 404 and can break client-side media handling.
  if (req.originalUrl?.startsWith('/api/') || req.originalUrl?.startsWith('/uploads/')) return false;
  return req.accepts(['html', 'json']) === 'html';
}

function parsePermissions(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function hasPermission(user, permission) {
  return user?.role === 'admin' || Boolean(user?.permissions?.includes(permission));
}

// Resolves the request's access token to an active user, or null. Throws only
// on infrastructure failure (database down), never on a bad token.
async function resolveRequestUser(req, { touchLastSeen = false } = {}) {
  const token = getRequestToken(req);
  if (!token) return null;

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return null;
  }

  const connection = await pool.getConnection();
  try {
    await ensureTokenRevocationSchema(connection);
    const [rows] = await connection.query(
      `SELECT id, email, role, is_active, permissions,
              COALESCE(status, CASE WHEN role IN ('admin', 'coach') THEN 'active' ELSE 'pending_payment' END) AS status,
              (SELECT COUNT(*) FROM revoked_access_tokens WHERE jti = ?) AS token_revoked,
              (SELECT not_before FROM user_token_cutoffs WHERE user_id = users.id) AS token_not_before
       FROM users
       WHERE id = ?`,
      [payload.jti || '', payload.id]
    );

    const row = rows[0];
    if (!row || !row.is_active) return null;
    if (Number(row.token_revoked) > 0) return null;
    if (row.token_not_before && Number(payload.iat || 0) < Number(row.token_not_before)) return null;

    if (touchLastSeen) {
      await connection.query('UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?', [payload.id]);
    }

    return {
      id: row.id,
      email: row.email,
      role: row.role,
      status: row.status,
      permissions: parsePermissions(row.permissions),
      tokenId: payload.jti || null,
      tokenExpiresAt: payload.exp || null,
    };
  } finally {
    connection.release();
  }
}

// For public endpoints that answer differently for a signed-in user.
export async function getOptionalUser(req) {
  try {
    return await resolveRequestUser(req);
  } catch {
    return null;
  }
}

export const isAuthenticated = async (req, res, next) => {
  if (!getRequestToken(req)) {
    if (wantsHtml(req)) return res.redirect('/login');
    return res.status(401).json({ message: 'Access token required', redirectTo: '/login' });
  }

  let user;
  try {
    user = await resolveRequestUser(req, { touchLastSeen: true });
  } catch (error) {
    console.error('Authentication lookup failed:', error);
    return res.status(500).json({ message: 'Server error' });
  }

  if (!user) {
    if (wantsHtml(req)) return res.redirect('/login');
    return res.status(403).json({ message: 'Invalid or expired token', redirectTo: '/login' });
  }

  // The frontend's coming-soon page is only a courtesy; this is the actual
  // gate. Fails open so a settings lookup error never locks everyone out.
  const maintenance = await getMaintenanceSettingsCached(pool).catch(() => null);
  if (maintenance?.enabled && !computeMaintenanceBypass(user, maintenance.mode)) {
    return res.status(503).json({ code: 'MAINTENANCE', message: maintenance.message });
  }

  req.user = user;
  next();
};

export const isCoach = (req, res, next) => {
  const coachRoles = ['coach', 'admin'];
  if (!req.user || !coachRoles.includes(req.user.role)) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  next();
};

export const isClient = (req, res, next) => {
  if (!req.user || req.user.role !== 'client') {
    return res.status(403).json({ message: 'Forbidden' });
  }

  if (req.user.status === 'pending_payment') {
    if (wantsHtml(req)) return res.redirect('/client/pending');
    return res.status(403).json({ message: 'Payment pending', redirectTo: '/client/pending' });
  }

  if (req.user.status === 'expired') {
    if (wantsHtml(req)) return res.redirect('/client/expired');
    return res.status(403).json({ message: 'Subscription expired', redirectTo: '/client/expired' });
  }

  next();
};

export const authenticateToken = isAuthenticated;

export const authorizeRole = (roles) => {
  return (req, res, next) => {
    // Admin is allowed anywhere a coach is allowed, but a route that asks
    // only for `admin` must never grant coaches access.
    const normalizedRoles = [...new Set(roles.includes('coach') ? [...roles, 'admin'] : roles)];
    if (!req.user || !normalizedRoles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Insufficient permissions' });
    }
    next();
  };
};

export const authorizeRoleOrPermission = (roles, permission) => {
  return (req, res, next) => {
    const normalizedRoles = [...new Set(roles.includes('coach') ? [...roles, 'admin'] : roles)];
    if (!req.user || (!normalizedRoles.includes(req.user.role) && !hasPermission(req.user, permission))) {
      return res.status(403).json({ message: 'Insufficient permissions' });
    }
    next();
  };
};
