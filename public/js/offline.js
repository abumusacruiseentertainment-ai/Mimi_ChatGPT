/* MINI CHATGPT — offline local cache (conversations, documents, projects) */
const PREFIX = 'mc-offline:';

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}

function write(key, value) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* quota — ignore */ }
}

export function cacheConversations(list) { if (Array.isArray(list)) write('conversations', list.slice(0, 100)); }
export function cachedConversations() { return read('conversations', []); }

export function cacheMessages(convoId, messages) {
  if (!Array.isArray(messages)) return;
  write(`messages:${convoId}`, messages.slice(-200));
}
export function cachedMessages(convoId) { return read(`messages:${convoId}`, null); }
export function removeCachedMessages(convoId) {
  try { localStorage.removeItem(`${PREFIX}messages:${convoId}`); } catch { /* ignore */ }
}

export function cacheAssets(kind, list) { if (Array.isArray(list)) write(`assets:${kind}`, list.slice(0, 120)); }
export function cachedAssets(kind) { return read(`assets:${kind}`, []); }

export function cacheProjects(list) { if (Array.isArray(list)) write('projects', list.slice(0, 60)); }
export function cachedProjects() { return read('projects', []); }
export function cacheProject(id, project) { if (project) write(`project:${id}`, project); }
export function cachedProject(id) { return read(`project:${id}`, null); }
export function removeCachedProject(id) {
  try { localStorage.removeItem(`${PREFIX}project:${id}`); } catch { /* ignore */ }
}

export function cacheJobs(list) { if (Array.isArray(list)) write('jobs', list.slice(0, 40)); }
export function cachedJobs() { return read('jobs', []); }
