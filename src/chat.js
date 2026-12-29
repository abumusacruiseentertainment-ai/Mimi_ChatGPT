import express from 'express';
import { db, creditCosts, logActivity, providerConfig } from './config.js';
import { chargeUser, refundUser } from './credits.js';
import { ProviderError, chatComplete, chatStream, chunkText, llmConfig, needsStagedProcessing, runStaged } from './ai.js';
import { extractText } from './files.js';
import { HttpError, countWords, id, now, sseInit, sseSend } from './util.js';

const SYSTEM_BASE = [
  'You are MINI CHATGPT, an advanced, independent AI assistant.',
  'Answer in depth and follow every instruction the user gives. Never truncate output because of length budgets;',
  'use clear structure (Markdown headings, lists, tables, code blocks) and show your reasoning steps when useful.',
  'When mathematical work is required, compute carefully and show the derivation. When you are unsure of a fact, say so.',
].join(' ');

function ownedConversation(user, convoId) {
  const convo = db.get('conversations', convoId);
  if (!convo || convo.userId !== user.id) throw new HttpError(404, 'not_found', 'Conversation not found.');
  return convo;
}

function ownedProject(user, projectId) {
  if (!projectId) return null;
  const project = db.get('projects', projectId);
  if (!project || project.userId !== user.id) throw new HttpError(404, 'not_found', 'Project not found.');
  return project;
}

function conversationMessages(convoId) {
  return db.find('messages', (m) => m.conversationId === convoId).sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
}

function addMessage(convo, patch) {
  const seq = db.nextCounter(`msg_${convo.id}`, 0);
  const message = {
    id: id('msg_'),
    conversationId: convo.id,
    userId: convo.userId,
    seq,
    role: 'user',
    content: '',
    provider: null,
    model: null,
    words: 0,
    credits: 0,
    staged: false,
    attachments: [],
    meta: {},
    createdAt: now(),
    ...patch,
  };
  db.insert('messages', message);
  db.update('conversations', convo.id, { updatedAt: now() });
  return message;
}

function touchConversation(convo, title) {
  const patch = { updatedAt: now() };
  if (title && (!convo.title || convo.title === 'New conversation')) patch.title = title.slice(0, 120);
  db.update('conversations', convo.id, patch);
}

function systemPrompt(convo) {
  const parts = [SYSTEM_BASE];
  const project = convo.projectId ? db.get('projects', convo.projectId) : null;
  if (project?.name) parts.push(`\nActive project: "${project.name}".`);
  if (project?.memory) parts.push(`\nProject memory (facts the user wants you to retain):\n${project.memory}`);
  if (convo.memory) parts.push(`\nConversation memory:\n${convo.memory}`);
  return parts.join('\n');
}

async function gatherAttachmentContext(user, attachmentIds = [], { includeImages = true } = {}) {
  const texts = [];
  const images = [];
  const attachments = [];
  for (const assetId of (attachmentIds || []).slice(0, 30)) {
    const asset = db.get('assets', assetId);
    if (!asset || asset.userId !== user.id) continue;
    const meta = { id: asset.id, filename: asset.filename, kind: asset.kind, sizeBytes: asset.sizeBytes, mime: asset.mime };
    attachments.push(meta);
    if (asset.kind === 'image') {
      if (includeImages && asset.path && asset.sizeBytes <= 4 * 1024 * 1024) {
        images.push({ ...meta, path: asset.path });
      }
      continue;
    }
    try {
      const { text, warning } = await extractText(asset.path, asset.filename, asset.mime);
      if (text && text.trim()) {
        texts.push(`--- BEGIN FILE: ${asset.filename} (${countWords(text)} words) ---\n${text}\n--- END FILE: ${asset.filename} ---`);
      } else if (warning) {
        texts.push(`--- FILE: ${asset.filename}: ${warning} ---`);
      }
    } catch (err) {
      texts.push(`--- FILE: ${asset.filename}: text extraction failed (${err.message}) ---`);
    }
  }
  return { texts, images, attachments };
}

function visionContent(text, images) {
  if (!images.length) return text;
  const content = [{ type: 'text', text }];
  for (const img of images) {
    const b64 = Buffer.from(require('node:fs').readFileSync(img.path)).toString('base64');
    content.push({ type: 'image_url', image_url: { url: `data:${img.mime || 'image/png'};base64,${b64}` } });
  }
  return content;
}

