import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store } from './store.js';
import { decryptText, encryptText } from './util.js';

function resolveDataDir() {
  const envDir = process.env.DATA_DIR;
  if (envDir) return path.resolve(envDir);
  try {
    if (fs.existsSync('/data') && fs.statSync('/data').isDirectory()) {
      fs.accessSync('/data', fs.constants.W_OK);
      return '/data';
    }
  } catch { /* not writable */ }
  return path.resolve('data');
}

export const DATA_DIR = resolveDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });

export const PATHS = {
  data: DATA_DIR,
  store: path.join(DATA_DIR, 'mini-chatgpt.json'),
  uploads: path.join(DATA_DIR, 'uploads'),
  generated: path.join(DATA_DIR, 'generated'),
  tmp: path.join(DATA_DIR, 'tmp'),
};
for (const p of [PATHS.uploads, PATHS.generated, PATHS.tmp]) {
  fs.mkdirSync(p, { recursive: true });
}

export const db = new Store(PATHS.store);

/* ---------- encryption key for stored provider credentials ---------- */
let cachedKey = null;
export function encryptionKey() {
  if (cachedKey) return cachedKey;
  const envKey = process.env.APP_ENCRYPTION_KEY;
  if (envKey && envKey.length >= 16) {
    cachedKey = crypto.createHash('sha256').update(envKey).digest();
    return cachedKey;
  }
  const keyFile = path.join(DATA_DIR, 'secret.key');
  try {
    if (fs.existsSync(keyFile)) {
      cachedKey = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
      if (cachedKey.length === 32) return cachedKey;
    }
  } catch { /* regenerate below */ }
  cachedKey = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, cachedKey.toString('hex'), { mode: 0o600 });
  return cachedKey;
}

/* ---------- provider configuration ---------- */

export const PROVIDERS = {
  llm: {
    label: 'AI language provider (chat, documents, research synthesis, app builder)',
    env: ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL'],
    docs: 'Set LLM_API_KEY (plus optional LLM_BASE_URL / LLM_MODEL) in Settings → Environment variables, or store the key in Admin → API keys.',
  },
  image: {
    label: 'Image generation provider',
    env: ['IMAGE_API_KEY', 'IMAGE_BASE_URL', 'IMAGE_MODEL'],
    docs: 'OpenAI-compatible images endpoint. Set IMAGE_API_KEY (optional IMAGE_BASE_URL, IMAGE_MODEL).',
  },
  video: {
    label: 'Video generation provider',
    env: ['VIDEO_API_KEY', 'VIDEO_BASE_URL', 'VIDEO_MODEL'],
    docs: 'Set VIDEO_API_KEY and VIDEO_BASE_URL to an async submit/poll video API. Local ffmpeg editing works without it.',
  },
  search: {
    label: 'Internet search provider (Tavily or Serper)',
    env: ['SEARCH_API_KEY', 'SEARCH_PROVIDER'],
    docs: 'Set SEARCH_API_KEY (Tavily keys start with "tvly"; otherwise treated as Serper). Optional SEARCH_PROVIDER=tavily|serper.',
  },
  paystack: {
    label: 'Paystack payments',
    env: ['PAYSTACK_SECRET_KEY', 'PAYSTACK_PUBLIC_KEY', 'PAYSTACK_WEBHOOK_SECRET'],
    docs: 'Set PAYSTACK_SECRET_KEY and PAYSTACK_PUBLIC_KEY. Webhook URL: https://<your-app>/api/billing/webhook',
  },
  email: {
    label: 'Transactional email',
    env: ['EMAIL_API_KEY', 'EMAIL_FROM', 'EMAIL_API_URL'],
    docs: 'Optional. Set EMAIL_API_KEY + EMAIL_FROM (and EMAIL_API_URL for a custom endpoint) to enable email delivery.',
  },
};

const ENV_MAP = {
  llm: { key: 'LLM_API_KEY', base: 'LLM_BASE_URL', model: 'LLM_MODEL' },
  image: { key: 'IMAGE_API_KEY', base: 'IMAGE_BASE_URL', model: 'IMAGE_MODEL' },
  video: { key: 'VIDEO_API_KEY', base: 'VIDEO_BASE_URL', model: 'VIDEO_MODEL' },
  search: { key: 'SEARCH_API_KEY', base: 'SEARCH_BASE_URL', model: 'SEARCH_PROVIDER' },
  paystack: { key: 'PAYSTACK_SECRET_KEY', base: 'PAYSTACK_BASE_URL', model: 'PAYSTACK_PUBLIC_KEY' },
  email: { key: 'EMAIL_API_KEY', base: 'EMAIL_API_URL', model: 'EMAIL_FROM' },
};

