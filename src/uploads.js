import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, logActivity, PATHS, planFor } from './config.js';
import { HttpError, id, now, safeFileName } from './util.js';

const MB = 1024 * 1024;

export const UPLOAD_KINDS = {
  image: { label: 'Images', mimes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'], exts: ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'], maxBytes: 50 * MB },
  video: { label: 'Video', mimes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/avi'], exts: ['.mp4', '.webm', '.mov', '.mkv', '.avi'], maxBytes: 2048 * MB },
  audio: { label: 'Audio', mimes: ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/m4a', 'audio/mp4', 'audio/flac'], exts: ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac'], maxBytes: 500 * MB },
  document: { label: 'Documents', mimes: ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain', 'text/markdown', 'text/csv', 'application/rtf'], exts: ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.md', '.markdown', '.rtf', '.json', '.xml', '.yaml', '.yml'], maxBytes: 300 * MB },
  code: { label: 'Source code', mimes: ['text/plain', 'application/json', 'application/javascript', 'text/html', 'text/css'], exts: ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.java', '.c', '.cpp', '.h', '.rs', '.go', '.php', '.rb', '.sh', '.sql', '.html', '.css', '.json', '.yaml', '.yml', '.xml', '.zip'], maxBytes: 100 * MB },
  other: { label: 'Other files', mimes: ['application/octet-stream'], exts: [], maxBytes: 100 * MB },
};

export function uploadLimits() {
  const out = {};
  for (const [k, v] of Object.entries(UPLOAD_KINDS)) {
    const override = db.setting(`uploads.max.${k}`, null);
    out[k] = { label: v.label, exts: v.exts, maxBytes: Number(override || v.maxBytes), maxLabel: null };
  }
  return out;
}

export function detectKind(filename, mime) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  for (const [kind, def] of Object.entries(UPLOAD_KINDS)) {
    if (kind === 'other') continue;
    if (def.exts.includes(ext)) return kind;
  }
  for (const [kind, def] of Object.entries(UPLOAD_KINDS)) {
    if (kind === 'other') continue;
    if (mime && def.mimes.includes(mime)) return kind;
  }
  return 'other';
}

function validateUpload({ filename, size, kind }) {
  const resolvedKind = UPLOAD_KINDS[kind] ? kind : detectKind(filename);
  const limit = uploadLimits()[resolvedKind];
  if (!filename) throw new HttpError(400, 'missing_filename', 'A file name is required.');
  const numericSize = Number(size);
  if (!Number.isFinite(numericSize) || numericSize < 0) throw new HttpError(400, 'bad_size', 'A valid file size is required.');
  if (numericSize > limit.maxBytes) {
    throw new HttpError(413, 'file_too_large', `Files of type "${limit.label}" are limited to ${Math.round(limit.maxBytes / MB)} MB by the current platform configuration.`);
  }
  return { kind: resolvedKind, limit };
}

function userStorage(user) {
  const plan = planFor(user.plan);
  const quota = Number(user.storageQuotaBytes || plan.storageQuotaBytes);
  const used = db.find('assets', (a) => a.userId === user.id).reduce((sum, a) => sum + (a.sizeBytes || 0), 0);
  return { used, quota };
}

function assertQuota(user, incoming) {
  const { used, quota } = userStorage(user);
  if (used + incoming > quota) {
    throw new HttpError(413, 'storage_quota_exceeded', `This upload would exceed your storage allowance (${Math.round(quota / MB)} MB). Delete files or upgrade your plan.`);
  }
}

export function createAsset({ userId, kind, filename, mime, sizeBytes, path: filePath, meta = {}, jobId = null, source = 'upload' }) {
  const asset = {
    id: id('ast_'),
    userId,
    kind,
    filename: safeFileName(filename),
    originalName: filename,
    mime: mime || 'application/octet-stream',
    sizeBytes,
    path: filePath,
    source,
    jobId,
    meta,
    downloadBytes: 0,
    createdAt: now(),
  };
  db.insert('assets', asset);
  return asset;
}

