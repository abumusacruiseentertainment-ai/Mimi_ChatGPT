import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { db, creditCosts, logActivity, PATHS, planFor, providerConfig } from './config.js';
import { ProviderError, llmStatus, runStaged } from './ai.js';
import { createJob, registerHandler } from './jobs.js';
import { HttpError, countWords, id, now } from './util.js';

let ffmpegChecked = null;
export function ffmpegAvailable() {
  if (ffmpegChecked !== null) return ffmpegChecked;
  try {
    const r = spawnSync('ffmpeg', ['-version'], { timeout: 8000 });
    ffmpegChecked = r.status === 0;
  } catch { ffmpegChecked = false; }
  return ffmpegChecked;
}

export function videoStatus() {
  const c = providerConfig('video');
  return {
    ffmpeg: { available: ffmpegAvailable(), note: ffmpegAvailable() ? 'Local editing engine ready (trim, merge, upscale, enhance, audio, subtitles, transitions, background blur).' : 'ffmpeg is not installed in this runtime; local editing is unavailable.' },
    provider: { configured: c.configured, status: c.status, source: c.source, model: c.model, baseUrl: c.baseUrl },
  };
}

function runFfmpeg(args, onLine, timeoutMs = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args]);
    let stderr = '';
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new ProviderError('ffmpeg_timeout', 'Video processing timed out.', 504)); }, timeoutMs);
    proc.stderr.on('data', (d) => {
      const s = d.toString();
      stderr = (stderr + s).slice(-4000);
      const m = s.match(/time=(\d+):(\d+):(\d+)/);
      if (m && onLine) onLine(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
    proc.on('error', (err) => { clearTimeout(timer); reject(new ProviderError('ffmpeg_missing', `Could not start ffmpeg: ${err.message}`, 503)); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stderr);
      else reject(new ProviderError('video_edit_failed', `ffmpeg exited with code ${code}. ${stderr.slice(-600)}`, 500));
    });
  });
}

function srtFromText(raw) {
  const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim());
  const cues = [];
  let i = 0;
  const step = 4;
  for (const line of lines) {
    if (!line) continue;
    const fmt = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`;
    cues.push(`${cues.length + 1}\n${fmt(i * step)} --> ${fmt((i + 1) * step)}\n${line}`);
    i++;
  }
  return cues.join('\n\n');
}

function assetPath(user, assetId, kinds) {
  const asset = db.get('assets', assetId);
  if (!asset || asset.userId !== user.id || asset.deletedAt) throw new HttpError(404, 'asset_not_found', 'Uploaded file not found.');
  if (kinds && !kinds.includes(asset.kind)) throw new HttpError(400, 'bad_asset_kind', `Expected ${kinds.join(' or ')}, got ${asset.kind}.`);
  if (!fs.existsSync(asset.path)) throw new HttpError(404, 'asset_file_missing', 'The stored file for this asset is missing.');
  return asset;
}

async function transcribeWithLlm(audioPath, langHint) {
  // Speech transcription requires an audio-capable model; we send the audio file
  // to the configured LLM endpoint using the input_audio content block.
  const c = providerConfig('llm');
  const b64 = fs.readFileSync(audioPath).toString('base64');
  const response = await fetch(`${(c.baseUrl || '').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: c.model,
      messages: [
        { role: 'system', content: 'You transcribe speech accurately into plain subtitle lines. Output only the transcript, one sentence per line.' },
        { role: 'user', content: [{ type: 'text', text: `Transcribe this media${langHint ? ` (language: ${langHint})` : ''}. Output one sentence per line.` }, { type: 'input_audio', input_audio: { data: b64, format: audioPath.endsWith('.wav') ? 'wav' : 'mp3' } }] },
      ],
      max_tokens: 3000,
    }),
  });
  if (!response.ok) throw new ProviderError('transcription_failed', `Subtitle transcription failed (${response.status}).`, 502);
  const json = await response.json();
  return json?.choices?.[0]?.message?.content || '';
}

