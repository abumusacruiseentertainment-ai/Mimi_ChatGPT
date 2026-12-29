import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, creditCosts, logActivity, PATHS, planFor } from './config.js';
import { ProviderError, chatComplete, llmConfig, runStaged } from './ai.js';
import { createJob, registerHandler } from './jobs.js';
import { extractText } from './files.js';
import { HttpError, countWords, id, now } from './util.js';

export const BUILDER_ACTIONS = {
  generate: { label: 'Generate application', creditKey: 'builder_generate' },
  repair: { label: 'Repair application', creditKey: 'builder_repair' },
  extend: { label: 'Extend application', creditKey: 'builder_generate' },
};

function projectFor(userId, projectId) {
  const project = db.get('builderProjects', projectId);
  if (!project || project.userId !== userId) throw new HttpError(404, 'not_found', 'Builder project not found.');
  return project;
}

export function publicProject(project, withFiles = false) {
  if (!project) return null;
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    framework: project.framework,
    status: project.status,
    version: project.version,
    previewUrl: `/api/builder/projects/${project.id}/preview/index.html`,
    published: Boolean(project.published),
    publishedSlug: project.publishedSlug || null,
    publicUrl: project.published ? `/apps/${project.publishedSlug}/index.html` : null,
    files: withFiles ? project.files : (project.files || []).map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content || '', 'utf8') })),
    versions: (project.versions || []).map((v) => ({ version: v.version, note: v.note, createdAt: v.createdAt, files: (v.files || []).map((f) => f.path) })),
    deployStatus: project.deployStatus || 'not_published',
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

const SYSTEM_PROMPT = `You are the MINI CHATGPT application builder. You generate complete, working, self-contained web applications.
Return ONLY valid JSON of the shape:
{"projectName":"string","framework":"static|node","summary":"string","files":[{"path":"index.html","content":"..."}],"runInstructions":"string"}
Rules:
- Always include index.html at the project root. It must be runnable standalone in a browser (inline CSS/JS or relative assets).
- For node projects also include server.js (Express, listens on process.env.PORT || 3000, binds 0.0.0.0) and package.json.
- Never include secrets or API keys. Never reference localhost-only absolute paths.
- Preserve every requirement from the brief; if the brief is long, implement all listed features.`;

function parseProjectJson(text) {
  const raw = String(text || '').trim();
  let candidate = raw;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) candidate = candidate.slice(start, end + 1);
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new ProviderError('bad_builder_output', 'The AI provider did not return a structured application definition.', 502);
  }
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  if (!files.length) throw new ProviderError('empty_builder_output', 'The AI provider returned an application without any files.', 502);
  return {
    projectName: String(parsed.projectName || '').slice(0, 80),
    framework: String(parsed.framework || 'static').slice(0, 20),
    summary: String(parsed.summary || '').slice(0, 2000),
    runInstructions: String(parsed.runInstructions || '').slice(0, 2000),
    files: files
      .filter((f) => f && typeof f.path === 'string' && typeof f.content === 'string')
      .map((f) => ({
        path: f.path.replace(/^\/+/, '').replace(/\.\./g, '_'),
        content: f.content,
      })),
  };
}

