/**
 * Shared SSRF-safe HTTP helpers and Gemini REST client (with optional Google Search grounding)
 * for India Forward's multi-agent editorial pipeline.
 * Zero external runtime dependencies — uses Node 22 built-ins.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { decodeXmlEntities } from '../ingest-feeds.mjs';

export const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
export const BOT_USER_AGENT = 'IndiaForwardBot/1.0 (+https://github.com/ignosaur/india-forward)';

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const rest = normalized.slice('::ffff:'.length);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) {
      return isPrivateIpv4(rest);
    }
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1], 16);
      const lo = Number.parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(ipv4);
    }
    return true;
  }
  return false;
}

/**
 * SSRF guard: accepts only public http(s) URLs; rejects loopback, private, and link-local hosts.
 */
export function isSafeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) return false;
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return false;
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && isPrivateIpv4(hostname)) return false;
  if (ipVersion === 6 && isPrivateIpv6(hostname)) return false;

  return true;
}

function isPrivateIp(address) {
  const version = net.isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true;
}

/**
 * Async SSRF guard combining syntactic URL validation with DNS resolution checks
 * so hostnames resolving to loopback, private, or link-local IPs are blocked.
 *
 * @param {string} rawUrl
 * @param {{ lookupImpl?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family?: number }>> }} [options]
 */
export async function assertSafeExternalUrl(rawUrl, { lookupImpl = dns.lookup } = {}) {
  if (!isSafeExternalUrl(rawUrl)) {
    throw new Error('Blocked unsafe URL');
  }
  const hostname = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(hostname) !== 0) {
    return true;
  }
  const records = await lookupImpl(hostname, { all: true });
  const list = Array.isArray(records) ? records : [records];
  if (list.length === 0 || list.some((r) => !r?.address || isPrivateIp(r.address))) {
    throw new Error('Blocked unsafe URL');
  }
  return true;
}

/**
 * Strips scripts, styles, navigation chrome, and HTML tags into clean plain text.
 */
export function extractPlainTextFromHtml(html = '', maxChars = 4000) {
  if (typeof html !== 'string' || !html.trim()) return '';
  const cleaned = html
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  return decodeXmlEntities(cleaned).slice(0, maxChars).trim();
}

async function readResponseUpToBytes(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    return text.slice(0, maxBytes);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = maxBytes - total;
    if (remaining <= 0) {
      await reader.cancel().catch(() => {});
      break;
    }
    if (value.byteLength > remaining) {
      chunks.push(value.subarray(0, remaining));
      total += remaining;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

/**
 * Follows HTTP 3xx redirects manually (up to maxRedirects), validating every hop with
 * isSafeExternalUrl (and DNS resolution when using real fetch or custom lookupImpl)
 * BEFORE issuing the next request so redirects cannot reach internal hosts.
 *
 * @param {string} initialUrl
 * @param {RequestInit} [init]
 * @param {{
 *   maxRedirects?: number;
 *   fetchImpl?: typeof fetch;
 *   lookupImpl?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family?: number }>>;
 * }} [options]
 */
export async function fetchWithSafeRedirects(
  initialUrl,
  init = {},
  { maxRedirects = 4, fetchImpl = fetch, lookupImpl } = {},
) {
  let currentUrl = initialUrl;
  const shouldResolveDns = fetchImpl === fetch || Boolean(lookupImpl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (shouldResolveDns) {
      await assertSafeExternalUrl(currentUrl, lookupImpl ? { lookupImpl } : undefined);
    } else if (!isSafeExternalUrl(currentUrl)) {
      throw new Error('Blocked unsafe URL');
    }
    const res = await fetchImpl(currentUrl, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      await res.body?.cancel?.().catch(() => {});
      if (!location || hop === maxRedirects) {
        throw new Error('Redirect limit or missing Location header');
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects');
}

/**
 * Fetches an external article safely and returns bounded plain text (or '' on error/block).
 */
export async function fetchArticleText(
  url,
  { timeoutMs = 10000, maxBytes = 262144, maxChars = 4000, fetchImpl = fetch } = {},
) {
  if (!isSafeExternalUrl(url)) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { res, finalUrl } = await fetchWithSafeRedirects(
      url,
      {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'User-Agent': BOT_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        },
      },
      { fetchImpl },
    );
    if (!res.ok || !isSafeExternalUrl(finalUrl)) return '';
    const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/html') &&
      !contentType.includes('text/plain') &&
      !contentType.includes('application/xhtml+xml')
    ) {
      return '';
    }
    const html = await readResponseUpToBytes(res, maxBytes);
    return extractPlainTextFromHtml(html, maxChars);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks whether an external URL is reachable (HEAD with GET fallback on 403/405/501).
 */
export async function probeUrlReachable(url, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!isSafeExternalUrl(url)) {
    return { ok: false, status: 0, finalUrl: url, error: 'Blocked unsafe URL' };
  }
  for (const method of ['HEAD', 'GET']) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { res, finalUrl } = await fetchWithSafeRedirects(
        url,
        {
          method,
          signal: controller.signal,
          headers: { 'User-Agent': BOT_USER_AGENT },
        },
        { fetchImpl },
      );
      clearTimeout(timer);
      if (method === 'HEAD' && (res.status === 403 || res.status === 405 || res.status === 501)) {
        continue;
      }
      return { ok: res.status >= 200 && res.status < 400, status: res.status, finalUrl };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, status: 0, finalUrl: url, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, status: 0, finalUrl: url, error: 'Unreachable' };
}

/**
 * Infers source trust tier from a URL hostname against configured primary domains.
 */
export function inferTrustTier(rawUrl, primaryDomains = []) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    for (const domain of primaryDomains) {
      const d = domain.toLowerCase().replace(/^www\./, '');
      if (host === d || host.endsWith(`.${d}`)) {
        return 'primary';
      }
    }
  } catch {
    // Fall through to reporting
  }
  return 'reporting';
}