function buildEditArgs(inputs, ops, outputPath, workDir) {
  const args = ['-i', inputs[0]];
  const filters = [];
  let hasAudioInput = false;
  let audioIndex = -1;
  inputs.slice(1).forEach((p, idx) => {
    const isAudio = ops.audioAssetPath === p;
    if (isAudio) { hasAudioInput = true; audioIndex = idx + 1; }
    args.push('-i', p);
  });

  const trimStart = ops.trimStart != null ? Number(ops.trimStart) : null;
  const trimEnd = ops.trimEnd != null ? Number(ops.trimEnd) : null;
  if (trimStart != null) args.push('-ss', String(Math.max(0, trimStart)));
  if (trimEnd != null && (trimStart == null || trimEnd > trimStart)) args.push('-to', String(trimEnd));

  // video filter chain
  let vf = [];
  const speed = Number(ops.speed);
  if (speed && speed > 0 && speed !== 1) {
    vf.push(`setpts=${1 / speed}*PTS`);
    if (hasAudioInput || ops.mute !== true) args.push('-af', `atempo=${Math.min(2, Math.max(0.5, speed))}`);
  }
  if (Number(ops.fps) > 0) vf.push(`fps=${Number(ops.fps)}`);
  if (Number(ops.rotate)) vf.push(Number(ops.rotate) === 90 ? 'transpose=1' : Number(ops.rotate) === 180 ? 'transpose=2,transpose=2' : Number(ops.rotate) === 270 ? 'transpose=2' : 'null');
  if (Number(ops.scaleHeight) > 0) {
    const h = Math.min(2160, Math.max(64, Number(ops.scaleHeight)));
    vf.push(`scale=-2:${h}:flags=lanczos`);
  }
  if (ops.upscale && !Number(ops.scaleHeight)) vf.push('scale=iw*2:ih*2:flags=lanczos');
  if (ops.enhance) vf.push('unsharp=5:5:1.2:5:5:0.0', 'eq=contrast=1.08:saturation=1.12:gamma=0.98');
  if (ops.fade) vf.push(`fade=t=in:st=0:d=0.8`);
  if (ops.mute) args.push('-an');

  args.push('-vf', vf.length ? vf.join(',') : 'null');

  if (hasAudioInput) {
    if (audioIndex > 0) args.push('-map', '0:v:0', '-map', `${audioIndex}:a:0?`, '-c:a', 'aac', '-b:a', '192k', '-shortest');
    else args.push('-map', '0:v:0', '-map', '1:a:0?', '-c:a', 'aac', '-shortest');
  }
  if (ops.subtitlesPath) {
    args.push('-i', ops.subtitlesPath);
    args.push('-c:s', 'mov_text');
  }
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outputPath);
  return args;
}

