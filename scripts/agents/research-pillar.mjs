#!/usr/bin/env node
/**
 * India Forward — Phase 1: Pillar Research Agent
 *
 * Researches a single editorial pillar using BOTH:
 *   Track A: Enabled RSS/Atom feeds assigned to the pillar in curation/feeds.json
 *   Track B: Grounded web discovery via Gemini Google Search (curation/pillar-queries.json)
 *
 * Anti-hallucination rule: web-discovered URLs are accepted ONLY if backed verbatim by
 * Gemini's groundingMetadata.groundingChunks and passing curation/editorial-rules.json.
 *
 * Writes validated JSON to --out. Never touches curation/drafts/ or src/content/stories/.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_CATEGORIES } from '../validate-stories.mjs';
import {
  canonicalizeUrl,
  compileEditorialRules,
  parseRssOrAtom,
  screenCandidateItem,
} from '../ingest-feeds.mjs';
import {
  BOT_USER_AGENT,
  DEFAULT_GEMINI_MODEL,
  callGeminiGroundedSearch,
  callGeminiJson,
  fetchArticleText,
  fetchWithSafeRedirects,
  inferTrustTier,
  isSafeExternalUrl,
  mapWithConcurrency,
  resolveGroundingChunks,
} from './http-and-gemini.mjs';
import { validatePillarResearchOutput } from './schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const FEEDS_PATH = path.join(ROOT, 'curation', 'feeds.json');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');
const PILLAR_QUERIES_PATH = path.join(ROOT, 'curation', 'pillar-queries.json');
const STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');
const DRAFTS_DIR = path.join(ROOT, 'curation', 'drafts');

async function loadExistingSourceUrls(storiesDir = STORIES_DIR, draftsDir = DRAFTS_DIR) {
  const urls = new Set();
  for (const dir of [storiesDir, draftsDir]) {
    try {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md'));
      for (const file of files) {
        const content = await fs.readFile(path.join(dir, file), 'utf8');
        for (const match of content.matchAll(/url:\s*"?(https?:\/\/[^\s"]+)"?/g)) {
          urls.add(canonicalizeUrl(match[1]));
        }
      }
    } catch {
      // Directory may not exist yet
    }
  }
  return urls;
}

function parseArgs(argv) {
  const flags = new Set(argv);
  const getOpt = (prefix, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  return {
    pillar: getOpt('--pillar='),
    outPath: getOpt('--out='),
    maxPerPillar: Math.max(1, Number.parseInt(getOpt('--max-per-pillar=', '6'), 10) || 6),
    rssOnly: flags.has('--rss-only'),
    noAi: flags.has('--no-ai'),
  };
}

function resolvePublisherName(rawPublisher, url) {
  if (typeof rawPublisher === 'string' && rawPublisher.trim().length >= 2) {
    return rawPublisher.trim();
  }
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'Verified Web Source';
  }
}

/**
 * Track B: Discovers candidate stories via Gemini Google Search grounding.
 * Rejects any URL not present in groundingMetadata.groundingChunks.
 *
 * @param {{
 *   pillar: string;
 *   pillarConfig: Record<string, unknown>;
 *   primaryTrustDomains?: string[];
 *   compiledRules: Record<string, unknown>;
 *   existingUrls: Set<string>;
 *   apiKey: string;
 *   model?: string;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: number;
 *   logger?: { warn?: (...args: unknown[]) => void };
 * }} options
 */
