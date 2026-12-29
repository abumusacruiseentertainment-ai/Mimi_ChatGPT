import express from 'express';
import dns from 'node:dns/promises';
import net from 'node:net';
import { db, creditCosts, logActivity, providerConfig } from './config.js';
import { ProviderError, chatComplete, llmConfig, runStaged } from './ai.js';
import { createJob, registerHandler } from './jobs.js';
import { HttpError, countWords, stripHtml } from './util.js';

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('::ffff:127');
}

/** Blocks SSRF: only public http(s) hosts may be fetched. */
export async function assertSafeUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new HttpError(400, 'bad_url', 'Invalid URL.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'bad_protocol', 'Only http(s) URLs can be fetched.');
  if (url.username || url.password) throw new HttpError(400, 'bad_url', 'URL credentials are not allowed.');
  const host = url.hostname;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new HttpError(400, 'blocked_host', 'Refusing to fetch a local host.');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new HttpError(400, 'blocked_host', 'Refusing to fetch a private address.');
  } else {
    let records;
    try { records = await dns.lookup(host, { all: true }); } catch { throw new HttpError(400, 'dns_failed', `Could not resolve ${host}.`); }
    for (const r of records) if (isPrivateAddress(r.address)) throw new HttpError(400, 'blocked_host', 'That hostname resolves to a private address.');
  }
  return url;
}

