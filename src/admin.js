import express from 'express';
import { db, logActivity, providerConfig, providerStatusSummary, storeProviderKey } from './config.js';
import { publicUser, createUser } from './auth.js';
import { refreshUser } from './credits.js';
import { storageReport } from './storage.js';
import { queueDepth, listJobs, publicJob } from './jobs.js';
import { HttpError, id, now } from './util.js';

/** Providers surfaced in the integration centre. */
export const PROVIDER_KEYS = [
  'llm', 'image', 'video', 'search', 'paystack', 'deploy',
];

export function integrationsRouter() {
  const router = express.Router();

  router.get('/', (_req, res) => {
    res.json({ integrations: providerStatusSummary() });
  });

  router.post('/', (req, res, next) => {
    try {
      const { provider, apiKey, baseUrl, model, publicKey, planCodes } = req.body || {};
      if (!PROVIDER_KEYS.includes(provider)) throw new HttpError(400, 'unknown_provider', 'Unknown integration provider.');
      if (apiKey !== undefined && apiKey !== null && String(apiKey).trim()) {
        storeProviderKey(provider, { apiKey: String(apiKey).trim(), baseUrl, model, publicKey });
      } else if (baseUrl !== undefined || model !== undefined || publicKey !== undefined || planCodes) {
        storeProviderKey(provider, { apiKey: null, baseUrl, model, publicKey });
      } else {
        throw new HttpError(400, 'missing_credentials', 'Provide an API key to connect this integration.');
      }
      if (planCodes && typeof planCodes === 'object') {
        for (const [planId, code] of Object.entries(planCodes)) {
          if (code) db.setSetting(`billing.paystackPlanCode.${planId}`, String(code).trim());
        }
      }
      logActivity(req.user.id, 'integration', `Updated credentials for ${provider}`);
      res.json({ ok: true, integrations: providerStatusSummary() });
    } catch (err) { next(err); }
  });

  router.delete('/:provider', (req, res, next) => {
    try {
      if (!PROVIDER_KEYS.includes(req.params.provider)) throw new HttpError(400, 'unknown_provider', 'Unknown integration provider.');
      db.removeAll('apiKeys', (k) => k.provider === req.params.provider);
      logActivity(req.user.id, 'integration', `Removed stored credentials for ${req.params.provider}`);
      res.json({ ok: true, integrations: providerStatusSummary() });
    } catch (err) { next(err); }
  });

  router.post('/:provider/test', async (req, res, next) => {
    try {
      const provider = req.params.provider;
      const cfg = providerConfig(provider);
      if (!cfg.configured) {
        return res.json({ ok: false, status: cfg.status, message: 'Not configured: add credentials first.' });
      }
      const result = await testProvider(provider, cfg);
      res.json(result);
    } catch (err) { next(err); }
  });

  return router;
}

async function testProvider(provider, cfg) {
  try {
    if (provider === 'paystack') {
      const r = await fetch('https://api.paystack.co/transaction/totals', { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
      return r.ok ? { ok: true, status: 'connected', message: 'Paystack credentials accepted.' } : { ok: false, status: r.status === 401 ? 'authentication_failed' : 'service_unavailable', message: `Paystack responded ${r.status}.` };
    }
    if (provider === 'search') {
      const tavily = cfg.apiKey.startsWith('tvly-');
      const url = tavily ? 'https://api.tavily.com/search' : 'https://google.serper.dev/search';
      const r = tavily
        ? await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: cfg.apiKey, query: 'test', max_results: 1 }) })
        : await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-API-KEY': cfg.apiKey }, body: JSON.stringify({ q: 'test' }) });
      return r.ok ? { ok: true, status: 'connected', message: `Search provider (${tavily ? 'Tavily' : 'Serper'}) accepted the key.` } : { ok: false, status: r.status === 401 || r.status === 403 ? 'authentication_failed' : 'service_unavailable', message: `Search provider responded ${r.status}.` };
    }
    if (provider === 'llm' || provider === 'image' || provider === 'video') {
      const url = `${(cfg.baseUrl || '').replace(/\/$/, '')}/models`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
      if (r.status === 404) return { ok: true, status: 'connected', message: 'Endpoint reachable (model list not exposed by this provider).' };
      return r.ok ? { ok: true, status: 'connected', message: 'Provider credentials accepted.' } : { ok: false, status: r.status === 401 || r.status === 403 ? 'authentication_failed' : 'service_unavailable', message: `Provider responded ${r.status}.` };
    }
    return { ok: false, status: 'configuration_required', message: 'No connectivity test is available for this integration yet.' };
  } catch (err) {
    return { ok: false, status: 'service_unavailable', message: `Connection test failed: ${err.message}` };
  }
}

