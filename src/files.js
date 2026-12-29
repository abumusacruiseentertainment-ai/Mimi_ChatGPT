import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { countWords, stripHtml } from './util.js';

/** Minimal ZIP reader (stored + deflate) so .docx/.xlsx need no native or heavy deps. */
export function readZipEntries(buf, filter = () => true) {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('Not a valid zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    offset += 46 + nameLen + extraLen + commentLen;
    if (!filter(name)) continue;
    if (localOffset + 30 > buf.length) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, Math.min(buf.length, dataStart + compSize));
    try {
      if (method === 0) entries.set(name, Buffer.from(data));
      else if (method === 8) entries.set(name, zlib.inflateRawSync(data));
    } catch { /* skip unreadable entry */ }
  }
  return entries;
}

function decodeXml(text) {
  return text
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function docxToText(buf) {
  const entries = readZipEntries(buf, (n) => n === 'word/document.xml');
  const xml = entries.get('word/document.xml');
  if (!xml) return '';
  const text = xml.toString('utf8')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeXml(text).replace(/\n{3,}/g, '\n\n').trim();
}

export function xlsxToText(buf) {
  const entries = readZipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [];
  const sharedXml = entries.get('xl/sharedStrings.xml');
  if (sharedXml) {
    const xml = sharedXml.toString('utf8');
    for (const si of xml.split(/<si>/).slice(1)) {
      const parts = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1]));
      shared.push(parts.join(''));
    }
  }
  const out = [];
  for (const [name, data] of entries) {
    if (!name.startsWith('xl/worksheets/')) continue;
    const xml = data.toString('utf8');
    const rows = xml.split(/<row[^>]*>/).slice(1);
    const lines = [];
    for (const row of rows) {
      const cells = [];
      for (const m of row.matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = m[1];
        const body = m[2];
        const valMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        const isStr = /t="s"/.test(attrs);
        const inline = body.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/);
        if (inline) cells.push(decodeXml(inline[1]));
        else if (valMatch) cells.push(isStr ? (shared[Number(valMatch[1])] ?? '') : decodeXml(valMatch[1]));
      }
      if (cells.some((c) => c !== '')) lines.push(cells.join('\t'));
    }
    out.push(`# ${name.replace(/^xl\/worksheets\//, '')}\n${lines.join('\n')}`);
  }
  return out.join('\n\n');
}

export function htmlToText(html) {
  return stripHtml(String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h\d|li|tr)>/gi, '\n'));
}

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.log', '.ini', '.env', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.cpp', '.h', '.rs', '.go', '.php', '.rb', '.sh', '.sql', '.tex', '.rtf', '.srt', '.vtt']);

/**
 * Extract readable text from an uploaded file.
 * Returns { text, kind, pages?, warning? }.
 */
export async function extractText(filePath, originalName = '', mime = '') {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (ext === '.pdf' || mime === 'application/pdf') {
    const mod = await import('pdf-parse/lib/pdf-parse.js');
    const pdfParse = mod.default;
    const buf = fs.readFileSync(filePath);
    const parsed = await pdfParse(buf);
    return { text: parsed.text || '', pages: parsed.numpages || null, kind: 'pdf' };
  }
  if (ext === '.docx' || mime.includes('wordprocessingml')) {
    const buf = fs.readFileSync(filePath);
    return { text: docxToText(buf), kind: 'docx' };
  }
  if (ext === '.xlsx' || mime.includes('spreadsheetml')) {
    const buf = fs.readFileSync(filePath);
    return { text: xlsxToText(buf), kind: 'xlsx' };
  }
  if (ext === '.doc' || ext === '.xls' || ext === '.ppt' || ext === '.pptx' || ext === '.zip') {
    return { text: '', kind: ext.slice(1), warning: `Legacy/binary ${ext} files are stored but not parsed to text. Convert to ${ext === '.doc' ? '.docx' : '.xlsx'} for full analysis.` };
  }
  if (TEXT_EXTS.has(ext) || (mime || '').startsWith('text/')) {
    const buf = fs.readFileSync(filePath);
    if (ext === '.html' || ext === '.htm') return { text: htmlToText(buf.toString('utf8')), kind: 'html' };
    return { text: buf.toString('utf8'), kind: ext.replace('.', '') || 'text' };
  }
  return { text: '', kind: 'binary', warning: `No text extraction available for ${ext || mime || 'this file type'}; the file is stored intact.` };
}

export function assetTextSummary(asset, text, kind) {
  return { assetId: asset.id, filename: asset.filename, kind: kind || asset.kind, words: countWords(text), chars: text.length, pages: null };
}