async function buildJob(ctx) {
  const { job } = ctx;
  const payload = job.payload || {};
  const action = payload.action || 'generate';
  const project = payload.projectId ? db.get('builderProjects', payload.projectId) : null;
  if (payload.projectId && !project) throw new HttpError(404, 'not_found', 'Builder project not found.');
  const instruction = String(payload.instruction || '').slice(0, 5_000_000);
  if (!instruction.trim()) throw new HttpError(400, 'missing_instruction', 'Describe the application you want.');

  ctx.stage('brief', 'Understanding the application brief', 6);
  let briefNotes = '';
  if (countWords(instruction) > Number(db.setting('llm.stageWordThreshold', 6000))) {
    ctx.stage('analyse', 'Long brief detected — analysing it in staged segments', 10);
    const brief = await runStaged({
      text: instruction,
      instruction: 'Produce a complete requirements specification for building the requested application. Preserve every feature, page, endpoint, data field and constraint.',
      cache: ctx.meta().segmentCache || {},
      onProgress: (done, total) => ctx.progress(10 + Math.round((done / Math.max(1, total)) * 25), `Analysing brief ${done}/${total}`),
      onStage: (_, label) => ctx.stage('analyse', label),
    });
    briefNotes = brief.text;
    ctx.setMeta({ segmentCache: { partials: (ctx.meta().segmentCache?.partials || []) } });
  }

  ctx.stage('generate', 'Generating application source code', 42);
  const existingFiles = (project?.files || []).map((f) => `${f.path}:\n\`\`\`\n${f.content.slice(0, 4000)}\n\`\`\``).join('\n\n').slice(0, 40000);
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: [
        action === 'generate' ? 'Build a brand-new application satisfying this brief.' : `${action === 'repair' ? 'Repair' : 'Extend'} the existing application. Preserve every working feature.`,
        briefNotes ? `Requirements specification:\n${briefNotes}` : '',
        existingFiles ? `Current project files:\n${existingFiles}` : '',
        `User brief:\n${instruction.slice(0, 20000)}`,
      ].filter(Boolean).join('\n\n'),
    },
  ];
  const generation = await chatComplete({ messages, maxTokens: 8000, temperature: 0.3 });
  const parsed = parseProjectJson(generation.text);
  ctx.stage('write', 'Writing project files and version snapshot', 82);

  const now_ = now();
  const files = parsed.files.concat(
    parsed.framework === 'static' && !parsed.files.some((f) => f.path === '404.html')
      ? []
      : [],
  );
  const version = (project?.version || 0) + 1;
  const versions = project?.versions || [];
  if (project) {
    versions.push({ version: project.version, files: project.files, note: project.lastNote || 'Snapshot', createdAt: now_ });
    if (versions.length > 12) versions.splice(0, versions.length - 12);
  }
  const data = {
    name: parsed.projectName || project?.name || 'Untitled application',
    description: parsed.summary || project?.description || '',
    framework: parsed.framework || 'static',
    files,
    version,
    versions,
    lastNote: `${action}: ${instruction.slice(0, 120)}`,
    runInstructions: parsed.runInstructions || project?.runInstructions || '',
    status: 'ready',
    updatedAt: now_,
  };
  let saved;
  if (project) {
    saved = db.update('builderProjects', project.id, data);
  } else {
    saved = db.insert('builderProjects', {
      id: id('prj_'),
      userId: job.userId,
      published: false,
      publishedSlug: null,
      deployStatus: 'not_published',
      createdAt: now_,
      ...data,
    });
  }
  logActivity(job.userId, 'builder', `${BUILDER_ACTIONS[action]?.label || action}: ${saved.name} v${version}`);
  return {
    projectId: saved.id,
    name: saved.name,
    framework: saved.framework,
    version,
    summary: parsed.summary,
    runInstructions: parsed.runInstructions,
    files: files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content, 'utf8') })),
    previewUrl: `/api/builder/projects/${saved.id}/preview/index.html`,
    model: generation.model,
  };
}

registerHandler('builder', buildJob);

function serveProjectFile(project, relPath, res) {
  const normalized = String(relPath || 'index.html').replace(/^\/+/, '');
  if (normalized.includes('..')) throw new HttpError(400, 'bad_path', 'Invalid file path.');
  let file = (project.files || []).find((f) => f.path === normalized);
  if (!file && !path.extname(normalized)) file = (project.files || []).find((f) => f.path === `${normalized}/index.html`);
  if (!file) file = (project.files || []).find((f) => f.path === 'index.html' && normalized === 'index.html');
  if (!file) throw new HttpError(404, 'not_found', 'File not found in this project.');
  const ext = path.extname(file.path).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
  };
  res.setHeader('Content-Type', types[ext] || 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Preview runs untrusted generated markup in a sandboxed origin.
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'self'; base-uri 'none'; form-action 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.content);
}

export function publishedAppsRouter() {
  const router = express.Router();
  router.get('/:slug/{*splat}', (req, res, next) => {
    try {
      const project = db.findOne('builderProjects', (p) => p.published && p.publishedSlug === req.params.slug);
      if (!project) throw new HttpError(404, 'not_found', 'Published application not found.');
      const splat = req.params.splat;
      const rel = Array.isArray(splat) ? splat.join('/') : String(splat || 'index.html');
      serveProjectFile(project, rel || 'index.html', res);
    } catch (err) { next(err); }
  });
  return router;
}