export async function discoverWebCandidatesForPillar({
  pillar,
  pillarConfig,
  primaryTrustDomains = [],
  compiledRules,
  existingUrls,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  nowMs = Date.now(),
  logger = console,
}) {
  if (!apiKey || !pillarConfig) {
    return {
      candidates: [],
      stats: {
        groundingUrls: 0,
        webSearchQueries: [],
        returnedItems: 0,
        accepted: 0,
        rejectedUngrounded: 0,
        rejectedRules: 0,
      },
    };
  }

  const maxAgeDays = Number.isFinite(compiledRules.maxAgeDays) ? compiledRules.maxAgeDays : 60;
  const maxItems = pillarConfig.maxWebCandidates || 4;
  const currentMonthYear = new Date(nowMs).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  // Call 1: Plain-text Google Search grounding (avoids strict JSON prompts skipping search)
  const searchPrompt = `You are a research scout for "India Forward", a strictly non-partisan publication highlighting verified breakthroughs and measurable progress in India.

Use Google Search to find up to ${maxItems} recent (within the last ${maxAgeDays} days, around ${currentMonthYear}) verifiable positive news stories in the "${pillar}" (${pillarConfig.label || pillar}) pillar involving India.

Focus topics: ${(pillarConfig.focusTopics || []).join('; ')}
Priority authoritative domains: ${(pillarConfig.priorityPrimaryDomains || []).join(', ')}
Suggested query angle: ${pillarConfig.searchQueryHint || ''}

Strict Rules:
- NO partisan politics, elections, speeches without measurable outcomes, crime, outrage, IPO/funding announcements without public-good breakthroughs, job openings, or webinars.
- Summarize each finding factually with its exact headline, publisher name, publication date (if shown), and concrete outcome directly supported by the search results.
- Cite your sources.`;

  const {
    text: searchReport,
    groundingChunks,
    webSearchQueries,
    hasGroundingMetadata,
  } = await callGeminiGroundedSearch({
    apiKey,
    prompt: searchPrompt,
    model,
    temperature: 0.1,
    fetchImpl,
  });

  if (!hasGroundingMetadata || groundingChunks.length === 0) {
    logger.warn?.(
      `WARN [${pillar}]: Grounded search returned no groundingChunks (hasGroundingMetadata=${hasGroundingMetadata}, queries=${webSearchQueries.length}) — skipping structuring step.`,
    );
    return {
      candidates: [],
      stats: {
        groundingUrls: 0,
        webSearchQueries,
        returnedItems: 0,
        accepted: 0,
        rejectedUngrounded: 0,
        rejectedRules: 0,
      },
    };
  }

  const resolvedChunks = await resolveGroundingChunks(groundingChunks, { fetchImpl });
  const groundedUrlMap = new Map();
  const verifiedSourceLines = [];
  const seenResolved = new Set();
  for (const chunk of resolvedChunks) {
    const resolved = chunk.resolvedUrl || chunk.url;
    groundedUrlMap.set(canonicalizeUrl(chunk.url), resolved);
    const resolvedCanon = canonicalizeUrl(resolved);
    groundedUrlMap.set(resolvedCanon, resolved);
    if (!seenResolved.has(resolvedCanon)) {
      seenResolved.add(resolvedCanon);
      const label = chunk.title ? `${chunk.title} — ` : '';
      verifiedSourceLines.push(`[${verifiedSourceLines.length + 1}] ${label}${resolved}`);
    }
  }

  // Call 2: Convert verified grounded findings into strict JSON (no search tool)
  const structurePrompt = `Extract up to ${maxItems} verified positive India stories from the grounded search findings below.

Strict Rules:
- Every "url" MUST be copied verbatim from the "Verified Search URLs" list below. Never invent, alter, or guess a URL.
- Only include stories directly supported by the findings text. If fewer than ${maxItems} stories have a matching verified URL, return only the supported ones.
- Keep "description" as a concise 60-280 char factual excerpt grounded in the findings.
- Omit partisan politics, elections, speeches without measurable outcomes, crime, outrage, IPO/funding announcements, job openings, or webinars.

Verified Search URLs:
${verifiedSourceLines.join('\n')}

Grounded Search Findings:
${searchReport || '(no summary text returned)'}

Return JSON matching:
{
  "items": [
    {
      "title": "Exact or faithful article headline",
      "url": "https://exact-url-from-verified-list",
      "publisher": "Publisher or agency name",
      "description": "60-280 char factual excerpt supported by search findings",
      "pubDate": "YYYY-MM-DD (or empty string if unknown)"
    }
  ]
}`;

  const { data } = await callGeminiJson({
    apiKey,
    prompt: structurePrompt,
    model,
    temperature: 0.0,
    useGoogleSearch: false,
    fetchImpl,
  });

  const rawItems = Array.isArray(data?.items) ? data.items : [];
  const candidates = [];
  let rejectedUngrounded = 0;
  let rejectedRules = 0;

  for (const item of rawItems) {
    if (!item || typeof item.title !== 'string' || typeof item.url !== 'string') continue;
    const rawUrl = item.url.trim();
    const inputCanon = canonicalizeUrl(rawUrl);

    // Anti-hallucination gate: only accept URLs backed verbatim by groundingChunks
    if (!isSafeExternalUrl(rawUrl) || !groundedUrlMap.has(inputCanon)) {
      rejectedUngrounded++;
      continue;
    }

    const resolvedUrl = groundedUrlMap.get(inputCanon);
    const canon = canonicalizeUrl(resolvedUrl);

    const screening = screenCandidateItem(
      {
        title: item.title.trim(),
        link: resolvedUrl,
        description: typeof item.description === 'string' ? item.description.trim() : '',
        pubDate: typeof item.pubDate === 'string' ? item.pubDate.trim() : '',
      },
      { indiaKeywordRequired: true },
      compiledRules,
      existingUrls,
      nowMs,
    );

    if (!screening.accepted) {
      rejectedRules++;
      continue;
    }

    const publisher = resolvePublisherName(item.publisher, resolvedUrl);
    candidates.push({
      title: item.title.trim(),
      link: resolvedUrl,
      canonicalUrl: canon,
      pubDate: typeof item.pubDate === 'string' ? item.pubDate.trim() : '',
      description: typeof item.description === 'string' ? item.description.trim() : '',
      articleText: '',
      feedId: `web-${pillar}`,
      feedName: publisher,
      tier: inferTrustTier(resolvedUrl, primaryTrustDomains),
      defaultCategory: pillar,
      signalHits: screening.signalHits,
      discoveryMethod: 'web-grounded',
    });
  }

  return {
    candidates: candidates.slice(0, maxItems),
    stats: {
      groundingUrls: groundingChunks.length,
      webSearchQueries,
      returnedItems: rawItems.length,
      accepted: Math.min(candidates.length, maxItems),
      rejectedUngrounded,
      rejectedRules,
    },
  };
}

