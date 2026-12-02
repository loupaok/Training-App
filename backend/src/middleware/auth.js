import jwt from 'jsonwebtoken';
import { pool } from '../index.js';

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

export const isAuthenticated = async (req, res, next) => {
  const token = getRequestToken(req);

  if (!token) {
    if (wantsHtml(req)) return res.redirect('/login');
    return res.status(401).json({ message: 'Access token required', redirectTo: '/login' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const connection = await pool.getConnection();

    const [rows] = await connection.query(
      `SELECT id, email, role, is_active, permissions,
              COALESCE(status, CASE WHEN role IN ('admin', 'coach') THEN 'active' ELSE 'pending_payment' END) AS status
       FROM users
       WHERE id = ?`,
      [payload.id]
    );

    if (rows.length > 0 && rows[0].is_active) {
      await connection.query('UPDATE users SET last_seen_at = CURRENT_TIMESTAMP WHERE id = ?', [payload.id]);
    }
    connection.release();

    if (rows.length === 0 || !rows[0].is_active) {
      return res.status(403).json({ message: 'Invalid or expired token', redirectTo: '/login' });
    }

    req.user = {
      id: rows[0].id,
      email: rows[0].email,
      role: rows[0].role,
      status: rows[0].status,
      permissions: parsePermissions(rows[0].permissions),
    };
    next();
  } catch {
    if (wantsHtml(req)) return res.redirect('/login');
    return res.status(403).json({ message: 'Invalid or expired token', redirectTo: '/login' });
  }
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