const DEFAULT_BASE = {
  llm: 'https://api.openai.com/v1',
  image: 'https://api.openai.com/v1',
  search: 'https://api.tavily.com',
  paystack: 'https://api.paystack.co',
  email: 'https://api.resend.com/emails',
};

const DEFAULT_MODEL = {
  llm: 'gpt-4o-mini',
  image: 'gpt-image-1',
  video: '',
  email: 'noreply@example.com',
};

/**
 * Resolve provider credentials: environment variables win, then keys stored
 * (encrypted) from the admin API-keys centre.
 * Returns { configured, apiKey, baseUrl, model, source, status, lastError, publicKey }
 */
export function providerConfig(name) {
  const envMap = ENV_MAP[name] || {};
  const envKey = envMap.key ? process.env[envMap.key] : '';
  const stored = db.findOne('apikeys', (k) => k.provider === name && k.active !== false);
  let storedKey = '';
  if (!envKey && stored?.encryptedKey) {
    try { storedKey = decryptText(stored.encryptedKey, encryptionKey()); } catch { storedKey = ''; }
  }
  const apiKey = envKey || storedKey;
  const baseUrl = (envMap.base && process.env[envMap.base]) || stored?.baseUrl || DEFAULT_BASE[name] || '';
  const model = (envMap.model && process.env[envMap.model]) || stored?.model || DEFAULT_MODEL[name] || '';
  const publicKey = name === 'paystack'
    ? (process.env.PAYSTACK_PUBLIC_KEY || stored?.publicKey || '')
    : '';
  const source = envKey ? 'environment' : (storedKey ? 'key-centre' : 'none');
  let status = 'configuration_required';
  if (apiKey) status = stored?.status === 'authentication_failed' ? 'authentication_failed' : 'connected';
  return {
    name,
    configured: Boolean(apiKey),
    apiKey,
    baseUrl,
    model,
    source,
    publicKey,
    status,
    lastError: stored?.lastError || null,
    lastCheckedAt: stored?.lastCheckedAt || null,
  };
}

export function storeProviderKey(name, { apiKey, baseUrl, model, publicKey }) {
  const patch = {
    provider: name,
    encryptedKey: encryptText(apiKey, encryptionKey()),
    baseUrl: baseUrl || '',
    model: model || '',
    publicKey: publicKey || '',
    active: true,
    status: 'connected',
    lastError: null,
    updatedAt: Date.now(),
  };
  const existing = db.findOne('apikeys', (k) => k.provider === name);
  if (existing) return db.update('apikeys', existing.id, patch);
  return db.insert('apikeys', { id: `key_${name}`, ...patch, createdAt: Date.now() });
}

export function providerStatusSummary() {
  return Object.keys(PROVIDERS).map((name) => {
    const c = providerConfig(name);
    return {
      name,
      label: PROVIDERS[name].label,
      docs: PROVIDERS[name].docs,
      envVars: PROVIDERS[name].env,
      status: c.status,
      configured: c.configured,
      source: c.source,
      baseUrl: c.baseUrl,
      model: c.model,
      publicKey: c.publicKey,
      lastError: c.lastError,
      lastCheckedAt: c.lastCheckedAt,
    };
  });
}

/* ---------- plan + credit settings ---------- */

export const DEFAULT_PLANS = {
  free: {
    id: 'free',
    name: 'Free',
    priceKobo: 0,
    chatCreditsWeekly: 4000,
    creativeCreditsWeekly: 120,
    storageQuotaBytes: 2 * 1024 * 1024 * 1024,
    description: 'Chat, documents, research, builder and creative tools with a weekly allowance.',
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceKobo: 500000,
    chatCreditsWeekly: 40000,
    creativeCreditsWeekly: 3000,
    storageQuotaBytes: 40 * 1024 * 1024 * 1024,
    description: 'Higher weekly allowances, larger jobs and expanded storage.',
  },
};

export function plans() {
  return db.setting('plans', DEFAULT_PLANS);
}

export function planFor(planId) {
  const all = plans();
  return all[planId] || all.free;
}

export const CREDIT_COSTS = {
  chat_message: 1,
  chat_long_job_base: 5,
  document_operation_base: 4,
  research_query: 6,
  image_generation: 10,
  image_edit: 10,
  video_local_edit: 8,
  video_generation: 60,
  builder_generate: 20,
  builder_repair: 8,
  staged_part: 1,
};

export function creditCosts() {
  return { ...CREDIT_COSTS, ...(db.setting('creditCosts', {}) || {}) };
}

export function logActivity(userId, kind, summary, meta = {}) {
  db.insert('activity', { id: `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, userId, kind, summary, meta, createdAt: Date.now() });
  const all = db.list('activity');
  if (all.length > 5000) db.data.activity = all.slice(-4000);
}
