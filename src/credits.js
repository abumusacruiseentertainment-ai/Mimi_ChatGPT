import { db, creditCosts, planFor } from './config.js';
import { HttpError, id, now } from './util.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function recordLedger(user, bucket, delta, reason) {
  db.insert('ledger', {
    id: id('led_'),
    userId: user.id,
    bucket,
    delta,
    reason,
    balanceAfter: { chat: user.chatCredits, creative: user.creativeCredits },
    createdAt: now(),
  });
}

/** Applies the weekly allowance reset when the period has elapsed. Mutates + persists the user. */
export function ensureWeeklyReset(user) {
  if (!user) return user;
  if (!user.creditsResetAt) {
    user.creditsResetAt = now() + WEEK_MS;
  }
  if (now() < user.creditsResetAt) return user;
  const plan = planFor(user.plan);
  const periods = Math.max(1, Math.floor((now() - user.creditsResetAt) / WEEK_MS) + 1);
  user.chatCredits = plan.chatCreditsWeekly;
  user.creativeCredits = plan.creativeCreditsWeekly;
  user.creditsResetAt = user.creditsResetAt + periods * WEEK_MS;
  db.update('users', user.id, {
    chatCredits: user.chatCredits,
    creativeCredits: user.creativeCredits,
    creditsResetAt: user.creditsResetAt,
  });
  recordLedger(user, 'chat', user.chatCredits, 'Weekly allowance reset');
  recordLedger(user, 'creative', user.creativeCredits, 'Weekly allowance reset');
  return user;
}

export function expirePlanIfNeeded(user) {
  if (!user) return user;
  if (user.plan !== 'free' && user.planExpiresAt && now() > user.planExpiresAt) {
    const free = planFor('free');
    user.plan = 'free';
    user.planStatus = 'expired';
    user.planExpiresAt = null;
    user.chatCredits = Math.min(user.chatCredits ?? 0, free.chatCreditsWeekly);
    user.creativeCredits = Math.min(user.creativeCredits ?? 0, free.creativeCreditsWeekly);
    user.storageQuotaBytes = free.storageQuotaBytes;
    db.update('users', user.id, {
      plan: 'free', planStatus: 'expired', planExpiresAt: null,
      chatCredits: user.chatCredits, creativeCredits: user.creativeCredits,
      storageQuotaBytes: user.storageQuotaBytes,
    });
    recordLedger(user, 'chat', 0, 'Pro subscription expired — reverted to Free plan');
  }
  return user;
}

export function refreshUser(user) {
  ensureWeeklyReset(user);
  expirePlanIfNeeded(user);
  return user;
}

export function chargeUser(user, bucket, amount, reason) {
  const value = Number(amount) || 0;
  if (value < 0) throw new HttpError(400, 'bad_charge', 'Charge must be positive.');
  refreshUser(user);
  const field = bucket === 'creative' ? 'creativeCredits' : 'chatCredits';
  if (user[field] < value) {
    throw new HttpError(402, 'insufficient_credits', `Not enough ${bucket} credits. Needed ${value}, available ${user[field]}.`);
  }
  user[field] -= value;
  db.update('users', user.id, { [field]: user[field] });
  recordLedger(user, bucket, -value, reason);
  return user[field];
}

export function refundUser(userId, bucket, amount, reason) {
  if (!userId || !amount) return;
  const user = db.get('users', userId);
  if (!user) return;
  const field = bucket === 'creative' ? 'creativeCredits' : 'chatCredits';
  user[field] = (user[field] || 0) + Number(amount);
  db.update('users', user.id, { [field]: user[field] });
  recordLedger(user, bucket, Number(amount), reason);
}

export function creditSummary(user) {
  refreshUser(user);
  const plan = planFor(user.plan);
  const recent = db.find('ledger', (l) => l.userId === user.id).slice(-40).reverse();
  return {
    chat: user.chatCredits,
    creative: user.creativeCredits,
    resetAt: user.creditsResetAt,
    plan: user.plan,
    planStatus: user.planStatus,
    planExpiresAt: user.planExpiresAt,
    weekly: { chat: plan.chatCreditsWeekly, creative: plan.creativeCreditsWeekly },
    costs: creditCosts(),
    ledger: recent,
  };
}
