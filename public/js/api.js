/* MINI CHATGPT — API client: JSON fetch, chunked uploads, SSE streaming, job polling */

export class ApiError extends Error {
  constructor(message, status = 0, code = 'request_failed', data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function api(path, opts = {}) {
  const { method = 'GET', body, signal, raw = false } = opts;
  const headers = {};
  let payload;
  if (body !== undefined) {
    if (body instanceof FormData || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
      payload = body;
    } else {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  let res;
  try {
    res = await fetch(path, { method, headers, body: payload, signal, credentials: 'same-origin' });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('You are offline or the server could not be reached.', 0, 'network');
  }
  if (raw) return res;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const message = data?.error?.message || data?.message || `Request failed (${res.status})`;
    const code = data?.error?.code || 'request_failed';
    if (res.status === 401 && !path.startsWith('/api/auth') && !path.startsWith('/api/billing/webhook')) {
      window.dispatchEvent(new CustomEvent('mc-unauthorized'));
    }
    throw new ApiError(message, res.status, code, data);
  }
  return data;
}

/** Uploads a File using the resumable chunked upload pipeline. Returns the stored asset. */
export async function uploadFile(file, { kind, onProgress, signal } = {}) {
  const init = await api('/api/uploads/init', {
    method: 'POST',
    body: { filename: file.name || 'file', size: file.size, mime: file.type || 'application/octet-stream', kind },
    signal,
  });
  const uploadId = init.uploadId;
  const chunkSize = init.chunkSize || 4 * 1024 * 1024;
  let offset = init.received || 0;
  let conflicts = 0;
  onProgress?.(file.size ? Math.min(100, Math.round((offset / file.size) * 100)) : 0);

  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize);
    const buf = await file.slice(offset, end).arrayBuffer();
    let res;
    try {
      res = await fetch(`/api/uploads/${uploadId}/chunk?offset=${offset}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
        credentials: 'same-origin',
        signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      throw new ApiError('Upload interrupted: network connection lost. You can retry the upload.', 0, 'network');
    }
    const data = await res.json().catch(() => null);
    if (res.status === 409) {
      conflicts += 1;
      const received = data?.received ?? data?.upload?.received ?? data?.receivedBytes;
      if (typeof received === 'number' && conflicts <= 5) { offset = received; continue; }
      throw new ApiError(data?.error?.message || 'Upload offsets out of sync.', 409, 'offset_mismatch');
    }
    if (!res.ok) {
      throw new ApiError(data?.error?.message || `Upload failed (${res.status})`, res.status, data?.error?.code || 'upload_failed');
    }
    offset = typeof data?.received === 'number' ? data.received : end;
    onProgress?.(Math.min(100, Math.round((offset / Math.max(1, file.size)) * 100)));
  }

  let done;
  try {
    done = await api(`/api/uploads/${uploadId}/complete`, { method: 'POST', signal });
  } catch (err) {
    throw err;
  }
  onProgress?.(100);
  return done.asset;
}

/** Posts JSON and consumes a Server-Sent Events stream. handlers: { eventName(data) => void } */
export async function streamSSE(path, body, handlers = {}, signal) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body || {}),
      credentials: 'same-origin',
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('You are offline or the server could not be reached.', 0, 'network');
  }
  const ctype = res.headers.get('content-type') || '';
  if (!res.ok || !ctype.includes('text/event-stream')) {
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (res.status === 401) window.dispatchEvent(new CustomEvent('mc-unauthorized'));
    throw new ApiError(data?.error?.message || `Request failed (${res.status})`, res.status, data?.error?.code || 'stream_failed');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (frame) => {
    let event = 'message';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (event === 'message' && !dataLines.length) return;
    let data = null;
    const joined = dataLines.join('\n');
    try { data = joined ? JSON.parse(joined) : null; } catch { data = joined; }
    try { handlers[event]?.(data); } catch (err) { console.error('SSE handler error', event, err); }
    try { handlers.any?.(event, data); } catch (err) { console.error(err); }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (frame.trim()) dispatch(frame);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) dispatch(buffer);
}

/** Polls a job until it reaches a terminal state. Calls onUpdate(job) after every poll. */
export async function pollJob(jobId, onUpdate, { interval = 1500, signal } = {}) {
  const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
  let tree = 0;
  while (true) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const { job } = await api(`/api/jobs/${jobId}`, { signal });
    if (job.status === 'completed' && tree === 0 && !job.result) {
      // Result is attached to the job record already; fetch once in case it was trimmed.
      try {
        const full = await api(`/api/jobs/${jobId}/result`, { signal });
        if (full?.result) job.result = full.result;
      } catch { /* ignore */ }
    }
    tree += 1;
    onUpdate?.(job);
    if (terminal.has(job.status)) return job;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, interval);
      const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
