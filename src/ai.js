import { db, providerConfig } from './config.js';
import { countWords } from './util.js';

export class ProviderError extends Error {
  constructor(code, message, status = 503) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

export function llmConfig() {
  const c = providerConfig('llm');
  if (!c.configured) {
    throw new ProviderError(
      'configuration_required',
      'No AI language provider is configured. Add LLM_API_KEY in Settings → Environment variables, or store it in Admin → API keys.',
      503,
    );
  }
  return c;
}

export function llmStatus() {
  const c = providerConfig('llm');
  return { configured: c.configured, status: c.status, source: c.source, baseUrl: c.baseUrl, model: c.model };
}

function classifyHttp(status, bodyText) {
  if (status === 401 || status === 403) return new ProviderError('authentication_failed', 'The AI provider rejected the stored credentials (authentication failed).', 502);
  if (status === 429) return new ProviderError('rate_limited', 'The AI provider rate-limited this request. Try again shortly.', 429);
  if (status === 402) return new ProviderError('provider_credits_exhausted', 'The AI provider reports exhausted credits or billing limits for this key.', 402);
  const detail = (bodyText || '').slice(0, 300);
  return new ProviderError('service_unavailable', `AI provider request failed (${status}). ${detail}`, 502);
}

async function providerFetch(config, path, init = {}, timeoutMs = 240000) {
  const url = `${(config.baseUrl || '').replace(/\/$/, '')}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        ...(init.headers || {}),
      },
      signal: init.signal || controller.signal,
    });
    return response;
  } catch (err) {
    if (err.name === 'AbortError') throw new ProviderError('provider_timeout', 'The AI provider did not respond in time.', 504);
    throw new ProviderError('service_unavailable', `Could not reach the AI provider: ${err.message}`, 503);
  } finally {
    clearTimeout(timer);
  }
}

export async function chatComplete({ messages, temperature = 0.4, maxTokens = 4000, json = false, timeoutMs }) {
  const config = llmConfig();
  const body = {
    model: config.model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (json) body.response_format = { type: 'json_object' };
  let response = await providerFetch(config, '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, timeoutMs);
  if (response.status === 400 && json) {
    // Some compatible providers reject response_format; retry as plain text.
    delete body.response_format;
    response = await providerFetch(config, '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, timeoutMs);
  }
  if (!response.ok) throw classifyHttp(response.status, await response.text().catch(() => ''));
  const payload = await response.json();
  const text = payload?.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new ProviderError('bad_provider_response', 'The AI provider returned an unexpected response shape.', 502);
  return { text, model: payload.model || config.model, usage: payload.usage || null };
}

export async function chatStream({ messages, temperature = 0.5, maxTokens = 6000, onToken, historyLimit }) {
  const config = llmConfig();
  const trimmed = historyLimit ? messages.slice(-historyLimit) : messages;
  const response = await providerFetch(config, '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ model: config.model, messages: trimmed, temperature, max_tokens: maxTokens, stream: true }),
  });
  if (!response.ok) throw classifyHttp(response.status, await response.text().catch(() => ''));
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed?.choices?.[0]?.delta?.content || parsed?.choices?.[0]?.text || '';
          if (delta) { text += delta; onToken?.(delta); }
        } catch { /* ignore keep-alives */ }
      }
    }
  }
  return { text, model: config.model };
}

/* ---------------- high-capacity prompting: segmentation + staged execution ---------------- */

export function chunkText(text, maxChars = 48000) {
  const source = String(text || '');
  if (source.length <= maxChars) return [source];
  const paragraphs = source.split(/\n{2,}/);
  const chunks = [];
  let current = '';
  for (const para of paragraphs) {
    if (para.length > maxChars) {
      // Long single paragraph: split on sentence/space boundaries.
      let rest = para;
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars);
        if (cut < maxChars * 0.6) cut = maxChars;
        if (current) { chunks.push(current); current = ''; }
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut).trimStart();
      }
      if (rest) current = current ? `${current}\n\n${rest}` : rest;
      continue;
    }
    if ((current + '\n\n' + para).length > maxChars) {
      chunks.push(current);
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks.filter((c) => c.trim().length > 0);
}

/**
 * Staged processing for very large submissions. Each segment is analysed into
 * detailed notes (partial results are cached in `cache` so an interrupted job
 * can continue), then notes are reduced and finally synthesised.
 */
export async function runStaged({
  text,
  instruction,
  system = '',
  cache = {},
  onProgress,
  maxChars = Number(db.setting('llm.chunkChars', 48000)),
  onStage,
  maxFinalInputChars,
}) {
  const chunks = chunkText(text, maxChars);
  cache.partials = cache.partials || [];
  const total = chunks.length;
  onStage?.('segment', `Preparing ${total} processing segment(s)`);

  for (let i = 0; i < total; i++) {
    if (cache.partials[i]) { onProgress?.(i + 1, total); continue; }
    onStage?.('segment', `Analysing segment ${i + 1} of ${total}`);
    const result = await chatComplete({
      messages: [
        {
          role: 'system',
          content: 'You are a meticulous analysis engine. Extract and preserve every fact, number, name, requirement and instruction from the supplied segment. Produce dense structured notes without omitting detail.',
        },
        {
          role: 'user',
          content: `Overall objective the final answer must serve:\n${instruction.slice(0, 6000)}\n\nSegment ${i + 1} of ${total}:\n\n${chunks[i]}`,
        },
      ],
      maxTokens: 3000,
      temperature: 0.15,
    });
    cache.partials[i] = result.text;
    onProgress?.(i + 1, total);
  }

  // Reduce stage: fold notes until they fit comfortably for the final synthesis.
  const limit = maxFinalInputChars || maxChars * 2;
  let notes = cache.partials.filter(Boolean).join('\n\n---\n\n');
  let reduceRound = 0;
  while (notes.length > limit && reduceRound < 6) {
    reduceRound++;
    onStage?.('reduce', `Consolidating notes (pass ${reduceRound})`);
    const groups = chunkText(notes, limit);
    const reduced = [];
    for (let g = 0; g < groups.length; g++) {
      const res = await chatComplete({
        messages: [
          { role: 'system', content: 'Consolidate these analysis notes into a tighter set of notes. Never drop facts, figures, requirements or constraints.' },
          { role: 'user', content: groups[g] },
        ],
        maxTokens: 3000,
        temperature: 0.1,
      });
      reduced.push(res.text);
      onProgress?.(Math.min(total, g + 1), groups.length);
    }
    notes = reduced.join('\n\n---\n\n');
  }

  onStage?.('synthesis', 'Composing the final response');
  const final = await chatComplete({
    messages: [
      { role: 'system', content: system || 'You are MINI CHATGPT, a precise expert assistant. Answer completely and follow every instruction.' },
      {
        role: 'user',
        content: `Task / instructions:\n${instruction}\n\nYour knowledge is based on the full submission below (analysed across ${total} segments). Answer the task completely.\n\nAnalyst notes:\n${notes}`,
      },
    ],
    maxTokens: 6000,
    temperature: 0.35,
  });
  cache.finalText = final.text;
  return { text: final.text, segments: total, words: countWords(text), model: final.model };
}

export function needsStagedProcessing(text) {
  const words = countWords(text);
  const thresholdWords = Number(db.setting('llm.stageWordThreshold', 6000));
  return words > thresholdWords || String(text).length > Number(db.setting('llm.chunkChars', 48000));
}