async function fetchPage(url) {
  const safe = await assertSafeUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(safe, { signal: controller.signal, redirect: 'follow', headers: { 'User-Agent': 'MiniChatGPTResearch/1.0 (+https://appjet.app)', Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.8' } });
    if (!response.ok) return { url: safe.href, ok: false, status: response.status, text: '' };
    const ctype = response.headers.get('content-type') || '';
    if (!/text|json|xml|html/.test(ctype)) return { url: safe.href, ok: false, status: response.status, text: '' };
    const buf = Buffer.from(await response.arrayBuffer()).subarray(0, 1024 * 1024);
    const raw = buf.toString('utf8');
    const text = /html|xml/.test(ctype) ? stripHtml(raw) : raw;
    return { url: safe.href, ok: true, status: response.status, text: text.slice(0, 40000), title: (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
  } catch (err) {
    return { url: safe.href, ok: false, status: 0, error: err.name === 'AbortError' ? 'timeout' : err.message, text: '' };
  } finally { clearTimeout(timer); }
}

async function searchWeb(query, maxResults) {
  const c = providerConfig('search');
  if (!c.configured) {
    throw new ProviderError('configuration_required', 'Live internet search needs a search provider. Add SEARCH_API_KEY in Settings → Environment variables or Admin → API keys.', 503);
  }
  const baseUrl = (c.baseUrl || 'https://api.tavily.com').replace(/\/$/, '');
  const endpoint = c.provider === 'serper' ? `${baseUrl}/search` : `${baseUrl}/search`;
  const payload = c.provider === 'serper'
    ? { q: query, num: maxResults }
    : { api_key: c.apiKey, query, max_results: maxResults, search_depth: 'advanced', include_answer: false, include_raw_content: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(c.provider === 'serper' ? { 'X-API-KEY': c.apiKey } : {}) },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new ProviderError('service_unavailable', `Could not reach the search provider: ${err.message}`, 503);
  } finally { clearTimeout(timer); }
  if (response.status === 401 || response.status === 403) throw new ProviderError('authentication_failed', 'The search provider rejected the stored credentials.', 502);
  if (response.status === 429) throw new ProviderError('rate_limited', 'The search provider rate-limited this query.', 429);
  if (response.status === 402) throw new ProviderError('provider_credits_exhausted', 'The search provider reports exhausted credits.', 402);
  if (!response.ok) throw new ProviderError('service_unavailable', `Search provider failed (${response.status}).`, 502);
  const json = await response.json();
  const raw = json.results || json.organic || json.data?.results || [];
  return raw.slice(0, maxResults).map((r) => ({
    title: r.title || r.name || r.url,
    url: r.url || r.link,
    snippet: r.content || r.snippet || r.description || '',
    score: r.score ?? null,
    published: r.published_date || r.date || null,
  })).filter((r) => r.url);
}

registerHandler('research', async (job, ctx) => {
  const user = db.get('users', job.userId);
  const { query, instruction = '', depth = 5, academic = false } = job.meta.payload;
  llmConfig();
  ctx.stage('search', `Searching the live web for: ${query.slice(0, 80)}`, 8);
  const maxResults = Math.min(10, Math.max(3, Number(depth) || 5));
  const results = await searchWeb(query, maxResults);
  ctx.progress(18, `${results.length} search results found`);

  ctx.stage('fetch', `Reading ${results.length} sources`, 25);
  const sources = [];
  let fetched = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    ctx.progress(25 + Math.round((i / results.length) * 30), `Fetching source ${i + 1}/${results.length}`);
    const page = await fetchPage(r.url);
    const content = page.ok && page.text.length > 200 ? page.text : '';
    sources.push({
      n: i + 1, title: page.title || r.title, url: r.url, snippet: r.snippet, published: r.published,
      fetched: Boolean(content), fetchStatus: page.ok ? page.status : (page.error || page.status), words: countWords(content), content,
    });
    if (content) fetched++;
  }
  ctx.progress(58, `${fetched} of ${sources.length} sources fetched`);

  const corpus = sources.map((s) => `[${s.n}] ${s.title}\nURL: ${s.url}\n${s.content ? s.content.slice(0, 14000) : `(page could not be fetched; only the search snippet is available: ${s.snippet})`}`).join('\n\n---\n\n');
  const citationsNote = sources.map((s) => `[${s.n}] ${s.title} — ${s.url}`).join('\n');
  const task = [
    `Research question: ${query}`,
    instruction ? `Additional instructions: ${instruction}` : '',
    academic ? 'This is academic research: prioritise peer-reviewed and primary sources, note methodology where visible, and flag weak evidence.' : '',
    'Write a thorough, well-organised research report with inline citations like [1]. Use ONLY the numbered sources above.',
    'Never invent sources, URLs, statistics or quotes. If sources disagree, describe the conflict explicitly and weigh the evidence.',
    'Distinguish clearly between verified facts (supported by fetched content) from uncertain or unverified claims. End with a Sources section listing each numbered source with its URL.',
  ].filter(Boolean).join('\n');

  ctx.stage('synthesis', 'Synthesising findings across sources', 62);
  let report;
  if (countWords(corpus) > Number(db.setting('llm.stageWordThreshold', 6000))) {
    const r = await runStaged({
      text: corpus, instruction: task,
      system: 'You are MINI CHATGPT Research: rigorous, citation-faithful and transparent about uncertainty.',
      onStage: (stage, label) => ctx.stage(stage, label, 62),
      onProgress: (done, total) => ctx.progress(62 + Math.round((done / Math.max(1, total)) * 25), `Analysing source groups ${done}/${total}`),
    });
    report = r.text;
  } else {
    const r = await chatComplete({
      messages: [
        { role: 'system', content: 'You are MINI CHATGPT Research: rigorous, citation-faithful and transparent about uncertainty. Never fabricate references.' },
        { role: 'user', content: `${task}\n\nNumbered sources:\n\n${corpus}\n\nSource index:\n${citationsNote}` },
      ],
      maxTokens: 5000, temperature: 0.25,
    });
    report = r.text;
  }

  logActivity(user.id, 'research', `Research: ${query.slice(0, 80)} (${fetched}/${sources.length} sources fetched)`);
  ctx.progress(100, 'Report ready');
  return {
    report,
    query,
    sources: sources.map((s) => ({ n: s.n, title: s.title, url: s.url, published: s.published, fetched: s.fetched, fetchStatus: s.fetchStatus, words: s.words, snippet: s.snippet?.slice(0, 400) })),
    fetchedSources: fetched,
    totalSources: sources.length,
    words: countWords(report),
    academic,
  };
});

export function researchRouter() {
  const router = express.Router();

  router.get('/status', (req, res) => {
    const c = providerConfig('search');
    res.json({
      provider: { configured: c.configured, status: c.status, source: c.source, provider: c.provider || 'tavily', baseUrl: c.baseUrl },
      llm: { configured: providerConfig('llm').configured },
      credits: { cost: creditCosts().research_query },
    });
  });

  router.post('/query', (req, res, next) => {
    try {
      const body = req.body || {};
      const query = String(body.query || '').trim();
      if (!query) throw new HttpError(400, 'missing_query', 'Enter a research question.');
      const c = providerConfig('search');
      if (!c.configured) throw new HttpError(503, 'configuration_required', 'Live research needs SEARCH_API_KEY in Settings → Environment variables or Admin → API keys.');
      llmConfig();
      const instruction = String(body.instruction || '');
      const cost = creditCosts().research_query + (countWords(instruction) > 2000 ? creditCosts().staged_part : 0);
      const job = createJob(req.user, 'research', `Research · ${query.slice(0, 70)}`, cost, {
        words: countWords(query) + countWords(instruction), files: 0, totalBytes: 0,
        payload: { query, instruction, depth: body.depth, academic: Boolean(body.academic) },
      });
      res.status(202).json({ job, credits: { charged: cost } });
    } catch (err) { next(err); }
  });

  return router;
}
