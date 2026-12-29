import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, creditCosts, logActivity, PATHS, planFor, providerConfig } from './config.js';
import { chargeUser, refundUser } from './credits.js';
import { ProviderError, llmStatus, runStaged } from './ai.js';
import { createJob, registerHandler } from './jobs.js';
import { HttpError, countWords, id, now } from './util.js';

export const IMAGE_MODES = {
  'text-to-image': { label: 'Text → image', usesReference: false, costKey: 'image_generation' },
  'image-to-image': { label: 'Image → image', usesReference: true, costKey: 'image_generation' },
  'prompt-edit': { label: 'Edit with prompt', usesReference: true, costKey: 'image_edit' },
  'object-edit': { label: 'Modify object', usesReference: true, costKey: 'image_edit' },
  'identity-edit': { label: 'Identity-preserving edit', usesReference: true, costKey: 'image_edit' },
  'background-replace': { label: 'Replace background', usesReference: true, costKey: 'image_edit' },
  'background-remove': { label: 'Remove background', usesReference: true, costKey: 'image_edit' },
  'enhance': { label: 'Enhance / upscale', usesReference: true, costKey: 'image_edit' },
  'reference-generate': { label: 'Generate from reference images', usesReference: true, costKey: 'image_generation' },
};

export function imageStatus() {
  const c = providerConfig('image');
  return {
    configured: c.configured,
    status: c.status,
    source: c.source,
    model: c.model,
    baseUrl: c.baseUrl,
    supportsEdits: Boolean(c.configured),
    llm: llmStatus(),
  };
}

function providerError(config, status, body) {
  if (status === 401 || status === 403) return new ProviderError('authentication_failed', 'The image provider rejected the stored credentials.', 502);
  if (status === 429) return new ProviderError('rate_limited', 'The image provider rate-limited this request.', 429);
  if (status === 402) return new ProviderError('provider_credits_exhausted', 'The image provider reports exhausted credits or billing limits.', 402);
  return new ProviderError('service_unavailable', `Image provider request failed (${status}). ${String(body || '').slice(0, 300)}`, 502);
}

