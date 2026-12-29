import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight durable document store.
 * Collections are arrays of plain objects held in memory and flushed atomically
 * to a JSON file, so the platform runs with zero native compilation.
 */
const COLLECTIONS = [
  'users', 'sessions', 'projects', 'conversations', 'messages', 'jobs', 'assets',
  'ledger', 'payments', 'apikeys', 'activity', 'builderProjects', 'notifications',
  'uploads', 'memory',
];

export class Store {
  constructor(file) {
    this.file = file;
    this.data = { settings: {}, counters: {} };
    for (const c of COLLECTIONS) this.data[c] = [];
    this._timer = null;
    this._dirty = false;
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8');
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          this.data = { ...this.data, ...parsed };
          for (const c of COLLECTIONS) if (!Array.isArray(this.data[c])) this.data[c] = [];
          if (!this.data.settings) this.data.settings = {};
        }
      }
    } catch (err) {
      // Keep a copy of the unreadable file instead of destroying data.
      try {
        if (fs.existsSync(this.file)) {
          fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`);
        }
      } catch { /* ignore */ }
      console.error('[store] failed to load, starting fresh:', err.message);
    }
  }

  scheduleFlush() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush();
    }, 40);
  }

  flush() {
    if (!this._dirty) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
    this._dirty = false;
  }

  list(name) {
    return this.data[name] || [];
  }

  find(name, predicate) {
    return (this.data[name] || []).filter(predicate);
  }

  findOne(name, predicate) {
    return (this.data[name] || []).find(predicate) || null;
  }

  get(name, id) {
    return (this.data[name] || []).find((d) => d.id === id) || null;
  }

  insert(name, doc) {
    if (!this.data[name]) this.data[name] = [];
    this.data[name].push(doc);
    this.scheduleFlush();
    return doc;
  }

  update(name, id, patch) {
    const doc = this.get(name, id);
    if (!doc) return null;
    Object.assign(doc, patch);
    this.scheduleFlush();
    return doc;
  }

  remove(name, id) {
    const arr = this.data[name] || [];
    const idx = arr.findIndex((d) => d.id === id);
    if (idx === -1) return false;
    arr.splice(idx, 1);
    this.scheduleFlush();
    return true;
  }

  removeWhere(name, predicate) {
    const arr = this.data[name] || [];
    const keep = arr.filter((d) => !predicate(d));
    const removed = arr.length - keep.length;
    this.data[name] = keep;
    if (removed) this.scheduleFlush();
    return removed;
  }

  setting(key, fallback = null) {
    const v = this.data.settings[key];
    return v === undefined ? fallback : v;
  }

  setSetting(key, value) {
    this.data.settings[key] = value;
    this.scheduleFlush();
    return value;
  }

  nextCounter(key, start = 1000) {
    this.data.counters = this.data.counters || {};
    this.data.counters[key] = (this.data.counters[key] ?? start) + 1;
    this.scheduleFlush();
    return this.data.counters[key];
  }
}
