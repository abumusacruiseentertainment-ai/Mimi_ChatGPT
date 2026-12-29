import express from 'express';
import crypto from 'node:crypto';
import { db, logActivity, plans, planFor, providerConfig } from './config.js';
import { expirePlanIfNeeded, recordLedger } from './credits.js';
import { HttpError, id, now } from './util.js';

const PAYSTACK_BASE = 'https://api.paystack.co';

function paystackSecret() {
  const cfg = providerConfig('paystack');
  if (!cfg.configured) {
    throw new HttpError(503, 'configuration_required', 'Paystack is not configured. Add PAYSTACK_SECRET_KEY in Settings → Environment variables or Admin → API keys.');
  }
  return cfg.apiKey;
}

/** Pro period length in days; overridable from Admin → settings. */
function proPeriodDays() {
  return Math.max(1, Number(db.setting('billing.proPeriodDays', 30)));
}

export function applySubscription({ userId, plan = 'pro', reference, amount, currency, customerCode, reason = 'Paystack payment verified', expiresAt }) {
  const user = db.get('users', userId);
  if (!user) return null;
  const target = planFor(plan);
  const periodStart = now();
  const periodEnd = expiresAt || periodStart + proPeriodDays() * 24 * 60 * 60 * 1000;
  const updated = db.update('users', user.id, {
    plan: target.id,
    planStatus: 'active',
    planExpiresAt: periodEnd,
    storageQuotaBytes: target.storageQuotaBytes,
    // Plan change grants the plan's weekly allowance from the moment of activation.
    chatCredits: Math.max(user.chatCredits || 0, target.chatCreditsWeekly),
    creativeCredits: Math.max(user.creativeCredits || 0, target.creativeCreditsWeekly),
    creditsResetAt: now() + 7 * 24 * 60 * 60 * 1000,
    paystackCustomerCode: customerCode || user.paystackCustomerCode || null,
  });
  recordLedger(updated, 'chat', updated.chatCredits, `Plan changed to ${target.name}`);
  recordLedger(updated, 'creative', updated.creativeCredits, `Plan changed to ${target.name}`);
  db.insert('payments', {
    id: id('pay_'), userId: user.id, reference: reference || null, provider: 'paystack',
    amount: Number(amount) || target.priceNgn * 100, currency: currency || 'NGN',
    plan: target.id, status: 'success', reason, createdAt: now(),
  });
  db.insert('notifications', {
    id: id('ntf_'), userId: user.id, title: `${target.name} activated`,
    body: `Your ${target.name} subscription is active until ${new Date(periodEnd).toDateString()}.`,
    read: false, createdAt: now(),
  });
  logActivity(user.id, 'billing', `${reason} — plan ${target.id}`);
  return updated;
}