function buildBlurBackgroundArgs(input, output, blur) {
  return ['-i', input, '-filter_complex', `[0:v]split=2[fg][bg];[bg]scale=1280:-2:force_original_aspect_ratio=increase,crop=1280:720,boxblur=${blur}[bl];[fg]scale=1280:720:force_original_aspect_ratio=decrease[fg2];[bl][fg2]overlay=(W-w)/2:(H-h)/2[out]`, '-map', '[out]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output];
}

function buildMergeArgs(inputs, output) {
  const args = [];
  inputs.forEach((p) => args.push('-i', p));
  const filter = inputs.map((_, i) => `[${i}:v:0]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1[v${i}]`).join(';')
    + ';' + inputs.map((_, i) => `[v${i}]`).join('') + `concat=n=${inputs.length}:v=1:a=0[out]`;
  args.push('-filter_complex', filter, '-map', '[out]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output);
  return args;
}

registerHandler('video_edit', async (job, ctx) => {
  const user = db.get('users', job.userId);
  if (!ffmpegAvailable()) throw new ProviderError('ffmpeg_unavailable', 'ffmpeg is not available in this runtime.', 503);
  const { inputAssetId, operations = {}, action = 'edit' } = job.meta.payload;
  const mainAsset = assetPath(user, inputAssetId, ['video', 'audio']);
  const workDir = path.join(PATHS.uploads, 'work', job.id);
  fs.mkdirSync(workDir, { recursive: true });
  const outId = id('vid_');
  const outputPath = path.join(PATHS.generated, `${outId}.mp4`);
  const deliverables = [];

  ctx.stage('edit', `Applying ${action} on ${mainAsset.originalName}`, 10);

  if (action === 'merge') {
    const inputs = [mainAsset.path, ...(operations.mergeAssetIds || []).map((aid) => assetPath(user, aid, ['video']).path)];
    ctx.stage('edit', `Merging ${inputs.length} clips with normalised scenes`, 30);
    await runFfmpeg(buildMergeArgs(inputs, outputPath), null);
    ctx.progress(90, 'Merge complete, saving file');
  } else if (action === 'blur-background') {
    await runFfmpeg(buildBlurBackgroundArgs(mainAsset.path, outputPath, Number(operations.blurStrength) || 22));
    ctx.progress(90, 'Background blurred');
  } else {
    const inputs = [mainAsset.path];
    const ops = { ...operations };
    if (operations.audioAssetId) {
      const audio = assetPath(user, operations.audioAssetId, ['audio', 'video']);
      ops.audioAssetPath = audio.path;
      inputs.push(audio.path);
    }
    if (operations.subtitlesText) {
      const srtPath = path.join(workDir, 'subs.srt');
      fs.writeFileSync(srtPath, srtFromText(operations.subtitlesText));
      ops.subtitlesPath = srtPath;
    } else if (operations.subtitlesAssetId) {
      const sub = assetPath(user, operations.subtitlesAssetId, ['document', 'text', 'code']);
      const srtPath = path.join(workDir, 'subs.srt');
      const raw = fs.readFileSync(sub.path, 'utf8');
      fs.writeFileSync(srtPath, /-->/.test(raw) ? raw : srtFromText(raw));
      ops.subtitlesPath = srtPath;
    }
    const args = buildEditArgs(inputs, ops, outputPath);
    // Computing a duration for ETA: get duration first
    let duration = 0;
    try {
      const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mainAsset.path], { timeout: 8000 });
      duration = parseFloat(String(probe.stdout || '0'));
    } catch { /* optional */ }
    ctx.stage('edit', 'Running ffmpeg filter chain', 25);
    await runFfmpeg(args, (seconds) => {
      if (duration > 0) {
        const pct = Math.min(95, 25 + Math.round((seconds / duration) * 65));
        ctx.progress(pct, `Encoding ${seconds}s / ${Math.round(duration)}s`);
      }
    });
    ctx.progress(95, 'Saving edited video');
  }

  if (!fs.existsSync(outputPath)) throw new ProviderError('video_edit_failed', 'ffmpeg produced no output file.', 500);
  const stat = fs.statSync(outputPath);
  const asset = {
    id: outId, userId: user.id, kind: 'video', filename: path.basename(outputPath), originalName: `edited-${outId}.mp4`,
    path: outputPath, sizeBytes: stat.size, mime: 'video/mp4', scope: 'generated',
    meta: { action, jobId: job.id, sourceAssetId: mainAsset.id, operations }, createdAt: now(), deletedAt: null,
  };
  db.insert('assets', asset);
  deliverables.push({ id: asset.id, url: `/api/uploads/files/${asset.id}`, filename: asset.filename, sizeBytes: asset.sizeBytes, mime: asset.mime });
  logActivity(user.id, 'video', `Video ${action} completed (${asset.filename})`);
  return { assets: deliverables, action };
});