function startInlineJob(user, kind, title, { words, files, totalBytes, meta = {} }) {
  const job = {
    id: id('job_'), userId: user.id, kind, title, status: 'running', stage: 'Starting', progress: 0,
    words, files, totalBytes, etaSeconds: null,
    steps: [{ at: now(), title: 'Started', status: 'completed' }],
    error: null, result: null, meta, charge: null, createdAt: now(), startedAt: now(), updatedAt: now(),
  };
  db.insert('jobs', job);
  return {
    job,
    update(patch) { Object.assign(job, patch, { updatedAt: now() }); db.update('jobs', job.id, { ...patch, updatedAt: job.updatedAt }); },
    finish(result) {
      Object.assign(job, { status: 'completed', progress: 100, stage: 'Completed', result, finishedAt: now(), etaSeconds: 0, updatedAt: now() });
      job.steps.push({ at: now(), title: 'Completed', status: 'completed' });
      db.update('jobs', job.id, { status: 'completed', progress: 100, stage: 'Completed', result, finishedAt: job.finishedAt, steps: job.steps, updatedAt: now() });
    },
    fail(err) {
      Object.assign(job, { status: 'failed', stage: 'Failed', error: { code: err.code || 'failed', message: err.message }, finishedAt: now(), updatedAt: now() });
      job.steps.push({ at: now(), title: 'Failed', status: 'failed', detail: err.message });
      db.update('jobs', job.id, { status: 'failed', stage: 'Failed', error: job.error, finishedAt: job.finishedAt, steps: job.steps, updatedAt: now() });
    },
  };
}

/** Streams an assistant reply for the given conversation. Returns nothing; all output goes over SSE. */
async function streamReply({ req, res, convo, userMessage, corpus, attachments, staged, inlineJob }) {
  const history = conversationMessages(convo.id);
  const costs = creditCosts();
  const priorUser = userMessage;
  const messages = [];
  messages.push({ role: 'system', content: systemPrompt(convo) });
  for (const msg of history) {
    if (msg.id === userMessage.id) continue;
    if (msg.role === 'user') messages.push({ role: 'user', content: msg.content });
    else if (msg.role === 'assistant') messages.push({ role: 'assistant', content: msg.content });
  }

  const userText = corpus.text
    ? `${userMessage.content}\n\nAttached material provided by the user:\n${corpus.text}`
    : userMessage.content;

  const images = corpus.images || [];
  let finalText = '';
  let model = null;
  let provider = 'llm';

  if (staged) {
    // High-capacity path: analyse segments, consolidate, then synthesise.
    const segments = chunkText(userText, Number(db.setting('llm.chunkChars', 48000)));
    if (inlineJob) inlineJob.update({ 'meta.totalSegments': segments.length, meta: { ...(inlineJob.job.meta || {}), totalSegments: segments.length } });
    sseSend(res, 'stage', { stage: 'segment', label: `Processing ${segments.length} segments from ${countWords(userText)} words` });
    const instruction = userMessage.content.slice(0, 20000);
    const cache = (inlineJob?.job?.meta?.cache) || {};
    inlineJob?.update({ meta: { ...(inlineJob.job.meta || {}), cache } });
    const result = await runStaged({
      text: userText,
      instruction,
      system: systemPrompt(convo),
      cache,
      onStage: (stage, label) => sseSend(res, 'stage', { stage, label }),
      onProgress: (done, total) => {
        const pct = Math.round((done / Math.max(1, total)) * 85);
        sseSend(res, 'progress', { stage: 'segment', done, total, percent: pct });
        inlineJob?.update({ progress: pct, meta: { ...(inlineJob.job.meta || {}), doneSegments: done, totalSegments: total } });
      },
    });
    finalText = result.text;
    model = result.model;
    sseSend(res, 'token', { text: finalText });
  } else if (images.length && !corpus.text && !needsStagedProcessing(userText)) {
    // Vision path
    const content = visionContent(userText, images);
    messages.push({ role: 'user', content });
    const result = await chatComplete({ messages, maxTokens: 4000, temperature: 0.5 });
    finalText = result.text;
    model = result.model;
    sseSend(res, 'token', { text: finalText });
  } else {
    messages.push({ role: 'user', content: userText });
    const result = await chatStream({
      messages,
      onToken: (token) => sseSend(res, 'token', { text: token }),
      maxTokens: 6000,
    });
    finalText = result.text;
    model = result.model;
  }

  if (!finalText.trim()) throw new ProviderError('empty_response', 'The AI provider returned an empty response.', 502);

  const assistant = addMessage(convo, {
    role: 'assistant',
    content: finalText,
    provider,
    model,
    words: countWords(finalText),
    credits: userMessage.credits,
    staged: Boolean(staged),
    meta: { replyTo: userMessage.id, promptWords: countWords(userText), attachments: attachments.length },
  });
  touchConversation(convo);
  logActivity(convo.userId, 'chat', `AI reply in "${convo.title}" (${countWords(finalText)} words)`);
  sseSend(res, 'done', { message: assistant, userMessage, credits: { charged: userMessage.credits } });
}