/**
 * Executes Phase 1 research for a single pillar (RSS + optional grounded web discovery).
 *
 * @param {{
 *   pillar: string;
 *   feedsConfig: { feeds?: Array<Record<string, unknown>> };
 *   rules: Record<string, unknown>;
 *   pillarQueriesConfig?: Record<string, unknown>;
 *   existingUrls?: Set<string>;
 *   apiKey?: string;
 *   rssOnly?: boolean;
 *   noAi?: boolean;
 *   maxPerPillar?: number;
 *   fetchImpl?: typeof fetch;
 *   fetchArticles?: boolean;
 *   nowMs?: number;
 *   logger?: { warn?: (...args: unknown[]) => void };
 * }} options
 */
export async function researchPillar({
  pillar,
  feedsConfig,
  rules,
  pillarQueriesConfig,
  existingUrls,
  apiKey = '',
  rssOnly = false,
  noAi = false,
  maxPerPillar = 6,
  fetchImpl = fetch,
  fetchArticles = true,
  nowMs = Date.now(),
  logger = console,
}) {
  if (!ALLOWED_CATEGORIES.has(pillar)) {
    throw new Error(`Invalid pillar "${pillar}". Allowed: ${Array.from(ALLOWED_CATEGORIES).join(', ')}`);
  }

  const compiledRules = compileEditorialRules(rules);
  const existing = existingUrls ?? (await loadExistingSourceUrls());
  const assignedFeeds = (feedsConfig.feeds || []).filter(
    (f) => f.enabled && f.defaultCategory === pillar,
  );

  const rssCandidates = [];
  let rssFetchedItems = 0;
  let rssErrors = 0;

  // Track A: RSS / Atom discovery
  for (const feed of assignedFeeds) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const { res } = await fetchWithSafeRedirects(
        feed.url,
        {
          signal: controller.signal,
          headers: { 'User-Agent': BOT_USER_AGENT },
        },
        { fetchImpl },
      );
      if (!res.ok) {
        rssErrors++;
        logger.warn?.(`WARN [${pillar}]: Feed ${feed.id} returned HTTP ${res.status}`);
        continue;
      }
      const xml = await res.text();
      const items = parseRssOrAtom(xml).slice(0, 12);
      rssFetchedItems += items.length;
      for (const item of items) {
        if (!isSafeExternalUrl(item.link)) continue;
        const screening = screenCandidateItem(item, feed, compiledRules, existing, nowMs);
        if (!screening.accepted) continue;
        rssCandidates.push({
          title: item.title,
          link: item.link,
          canonicalUrl: canonicalizeUrl(item.link),
          pubDate: item.pubDate || '',
          description: item.description || '',
          articleText: '',
          feedId: feed.id,
          feedName: feed.name,
          tier: feed.tier || 'reporting',
          defaultCategory: feed.defaultCategory,
          signalHits: screening.signalHits,
          discoveryMethod: 'rss',
        });
      }
    } catch (err) {
      rssErrors++;
      logger.warn?.(
        `WARN [${pillar}]: Could not fetch ${feed.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // Track B: Grounded web discovery (optional, requires GEMINI_API_KEY)
  const webDiscoveryEnabled = Boolean(apiKey && !rssOnly && !noAi);
  let webCandidates = [];
  let webStats = {
    groundingUrls: 0,
    webSearchQueries: [],
    returnedItems: 0,
    accepted: 0,
    rejectedUngrounded: 0,
    rejectedRules: 0,
  };

  if (webDiscoveryEnabled) {
    try {
      const pillarConfig = pillarQueriesConfig?.pillars?.[pillar];
      const primaryTrustDomains = pillarQueriesConfig?.primaryTrustDomains || [];
      const webRes = await discoverWebCandidatesForPillar({
        pillar,
        pillarConfig,
        primaryTrustDomains,
        compiledRules,
        existingUrls: existing,
        apiKey,
        fetchImpl,
        nowMs,
        logger,
      });
      webCandidates = webRes.candidates;
      webStats = webRes.stats;
    } catch (err) {
      logger.warn?.(
        `WARN [${pillar}]: Web discovery failed (falling back to RSS): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Merge RSS + web candidates, deduped by canonical URL (prefer RSS/higher tier)
  const mergedByUrl = new Map();
  const tierRank = { primary: 3, reporting: 2, discovery: 1 };
  for (const c of [...rssCandidates, ...webCandidates]) {
    const prev = mergedByUrl.get(c.canonicalUrl);
    if (!prev) {
      mergedByUrl.set(c.canonicalUrl, c);
      continue;
    }
    if ((tierRank[c.tier] || 0) > (tierRank[prev.tier] || 0)) {
      mergedByUrl.set(c.canonicalUrl, {
        ...c,
        signalHits: Math.max(c.signalHits, prev.signalHits),
      });
    } else if (prev.discoveryMethod === 'web-grounded' && c.discoveryMethod === 'rss') {
      mergedByUrl.set(c.canonicalUrl, {
        ...c,
        signalHits: Math.max(c.signalHits, prev.signalHits),
      });
    }
  }

  const topCandidates = Array.from(mergedByUrl.values())
    .sort((a, b) => b.signalHits - a.signalHits || (tierRank[b.tier] || 0) - (tierRank[a.tier] || 0))
    .slice(0, maxPerPillar);

  if (fetchArticles && topCandidates.length > 0) {
    await mapWithConcurrency(topCandidates, 3, async (candidate) => {
      candidate.articleText = await fetchArticleText(candidate.link, { fetchImpl });
    });
  }

  const output = {
    pillar,
    generatedAt: new Date(nowMs).toISOString(),
    feedsChecked: assignedFeeds.length,
    webDiscoveryEnabled,
    stats: {
      rssFeeds: assignedFeeds.length,
      rssFetchedItems,
      rssAccepted: rssCandidates.length,
      rssErrors,
      web: webStats,
      mergedUnique: mergedByUrl.size,
      returned: topCandidates.length,
    },
    candidates: topCandidates,
  };

  return validatePillarResearchOutput(output);
}

async function main() {
  const { pillar, outPath, maxPerPillar, rssOnly, noAi } = parseArgs(process.argv.slice(2));
  if (!pillar || !ALLOWED_CATEGORIES.has(pillar)) {
    console.error(
      `Usage: node scripts/agents/research-pillar.mjs --pillar=<${Array.from(ALLOWED_CATEGORIES).join('|')}> [--out=.pipeline-run/pillar-<id>.json] [--max-per-pillar=6] [--rss-only] [--no-ai]`,
    );
    process.exit(1);
  }

  const feedsConfig = JSON.parse(await fs.readFile(FEEDS_PATH, 'utf8'));
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const pillarQueriesConfig = JSON.parse(await fs.readFile(PILLAR_QUERIES_PATH, 'utf8'));
  const apiKey = noAi || rssOnly ? '' : process.env.GEMINI_API_KEY || '';

  const output = await researchPillar({
    pillar,
    feedsConfig,
    rules,
    pillarQueriesConfig,
    apiKey,
    rssOnly,
    noAi,
    maxPerPillar,
  });

  const target = outPath
    ? path.resolve(ROOT, outPath)
    : path.join(ROOT, '.pipeline-run', `pillar-${pillar}.json`);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(output, null, 2)}\n`, 'utf8');

  console.log(
    `[research:${pillar}] feeds=${output.feedsChecked} rssAccepted=${output.stats.rssAccepted} webAccepted=${output.stats.web.accepted} grounding=${output.stats.web.groundingUrls} returned=${output.candidates.length} -> ${path.relative(ROOT, target)}`,
  );
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR [research-pillar]: ${err.message}`);
    process.exit(1);
  });
}
