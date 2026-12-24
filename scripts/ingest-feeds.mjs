#!/usr/bin/env node
/**
 * India Forward — Curated RSS + Optional AI Intake Script
 *
 * Fetches reputable non-partisan feeds from curation/feeds.json, applies a strict
 * deterministic anti-politics filter (curation/editorial-rules.json), optionally
 * scores & summarizes candidates with Gemini (GEMINI_API_KEY),
 * and writes human-reviewable Markdown drafts to curation/drafts/.
 *
 * Never publishes directly to src/content/stories/ — human review is always required.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FEEDS_PATH = path.join(ROOT, 'curation', 'feeds.json');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');
const STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');
const DRAFTS_DIR = path.join(ROOT, 'curation', 'drafts');

const NAMED_XML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

const NORMALIZED_CHAR_CODES = {
  8216: "'",
  8217: "'",
  8220: '"',
  8221: '"',
};

export function decodeXmlEntities(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      if (entity[0] === '#') {
        const isHex = entity[1] === 'x' || entity[1] === 'X';
        const cp = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (Object.hasOwn(NORMALIZED_CHAR_CODES, cp)) return NORMALIZED_CHAR_CODES[cp];
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      }
      return NAMED_XML_ENTITIES[entity.toLowerCase()] ?? match;
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractTag(block, tagName) {
  const rx = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = block.match(rx);
  return match ? decodeXmlEntities(match[1]) : '';
}

export function parseRssOrAtom(xml) {
  const items = [];

  // RSS <item>
  const rssMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of rssMatches) {
    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const description = extractTag(block, 'description') || extractTag(block, 'content:encoded');
    const pubDate = extractTag(block, 'pubDate') || extractTag(block, 'dc:date');
    if (title && link) {
      items.push({ title, link, description, pubDate });
    }
  }

  // Atom <entry>
  if (items.length === 0) {
    const atomMatches = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
    for (const block of atomMatches) {
      const title = extractTag(block, 'title');
      const linkHrefMatch = block.match(/<link[^>]*href=["']([^"']+)["']/i);
      const link = linkHrefMatch ? linkHrefMatch[1] : extractTag(block, 'link');
      const description = extractTag(block, 'summary') || extractTag(block, 'content');
      const pubDate = extractTag(block, 'published') || extractTag(block, 'updated');
      if (title && link) {
        items.push({ title, link, description, pubDate });
      }
    }
  }

  return items;
}

export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function escapeYaml(str = '') {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ').trim();
}

export function compileEditorialRules(rules) {
  return {
    blockedRegexes: rules.blockedPatterns.map((p) => new RegExp(p, 'i')),
    positiveRegexes: rules.positiveSignals.map(
      (w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'),
    ),
    minimumSignificanceScore: rules.minimumSignificanceScore ?? 7,
  };
}

export function screenCandidateItem(item, feed, compiledRules, existingUrls) {
  const normalizedUrl = item.link.replace(/\/$/, '');
  if (existingUrls.has(normalizedUrl)) {
    return { accepted: false, reason: 'duplicate_url', signalHits: 0 };
  }

  const text = `${item.title} ${item.description}`;
  if (feed.indiaKeywordRequired && !/\b(india|indian|isro|bharat)\b/i.test(text)) {
    return { accepted: false, reason: 'missing_india_keyword', signalHits: 0 };
  }

  // Stage 1: Deterministic anti-politics & anti-outrage filter
  const blocked = compiledRules.blockedRegexes.find((rx) => rx.test(text));
  if (blocked) {
    return { accepted: false, reason: `blocked:${blocked.source}`, signalHits: 0 };
  }

  // Require at least one constructive progress signal
  const signalHits = compiledRules.positiveRegexes.filter((rx) => rx.test(text)).length;
  if (signalHits === 0) {
    return { accepted: false, reason: 'no_positive_signal', signalHits: 0 };
  }

  return { accepted: true, signalHits };
}

export function rankCandidatesBalanced(candidates) {
  const buckets = new Map();
  for (const candidate of candidates) {
    const key = candidate.defaultCategory || 'other';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(candidate);
  }

  for (const list of buckets.values()) {
    list.sort((a, b) => b.signalHits - a.signalHits);
  }

  const orderedPillars = Array.from(buckets.entries())
    .sort((a, b) => b[1][0].signalHits - a[1][0].signalHits || a[0].localeCompare(b[0]))
    .map(([, list]) => list);

  const balanced = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const list of orderedPillars) {
      if (round < list.length) {
        balanced.push(list[round]);
        added = true;
      }
    }
    round++;
  }
  return balanced;
}

async function getExistingSourceUrls() {
  const urls = new Set();
  for (const dir of [STORIES_DIR, DRAFTS_DIR]) {
    try {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.md'));
      for (const file of files) {
        const content = await fs.readFile(path.join(dir, file), 'utf8');
        for (const match of content.matchAll(/url:\s*"?(https?:\/\/[^\s"]+)"?/g)) {
          urls.add(match[1].replace(/\/$/, ''));
        }
      }
    } catch {
      // Directory may not exist yet
    }
  }
  return urls;
}

async function evaluateWithGemini(candidate, apiKey) {
  const prompt = `You are an editorial screener for "India Forward", a strictly non-political site highlighting verified scientific, technological, humanitarian, climate, infrastructure, and cultural progress in India.

Evaluate this candidate article and return ONLY valid JSON:
Title: ${candidate.title}
Source: ${candidate.feedName}
URL: ${candidate.link}
Excerpt: ${candidate.description.slice(0, 900)}

Rules:
- REJECT (accept: false) partisan politics, elections, ministerial rhetoric without concrete measurable outcomes, crime, outrage, PR fluff, or non-India stories.
- ACCEPT (accept: true) only tangible, verifiable positive progress, innovation, humanitarian impact, ecological recovery, or civic advancement in or involving India.
- Categories must be one of: technology, science-space, humanitarian, climate, infrastructure, culture-society.

Return JSON with exact keys:
{
  "accept": boolean,
  "significanceScore": number (1-10),
  "reason": string,
  "category": string,
  "region": string (Indian state/UT or "Pan-India"),
  "summary": string (60-240 chars, neutral journalistic tone),
  "whyItMatters": string (60-320 chars, concrete human or societal impact),
  "impactMetric": string (short scannable stat, max 30 chars),
  "impactLabel": string (short label for stat, max 50 chars),
  "tags": string[] (3-5 lowercase hyphenated tags)
}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API HTTP ${res.status}`);
  }
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Empty Gemini response');
  return JSON.parse(text);
}

export function buildDraftMarkdown(candidate, ai) {
  const dateObj =
    candidate.pubDate && !Number.isNaN(Date.parse(candidate.pubDate))
      ? new Date(candidate.pubDate)
      : new Date();
  const isoDate = dateObj.toISOString().slice(0, 10);

  const category = ai?.category || candidate.defaultCategory || 'technology';
  const region = ai?.region || 'Pan-India';
  const summary =
    ai?.summary ||
    (candidate.description.length >= 60
      ? candidate.description.slice(0, 260)
      : `${candidate.title} — candidate story queued from ${candidate.feedName} for editorial verification.`);
  const whyItMatters =
    ai?.whyItMatters ||
    'TODO (Editor): Summarize the durable human, scientific, ecological, or civic impact of this milestone in 1-2 sentences.';
  const impactMetric = ai?.impactMetric || 'TODO: Metric';
  const impactLabel = ai?.impactLabel || 'TODO: Short context label';
  const tags =
    Array.isArray(ai?.tags) && ai.tags.length >= 2 ? ai.tags : [category, 'india-progress'];

  return `---
title: "${escapeYaml(candidate.title)}"
summary: "${escapeYaml(summary)}"
whyItMatters: "${escapeYaml(whyItMatters)}"
category: "${escapeYaml(category)}"
tags: [${tags.map((t) => `"${escapeYaml(t)}"`).join(', ')}]
publishedAt: ${isoDate}
region: "${escapeYaml(region)}"
impactMetric: "${escapeYaml(impactMetric)}"
impactLabel: "${escapeYaml(impactLabel)}"
featured: false
sources:
  - title: "${escapeYaml(candidate.title)}"
    publisher: "${escapeYaml(candidate.feedName)}"
    url: "${escapeYaml(candidate.link)}"
---

<!--
  HUMAN REVIEW CHECKLIST (remove before running npm run promote):
  [ ] Verified factual claims against at least one primary or reputable secondary source
  [ ] Confirmed strictly non-political (or documented politicsExceptionReason in frontmatter)
  [ ] Replaced any TODO placeholders and refined narrative in neutral, clear prose
  ${ai ? `[x] AI Pre-screened (score ${ai.significanceScore}/10): ${ai.reason}` : '[ ] Heuristic pre-screen only (no AI key configured)'}
-->

${candidate.description || 'Expand with verified context, concrete metrics, and primary source attribution.'}
`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const noAi = args.has('--no-ai');
  const limitArg = process.argv.find((a) => a.startsWith('--limit='));
  const maxDrafts = limitArg ? Math.max(1, Number(limitArg.split('=')[1]) || 5) : 5;

  const feedsConfig = JSON.parse(await fs.readFile(FEEDS_PATH, 'utf8'));
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const compiledRules = compileEditorialRules(rules);
  const existingUrls = await getExistingSourceUrls();

  const geminiKey = !noAi ? process.env.GEMINI_API_KEY : '';
  console.log(
    `India Forward Intake — mode: ${dryRun ? 'DRY RUN' : 'WRITE DRAFTS'} | AI screening: ${geminiKey ? 'Gemini enabled' : 'Heuristic only'} | max drafts: ${maxDrafts}`,
  );

  const candidates = [];

  for (const feed of feedsConfig.feeds.filter((f) => f.enabled)) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(feed.url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'IndiaForwardBot/1.0 (+https://github.com/ignosaur/india-forward)' },
      });
      clearTimeout(timer);

      if (!res.ok) {
        console.warn(`WARN: Feed ${feed.id} returned HTTP ${res.status}`);
        continue;
      }

      const xml = await res.text();
      const items = parseRssOrAtom(xml).slice(0, 12);
      console.log(`Fetched ${items.length} item(s) from ${feed.name}`);

      for (const item of items) {
        const screening = screenCandidateItem(item, feed, compiledRules, existingUrls);
        if (!screening.accepted) continue;

        candidates.push({
          ...item,
          feedId: feed.id,
          feedName: feed.name,
          defaultCategory: feed.defaultCategory,
          signalHits: screening.signalHits,
        });
      }
    } catch (err) {
      console.warn(`WARN: Could not fetch ${feed.name} (${feed.url}): ${err.message}`);
    }
  }

  const rankedCandidates = rankCandidatesBalanced(candidates);
  console.log(`Stage 1 deterministic filter passed ${rankedCandidates.length} candidate(s).`);

  if (!dryRun) {
    await fs.mkdir(DRAFTS_DIR, { recursive: true });
  }

  let written = 0;
  for (const candidate of rankedCandidates) {
    if (written >= maxDrafts) break;

    let aiResult = null;
    if (geminiKey) {
      try {
        aiResult = await evaluateWithGemini(candidate, geminiKey);
        if (
          !aiResult.accept ||
          (aiResult.significanceScore ?? 0) < compiledRules.minimumSignificanceScore
        ) {
          console.log(
            `SKIP (AI rejected ${aiResult.significanceScore ?? 0}/10): ${candidate.title} — ${aiResult.reason}`,
          );
          continue;
        }
      } catch (err) {
        console.warn(`WARN: AI screening failed for "${candidate.title}": ${err.message}`);
      }
    }

    const slug = slugify(candidate.title);
    const filename = `${new Date().toISOString().slice(0, 10)}-${slug}.md`;
    const draftPath = path.join(DRAFTS_DIR, filename);

    if (dryRun) {
      console.log(
        `[DRY RUN] Would create draft: curation/drafts/${filename} (pillar: ${candidate.defaultCategory}, signals: ${candidate.signalHits})`,
      );
    } else {
      const md = buildDraftMarkdown(candidate, aiResult);
      await fs.writeFile(draftPath, md, 'utf8');
      console.log(`CREATED draft: curation/drafts/${filename}`);
    }
    written++;
  }

  console.log(`Done. ${dryRun ? 'Previewed' : 'Generated'} ${written} candidate draft(s).`);
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