export function chatRouter() {
  const router = express.Router();

  /* ---------------- projects ---------------- */
  router.get('/projects', (req, res) => {
    const projects = db.find('projects', (p) => p.userId === req.user.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((p) => ({
        ...p,
        conversationCount: db.find('conversations', (c) => c.projectId === p.id).length,
      }));
    res.json({ projects });
  });

  router.post('/projects', (req, res, next) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return next(new HttpError(400, 'missing_name', 'Give the project a name.'));
    const project = { id: id('prj_'), userId: req.user.id, name: name.slice(0, 100), memory: String(req.body?.memory || ''), createdAt: now() };
    db.insert('projects', project);
    res.status(201).json({ project });
  });

  router.patch('/projects/:id', (req, res, next) => {
    const project = ownedProject(req.user, req.params.id);
    if (!project) return next(new HttpError(404, 'not_found', 'Project not found.'));
    const patch = {};
    if (typeof req.body?.name === 'string' && req.body.name.trim()) patch.name = req.body.name.trim().slice(0, 100);
    if (typeof req.body?.memory === 'string') patch.memory = req.body.memory.slice(0, 20000);
    db.update('projects', project.id, patch);
    res.json({ project: db.get('projects', project.id) });
  });

  router.delete('/projects/:id', (req, res, next) => {
    const project = ownedProject(req.user, req.params.id);
    if (!project) return next(new HttpError(404, 'not_found', 'Project not found.'));
    for (const convo of db.find('conversations', (c) => c.projectId === project.id && c.userId === req.user.id)) {
      db.update('conversations', convo.id, { projectId: null });
    }
    db.remove('projects', project.id);
    res.json({ ok: true });
  });

  /* ---------------- conversations ---------------- */
  router.get('/conversations', (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const projectId = req.query.project || null;
    let convos = db.find('conversations', (c) => c.userId === req.user.id && (!projectId || c.projectId === projectId));
    if (q) {
      const matchingIds = new Set(db.find('messages', (m) => m.userId === req.user.id && String(m.content).toLowerCase().includes(q)).map((m) => m.conversationId));
      convos = convos.filter((c) => matchingIds.has(c.id) || String(c.title).toLowerCase().includes(q));
    }
    const list = convos.sort((a, b) => b.updatedAt - a.updatedAt).map((c) => ({
      id: c.id, title: c.title, projectId: c.projectId || null, createdAt: c.createdAt, updatedAt: c.updatedAt,
      messageCount: db.find('messages', (m) => m.conversationId === c.id).length,
    }));
    res.json({ conversations: list });
  });

  router.post('/conversations', (req, res, next) => {
    const project = ownedProject(req.user, req.body?.projectId);
    const convo = {
      id: id('cnv_'), userId: req.user.id, title: String(req.body?.title || 'New conversation').slice(0, 120),
      projectId: project?.id || null, memory: '', createdAt: now(), updatedAt: now(),
    };
    db.insert('conversations', convo);
    res.status(201).json({ conversation: convo });
  });

  router.get('/conversations/:id', (req, res, next) => {
    try {
      const convo = ownedConversation(req.user, req.params.id);
      // Strip internal cache details before returning messages.
      const messages = conversationMessages(convo.id).map((m) => ({ ...m, meta: { ...m.meta, cache: undefined } }));
      res.json({ conversation: convo, messages });
    } catch (err) { next(err); }
  });

  router.patch('/conversations/:id', (req, res, next) => {
    try {
      const convo = ownedConversation(req.user, req.params.id);
      const patch = {};
      if (typeof req.body?.title === 'string' && req.body.title.trim()) patch.title = req.body.title.trim().slice(0, 120);
      if (typeof req.body?.memory === 'string') patch.memory = req.body.memory.slice(0, 20000);
      if ('projectId' in (req.body || {})) {
        const project = ownedProject(req.user, req.body.projectId);
        patch.projectId = project?.id || null;
      }
      patch.updatedAt = now();
      db.update('conversations', convo.id, patch);
      res.json({ conversation: db.get('conversations', convo.id) });
    } catch (err) { next(err); }
  });

  router.delete('/conversations/:id', (req, res, next) => {
    try {
      const convo = ownedConversation(req.user, req.params.id);
      db.removeWhere('messages', (m) => m.conversationId === convo.id);
      db.remove('conversations', convo.id);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  /* ---------------- sending messages (streaming) ---------------- */
  router.post('/conversations/:id/messages', async (req, res) => {
    const convo = ownedConversation(req.user, req.params.id);
    const body = req.body || {};
    let content = String(body.content ?? '');
    const attachmentIds = Array.isArray(body.attachmentIds) ? body.attachmentIds : [];
    const editMessageId = body.editMessageId || null;
    const regenerateMessageId = body.regenerateMessageId || null;

    if (!content.trim() && !attachmentIds.length) throw new HttpError(400, 'empty_message', 'Write a message or attach a file.');

    sseInit(res);
    let charged = 0;
    let chargeBucket = 'chat';
    let inlineJob = null;
    try {
      // Provider availability is checked before any credits move.
      llmConfig();

      /* --- regenerate: replace an assistant reply --- */
      if (regenerateMessageId) {
        const all = conversationMessages(convo.id);
        const target = all.find((m) => m.id === regenerateMessageId && m.role === 'assistant');
        if (!target) throw new HttpError(404, 'not_found', 'Message to regenerate was not found.');
        const after = all.filter((m) => m.seq > target.seq);
        for (const m of [target, ...after]) db.remove('messages', m.id);
        const history = conversationMessages(convo.id);
        const lastUser = [...history].reverse().find((m) => m.role === 'user');
        if (!lastUser) throw new HttpError(400, 'nothing_to_regenerate', 'No user message precedes that reply.');
        // restore the user's credits for this reply before re-charging
        if (target.credits) refundUser(req.user.id, 'chat', target.credits, 'Regenerate: prior reply credit restored');
        content = lastUser.content;
        const ctx = await gatherAttachmentContext(req.user, (lastUser.attachments || []).map((a) => a.id));
        const corpus = { text: ctx.texts.join('\n\n'), images: ctx.images };
        const staged = needsStagedProcessing(`${content}\n${corpus.text}`);
        const costs = creditCosts();
        const segments = staged ? chunkText(`${content}\n${corpus.text}`, Number(db.setting('llm.chunkChars', 48000))).length : 0;
        charged = costs.chat_message + segments * costs.staged_part;
        chargeUser(req.user, chargeBucket, charged, 'Chat reply (regenerated)');
        if (staged) inlineJob = startInlineJob(req.user, 'chat_staged', `Staged chat reply: ${convo.title}`, { words: countWords(corpus.text), files: ctx.attachments.length, totalBytes: 0, meta: {} });
        lastUser.credits = charged;
        db.update('messages', lastUser.id, { credits: charged });
        await streamReply({ req, res, convo, userMessage: lastUser, corpus, attachments: ctx.attachments, staged, inlineJob });
        if (inlineJob) inlineJob.finish({ replyMessageId: 'see conversation' });
        sseSend(res, 'end', { ok: true });
        return res.end();
      }

      /* --- edit + resend --- */
      if (editMessageId) {
        const all = conversationMessages(convo.id);
        const target = all.find((m) => m.id === editMessageId && m.role === 'user');
        if (!target) throw new HttpError(404, 'not_found', 'Message to edit was not found.');
        for (const m of all.filter((m) => m.seq > target.seq)) db.remove('messages', m.id);
        db.update('messages', target.id, { content, createdAt: now(), edited: true });
        sseSend(res, 'user', { message: { ...target, content } });
        const ctx = await gatherAttachmentContext(req.user, (target.attachments || []).map((a) => a.id));
        const corpus = { text: ctx.texts.join('\n\n'), images: ctx.images };
        const combined = `${content}\n${corpus.text}`;
        const staged = needsStagedProcessing(combined);
        const costs = creditCosts();
        const segments = staged ? chunkText(combined, Number(db.setting('llm.chunkChars', 48000))).length : 0;
        charged = costs.chat_message + segments * costs.staged_part;
        chargeUser(req.user, chargeBucket, charged, 'Chat reply (edited prompt)');
        if (staged) inlineJob = startInlineJob(req.user, 'chat_staged', `Staged chat reply: ${convo.title}`, { words: countWords(combined), files: ctx.attachments.length, totalBytes: target.attachments?.reduce((s, a) => s + (a.sizeBytes || 0), 0) || 0, meta: {} });
        db.update('messages', target.id, { credits: charged });
        target.credits = charged;
        touchConversation(convo);
        await streamReply({ req, res, convo, userMessage: target, corpus, attachments: ctx.attachments, staged, inlineJob });
        if (inlineJob) inlineJob.finish({});
        sseSend(res, 'end', { ok: true });
        return res.end();
      }

      /* --- normal new message --- */
      const isFirst = conversationMessages(convo.id).length === 0;
      const userCreditsEstimate = (() => {
        const ctxWords = countWords(content);
        return ctxWords > Number(db.setting('llm.stageWordThreshold', 6000)) ? 999 : 0;
      })();
      // Charge the base cost up-front; staged segments are charged before the job starts.
      const ctx = await gatherAttachmentContext(req.user, attachmentIds);
      const corpus = { text: ctx.texts.join('\n\n'), images: ctx.images };
      const combined = `${content}\n${corpus.text}`;
      const staged = needsStagedProcessing(combined);
      const costs = creditCosts();
      const segments = staged ? chunkText(combined, Number(db.setting('llm.chunkChars', 48000))).length : 0;
      charged = costs.chat_message + segments * costs.staged_part;
      chargeUser(req.user, chargeBucket, charged, staged ? `Long-form chat reply (${segments} staged segments)` : 'Chat reply');

      const userMessage = addMessage(convo, {
        role: 'user', content, words: countWords(content), credits: charged, attachments: ctx.attachments,
      });
      touchConversation(convo, content.replace(/\s+/g, ' ').trim());
      if (isFirst) db.update('conversations', convo.id, { title: content.replace(/\s+/g, ' ').trim().slice(0, 120) || convo.title });
      sseSend(res, 'user', { message: userMessage, credits: { charged } });
      if (staged) {
        inlineJob = startInlineJob(req.user, 'chat_staged', `Staged chat reply (${countWords(combined)} words)`, {
          words: countWords(combined), files: ctx.attachments.length,
          totalBytes: ctx.attachments.reduce((s, a) => s + (a.sizeBytes || 0), 0), meta: {},
        });
        sseSend(res, 'job', { jobId: inlineJob.job.id, words: countWords(combined), segments });
      }
      await streamReply({ req, res, convo, userMessage, corpus, attachments: ctx.attachments, staged, inlineJob });
      if (inlineJob) inlineJob.finish({});
      sseSend(res, 'end', { ok: true });
      res.end();
    } catch (err) {
      if (charged && chargeBucket === 'chat') {
        refundUser(req.user.id, chargeBucket, charged, 'Refund: chat request failed');
      }
      if (inlineJob) inlineJob.fail(err);
      const code = err.code || (err.status === 402 ? 'insufficient_credits' : 'chat_failed');
      if (!res.headersSent) throw err;
      sseSend(res, 'error', { code, message: err.message || 'Chat failed', status: err.status || 500 });
      sseSend(res, 'end', { ok: false });
      res.end();
    }
  });

  return router;
}