async function providerRequest(config, route, init, timeoutMs = 180000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${(config.baseUrl || '').replace(/\/$/, '')}${route}`, { ...init, signal: controller.signal, headers: { Authorization: `Bearer ${config.apiKey}`, ...(init.headers || {}) } });
  } catch (err) {
    if (err.name === 'AbortError') throw new ProviderError('provider_timeout', 'The image provider did not respond in time.', 504);
    throw new ProviderError('service_unavailable', `Could not reach the image provider: ${err.message}`, 503);
  } finally { clearTimeout(timer); }
}

async function saveImageResult(item, userId, meta) {
  const assetId = id('img_');
  let filePath;
  if (item.b64_json) {
    filePath = path.join(PATHS.generated, `${assetId}.png`);
    fs.writeFileSync(filePath, Buffer.from(item.b64_json, 'base64'));
  } else if (item.url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    let response;
    try {
      response = await fetch(item.url, { signal: controller.signal });
    } finally { clearTimeout(timer); }
    if (!response.ok) throw new ProviderError('service_unavailable', `Generated image could not be downloaded (${response.status}).`, 502);
    const buf = Buffer.from(await response.arrayBuffer());
    const ext = response.headers.get('content-type')?.includes('jpeg') ? 'jpg' : 'png';
    filePath = path.join(PATHS.generated, `${assetId}.${ext}`);
    fs.writeFileSync(filePath, buf);
  } else {
    throw new ProviderError('bad_provider_response', 'The image provider returned no image data.', 502);
  }
  const stat = fs.statSync(filePath);
  const asset = {
    id: assetId, userId, kind: 'image', filename: path.basename(filePath), originalName: `generated-${assetId}.png`,
    path: filePath, sizeBytes: stat.size, mime: 'image/png', scope: 'generated', meta,
    createdAt: now(), deletedAt: null,
  };
  db.insert('assets', asset);
  return asset;
}

registerHandler('image', async (job, ctx) => {
  const config = providerConfig('image');
  const user = db.get('users', job.userId);
  if (!config.configured) throw new ProviderError('configuration_required', 'No image provider is configured. Add IMAGE_API_KEY in Settings → Environment variables or Admin → API keys.', 503);
  const payload = job.meta.payload;
  const mode = IMAGE_MODES[payload.mode] || IMAGE_MODES['text-to-image'];
  const refs = (payload.referenceAssetIds || []).map((assetId) => db.get('assets', assetId)).filter((a) => a && a.userId === user.id && a.kind === 'image');
  if (mode.usesReference && !refs.length) throw new HttpError(400, 'missing_reference', 'This mode needs at least one uploaded reference image.');

  let prompt = String(payload.prompt || '').trim();
  let refined = false;
  if (countWords(prompt) > 220 && llmStatus().configured) {
    ctx.stage('refine', 'Condensing the long prompt while preserving every detail', 15);
    const result = await runStaged({
      text: prompt,
      instruction: `Convert the following ${countWords(prompt)}-word creative brief into ONE image generation prompt. Preserve every scene element, subject, style, colour, composition, camera and quality instruction. Output only the final prompt text.`,
      system: 'You turn long creative briefs into a single dense image-generation prompt. Output only the prompt.',
      onProgress: (done, total) => ctx.progress(5 + Math.round((done / Math.max(1, total)) * 25), `Refining brief ${done}/${total}`),
    });
    prompt = result.text.trim();
    refined = true;
    ctx.stage('generate', 'Generating image with the provider', 32);
  } else {
    ctx.stage('generate', 'Generating image with the provider', 20);
  }

  const count = Math.min(4, Math.max(1, Number(payload.count) || 1));
  const size = String(payload.size || '1024x1024');
  const assets = [];

  if (mode.usesReference) {
    const form = new FormData();
    form.append('model', payload.model || config.model);
    form.append('prompt', prompt);
    form.append('size', size);
    form.append('n', String(count));
    for (const ref of refs.slice(0, 4)) {
      const bytes = fs.readFileSync(ref.path);
      form.append(refs.length > 1 ? 'image[]' : 'image', new Blob([bytes], { type: ref.mime || 'image/png' }), ref.filename);
    }
    const response = await providerRequest(config, '/images/edits', { method: 'POST', body: form });
    if (!response.ok) throw providerError(config, response.status, await response.text().catch(() => ''));
    const json = await response.json();
    const items = json?.data || [];
    if (!items.length) throw new ProviderError('bad_provider_response', 'The image provider returned no images.', 502);
    for (let i = 0; i < items.length; i++) {
      assets.push(await saveImageResult(items[i], user.id, { jobId: job.id, mode: payload.mode, prompt: prompt.slice(0, 2000), refined }));
      ctx.progress(40 + Math.round(((i + 1) / items.length) * 50), `Saved image ${i + 1}/${items.length}`);
    }
  } else {
    const response = await providerRequest(config, '/images/generations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: payload.model || config.model, prompt, size, n: count }),
    });
    if (!response.ok) throw providerError(config, response.status, await response.text().catch(() => ''));
    const json = await response.json();
    const items = json?.data || [];
    if (!items.length) throw new ProviderError('bad_provider_response', 'The image provider returned no images.', 502);
    for (let i = 0; i < items.length; i++) {
      assets.push(await saveImageResult(items[i], user.id, { jobId: job.id, mode: payload.mode, prompt: prompt.slice(0, 2000), refined }));
      ctx.progress(40 + Math.round(((i + 1) / items.length) * 50), `Saved image ${i + 1}/${items.length}`);
    }
  }

  logActivity(user.id, 'image', `Generated ${assets.length} image(s) (${payload.mode})`);
  return { assets: assets.map((a) => ({ id: a.id, url: `/api/uploads/files/${a.id}`, filename: a.filename, sizeBytes: a.sizeBytes })), mode: payload.mode, promptUsed: prompt.slice(0, 4000), refined, provider: 'image' };
});

export function imageRouter() {
  const router = express.Router();
  const MB = 1024 * 1024;

  router.get('/status', (req, res) => {
    const plan = planFor(req.user.plan);
    res.json({
      provider: imageStatus(),
      modes: Object.entries(IMAGE_MODES).map(([key, v]) => ({ key, label: v.label, usesReference: v.usesReference, credits: creditCosts()[v.costKey] })),
      limits: {
        maxPromptWords: plan.maxPromptWords,
        maxFiles: plan.maxUploadFiles,
        maxFileMB: Math.floor(plan.maxUploadBytes / MB),
        maxImageMB: Math.floor(plan.maxUploadBytes / MB),
        maxVideoMB: Math.floor(plan.maxUploadBytes * 2 / MB),
      },
    });
  });

  router.post('/generate', (req, res, next) => {
    try {
      const body = req.body || {};
      const mode = String(body.mode || 'text-to-image');
      if (!IMAGE_MODES[mode]) throw new HttpError(400, 'bad_mode', 'Unknown image mode.');
      const prompt = String(body.prompt || '').trim();
      const referenceAssetIds = Array.isArray(body.referenceAssetIds) ? body.referenceAssetIds : [];
      if (!prompt) throw new HttpError(400, 'missing_prompt', 'Describe the image you want.');
      if (IMAGE_MODES[mode].usesReference && !referenceAssetIds.length) throw new HttpError(400, 'missing_reference', 'Upload a reference image for this mode.');
      const provider = providerConfig('image');
      if (!provider.configured) {
        throw new HttpError(503, 'configuration_required', 'Image generation needs an image provider key. Add IMAGE_API_KEY (and IMAGE_BASE_URL if it is not OpenAI-compatible) in Settings → Environment variables or Admin → API keys.');
      }
      const costs = creditCosts();
      const cost = Number(costs[IMAGE_MODES[mode].costKey] || costs.image_generation);
      const job = createJob(req.user, 'image', `Image · ${IMAGE_MODES[mode].label}`, cost, {
        words: countWords(prompt), files: referenceAssetIds.length, totalBytes: 0,
        payload: { mode, prompt, size: body.size || '1024x1024', count: body.count || 1, referenceAssetIds, model: body.model || null },
      });
      res.status(202).json({ job, credits: { charged: cost } });
    } catch (err) { next(err); }
  });

  return router;
}
