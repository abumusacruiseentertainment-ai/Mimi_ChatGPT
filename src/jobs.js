import { db, logActivity } from './config.js';
import { chargeUser, refundUser } from './credits.js';
import { HttpError, id, now } from './util.js';

const handlers = new Map();
const queue = [];
let running = 0;

function maxConcurrent() {
  return Math.max(1, Number(db.setting('jobs.maxConcurrent', 1)));
}

export function registerHandler(kind, fn) {
  handlers.set(kind, fn);
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    kind: job.kind,
    title: job.title,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    words: job.words || 0,
    files: job.files || 0,
    totalBytes: job.totalBytes || 0,
    etaSeconds: job.etaSeconds ?? null,
    steps: job.steps || [],
    error: job.error || null,
    result: job.result || null,
    meta: {
      segments: job.meta?.totalSegments || null,
      completedSegments: job.meta?.doneSegments || null,
      resumeAvailable: Boolean(job.meta?.resumeAvailable),
      createdAt: job.createdAt,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      updatedAt: job.updatedAt,
    },
  };
}

const BUCKET_BY_KIND = {
  image: 'creative', video_edit: 'creative', video_generate: 'creative', builder: 'creative',
  chat: 'chat', document: 'chat', research: 'chat',
};

export function createJob(user, kind, title, amount = 0, extra = {}) {
  if (!handlers.has(kind)) throw new HttpError(400, 'unknown_job_kind', `Unsupported job type: ${kind}`);
  const bucket = extra.bucket || BUCKET_BY_KIND[kind] || 'chat';
  const cost = Math.max(0, Math.round(Number(amount) || 0));
  if (cost > 0) {
    // Credits are charged up-front; the runner refunds automatically if the job fails.
    chargeUser(user, bucket, cost, `${title} (${kind})`);
  }
  const job = {
    id: id('job_'),
    userId: user.id,
    kind,
    title,
    status: 'queued',
    stage: 'Queued',
    progress: 0,
    words: Number(extra.words) || 0,
    files: Number(extra.files) || 0,
    totalBytes: Number(extra.totalBytes) || 0,
    etaSeconds: null,
    steps: [{ at: now(), title: 'Queued', status: 'completed' }],
    error: null,
    result: null,
    payload: extra.payload || {},
    meta: extra.meta || {},
    charge: cost > 0 ? { amount: cost, bucket, refunded: false } : null,
    createdAt: now(),
    updatedAt: now(),
  };
  db.insert('jobs', job);
  queue.push(job.id);
  logActivity(user.id, kind, `Queued ${kind}: ${title}`);
  pump();
  return publicJob(job);
}

function ctxFor(job) {
  const startedAt = job.startedAt || now();
  return {
    job,
    progress(pct, stage) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      job.progress = clamped;
      if (stage) job.stage = stage;
      job.updatedAt = now();
      const elapsed = (now() - startedAt) / 1000;
      job.etaSeconds = clamped > 4 && clamped < 100 ? Math.round((elapsed / clamped) * (100 - clamped)) : null;
      db.update('jobs', job.id, { progress: job.progress, stage: job.stage, etaSeconds: job.etaSeconds, updatedAt: job.updatedAt });
    },
    stage(name, label, pct) {
      const text = label || name;
      job.stage = text;
      if (pct !== undefined && pct !== null) {
        job.progress = Math.max(0, Math.min(100, Math.round(pct)));
      }
      job.updatedAt = now();
      db.update('jobs', job.id, { stage: text, progress: job.progress, updatedAt: job.updatedAt });
    },
    step(title, status = 'completed', detail = '') {
      job.steps = job.steps || [];
      job.steps.push({ at: now(), title, status, detail });
      if (job.steps.length > 60) job.steps = job.steps.slice(-60);
      job.updatedAt = now();
      db.update('jobs', job.id, { steps: job.steps, updatedAt: job.updatedAt });
    },
    setMeta(patch) {
      job.meta = { ...(job.meta || {}), ...patch };
      db.update('jobs', job.id, { meta: job.meta });
    },
    meta() { return job.meta || (job.meta = {}); },
    chargeCredits(amount, reason) {
      const owner = db.get('users', job.userId);
      if (owner) chargeUser(owner, job.charge?.bucket || 'chat', amount, reason || job.title);
    },
  };
}

