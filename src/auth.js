import express from 'express';
import { db, logActivity, planFor } from './config.js';
import { HttpError, hashPassword, id, now, parseCookies, token, verifyPassword } from './util.js';

const COOKIE_NAME = 'mc_session';
const SESSION_DAYS = 30;

const loginAttempts = new Map();

function cookieOptions(req) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  };
}

export function publicUser(user) {
  if (!user) return null;
  const plan = planFor(user.plan);
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    plan: user.plan,
    planStatus: user.planStatus,
    planExpiresAt: user.planExpiresAt || null,
    disabled: Boolean(user.disabled),
    createdAt: user.createdAt,
    credits: {
      chat: user.chatCredits ?? 0,
      creative: user.creativeCredits ?? 0,
      resetAt: user.creditsResetAt,
      weekly: { chat: plan.chatCreditsWeekly, creative: plan.creativeCreditsWeekly },
    },
  };
}

export function createUser({ email, password, name, role }) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) {
    throw new HttpError(400, 'invalid_email', 'Enter a valid email address.');
  }
  if (!password || String(password).length < 8) {
    throw new HttpError(400, 'weak_password', 'Password must be at least 8 characters.');
  }
  if (db.findOne('users', (u) => u.email === normalized)) {
    throw new HttpError(409, 'email_taken', 'An account with that email already exists.');
  }
  const adminEmail = (process.env.ADMIN_EMAIL || db.setting('adminEmail') || '').trim().toLowerCase();
  const isFirst = db.list('users').length === 0;
  const assignedRole = role || ((isFirst || (adminEmail && adminEmail === normalized)) ? 'admin' : 'user');
  const freePlan = planFor('free');
  const user = {
    id: id('usr_'),
    email: normalized,
    name: String(name || normalized.split('@')[0]).slice(0, 80),
    passwordHash: hashPassword(String(password)),
    role: assignedRole,
    plan: 'free',
    planStatus: 'active',
    planExpiresAt: null,
    chatCredits: freePlan.chatCreditsWeekly,
    creativeCredits: freePlan.creativeCreditsWeekly,
    creditsResetAt: now() + 7 * 24 * 60 * 60 * 1000,
    storageQuotaBytes: freePlan.storageQuotaBytes,
    disabled: false,
    createdAt: now(),
    lastLoginAt: null,
  };
  db.insert('users', user);
  db.insert('ledger', {
    id: id('led_'), userId: user.id, bucket: 'chat', delta: user.chatCredits,
    reason: 'Free weekly allowance', balanceAfter: { chat: user.chatCredits, creative: user.creativeCredits }, createdAt: now(),
  });
  logActivity(user.id, 'account', `Account created (${assignedRole})`);
  return user;
}

export function createSession(user, req, res) {
  const session = { id: token(), userId: user.id, createdAt: now(), expiresAt: now() + SESSION_DAYS * 24 * 60 * 60 * 1000 };
  db.insert('sessions', session);
  db.update('users', user.id, { lastLoginAt: now() });
  res.cookie(COOKIE_NAME, session.id, cookieOptions(req));
  return session;
}

export function destroySession(req, res) {
  const cookies = parseCookies(req);
  const sid = cookies[COOKIE_NAME];
  if (sid) db.remove('sessions', sid);
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

export function attachUser(req, _res, next) {
  const cookies = parseCookies(req);
  const sid = cookies[COOKIE_NAME];
  if (sid) {
    const session = db.get('sessions', sid);
    if (session && session.expiresAt > now()) {
      const user = db.get('users', session.userId);
      if (user && !user.disabled) req.user = user;
    } else if (session) {
      db.remove('sessions', sid);
    }
  }
  next();
}

export function requireUser(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Sign in to continue.'));
  return next();
}

export function requireAdmin(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Sign in to continue.'));
  if (req.user.role !== 'admin') return next(new HttpError(403, 'forbidden', 'Administrator access required.'));
  return next();
}

export function authRouter() {
  const router = express.Router();

  router.get('/config', (req, res) => {
    res.json({
      signupOpen: true,
      adminConfigured: Boolean(process.env.ADMIN_EMAIL || db.setting('adminEmail')),
      hasUsers: db.list('users').length > 0,
    });
  });

  router.post('/register', (req, res) => {
    const { email, password, name } = req.body || {};
    let role = 'user';
    // Only the very first account (or the configured ADMIN_EMAIL) becomes admin.
    if (db.list('users').length === 0) role = 'admin';
    const user = createUser({ email, password, name, role });
    createSession(user, req, res);
    res.status(201).json({ user: publicUser(user) });
  });

  router.post('/login', (req, res, next) => {
    const { email, password } = req.body || {};
    const normalized = String(email || '').trim().toLowerCase();
    const key = `${req.ip}:${normalized}`;
    const attempts = loginAttempts.get(key) || { count: 0, until: 0 };
    if (attempts.count >= 8 && attempts.until > now()) {
      return next(new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Try again shortly.'));
    }
    const user = db.findOne('users', (u) => u.email === normalized);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      loginAttempts.set(key, { count: attempts.count + 1, until: now() + 10 * 60 * 1000 });
      return next(new HttpError(401, 'invalid_credentials', 'Incorrect email or password.'));
    }
    if (user.disabled) return next(new HttpError(403, 'account_disabled', 'This account is disabled.'));
    loginAttempts.delete(key);
    createSession(user, req, res);
    res.json({ user: publicUser(user) });
  });

  router.post('/logout', (req, res) => {
    destroySession(req, res);
    res.json({ ok: true });
  });

  router.get('/me', (req, res) => {
    res.json({ user: publicUser(req.user) });
  });

  return router;
}
