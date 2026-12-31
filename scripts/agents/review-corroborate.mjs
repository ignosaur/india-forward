#!/usr/bin/env node
/**
 * India Forward — Phase 2: Review & Corroboration Agent
 *
 * Reads all pillar-*.json files produced by Phase 1:
 *   1. Validates every pillar output against scripts/agents/schemas.mjs
 *   2. Deduplicates across pillars & promotes highest trust tier (primary > reporting > discovery)
 *   3. Balances candidates round-robin across pillars
 *   4. Audits full text against editorial-rules.json blockedPatterns
 *   5. Corroborates single-source stories using Gemini Google Search grounding (anti-hallucination:
 *      accepts only URLs present verbatim in groundingChunks, independent host+publisher, reachable)
 *   6. Extracts grounded verifiedFacts[] strictly from source text
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizeUrl,
  compileEditorialRules,
  groupCorroboratingCandidates,
  rankCandidatesBalanced,
} from '../ingest-feeds.mjs';
import {
  DEFAULT_GEMINI_MODEL,
  callGeminiGroundedSearch,
  callGeminiJson,
  inferTrustTier,
  isSafeExternalUrl,
  probeUrlReachable,
  resolveGroundingChunks,
} from './http-and-gemini.mjs';
import { validatePillarResearchOutput, validateReviewedDossier } from './schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');
const PILLAR_QUERIES_PATH = path.join(ROOT, 'curation', 'pillar-queries.json');

function parseArgs(argv) {
  const flags = new Set(argv);
  const getOpt = (prefix, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  return {
    inDir: getOpt('--in-dir=', '.pipeline-run'),
    outPath: getOpt('--out=', '.pipeline-run/reviewed-dossier.json'),
    limit: Math.max(1, Number.parseInt(getOpt('--limit=', '5'), 10) || 5),
    noAi: flags.has('--no-ai'),
  };
}

function getNormalizedHost(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function countIndependentSources(sources = []) {
  const hosts = new Set();
  const publishers = new Set();
  for (const s of sources) {
    const host = getNormalizedHost(s.url);
    const pub = String(s.publisher || '').trim().toLowerCase();
    if (host) hosts.add(host);
    if (pub) publishers.add(pub);
  }
  return Math.min(hosts.size, publishers.size);
}

function extractHeuristicFacts(candidate) {
  const combined = `${candidate.description || ''} ${candidate.articleText || ''}`.trim();
  if (!combined) return [];
  const sentences = combined
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 30 && s.length <= 260);
  const quantitative = sentences.filter((s) => /\d|%|gw|mw|km|crore|million|billion|202\d/i.test(s));
  const chosen = quantitative.length > 0 ? quantitative : sentences;
  return chosen.slice(0, 4);
}

/**
 * Finds an independent corroborating source via Gemini Google Search grounding.
 * Only attaches URLs verified in groundingChunks, distinct in host+publisher, and reachable.
 *
 * @param {{
 *   candidate: Record<string, any>;
 *   existingSources: Array<{ title?: string; publisher?: string; url: string }>;
 *   primaryTrustDomains?: string[];
 *   apiKey: string;
 *   model?: string;
 *   fetchImpl?: typeof fetch;
 *   logger?: { warn?: (...args: unknown[]) => void };
 * }} options
 */
