import fs from 'node:fs';
import { db, planFor } from './config.js';
import { formatBytes } from './util.js';

/**
 * Storage measurements are derived from real files on disk (fs.statSync) plus
 * stored builder project sources, never from estimated or fabricated numbers.
 */
export function storageReport(user) {
  const plan = planFor(user.plan);
  const quota = Number(user.storageQuotaBytes || plan.storageQuotaBytes);
  const assets = db.find('assets', (a) => a.userId === user.id);
  const categories = {
    images: 0, videos: 0, audio: 0, documents: 0, code: 0, other: 0, projects: 0, pendingUploads: 0,
  };
  let total = 0;
  let missingFiles = 0;
  let uploadedBytes = 0;
  let downloadedBytes = 0;
  const files = [];
  const bucketFor = (kind) => ({
    image: 'images', video: 'videos', audio: 'audio', document: 'documents', code: 'code',
  }[kind] || (kind === 'project' ? 'projects' : 'other'));

  for (const asset of assets) {
    let actual = 0;
    let exists = false;
    try {
      if (asset.path && fs.existsSync(asset.path)) {
        actual = fs.statSync(asset.path).size;
        exists = true;
      }
    } catch { exists = false; }
    if (!exists) missingFiles++;
    const size = exists ? actual : 0;
    if (asset.source === 'upload' || asset.source === 'direct') uploadedBytes += size;
    downloadedBytes += asset.downloadBytes || 0;
    total += size;
    categories[bucketFor(asset.kind)] += size;
    files.push({
      id: asset.id, filename: asset.filename, kind: asset.kind, category: bucketFor(asset.kind),
      sizeBytes: size, size: formatBytes(size), exists, createdAt: asset.createdAt,
      downloadedBytes: asset.downloadBytes || 0, source: asset.source,
    });
  }

  let projectsBytes = 0;
  for (const project of db.find('builderProjects', (p) => p.userId === user.id)) {
    for (const file of project.files || []) {
      projectsBytes += Buffer.byteLength(String(file.content || ''), 'utf8');
    }
    for (const version of project.versions || []) {
      for (const file of version.files || []) {
        projectsBytes += Buffer.byteLength(String(file.content || ''), 'utf8');
      }
    }
  }
  categories.projects = projectsBytes;
  total += projectsBytes;
  uploadedBytes += projectsBytes;

  // In-flight resumable uploads still occupy disk space in the temp area.
  let pendingBytes = 0;
  for (const upload of db.find('uploads', (u) => u.userId === user.id)) {
    try { if (upload.tempPath && fs.existsSync(upload.tempPath)) pendingBytes += fs.statSync(upload.tempPath).size; } catch { /* ignore */ }
  }
  categories.pendingUploads = pendingBytes;
  total += pendingBytes;

  files.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return {
    usedBytes: total,
    quotaBytes: quota,
    availableBytes: Math.max(0, quota - total),
    usedPercent: quota > 0 ? Math.min(100, Math.round((total / quota) * 1000) / 10) : 0,
    categories,
    uploadedBytes,
    downloadedBytes,
    pendingUploadsBytes: pendingBytes,
    missingFiles,
    fileCount: assets.length,
    files: files.slice(0, 100),
    units: {
      bytes: total,
      kilobytes: total / 1024,
      megabytes: total / (1024 * 1024),
      gigabytes: total / (1024 * 1024 * 1024),
    },
    formatted: {
      used: formatBytes(total), quota: formatBytes(quota), available: formatBytes(Math.max(0, quota - total)),
      uploaded: formatBytes(uploadedBytes), downloaded: formatBytes(downloadedBytes),
      images: formatBytes(categories.images), videos: formatBytes(categories.videos),
      audio: formatBytes(categories.audio), documents: formatBytes(categories.documents),
      code: formatBytes(categories.code), projects: formatBytes(projectsBytes),
    },
    measuredAt: Date.now(),
  };
}