export function builderRouter() {
  const router = express.Router();

  router.get('/costs', (_req, res) => {
    const costs = creditCosts();
    res.json({ actions: Object.fromEntries(Object.entries(BUILDER_ACTIONS).map(([k, v]) => [k, { label: v.label, credits: costs[v.creditKey] || 0 }])) });
  });

  router.get('/projects', (req, res) => {
    const projects = db.find('builderProjects', (p) => p.userId === req.user.id)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((p) => publicProject(p));
    res.json({ projects });
  });

  router.post('/projects', (req, res, next) => {
    try {
      const body = req.body || {};
      const action = String(body.action || 'generate');
      if (!BUILDER_ACTIONS[action]) throw new HttpError(400, 'bad_action', 'Unknown builder action.');
      const instruction = String(body.instruction || '');
      if (!instruction.trim()) throw new HttpError(400, 'missing_instruction', 'Describe the application you want to build.');
      llmConfig();
      let projectId = body.projectId || null;
      if (projectId) projectFor(req.user.id, projectId);
      else if (action !== 'generate') throw new HttpError(400, 'missing_project', 'Select an existing project for this action.');
      const costs = creditCosts();
      const words = countWords(instruction);
      const staged = words > Number(db.setting('llm.stageWordThreshold', 6000));
      const base = costs[BUILDER_ACTIONS[action].creditKey] || costs.builder_generate;
      const cost = base + (staged ? costs.staged_part * Math.ceil(words / 6000) : 0);
      const job = createJob(req.user, 'builder', `Builder · ${BUILDER_ACTIONS[action].label}`, cost, {
        words,
        files: 0,
        totalBytes: Buffer.byteLength(instruction, 'utf8'),
        payload: { action, instruction, projectId },
      });
      res.status(202).json({ job, credits: { charged: cost, estimated: true } });
    } catch (err) { next(err); }
  });

  router.get('/projects/:id', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      res.json({ project: publicProject(project, true) });
    } catch (err) { next(err); }
  });

  router.put('/projects/:id/files', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      const body = req.body || {};
      const rel = String(body.path || '').replace(/^\/+/, '');
      if (!rel || rel.includes('..')) throw new HttpError(400, 'bad_path', 'A valid file path is required.');
      const content = String(body.content ?? '');
      const files = [...(project.files || [])];
      const idx = files.findIndex((f) => f.path === rel);
      if (idx >= 0) files[idx] = { path: rel, content };
      else files.push({ path: rel, content });
      const versions = [...(project.versions || [])];
      versions.push({ version: project.version, files: project.files, note: `Manual edit: ${rel}`, createdAt: now() });
      if (versions.length > 12) versions.splice(0, versions.length - 12);
      const updated = db.update('builderProjects', project.id, { files, versions, version: project.version + 1, updatedAt: now(), lastNote: `Manual edit: ${rel}` });
      res.json({ project: publicProject(updated, true) });
    } catch (err) { next(err); }
  });

  router.post('/projects/:id/restore', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      const target = Number(req.body?.version);
      const snapshot = (project.versions || []).find((v) => v.version === target);
      if (!snapshot) throw new HttpError(404, 'not_found', 'Version not found.');
      const versions = [...(project.versions || [])];
      versions.push({ version: project.version, files: project.files, note: `Restored v${target}`, createdAt: now() });
      const updated = db.update('builderProjects', project.id, {
        files: snapshot.files, versions, version: project.version + 1, updatedAt: now(), lastNote: `Restored version ${target}`,
      });
      res.json({ project: publicProject(updated, true) });
    } catch (err) { next(err); }
  });

  router.post('/projects/:id/publish', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      if (!(project.files || []).some((f) => f.path === 'index.html')) throw new HttpError(400, 'not_publishable', 'The project needs an index.html file to be published.');
      const slug = project.publishedSlug || `${project.id.replace(/^prj_/, '')}`;
      const updated = db.update('builderProjects', project.id, {
        published: true, publishedSlug: slug, deployStatus: 'published', updatedAt: now(),
      });
      logActivity(req.user.id, 'builder', `Published ${project.name} at /apps/${slug}/index.html`);
      res.json({ project: publicProject(updated), url: `/apps/${slug}/index.html` });
    } catch (err) { next(err); }
  });

  router.post('/projects/:id/unpublish', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      const updated = db.update('builderProjects', project.id, { published: false, deployStatus: 'unpublished', updatedAt: now() });
      res.json({ project: publicProject(updated) });
    } catch (err) { next(err); }
  });

  router.delete('/projects/:id', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      db.remove('builderProjects', project.id);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  router.get('/projects/:id/preview/{*splat}', (req, res, next) => {
    try {
      const project = projectFor(req.user.id, req.params.id);
      const splat = req.params.splat;
      const rel = Array.isArray(splat) ? splat.join('/') : String(splat || 'index.html');
      serveProjectFile(project, rel || 'index.html', res);
    } catch (err) { next(err); }
  });

  return router;
}