export async function corroborateCandidateWithGemini({
  candidate,
  existingSources,
  primaryTrustDomains = [],
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
  logger = console,
}) {
  if (!apiKey) {
    return { extraSources: [], verifiedFacts: [] };
  }

  const existingHosts = new Set(existingSources.map((s) => getNormalizedHost(s.url)).filter(Boolean));
  const existingPublishers = new Set(
    existingSources.map((s) => String(s.publisher || '').trim().toLowerCase()).filter(Boolean),
  );

  // Call 1: Plain-text Google Search grounding (avoids strict JSON prompts skipping search)
  const searchPrompt = `You are a fact-checking editor for "India Forward" (strictly non-partisan, verified progress journalism).

Primary story to corroborate:
Title: ${candidate.title}
Primary Source: ${existingSources[0]?.publisher || candidate.feedName} (${existingSources[0]?.url || candidate.link})
Excerpt: ${(candidate.description || '').slice(0, 400)}
Article snippet: ${(candidate.articleText || '').slice(0, 1400)}

Task:
1. Use Google Search to find 1-2 INDEPENDENT corroborating sources (different publisher and domain from ${Array.from(existingHosts).join(', ')}) reporting on this exact milestone — prefer official agencies (ISRO, PIB, WHO, UNESCO, ministries, universities) or established newsrooms.
2. Summarize the independent corroboration and list 2-5 concise, verifiable factual statements (numbers, dates, locations, outcomes) directly supported by the text/search results. NEVER invent or extrapolate numbers.
3. Cite your sources.`;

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
      `WARN [review]: Corroboration search returned no groundingChunks for "${candidate.title}" (hasGroundingMetadata=${hasGroundingMetadata}, queries=${webSearchQueries.length}) — skipping structuring step.`,
    );
    return { extraSources: [], verifiedFacts: [] };
  }

  const resolvedChunks = await resolveGroundingChunks(groundingChunks, { fetchImpl });
  const groundedMap = new Map();
  const verifiedSourceLines = [];
  const seenResolved = new Set();
  for (const c of resolvedChunks) {
    const resolved = c.resolvedUrl || c.url;
    groundedMap.set(canonicalizeUrl(c.url), resolved);
    const resolvedCanon = canonicalizeUrl(resolved);
    groundedMap.set(resolvedCanon, resolved);
    if (!seenResolved.has(resolvedCanon)) {
      seenResolved.add(resolvedCanon);
      const label = c.title ? `${c.title} — ` : '';
      verifiedSourceLines.push(`[${verifiedSourceLines.length + 1}] ${label}${resolved}`);
    }
  }

  // Call 2: Convert verified corroboration findings into strict JSON (no search tool)
  const structurePrompt = `Extract independent corroborating sources and verified facts from the grounded search findings below.

Primary story: ${candidate.title}
Already cited domains (exclude these): ${Array.from(existingHosts).join(', ')}

Strict Rules:
- Every "url" MUST be copied verbatim from the "Verified Search URLs" list below. Never invent, alter, or guess a URL.
- Only include sources reporting on this exact milestone from a different publisher and domain than the already cited domains.
- List 2-5 concise factual statements directly supported by the findings text. NEVER invent or extrapolate numbers.

Verified Search URLs:
${verifiedSourceLines.join('\n')}

Grounded Search Findings:
${searchReport || '(no summary text returned)'}

Return JSON matching:
{
  "corroborating": [
    {
      "title": "Exact headline",
      "publisher": "Independent publisher name",
      "url": "https://exact-url-from-verified-list"
    }
  ],
  "verifiedFacts": ["Short factual statement strictly grounded in sources"]
}`;

  const { data } = await callGeminiJson({
    apiKey,
    prompt: structurePrompt,
    model,
    temperature: 0.0,
    useGoogleSearch: false,
    fetchImpl,
  });
  const extraSources = [];

  for (const item of Array.isArray(data?.corroborating) ? data.corroborating : []) {
    if (!item || typeof item.url !== 'string' || typeof item.title !== 'string') continue;
    const rawUrl = item.url.trim();
    const inputCanon = canonicalizeUrl(rawUrl);
    if (!isSafeExternalUrl(rawUrl) || !groundedMap.has(inputCanon)) continue;

    const resolvedUrl = groundedMap.get(inputCanon);
    const host = getNormalizedHost(resolvedUrl);
    const publisher =
      typeof item.publisher === 'string' && item.publisher.trim().length >= 2
        ? item.publisher.trim()
        : host;
    const pubKey = publisher.toLowerCase();

    if (!host || existingHosts.has(host) || existingPublishers.has(pubKey)) continue;

    const probe = await probeUrlReachable(resolvedUrl, { fetchImpl });
    if (!probe.ok) continue;

    existingHosts.add(host);
    existingPublishers.add(pubKey);
    extraSources.push({
      title: item.title.trim(),
      publisher,
      url: resolvedUrl,
      tier: inferTrustTier(resolvedUrl, primaryTrustDomains),
      origin: 'corroboration',
    });
    if (extraSources.length >= 2) break;
  }

  const verifiedFacts = Array.isArray(data?.verifiedFacts)
    ? data.verifiedFacts
        .filter((f) => typeof f === 'string' && f.trim().length >= 10 && f.trim().length <= 300)
        .map((f) => f.trim())
        .slice(0, 6)
    : [];

  return { extraSources, verifiedFacts };
}

/**
 * Executes Phase 2 review & corroboration across validated pillar research outputs.
 *
 * @param {{
 *   pillarOutputs: unknown[];
 *   rules: Record<string, unknown>;
 *   primaryTrustDomains?: string[];
 *   limit?: number;
 *   apiKey?: string;
 *   noAi?: boolean;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: number;
 *   logger?: { warn?: (...args: unknown[]) => void };
 * }} options
 */
