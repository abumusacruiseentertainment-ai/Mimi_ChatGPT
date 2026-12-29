import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, logActivity, planFor, plans, providerStatusSummary, creditCosts } from './src/config.js';
import { attachUser, requireUser, requireAdmin, authRouter, createUser } from './src/auth.js';
import { creditSummary, expirePlanIfNeeded, refreshUser } from './src/credits.js';
import { recoverInterrupted, listJobs, publicJob, resumeJob, cancelJob, queueDepth } from './src/jobs.js';
import { publicAsset, uploadsRouter, assetsRouter, uploadLimits } from './src/uploads.js';
import { storageReport } from './src/storage.js';
import { chatRouter } from './src/chat.js';
import { imageRouter, imageStatus } from './src/image.js';
import { videoRouter, videoStatus } from './src/video.js';
import { documentRouter } from './src/document.js';
import { researchRouter } from './src/research.js';
import { builderRouter, publishedAppsRouter } from './src/builder.js';
import { billingRouter } from './src/billing.js';
import { adminRouter, integrationsRouter, notificationsRouter } from './src/admin.js';
import { HttpError, formatBytes, id, now } from './src/util.js';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.resolve('public');

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Baseline security headers. The SPA uses only same-origin scripts and blob/data URLs for generated media.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self'; font-src 'self' data:; frame-src 'self' blob: data:; object-src 'none'; base-uri 'self'; form-action 'self'",
  );
  next();
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Paystack webhook needs the raw body for signature validation; mount before JSON parsing.
app.use('/api/billing', billingRouter());

app.use(express.json({ limit: '24mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

app.use(attachUser);

/* ------------------------------- public meta ------------------------------- */

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    name: 'MINI CHATGPT',
    time: now(),
    store: { collections: Object.keys(db.data || {}).length || 0, writable: db.writable },
    queue: queueDepth(),
  });
});

app.get('/api/meta', (req, res) => {
  res.json({
    app: { name: 'MINI CHATGPT', tagline: 'One intelligent workspace for chat, images, video, documents, research and apps.' },
    plans: plans(),
    creditCosts: creditCosts(),
    providers: providerStatusSummary(),
    services: { image: imageStatus(), video: videoStatus() },
    uploads: uploadLimits(),
    limits: { maxWordsPerSubmission: 50000, stagedThresholdWords: Number(db.setting('llm.stageWordThreshold', 6000)) },
    authenticated: Boolean(req.user),
  });
});

app.use('/api/auth', authRouter());

/* ------------------------------ authenticated ------------------------------ */

const api = express.Router();
api.use(requireUser);

api.get('/me', (req, res) => {
  expirePlanIfNeeded(req.user);
  res.json({
    user: {
      id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role,
      plan: req.user.plan, planStatus: req.user.planStatus, planExpiresAt: req.user.planExpiresAt,
    },
    credits: creditSummary(req.user),
    plan: planFor(req.user.plan),
  });
});

api.get('/dashboard', (req, res) => {
  expirePlanIfNeeded(req.user);
  const user = req.user;
  const conversations = db.find('conversations', (c) => c.userId === user.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6);
  const projects = db.find('builderProjects', (p) => p.userId === user.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6);
  const assets = db.find('assets', (a) => a.userId === user.id).sort((a, b) => b.createdAt - a.createdAt);
  const jobs = listJobs(user.id, 8);
  const notifications = db.find('notifications', (n) => n.userId === user.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 8);
  const activity = db.find('activity', (a) => a.userId === user.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 12);
  res.json({
    credits: creditSummary(user),
    plan: planFor(user.plan),
    storage: storageReport(user),
    recent: {
      conversations,
      projects: projects.map((p) => ({ id: p.id, name: p.name, framework: p.framework, published: p.published, updatedAt: p.updatedAt })),
      images: assets.filter((a) => a.kind === 'image').slice(0, 8).map(publicAsset),
      videos: assets.filter((a) => a.kind === 'video').slice(0, 8).map(publicAsset),
    },
    jobs,
    notifications,
    activity,
    providerStatus: providerStatusSummary(),
  });
});