/**
 * Extracts verified grounding web URLs from a Gemini REST response.
 */
export function extractGroundingChunks(geminiJson) {
  const chunks = geminiJson?.candidates?.[0]?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const results = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (typeof uri === 'string' && isSafeExternalUrl(uri)) {
      results.push({
        url: uri.trim(),
        title: typeof chunk?.web?.title === 'string' ? chunk.web.title.trim() : '',
      });
    }
  }
  return results;
}

function isGoogleGroundingRedirect(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname.toLowerCase() === 'vertexaisearch.cloud.google.com' &&
      u.pathname.includes('/grounding-api-redirect/')
    );
  } catch {
    return false;
  }
}

/**
 * Resolves vertexaisearch.cloud.google.com grounding redirect wrappers to their target publisher
 * URLs so trust-tier inference, domain independence, and citations use the real article URL.
 */
export async function resolveGroundingChunks(
  groundingChunks = [],
  { timeoutMs = 6000, fetchImpl = fetch } = {},
) {
  return mapWithConcurrency(groundingChunks, 4, async (chunk) => {
    if (!isGoogleGroundingRedirect(chunk.url)) {
      return { ...chunk, resolvedUrl: chunk.url };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(chunk.url, {
        method: 'HEAD',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': BOT_USER_AGENT },
      });
      await res.body?.cancel?.().catch(() => {});
      const loc = res.headers?.get?.('location');
      if (loc) {
        const target = new URL(loc, chunk.url).toString();
        if (isSafeExternalUrl(target)) {
          return { ...chunk, resolvedUrl: target };
        }
      }
    } catch {
      // Keep original URL if redirect lookup fails
    } finally {
      clearTimeout(timer);
    }
    return { ...chunk, resolvedUrl: chunk.url };
  });
}

function parseJsonFromModelText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('Empty Gemini response text');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip ```json ... ``` fences when tools like google_search disable responseMimeType
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const objStart = trimmed.indexOf('{');
    const objEnd = trimmed.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      return JSON.parse(trimmed.slice(objStart, objEnd + 1));
    }
    throw new Error('Gemini response did not contain valid JSON');
  }
}

/**
 * Extracts verified grounding metadata (chunks + search queries) from a Gemini REST response.
 */
export function extractGroundingMetadata(geminiJson) {
  const metadata = geminiJson?.candidates?.[0]?.groundingMetadata;
  const hasGroundingMetadata = Boolean(metadata && typeof metadata === 'object');
  const webSearchQueries = Array.isArray(metadata?.webSearchQueries)
    ? metadata.webSearchQueries.filter((q) => typeof q === 'string' && q.trim().length > 0)
    : [];
  return {
    hasGroundingMetadata,
    webSearchQueries,
    groundingChunks: extractGroundingChunks(geminiJson),
  };
}

function extractCandidateText(geminiJson) {
  return geminiJson?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('\n')
    .trim();
}

async function requestGemini({
  apiKey,
  body,
  model = DEFAULT_GEMINI_MODEL,
  timeoutMs = 30000,
  fetchImpl = fetch,
}) {
  if (!apiKey) {
    throw new Error('Missing GEMINI_API_KEY');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}`);
  }

  return res.json();
}

/**
 * Calls the Gemini REST API in plain-text mode with Google Search grounding enabled.
 * Kept separate from JSON structuring because strict JSON prompts can cause Gemini
 * models to skip invoking the google_search tool altogether.
 */
export async function callGeminiGroundedSearch({
  apiKey,
  prompt,
  model = DEFAULT_GEMINI_MODEL,
  temperature = 0.1,
  timeoutMs = 30000,
  fetchImpl = fetch,
}) {
  const json = await requestGemini({
    apiKey,
    model,
    timeoutMs,
    fetchImpl,
    body: {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature },
      tools: [{ google_search: {} }],
    },
  });

  const text = extractCandidateText(json);
  const { hasGroundingMetadata, webSearchQueries, groundingChunks } = extractGroundingMetadata(json);
  return { text, groundingChunks, webSearchQueries, hasGroundingMetadata };
}

/**
 * Calls the Gemini REST API and returns parsed JSON plus groundingMetadata chunks.
 */
export async function callGeminiJson({
  apiKey,
  prompt,
  model = DEFAULT_GEMINI_MODEL,
  temperature = 0.1,
  useGoogleSearch = false,
  timeoutMs = 30000,
  fetchImpl = fetch,
}) {
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: useGoogleSearch
      ? { temperature }
      : { temperature, responseMimeType: 'application/json' },
  };
  if (useGoogleSearch) {
    body.tools = [{ google_search: {} }];
  }

  const json = await requestGemini({ apiKey, body, model, timeoutMs, fetchImpl });
  const rawText = extractCandidateText(json);
  const data = parseJsonFromModelText(rawText);
  const { hasGroundingMetadata, webSearchQueries, groundingChunks } = extractGroundingMetadata(json);
  return { data, groundingChunks, webSearchQueries, hasGroundingMetadata, rawText };
}

/**
 * Runs an async worker over items with bounded concurrency.
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  async function worker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