export function paymentHistory(userId, limit = 50) {
  return db.find('payments', (p) => p.userId === userId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

async function paystackFetch(pathname, { method = 'GET', body } = {}) {
  const secret = paystackSecret();
  let response;
  try {
    response = await fetch(`${PAYSTACK_BASE}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new HttpError(503, 'paystack_unreachable', `Could not reach Paystack: ${err.message}`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status === false) {
    const msg = payload.message || `Paystack request failed (${response.status})`;
    const code = response.status === 401 ? 'authentication_failed' : 'paystack_error';
    throw new HttpError(response.status === 401 ? 502 : 502, code, msg);
  }
  return payload.data;
}

export function billingRouter() {
  const router = express.Router();

  router.get('/plans', (req, res) => {
    const paystack = providerConfig('paystack');
    res.json({
      plans: plans(),
      currency: db.setting('billing.currency', 'NGN'),
      paystack: {
        configured: paystack.configured,
        status: paystack.status,
        publicKey: paystack.publicKey || null,
        source: paystack.source,
        callbackBaseUrl: (() => {
          const raw = db.setting('billing.publicBaseUrl', '') || process.env.PUBLIC_BASE_URL || '';
          return raw || '';
        })(),
      },
    });
  });

  router.get('/payments', (req, res) => {
    expirePlanIfNeeded(req.user);
    res.json({ payments: paymentHistory(req.user.id) });
  });

  router.post('/checkout', async (req, res, next) => {
    try {
      const planId = String(req.body?.plan || 'pro');
      const plan = planFor(planId);
      if (plan.id === 'free') throw new HttpError(400, 'bad_plan', 'The Free plan does not require payment.');
      const cfg = providerConfig('paystack');
      if (!cfg.configured) throw new HttpError(503, 'configuration_required', 'Paystack is not configured yet.');
      const origin = req.headers.origin || `${req.protocol}://${req.get('host')}`;
      const callbackUrl = `${origin}/?billing=callback`;
      const metadata = { userId: req.user.id, plan: plan.id, app: 'mini-chatgpt' };
      const body = {
        email: req.user.email,
        amount: plan.priceNgn * 100,
        currency: db.setting('billing.currency', 'NGN'),
        callback_url: callbackUrl,
        metadata,
        reference: `${plan.id}_${req.user.id.slice(-6)}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      };
      const planCode = db.setting(`billing.paystackPlanCode.${plan.id}`, '');
      if (planCode) body.plan = planCode;
      const data = await paystackFetch('/transaction/initialize', { method: 'POST', body });
      db.insert('payments', {
        id: id('pay_'), userId: req.user.id, reference: data.reference, provider: 'paystack',
        amount: body.amount, currency: body.currency, plan: plan.id, status: 'pending', createdAt: now(),
      });
      logActivity(req.user.id, 'billing', `Checkout initiated for ${plan.name}`);
      res.status(201).json({ authorizationUrl: data.authorization_url, accessCode: data.access_code, reference: data.reference });
    } catch (err) { next(err); }
  });

  /** Server-side verification: only this path may activate paid benefits. */
  router.get('/verify', async (req, res, next) => {
    try {
      const reference = String(req.query.reference || '');
      if (!reference) throw new HttpError(400, 'missing_reference', 'A payment reference is required.');
      const record = db.findOne('payments', (p) => p.reference === reference);
      if (record && record.userId !== req.user.id) throw new HttpError(403, 'forbidden', 'This payment belongs to another account.');
      const data = await paystackFetch(`/transaction/verify/${encodeURIComponent(reference)}`);
      const paidKobo = Number(data.amount || 0);
      const expectedPlan = data.metadata?.plan || record?.plan || 'pro';
      const plan = planFor(expectedPlan);
      const paidCurrency = data.currency || 'NGN';
      const ok = data.status === 'success' && paidKobo >= plan.priceNgn * 100 && paidCurrency === (db.setting('billing.currency', 'NGN'));
      if (!ok) {
        if (record) db.update('payments', record.id, { status: 'failed', verifiedAt: now() });
        throw new HttpError(402, 'payment_not_verified', `Paystack reports status "${data.status}" for ${paidKobo / 100} ${paidCurrency}. Access was not activated.`);
      }
      if (record?.status === 'success') {
        return res.json({ verified: true, alreadyProcessed: true, plan: planFor(db.get('users', req.user.id).plan) });
      }
      const userId = record?.userId || data.metadata?.userId;
      if (userId !== req.user.id) throw new HttpError(403, 'forbidden', 'Payment metadata does not match the signed-in account.');
      const updated = applySubscription({
        userId,
        plan: plan.id,
        reference,
        amount: paidKobo,
        currency: paidCurrency,
        customerCode: data.customer?.customer_code,
        reason: 'Paystack payment verified (server-side)',
      });
      if (record) db.update('payments', record.id, { status: 'success', verifiedAt: now(), amount: paidKobo, currency: paidCurrency });
      res.json({ verified: true, plan: planFor(updated.plan), planExpiresAt: updated.planExpiresAt });
    } catch (err) { next(err); }
  });

  /** Paystack webhooks: signature checked against the raw body. */
  router.post('/webhook', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
    try {
      const cfg = providerConfig('paystack');
      if (!cfg.configured) return res.status(200).json({ ok: true, ignored: 'not configured' });
      const signature = req.headers['x-paystack-signature'];
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.rawBody || '');
      const expected = crypto.createHmac('sha512', cfg.apiKey).update(raw).digest('hex');
      const valid = typeof signature === 'string' && signature.length === expected.length
        && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
      if (!valid) return res.status(401).json({ error: { code: 'invalid_signature', message: 'Webhook signature verification failed.' } });
      const event = JSON.parse(raw.toString('utf8') || '{}');
      if (event.event === 'charge.success') {
        const data = event.data || {};
        const reference = data.reference;
        const record = db.findOne('payments', (p) => p.reference === reference);
        const userId = record?.userId || data.metadata?.userId;
        const plan = planFor(data.metadata?.plan || record?.plan || 'pro');
        const already = record && ['success', 'webhook_processed'].includes(record.status);
        if (userId && !already && data.status === 'success' && Number(data.amount || 0) >= plan.priceNgn * 100) {
          applySubscription({
            userId, plan: plan.id, reference, amount: data.amount, currency: data.currency,
            customerCode: data.customer?.customer_code, reason: 'Paystack webhook charge.success verified',
          });
          if (record) db.update('payments', record.id, { status: 'webhook_processed', verifiedAt: now() });
          else db.insert('payments', {
            id: id('pay_'), userId, reference, provider: 'paystack', amount: Number(data.amount) || 0,
            currency: data.currency || 'NGN', plan: plan.id, status: 'webhook_processed', createdAt: now(), verifiedAt: now(),
          });
        }
      }
      res.status(200).json({ received: true });
    } catch (err) {
      res.status(200).json({ received: true, note: err.message });
    }
  });

  router.post('/cancel-renewal', (req, res, next) => {
    try {
      const user = req.user;
      if (user.plan === 'free') throw new HttpError(400, 'not_subscribed', 'You are not on a paid plan.');
      db.update('users', user.id, { planStatus: 'cancelled' });
      logActivity(user.id, 'billing', 'Subscription renewal cancelled; access remains until period end');
      res.json({ ok: true, planStatus: 'cancelled', planExpiresAt: user.planExpiresAt });
    } catch (err) { next(err); }
  });

  return router;
}