api.get('/credits', (req, res) => {
  expirePlanIfNeeded(req.user);
  res.json({
    credits: creditSummary(req.user),
    costs: creditCosts(),
    ledger: db.find('ledger', (l) => l.userId === req.user.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100),
  });
});

api.get('/storage', (req, res) => {
  res.json(storageReport(req.user));
});

api.get('/activity', (req, res) => {
  res.json({ activity: db.find('activity', (a) => a.userId === req.user.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100) });
});

api.get('/jobs', (req, res) => {
  res.json({ jobs: listJobs(req.user.id, 60), queue: queueDepth() });
});

api.get('/jobs/:id', (req, res, next) => {
  try {
    const job = db.get('jobs', req.params.id);
    if (!job || job.userId !== req.user.id) throw new HttpError(404, 'not_found', 'Job not found.');
    res.json({ job: publicJob(job) });
  } catch (err) { next(err); }
});

api.post('/jobs/:id/resume', (req, res, next) => {
  try {
    res.json({ job: publicJob(resumeJob(req.user.id, req.params.id)) });
  } catch (err) { next(err); }
});

api.delete('/jobs/:id', (req, res, next) => {
  try {
    res.json({ job: publicJob(cancelJob(req.user.id, req.params.id)) });
  } catch (err) { next(err); }
});

api.get('/jobs/:id/result', (req, res, next) => {
  try {
    const job = db.get('jobs', req.params.id);
    if (!job || job.userId !== req.user.id) throw new HttpError(404, 'not_found', 'Job not found.');
    res.json({ job: publicJob(job), result: job.result || null });
  } catch (err) { next(err); }
});

api.use('/chat', chatRouter());
api.use('/image', imageRouter());
api.use('/video', videoRouter());
api.use('/documents', documentRouter());
api.use('/research', researchRouter());
api.use('/builder', builderRouter());
api.use('/uploads', uploadsRouter());
api.use('/assets', assetsRouter());
api.use('/notifications', notificationsRouter());

api.use('/integrations', requireAdmin, integrationsRouter());
api.use('/admin', requireAdmin, adminRouter());
// Non-admin users can read the integration status list (never secrets) from /api/meta and /api/integrations/status.
api.get('/integrations-status', (req, res) => res.json({ integrations: providerStatusSummary() }));

app.use('/api', api);

/* ---------------------------- published builder apps ---------------------------- */

app.use('/api/published', publishedAppsRouter());
app.use('/app', publishedAppsRouter());

/* --------------------------------- SPA shell --------------------------------- */

app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.[a-f0-9]{8,}\./.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  },
}));

app.get('/', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// SPA history fallback for non-API GET routes.
app.get('/{*splat}', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

/* --------------------------------- errors --------------------------------- */

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: { code: 'not_found', message: 'Endpoint not found.' } });
  }
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err instanceof HttpError || err.status ? err.status : (err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 500);
  const code = err.code || (err instanceof HttpError ? err.code : 'internal_error');
  if (status >= 500 && status !== 503) {
    console.error('[error]', req.method, req.path, err);
  }
  if (req.path.startsWith('/api/') || req.xhr || req.headers.accept?.includes('application/json')) {
    return res.status(status).json({ error: { code: String(code), message: err.message || 'Something went wrong.', ...(err.details ? { details: err.details } : {}) } });
  }
  res.status(status).type('text/plain').send(`${code}: ${err.message || 'Something went wrong.'}`);
});

/* --------------------------------- boot --------------------------------- */

function seed() {
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!adminEmail) return;
  const existing = db.findOne('users', (u) => u.email === adminEmail);
  if (existing && existing.role !== 'admin') {
    db.update('users', existing.id, { role: 'admin', disabled: false });
    console.log(`[boot] promoted ${adminEmail} to administrator`);
  }
}

try {
  fs.mkdirSync(path.resolve('data'), { recursive: true });
} catch { /* data dir resolved by config */ }

seed();
recoverInterrupted();

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`MINI CHATGPT listening on http://0.0.0.0:${PORT}`);
});

function shutdown() {
  console.log('[shutdown] flushing store');
  try { db.flush(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

export { app, server };