async function run(jobId) {
  const job = db.get('jobs', jobId);
  if (!job || job.status === 'cancelled') return;
  const handler = handlers.get(job.kind);
  job.status = 'running';
  job.startedAt = job.startedAt || now();
  job.updatedAt = now();
  if (job.meta) job.meta.resumeAvailable = false;
  db.update('jobs', job.id, { status: 'running', startedAt: job.startedAt, updatedAt: job.updatedAt, meta: job.meta });
  logActivity(job.userId, job.kind, `Started ${job.kind}: ${job.title}`);
  try {
    const result = await handler(ctxFor(job));
    job.status = 'completed';
    job.progress = 100;
    job.stage = 'Completed';
    job.result = result || null;
    job.etaSeconds = 0;
    job.finishedAt = now();
    job.steps = (job.steps || []).concat({ at: now(), title: 'Completed', status: 'completed' });
  } catch (err) {
    const message = err?.message || 'Job failed';
    const wasInterrupted = err?.code === 'interrupted';
    job.status = wasInterrupted ? 'interrupted' : 'failed';
    job.error = { code: err?.code || 'job_failed', message };
    job.stage = wasInterrupted ? 'Interrupted' : 'Failed';
    job.finishedAt = now();
    job.steps = (job.steps || []).concat({ at: now(), title: wasInterrupted ? 'Interrupted' : 'Failed', status: wasInterrupted ? 'pending' : 'failed', detail: message });
    if (job.meta) job.meta.resumeAvailable = true;
    // Refund credits for work that never produced a usable result.
    if (job.charge?.amount) {
      const refundAmount = Number(job.meta?.billableParts || 0) > 0
        ? Math.max(0, job.charge.amount - Number(job.meta.billableParts))
        : job.charge.amount;
      if (refundAmount > 0 && !job.charge.refunded) {
        refundUser(job.userId, job.charge.bucket, refundAmount, `Refund for failed job: ${job.title}`);
        job.charge.refunded = true;
        job.charge.refundedAmount = refundAmount;
      }
    }
  } finally {
    job.updatedAt = now();
    db.update('jobs', job.id, {
      status: job.status, progress: job.progress, stage: job.stage, result: job.result,
      error: job.error, etaSeconds: job.etaSeconds, finishedAt: job.finishedAt, steps: job.steps,
      updatedAt: job.updatedAt, meta: job.meta, charge: job.charge,
    });
    db.flush();
  }
}

function pump() {
  while (running < maxConcurrent() && queue.length) {
    const jobId = queue.shift();
    running++;
    run(jobId).catch((err) => console.error('[jobs] runner error', err)).finally(() => {
      running--;
      pump();
    });
  }
}

export function resumeJob(userId, jobId) {
  const job = db.get('jobs', jobId);
  if (!job || job.userId !== userId) throw new HttpError(404, 'not_found', 'Job not found.');
  if (!['interrupted', 'failed'].includes(job.status)) {
    throw new HttpError(409, 'not_resumable', 'Only interrupted or failed jobs can be resumed.');
  }
  job.status = 'queued';
  job.error = null;
  job.stage = 'Re-queued for continuation';
  job.updatedAt = now();
  db.update('jobs', job.id, { status: 'queued', error: null, stage: job.stage, updatedAt: job.updatedAt });
  queue.push(job.id);
  pump();
  return job;
}

export function cancelJob(userId, jobId) {
  const job = db.get('jobs', jobId);
  if (!job || job.userId !== userId) throw new HttpError(404, 'not_found', 'Job not found.');
  if (!['queued', 'interrupted'].includes(job.status)) throw new HttpError(409, 'not_cancellable', 'This job is already running or finished.');
  job.status = 'cancelled';
  job.stage = 'Cancelled';
  job.updatedAt = now();
  db.update('jobs', job.id, { status: 'cancelled', stage: job.stage, updatedAt: job.updatedAt });
  const idx = queue.indexOf(jobId);
  if (idx !== -1) queue.splice(idx, 1);
  return job;
}

export function listJobs(userId, limit = 50) {
  return db.find('jobs', (j) => j.userId === userId).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

export function recoverInterrupted() {
  let count = 0;
  for (const job of db.list('jobs')) {
    if (job.status === 'running' || job.status === 'queued') {
      job.status = 'interrupted';
      job.stage = 'Interrupted by a service restart';
      job.error = { code: 'interrupted', message: 'The service restarted while this job was running. Resume it to continue.' };
      job.meta = { ...(job.meta || {}), resumeAvailable: true };
      job.updatedAt = now();
      db.update('jobs', job.id, { status: job.status, stage: job.stage, error: job.error, meta: job.meta, updatedAt: job.updatedAt });
      count++;
    }
  }
  if (count) db.flush();
  return count;
}

export function queueDepth() {
  return { queued: queue.length, running };
}