export function adminRouter() {
  const router = express.Router();

  router.get('/overview', (_req, res) => {
    const users = db.list('users');
    const payments = db.list('payments');
    const jobs = db.list('jobs');
    const assets = db.list('assets');
    const revenues = payments.filter((p) => ['success', 'webhook_processed'].includes(p.status)).reduce((s, p) => s + (p.amount || 0), 0);
    res.json({
      users: users.length,
      admins: users.filter((u) => u.role === 'admin').length,
      activePro: users.filter((u) => u.plan !== 'free').length,
      pendingUsers: 0,
      jobs: {
        total: jobs.length,
        running: jobs.filter((j) => j.status === 'running').length,
        failed: jobs.filter((j) => j.status === 'failed').length,
        completed: jobs.filter((j) => j.status === 'completed').length,
        queue: queueDepth(),
      },
      payments: { count: payments.length, revenueKobo: revenues },
      storage: { files: assets.length, bytes: assets.reduce((s, a) => s + (a.sizeBytes || 0), 0) },
      providers: providerStatusSummary(),
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });
  });

  router.get('/users', (_req, res) => {
    const users = db.list('users').sort((a, b) => b.createdAt - a.createdAt).map((u) => ({
      ...publicUser(u),
      usage: db.find('jobs', (j) => j.userId === u.id).length,
      storageBytes: db.find('assets', (a) => a.userId === u.id).reduce((s, a) => s + (a.sizeBytes || 0), 0),
    }));
    res.json({ users });
  });

  router.post('/users', (req, res, next) => {
    try {
      const user = createUser({ email: req.body?.email, password: req.body?.password, name: req.body?.name, role: req.body?.role === 'admin' ? 'admin' : 'user' });
      res.status(201).json({ user: publicUser(user) });
    } catch (err) { next(err); }
  });

  router.patch('/users/:id', (req, res, next) => {
    try {
      const user = db.get('users', req.params.id);
      if (!user) throw new HttpError(404, 'not_found', 'User not found.');
      const patch = {};
      const { role, plan, disabled, chatCredits, creativeCredits, planDays } = req.body || {};
      if (role && ['user', 'admin'].includes(role) && user.id !== req.user.id) patch.role = role;
      if (typeof disabled === 'boolean' && user.id !== req.user.id) patch.disabled = disabled;
      if (typeof chatCredits === 'number') patch.chatCredits = Math.max(0, Math.round(chatCredits));
      if (typeof creativeCredits === 'number') patch.creativeCredits = Math.max(0, Math.round(creativeCredits));
      if (plan && ['free', 'pro'].includes(plan)) {
        refreshUser(user);
        patch.plan = plan;
        patch.planStatus = plan === 'free' ? 'active' : 'active';
        patch.planExpiresAt = plan === 'free' ? null : now() + Math.max(1, Number(planDays) || Number(db.setting('billing.proPeriodDays', 30))) * 24 * 60 * 60 * 1000;
        const target = plan === 'free' ? { storageQuotaBytes: 250 * 1024 * 1024 } : { storageQuotaBytes: 5 * 1024 * 1024 * 1024 };
        patch.storageQuotaBytes = target.storageQuotaBytes;
      }
      const updated = db.update('users', user.id, patch);
      if (typeof chatCredits === 'number' || typeof creativeCredits === 'number') {
        db.insert('ledger', {
          id: id('led_'), userId: user.id, bucket: 'chat', delta: 0,
          reason: 'Administrator credit adjustment', balanceAfter: { chat: updated.chatCredits, creative: updated.creativeCredits }, createdAt: now(),
        });
      }
      logActivity(req.user.id, 'admin', `Updated user ${updated.email}`);
      res.json({ user: publicUser(updated) });
    } catch (err) { next(err); }
  });

  router.get('/payments', (_req, res) => {
    const payments = db.list('payments').sort((a, b) => b.createdAt - a.createdAt).slice(0, 200).map((p) => ({
      ...p, userEmail: db.get('users', p.userId)?.email || '(deleted)',
    }));
    res.json({ payments });
  });

  router.get('/jobs', (_req, res) => {
    const jobs = db.list('jobs').sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map((j) => ({
      ...publicJob(j), userEmail: db.get('users', j.userId)?.email || '(deleted)',
    }));
    res.json({ jobs });
  });

  router.get('/settings', (_req, res) => {
    res.json({
      settings: {
        'llm.chunkChars': Number(db.setting('llm.chunkChars', 48000)),
        'llm.stageWordThreshold': Number(db.setting('llm.stageWordThreshold', 6000)),
        'jobs.maxConcurrent': Number(db.setting('jobs.maxConcurrent', 1)),
        'billing.proPeriodDays': Number(db.setting('billing.proPeriodDays', 30)),
        'billing.currency': db.setting('billing.currency', 'NGN'),
        'billing.publicBaseUrl': db.setting('billing.publicBaseUrl', ''),
        proPriceNgn: db.setting('pricing.proNgn', null),
      },
    });
  });

  router.put('/settings', (req, res, next) => {
    try {
      const allowed = ['llm.chunkChars', 'llm.stageWordThreshold', 'jobs.maxConcurrent', 'billing.proPeriodDays', 'billing.currency', 'billing.publicBaseUrl', 'pricing.proNgn'];
      const patch = req.body?.settings || {};
      for (const [key, value] of Object.entries(patch)) {
        if (!allowed.includes(key)) continue;
        if (value === '' || value === null) { db.setSetting(key, null); continue; }
        const num = Number(value);
        if (['llm.chunkChars', 'llm.stageWordThreshold', 'jobs.maxConcurrent', 'billing.proPeriodDays', 'pricing.proNgn'].includes(key) && (!Number.isFinite(num) || num < 1)) {
          throw new HttpError(400, 'bad_setting', `${key} must be a positive number.`);
        }
        db.setSetting(key, ['llm.chunkChars', 'llm.stageWordThreshold', 'jobs.maxConcurrent', 'billing.proPeriodDays', 'pricing.proNgn'].includes(key) ? num : String(value));
      }
      logActivity(req.user.id, 'admin', 'Updated platform settings');
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  router.get('/storage', (_req, res) => {
    const totals = { users: 0, usedBytes: 0, quotaBytes: 0, files: 0 };
    const perUser = [];
    for (const user of db.list('users')) {
      const report = storageReport(user);
      totals.usedBytes += report.usedBytes;
      totals.quotaBytes += report.quotaBytes;
      totals.files += report.fileCount;
      perUser.push({ userId: user.id, email: user.email, usedBytes: report.usedBytes, quotaBytes: report.quotaBytes, formatted: report.formatted.used, files: report.fileCount });
    }
    perUser.sort((a, b) => b.usedBytes - a.usedBytes);
    res.json({ totals, perUser: perUser.slice(0, 100) });
  });

  router.get('/analytics', (_req, res) => {
    const jobs = db.list('jobs');
    const byKind = {};
    for (const job of jobs) {
      byKind[job.kind] = byKind[job.kind] || { total: 0, completed: 0, failed: 0, words: 0 };
      byKind[job.kind].total++;
      if (job.status === 'completed') byKind[job.kind].completed++;
      if (job.status === 'failed') byKind[job.kind].failed++;
      byKind[job.kind].words += job.words || 0;
    }
    const users = db.list('users');
    const since = now() - 14 * 24 * 60 * 60 * 1000;
    const signupsByDay = {};
    for (const u of users) {
      if (u.createdAt >= since) {
        const key = new Date(u.createdAt).toISOString().slice(0, 10);
        signupsByDay[key] = (signupsByDay[key] || 0) + 1;
      }
    }
    res.json({ byKind, signupsByDay, totals: { users: users.length, jobs: jobs.length } });
  });

  router.post('/notifications', (req, res, next) => {
    try {
      const { title, body, userId } = req.body || {};
      if (!title) throw new HttpError(400, 'missing_title', 'A notification title is required.');
      const targets = userId ? [userId] : db.list('users').map((u) => u.id);
      for (const uid of targets) {
        db.insert('notifications', { id: id('ntf_'), userId: uid, title: String(title).slice(0, 120), body: String(body || '').slice(0, 1000), read: false, createdAt: now() });
      }
      res.status(201).json({ ok: true, sent: targets.length });
    } catch (err) { next(err); }
  });

  router.get('/security', (_req, res) => {
    res.json({
      sessions: db.list('sessions').length,
      admins: db.list('users').filter((u) => u.role === 'admin').length,
      storedProviderKeys: db.list('apiKeys').map((k) => ({ provider: k.provider, updatedAt: k.updatedAt })),
      encryptionConfigured: Boolean(process.env.APP_ENCRYPTION_KEY || db.setting('encryptionKey')),
      cookieFlags: { httpOnly: true, sameSite: 'lax', secureBehindProxy: true },
      disabledAccounts: db.list('users').filter((u) => u.disabled).length,
    });
  });

  return router;
}

export function notificationsRouter() {
  const router = express.Router();
  router.get('/', (req, res) => {
    const items = db.find('notifications', (n) => n.userId === req.user.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
    res.json({ notifications: items, unread: items.filter((n) => !n.read).length });
  });
  router.post('/read', (req, res) => {
    for (const n of db.find('notifications', (x) => x.userId === req.user.id && !x.read)) {
      db.update('notifications', n.id, { read: true });
    }
    res.json({ ok: true });
  });
  return router;
}
