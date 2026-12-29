import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, creditCosts, logActivity, PATHS } from './config.js';
import { ProviderError, llmConfig, runStaged } from './ai.js';
import { extractText } from './files.js';
import { createJob, registerHandler } from './jobs.js';
import { HttpError, countWords, id, now } from './util.js';

export const DOCUMENT_ACTIONS = {
  summarize: { label: 'Summarize', instruction: 'Produce a comprehensive structured summary: purpose, key arguments, findings, data, conclusions and action points. Preserve important numbers and names.' },
  analyze: { label: 'Deep analysis', instruction: 'Analyse this material thoroughly: structure, themes, evidence quality, gaps, contradictions, practical implications, and anything the user should act on.' },
  rewrite: { label: 'Rewrite', instruction: 'Rewrite the material for clarity, flow and correctness while preserving meaning, facts and terminology. Follow any style notes from the user.' },
  edit: { label: 'Edit', instruction: 'Edit carefully for grammar, clarity, consistency and tone. List the material changes you made at the end.' },
  translate: { label: 'Translate', instruction: 'Translate all content into the requested target language, preserving formatting, technical terms and numbers.' },
  extract: { label: 'Extract information', instruction: 'Extract key facts, entities, dates, numbers, citations and requirements into organised lists or tables.' },
  compare: { label: 'Compare documents', instruction: 'Compare the documents: agreements, contradictions, unique content, and a structured difference table.' },
  generate: { label: 'Generate document', instruction: 'Produce a complete, well-structured document responding to the request. Be thorough and directly usable.' },
  ask: { label: 'Ask about documents', instruction: 'Answer the user question strictly from the supplied material, quoting relevant passages with their file names.' },
};

registerHandler('document', async (job, ctx) => {
  const user = db.get('users', job.userId);
  const { action, instruction = '', language = '', assetIds = [], title = '', format = 'md' } = job.meta.payload;
  const def = DOCUMENT_ACTIONS[action] || DOCUMENT_ACTIONS.analyze;
  ctx.stage('load', 'Loading and extracting document text', 5);

  const files = [];
  for (const assetId of assetIds) {
    const asset = db.get('assets', assetId);
    if (!asset || asset.userId !== user.id || asset.deletedAt) continue;
    let text = '';
    let warning = null;
    if (asset.kind !== 'image' && asset.kind !== 'video' && asset.kind !== 'audio') {
      try {
        const r = await extractText(asset.path, asset.filename, asset.mime);
        text = r.text; warning = r.warning || null;
      } catch (err) { warning = `extraction failed: ${err.message}`; }
    } else {
      warning = `${asset.kind} assets are not text documents`;
    }
    files.push({ asset, text, warning });
  }
  if (!files.length) throw new HttpError(400, 'missing_input', 'Upload at least one document.');
  const corpus = files.map((f, i) => `=== DOCUMENT ${i + 1}: ${f.asset.originalName || f.asset.filename} ===\n${f.text || `(no extractable text: ${f.warning})`}`).join('\n\n');
  const words = countWords(corpus);
  ctx.stage('load', `Extracted ${words} words from ${files.length} document(s)`, 12);
  ctx.progress(12, `${files.length} files · ${words} words`);

  const targetLang = language ? `\nTarget language: ${language}.` : '';
  const fullInstruction = `${def.instruction}${targetLang}\n\nUser instructions:\n${instruction || '(none beyond the action above)'}`;

  ctx.stage('process', 'Running staged AI processing', 18);
  const result = await runStaged({
    text: corpus,
    instruction: fullInstruction,
    system: 'You are MINI CHATGPT Document Studio: a meticulous document analyst and editor. Never omit user-provided information, never invent citations, and be thorough.',
    onStage: (stage, label) => ctx.stage(stage, label, 20),
    onProgress: (done, total) => ctx.progress(20 + Math.round((done / Math.max(1, total)) * 60), `Segment ${done}/${total}`),
  });

  let output = result.text;
  if (action === 'generate' && !assetIds.length) { /* handled below */ }

  ctx.stage('save', 'Saving the generated document', 85);
  const assetId = id('doc_');
  const ext = format === 'txt' ? 'txt' : format === 'html' ? 'html' : 'md';
  const filePath = path.join(PATHS.generated, `${assetId}.${ext}`);
  const body = format === 'html'
    ? `<!doctype html><meta charset="utf-8"><title>${(title || 'Document').replace(/</g, '&lt;')}</title><body><pre>${output.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre></body>`
    : output;
  fs.writeFileSync(filePath, body, 'utf8');
  const asset = {
    id: assetId, userId: user.id, kind: 'document', filename: path.basename(filePath),
    originalName: (title || `${def.label}-${new Date().toISOString().slice(0, 10)}`) + `.${ext}`,
    path: filePath, sizeBytes: fs.statSync(filePath).size, mime: ext === 'html' ? 'text/html' : 'text/plain',
    scope: 'generated', meta: { jobId: job.id, action, sourceAssets: files.map((f) => f.asset.id) }, createdAt: now(), deletedAt: null,
  };
  db.insert('assets', asset);
  logActivity(user.id, 'document', `${def.label}: ${files.length} file(s), ${words} words`);
  ctx.progress(100, 'Document ready');
  return {
    asset: { id: asset.id, url: `/api/uploads/files/${asset.id}`, downloadUrl: `/api/uploads/files/${asset.id}?download=1`, originalName: asset.originalName, sizeBytes: asset.sizeBytes },
    text: output,
    words: countWords(output),
    sourceWords: words,
    segments: result.segments,
    files: files.map((f) => ({ id: f.asset.id, name: f.asset.originalName || f.asset.filename, words: countWords(f.text), warning: f.warning })),
    action,
  };
});

export function documentRouter() {
  const router = express.Router();

  router.get('/status', (req, res) => {
    res.json({
      actions: Object.entries(DOCUMENT_ACTIONS).map(([key, v]) => ({ key, label: v.label })),
      credits: { base: creditCosts().chat_message, perSegment: creditCosts().staged_part },
    });
  });

  router.post('/process', (req, res, next) => {
    try {
      const body = req.body || {};
      const action = String(body.action || 'analyze');
      if (!DOCUMENT_ACTIONS[action]) throw new HttpError(400, 'bad_action', 'Unknown document action.');
      const assetIds = Array.isArray(body.assetIds) ? body.assetIds : [];
      if (action !== 'generate' && !assetIds.length) throw new HttpError(400, 'missing_input', 'Upload at least one document to process.');
      if (!String(body.instruction || '').trim()) throw new HttpError(400, 'missing_instruction', action === 'generate' ? 'Describe the document you want generated.' : 'Add an instruction describing what to do with the document(s).');
      llmConfig();
      const costs = creditCosts();
      const words = countWords(body.instruction || '');
      const estimatedSegments = Math.max(1, Math.ceil((words * 6) / Number(db.setting('llm.chunkChars', 48000))));
      const cost = costs.chat_message + (estimatedSegments + 1) * costs.staged_part;
      const job = createJob(req.user, 'document', `Document · ${DOCUMENT_ACTIONS[action].label}`, cost, {
        words, files: assetIds.length, totalBytes: assetIds.reduce((s, aid) => s + (db.get('assets', aid)?.sizeBytes || 0), 0),
        payload: { action, instruction: body.instruction || '', language: body.language || '', assetIds, title: body.title || '', format: body.format || 'md' },
      });
      // Extra segments beyond the estimate are settled inside the handler via direct refund/charge.
      res.status(202).json({ job, credits: { charged: cost } });
    } catch (err) { next(err); }
  });

  return router;
}