export function publicAsset(asset) {
  if (!asset) return null;
  return {
    id: asset.id,
    kind: asset.kind,
    filename: asset.filename,
    originalName: asset.originalName || asset.filename,
    mime: asset.mime,
    sizeBytes: asset.sizeBytes,
    source: asset.source,
    jobId: asset.jobId,
    meta: asset.meta || {},
    downloadUrl: `/api/assets/${asset.id}/download`,
    createdAt: asset.createdAt,
  };
}

export function deleteAsset(userId, assetId) {
  const asset = db.get('assets', assetId);
  if (!asset || asset.userId !== userId) throw new HttpError(404, 'not_found', 'File not found.');
  try { if (asset.path && fs.existsSync(asset.path)) fs.unlinkSync(asset.path); } catch { /* keep record removal */ }
  db.remove('assets', assetId);
  logActivity(userId, 'storage', `Deleted ${asset.filename}`);
  return true;
}

export function uploadsRouter() {
  const router = express.Router();
  const CHUNK_SIZE = 4 * MB;

  router.get('/limits', (req, res) => {
    const limits = uploadLimits();
    const normalized = Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, { label: v.label, exts: v.exts, maxBytes: v.maxBytes }]));
    res.json({ chunkSize: CHUNK_SIZE, limits: normalized, storage: userStorage(req.user) });
  });

  router.post('/init', (req, res, next) => {
    try {
      const { filename, size, mime, kind } = req.body || {};
      const { kind: resolvedKind } = validateUpload({ filename, size, kind });
      assertQuota(req.user, Number(size));
      const upload = {
        id: id('upl_'),
        userId: req.user.id,
        filename,
        safeName: safeFileName(filename),
        mime: mime || 'application/octet-stream',
        kind: resolvedKind,
        size: Number(size),
        received: 0,
        tempPath: path.join(PATHS.tmp, `${id('part_')}.part`),
        status: 'uploading',
        createdAt: now(),
        updatedAt: now(),
      };
      fs.writeFileSync(upload.tempPath, Buffer.alloc(0));
      db.insert('uploads', upload);
      res.status(201).json({ uploadId: upload.id, chunkSize: CHUNK_SIZE, kind: resolvedKind });
    } catch (err) { next(err); }
  });

  router.get('/:id', (req, res, next) => {
    const upload = db.get('uploads', req.params.id);
    if (!upload || upload.userId !== req.user.id) return next(new HttpError(404, 'not_found', 'Upload session not found.'));
    res.json({ uploadId: upload.id, received: upload.received, size: upload.size, status: upload.status, kind: upload.kind });
  });

  router.put('/:id/chunk', express.raw({ type: '*/*', limit: '16mb' }), (req, res, next) => {
    try {
      const upload = db.get('uploads', req.params.id);
      if (!upload || upload.userId !== req.user.id) return next(new HttpError(404, 'not_found', 'Upload session not found.'));
      if (upload.status !== 'uploading') return next(new HttpError(409, 'upload_finished', 'This upload session is already finished.'));
      const offset = Number(req.query.offset ?? upload.received);
      const chunk = req.body;
      if (!Buffer.isBuffer(chunk)) return next(new HttpError(400, 'bad_chunk', 'Chunk body must be raw binary data.'));
      if (offset !== upload.received) {
        return res.status(409).json({ error: { code: 'offset_mismatch', message: 'Offset does not match the server state.' }, received: upload.received });
      }
      if (upload.received + chunk.length > upload.size) {
        return next(new HttpError(400, 'chunk_overflow', 'Chunk exceeds the declared file size.'));
      }
      fs.appendFileSync(upload.tempPath, chunk);
      upload.received += chunk.length;
      upload.updatedAt = now();
      db.update('uploads', upload.id, { received: upload.received, updatedAt: upload.updatedAt });
      res.json({ received: upload.received, size: upload.size, complete: upload.received >= upload.size });
    } catch (err) { next(err); }
  });

  router.post('/:id/complete', (req, res, next) => {
    try {
      const upload = db.get('uploads', req.params.id);
      if (!upload || upload.userId !== req.user.id) return next(new HttpError(404, 'not_found', 'Upload session not found.'));
      const stat = fs.statSync(upload.tempPath);
      if (stat.size < upload.size) {
        return next(new HttpError(400, 'incomplete_upload', `Upload incomplete: received ${stat.size} of ${upload.size} bytes. Resume the upload to continue.`));
      }
      assertQuota(req.user, stat.size);
      const target = path.join(PATHS.uploads, `${id('f_')}__${upload.safeName}`);
      fs.renameSync(upload.tempPath, target);
      const asset = createAsset({
        userId: req.user.id, kind: upload.kind, filename: upload.originalName || upload.filename,
        mime: upload.mime, sizeBytes: stat.size, path: target, meta: { originalName: upload.filename },
      });
      db.remove('uploads', upload.id);
      logActivity(req.user.id, 'upload', `Uploaded ${upload.filename} (${stat.size} bytes)`);
      res.status(201).json({ asset: publicAsset(asset) });
    } catch (err) { next(err); }
  });

  router.delete('/:id', (req, res, next) => {
    const upload = db.get('uploads', req.params.id);
    if (!upload || upload.userId !== req.user.id) return next(new HttpError(404, 'not_found', 'Upload session not found.'));
    try { if (fs.existsSync(upload.tempPath)) fs.unlinkSync(upload.tempPath); } catch { /* ignore */ }
    db.remove('uploads', upload.id);
    res.json({ ok: true });
  });

  /** Single-request upload for small files (attachments). */
  router.post('/direct', express.raw({ type: '*/*', limit: '30mb' }), (req, res, next) => {
    try {
      const filename = String(req.query.filename || 'file.bin');
      const kind = String(req.query.kind || detectKind(filename, req.headers['content-type']));
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return next(new HttpError(400, 'empty_file', 'The uploaded file is empty.'));
      validateUpload({ filename, size: buf.length, kind });
      assertQuota(req.user, buf.length);
      const safeName = safeFileName(filename);
      const target = path.join(PATHS.uploads, `${id('f_')}__${safeName}`);
      fs.writeFileSync(target, buf);
      const asset = createAsset({ userId: req.user.id, kind, filename, mime: req.headers['content-type'] || 'application/octet-stream', sizeBytes: buf.length, path: target });
      logActivity(req.user.id, 'upload', `Uploaded ${filename} (${buf.length} bytes)`);
      res.status(201).json({ asset: publicAsset(asset) });
    } catch (err) { next(err); }
  });

  return router;
}

export function assetsRouter() {
  const router = express.Router();

  router.get('/', (req, res) => {
    const kind = req.query.kind;
    const assets = db.find('assets', (a) => a.userId === req.user.id && (!kind || a.kind === kind))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 200)
      .map(publicAsset);
    res.json({ assets });
  });

  router.get('/:id/download', (req, res, next) => {
    const asset = db.get('assets', req.params.id);
    if (!asset || asset.userId !== req.user.id) return next(new HttpError(404, 'not_found', 'File not found.'));
    if (!asset.path || !fs.existsSync(asset.path)) return next(new HttpError(404, 'file_missing', 'The stored file is no longer on disk.'));
    const stat = fs.statSync(asset.path);
    asset.downloadBytes = (asset.downloadBytes || 0) + stat.size;
    db.update('assets', asset.id, { downloadBytes: asset.downloadBytes });
    res.setHeader('Content-Type', asset.mime || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(asset.filename)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    fs.createReadStream(asset.path).pipe(res);
  });

  router.delete('/:id', (req, res, next) => {
    try {
      deleteAsset(req.user.id, req.params.id);
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  return router;
}