registerHandler('video_generate', async (job, ctx) => {
  const c = providerConfig('video');
  if (!c.configured) throw new ProviderError('configuration_required', 'Video generation needs a video provider. Add VIDEO_API_KEY and VIDEO_BASE_URL in Settings → Environment variables or Admin → API keys.', 503);
  const user = db.get('users', job.userId);
  const payload = job.meta.payload;
  const mode = payload.mode;
  ctx.stage('prompt', 'Preparing the video brief', 8);

  let prompt = String(payload.prompt || '').trim();
  let refined = false;
  if (countWords(prompt) > 220 && llmStatus().configured) {
    const result = await runStaged({
      text: prompt,
      instruction: `Convert this ${countWords(prompt)}-word video brief into a single detailed video generation prompt covering scenes, camera moves, subject actions, lighting, style and duration. Preserve every requirement. Output only the final prompt.`,
      system: 'You compress long video briefs into one precise video-generation prompt. Output only the prompt.',
      onProgress: (done, total) => ctx.progress(8 + Math.round((done / Math.max(1, total)) * 20), `Condensing brief ${done}/${total}`),
    });
    prompt = result.text.trim();
    refined = true;
  }

  const baseUrl = (c.baseUrl || '').replace(/\/$/, '');
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) throw new ProviderError('configuration_required', 'VIDEO_BASE_URL must be an https endpoint for the async video generation API.', 503);

  const body = { model: payload.model || c.model, prompt, mode, duration: Number(payload.duration) || 6, size: payload.size || '1280x720' };
  const refs = (payload.referenceAssetIds || []).map((aid) => db.get('assets', aid)).filter((a) => a && a.userId === user.id && !a.deletedAt);
  const images = refs.filter((a) => a.kind === 'image').slice(0, 4);
  if (mode === 'image-to-video' && !images.length) throw new HttpError(400, 'missing_reference', 'Image-to-video needs at least one uploaded image.');
  if (images.length) body.images = images.map((a) => `data:${a.mime || 'image/png'};base64,${fs.readFileSync(a.path).toString('base64')}`);
  if (mode === 'video-to-video') {
    const video = refs.find((a) => a.kind === 'video');
    if (!video) throw new HttpError(400, 'missing_reference', 'Video-to-video needs an uploaded source video.');
    const publicBase = db.setting('platform.publicUrl', '') || process.env.PUBLIC_URL || '';
    if (!publicBase) throw new ProviderError('configuration_required', 'Video-to-video provider mode needs PUBLIC_URL so the provider can fetch your uploaded video. Local editing works without it.', 503);
    body.video_url = `${publicBase.replace(/\/$/, '')}/api/uploads/files/${video.id}`;
    body.source_asset_id = video.id;
  }

  ctx.stage('submit', 'Submitting the job to the video provider', 32);
  const submit = await fetch(`${baseUrl}/videos/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${c.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!submit.ok) {
    const text = await submit.text().catch(() => '');
    if (submit.status === 401 || submit.status === 403) throw new ProviderError('authentication_failed', 'The video provider rejected the stored credentials.', 502);
    if (submit.status === 402) throw new ProviderError('provider_credits_exhausted', 'The video provider reports exhausted credits or billing limits.', 402);
    if (submit.status === 429) throw new ProviderError('rate_limited', 'The video provider rate-limited this job.', 429);
    throw new ProviderError('service_unavailable', `Video provider submit failed (${submit.status}). ${text.slice(0, 300)}`, 502);
  }
  const submitted = await submit.json();
  let resultUrl = submitted?.url || submitted?.data?.[0]?.url || null;
  const remoteId = submitted?.id || submitted?.data?.[0]?.id || null;

  if (!resultUrl) {
    if (!remoteId) throw new ProviderError('bad_provider_response', 'The video provider did not return a job id or a result URL.', 502);
    ctx.stage('render', `Waiting for the provider to render video ${remoteId}`, 45);
    const deadline = Date.now() + 12 * 60 * 1000;
    let lastState = 'queued';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 4000));
      const poll = await fetch(`${baseUrl}/videos/${encodeURIComponent(remoteId)}`, { headers: { Authorization: `Bearer ${c.apiKey}` } });
      if (!poll.ok) throw new ProviderError('service_unavailable', `Video provider poll failed (${poll.status}).`, 502);
      const state = await poll.json();
      lastState = state?.status || lastState;
      const artifacts = state?.artifacts || state?.data || [];
      resultUrl = state?.url || artifacts?.[0]?.url || artifacts?.[0]?.url?.split('"url":"')?.[1]?.split('"')[0] || null;
      if (resultUrl || state?.status === 'completed' || state?.status === 'succeeded') break;
      if (state?.status === 'failed' || state?.status === 'error') throw new ProviderError('provider_failed', `Video provider failed the job: ${state?.error?.message || state?.error || 'unknown error'}`, 502);
      ctx.progress(45, `Provider state: ${lastState}`);
    }
    if (!resultUrl) throw new ProviderError('provider_timeout', 'The video provider did not finish within the waiting window.', 504);
  }

  ctx.stage('download', 'Downloading the generated video', 85);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4 * 60 * 1000);
  let videoBuf;
  try {
    const download = await fetch(resultUrl, { signal: controller.signal });
    if (!download.ok) throw new ProviderError('service_unavailable', `Generated video download failed (${download.status}).`, 502);
    videoBuf = Buffer.from(await download.arrayBuffer());
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError('service_unavailable', `Could not download the generated video: ${err.message}`, 502);
  } finally { clearTimeout(timer); }

  const assetId = id('vid_');
  const filePath = path.join(PATHS.generated, `${assetId}.mp4`);
  fs.writeFileSync(filePath, videoBuf);
  const asset = {
    id: assetId, userId: user.id, kind: 'video', filename: path.basename(filePath), originalName: `generated-${assetId}.mp4`,
    path: filePath, sizeBytes: fs.statSync(filePath).size, mime: 'video/mp4', scope: 'generated',
    meta: { mode, jobId: job.id, prompt: prompt.slice(0, 2000), refined }, createdAt: now(), deletedAt: null,
  };
  db.insert('assets', asset);
  logActivity(user.id, 'video', `Generated video (${mode})`);
  return { assets: [{ id: asset.id, url: `/api/uploads/files/${asset.id}`, filename: asset.filename, sizeBytes: asset.sizeBytes, mime: asset.mime }], mode, refined, promptUsed: prompt.slice(0, 4000), provider: 'video' };
});

export function videoRouter() {
  const router = express.Router();
  const MB = 1024 * 1024;

  router.get('/status', (req, res) => {
    const plan = planFor(req.user.plan);
    const costs = creditCosts();
    res.json({
      ...videoStatus(),
      modes: [
        { key: 'text-to-video', label: 'Text → video', needsProvider: true, credits: costs.video_generation },
        { key: 'image-to-video', label: 'Image → video', needsProvider: true, credits: costs.video_generation },
        { key: 'video-to-video', label: 'Video → video', needsProvider: true, credits: costs.video_generation },
      ],
      actions: ['edit', 'enhance', 'merge', 'blur-background', 'trim', 'transcode'].map((key) => ({ key, label: key.replace('-', ' '), needsProvider: false, credits: costs.video_edit })),
      limits: {
        maxFiles: plan.maxUploadFiles,
        maxVideoMB: Math.floor((plan.maxUploadBytes * 2) / MB),
        maxImageMB: Math.floor(plan.maxUploadBytes / MB),
        maxPromptWords: plan.maxPromptWords,
        chunkBytes: 8 * MB,
      },
    });
  });

  router.post('/edit', (req, res, next) => {
    try {
      const body = req.body || {};
      const action = String(body.action || 'edit');
      if (!body.inputAssetId) throw new HttpError(400, 'missing_input', 'Select an uploaded video first.');
      assetPath(req.user, body.inputAssetId, ['video', 'audio']);
      if (!ffmpegAvailable()) throw new HttpError(503, 'ffmpeg_unavailable', 'ffmpeg is not available in this runtime.');
      const cost = creditCosts().video_edit;
      const job = createJob(req.user, 'video_edit', `Video · ${action}`, cost, {
        words: countWords(body.operations?.subtitlesText || ''), files: 1,
        totalBytes: db.get('assets', body.inputAssetId)?.sizeBytes || 0,
        payload: { action, inputAssetId: body.inputAssetId, operations: body.operations || {} },
      });
      res.status(202).json({ job });
    } catch (err) { next(err); }
  });

  router.post('/generate', (req, res, next) => {
    try {
      const body = req.body || {};
      const mode = String(body.mode || 'text-to-video');
      if (!['text-to-video', 'image-to-video', 'video-to-video'].includes(mode)) throw new HttpError(400, 'bad_mode', 'Unknown video generation mode.');
      const prompt = String(body.prompt || '').trim();
      if (!prompt) throw new HttpError(400, 'missing_prompt', 'Describe the video you want.');
      const c = providerConfig('video');
      if (!c.configured) throw new HttpError(503, 'configuration_required', 'Video generation needs VIDEO_API_KEY and VIDEO_BASE_URL in Settings → Environment variables or Admin → API keys. Local editing works without a key.');
      const cost = creditCosts().video_generation;
      const job = createJob(req.user, 'video_generate', `Video · ${mode}`, cost, {
        words: countWords(prompt), files: (body.referenceAssetIds || []).length, totalBytes: 0,
        payload: { mode, prompt, duration: body.duration, size: body.size, referenceAssetIds: body.referenceAssetIds || [], model: body.model || null },
      });
      res.status(202).json({ job });
    } catch (err) { next(err); }
  });

  return router;
}