export async function reviewAndCorroborate({
  pillarOutputs,
  rules,
  primaryTrustDomains = [],
  limit = 5,
  apiKey = '',
  noAi = false,
  fetchImpl = fetch,
  nowMs = Date.now(),
  logger = console,
}) {
  const compiledRules = compileEditorialRules(rules);
  const allCandidates = [];

  for (const rawOutput of pillarOutputs) {
    const validated = validatePillarResearchOutput(rawOutput);
    for (const c of validated.candidates) {
      allCandidates.push(c);
    }
  }

  // Cross-pillar dedupe & trust-tier promotion
  const grouped = groupCorroboratingCandidates(allCandidates);
  const ranked = rankCandidatesBalanced(grouped);

  const approved = [];
  const rejected = [];

  for (const candidate of ranked) {
    if (approved.length >= limit) break;

    const auditText = `${candidate.title} ${candidate.description || ''} ${(candidate.articleText || '').slice(0, 1500)}`;
    const blocked = compiledRules.blockedRegexes.find((rx) => rx.test(auditText));
    if (blocked) {
      rejected.push({
        title: candidate.title,
        reason: `blocked_full_text:${blocked.source}`,
      });
      continue;
    }

    const sources = [
      {
        title: candidate.title,
        publisher: candidate.feedName,
        url: candidate.link,
        tier: candidate.tier || 'reporting',
        origin: 'feed',
      },
      ...(candidate.corroboratingSources || []).map((s) => ({
        title: s.title,
        publisher: s.publisher,
        url: s.url,
        tier: s.tier || 'reporting',
        origin: 'feed',
      })),
    ];

    let verifiedFacts = [];
    if (apiKey && !noAi && countIndependentSources(sources) < 2) {
      try {
        const res = await corroborateCandidateWithGemini({
          candidate,
          existingSources: sources,
          primaryTrustDomains,
          apiKey,
          fetchImpl,
          logger,
        });
        sources.push(...res.extraSources);
        verifiedFacts = res.verifiedFacts;
      } catch (err) {
        logger.warn?.(
          `WARN [review]: Corroboration error for "${candidate.title}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (verifiedFacts.length === 0) {
      verifiedFacts = extractHeuristicFacts(candidate);
    }

    const independentDomainCount = countIndependentSources(sources);
    approved.push({
      title: candidate.title,
      pillar: candidate.defaultCategory,
      pubDate: candidate.pubDate || '',
      description: candidate.description || '',
      articleText: candidate.articleText || '',
      tier: candidate.tier || 'reporting',
      signalHits: candidate.signalHits,
      discoveryMethod: candidate.discoveryMethod || 'rss',
      sources,
      independentDomainCount,
      corroborated: independentDomainCount >= 2,
      verifiedFacts,
    });
  }

  return validateReviewedDossier({
    generatedAt: new Date(nowMs).toISOString(),
    maxDrafts: limit,
    approved,
    rejected,
  });
}

async function main() {
  const { inDir, outPath, limit, noAi } = parseArgs(process.argv.slice(2));
  const absInDir = path.resolve(ROOT, inDir);
  const absOut = path.resolve(ROOT, outPath);

  const files = (await fs.readdir(absInDir))
    .filter((f) => f.startsWith('pillar-') && f.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No pillar-*.json files found in ${absInDir}`);
  }

  const pillarOutputs = [];
  for (const file of files) {
    const raw = JSON.parse(await fs.readFile(path.join(absInDir, file), 'utf8'));
    pillarOutputs.push(raw);
  }

  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const pillarQueries = JSON.parse(await fs.readFile(PILLAR_QUERIES_PATH, 'utf8'));
  const apiKey = noAi ? '' : process.env.GEMINI_API_KEY || '';

  const dossier = await reviewAndCorroborate({
    pillarOutputs,
    rules,
    primaryTrustDomains: pillarQueries.primaryTrustDomains || [],
    limit,
    apiKey,
    noAi,
  });

  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.writeFile(absOut, `${JSON.stringify(dossier, null, 2)}\n`, 'utf8');

  const corroboratedCount = dossier.approved.filter((a) => a.corroborated).length;
  console.log(
    `[review] inputs=${files.length} approved=${dossier.approved.length} corroborated=${corroboratedCount} rejected=${dossier.rejected.length} -> ${path.relative(ROOT, absOut)}`,
  );
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR [review-corroborate]: ${err.message}`);
    process.exit(1);
  });
}
