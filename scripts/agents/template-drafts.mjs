#!/usr/bin/env node
/**
 * India Forward — Phase 3: Template Writer Agent
 *
 * Consumes approved dossiers from reviewed-dossier.json and formats them into
 * Astro Markdown drafts in curation/drafts/ adhering to src/content.config.ts
 * and scripts/promote-draft.mjs checklist conventions.
 *
 * Strictly separated from Phase 1 discovery and Phase 4a Gemini grounding gate.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDraftMarkdown,
  escapeYaml,
  slugify,
} from '../ingest-feeds.mjs';
import {
  ALLOWED_CATEGORIES,
  compileBlockedPatterns,
  validateStoryContent,
} from '../validate-stories.mjs';
import {
  DEFAULT_GEMINI_MODEL,
  callGeminiJson,
} from './http-and-gemini.mjs';
import {
  validateReviewedDossier,
  validateTemplatedManifest,
} from './schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');
const DEFAULT_DRAFTS_DIR = path.join(ROOT, 'curation', 'drafts');

function parseArgs(argv) {
  const flags = new Set(argv);
  const getOpt = (prefix, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  return {
    inPath: getOpt('--in=', '.pipeline-run/reviewed-dossier.json'),
    outPath: getOpt('--out=', '.pipeline-run/templated-drafts.json'),
    draftsDir: getOpt('--drafts-dir=', DEFAULT_DRAFTS_DIR),
    dryRun: flags.has('--dry-run'),
    noAi: flags.has('--no-ai'),
  };
}

function boundedString(val, minLen, maxLen) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) return null;
  return trimmed;
}

function sanitizeTags(rawTags, fallbackCategory) {
  const cleaned = Array.isArray(rawTags)
    ? rawTags
        .filter((t) => typeof t === 'string')
        .map((t) => t.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''))
        .filter((t) => t.length >= 2 && t.length <= 40)
        .slice(0, 7)
    : [];
  const unique = Array.from(new Set(cleaned));
  if (unique.length >= 2) return unique;
  return [fallbackCategory, 'india-progress'];
}

function sanitizeMarkdownBody(rawBody) {
  if (typeof rawBody !== 'string') return null;
  const trimmed = rawBody.trim();
  if (trimmed.length < 150) return null;
  const hasRawHtml = /<\/?[a-z][^>]*>/i.test(trimmed);
  const hasUnsafeScheme =
    /(?:\]\s*\(\s*<?|^\s*\[[^\]]+\]:\s*<?)(?:javascript|vbscript|data)\s*:/im.test(trimmed);
  if (hasRawHtml || hasUnsafeScheme) return null;
  return trimmed;
}

/**
 * Generates schema-aligned editorial copy grounded strictly in verified dossier facts.
 */
export async function draftWithGemini({
  dossier,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
}) {
  const sourcesList = dossier.sources
    .map((s, idx) => `${idx + 1}. ${s.publisher} (${s.tier}): ${s.title} — ${s.url}`)
    .join('\n');
  const factsList = (dossier.verifiedFacts || []).map((f) => `- ${f}`).join('\n') || '- (none extracted)';

  const prompt = `You are the senior editorial writer for "India Forward", a calm, fact-grounded, strictly non-partisan publication highlighting durable progress in India.

Write a structured draft strictly grounded in the dossier below.
Title: ${dossier.title}
Pillar: ${dossier.pillar}
Published: ${dossier.pubDate || 'unknown'}
Excerpt: ${dossier.description}
Article context: ${(dossier.articleText || '').slice(0, 2600)}
Verified facts:
${factsList}
Sources:
${sourcesList}

Strict Writing & Grounding Rules:
- Neutral, clear, journalistic prose. No hype, no partisan framing, no raw HTML tags.
- NEVER invent, extrapolate, or guess any metric, date, region, quote, or institution not present above.
- If region, impactMetric, or impactLabel is not explicitly supported by the facts above, return null for that field.
- Schema bounds:
  - title: 12-160 chars
  - summary: 40-360 chars
  - whyItMatters: 40-460 chars
  - tags: 3-5 lowercase hyphenated strings (2-40 chars each)
  - region: 2-80 chars (Indian state/UT or "Pan-India" only if supported, else null)
  - impactMetric: 2-48 chars (short explicit stat, else null)
  - impactLabel: 2-64 chars (short context label for stat, else null)
  - body: 2-4 short paragraphs of pure Markdown (optionally 1-2 "## " subheadings), minimum 220 chars, NO raw HTML, NO javascript:/data:/vbscript: URLs.

Return ONLY valid JSON:
{
  "title": string,
  "summary": string,
  "whyItMatters": string,
  "category": "${dossier.pillar}",
  "tags": string[],
  "region": string | null,
  "impactMetric": string | null,
  "impactLabel": string | null,
  "body": string
}`;

  const { data } = await callGeminiJson({
    apiKey,
    prompt,
    model,
    temperature: 0.2,
    useGoogleSearch: false,
    fetchImpl,
  });

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Template writer returned non-object JSON');
  }

  const category = ALLOWED_CATEGORIES.has(data.category) ? data.category : dossier.pillar;
  return {
    title: boundedString(data.title, 12, 160) || dossier.title.slice(0, 160),
    summary: boundedString(data.summary, 40, 360),
    whyItMatters: boundedString(data.whyItMatters, 40, 460),
    category,
    tags: sanitizeTags(data.tags, category),
    region: boundedString(data.region, 2, 80),
    impactMetric: boundedString(data.impactMetric, 2, 48),
    impactLabel: boundedString(data.impactLabel, 2, 64),
    body: sanitizeMarkdownBody(data.body),
  };
}

/**
 * Renders a complete draft Markdown file with promote-draft.mjs compatible checklist comment.
 */
export function renderDraftMarkdown(dossier, writerOutput) {
  if (!writerOutput) {
    // Clean deterministic fallback reusing ingest-feeds.mjs
    const primary = dossier.sources[0];
    const fallbackCandidate = {
      title: dossier.title,
      link: primary.url,
      description: dossier.description,
      pubDate: dossier.pubDate,
      feedName: primary.publisher,
      tier: dossier.tier,
      defaultCategory: dossier.pillar,
      corroboratingSources: dossier.sources.slice(1).map((s) => ({
        title: s.title,
        publisher: s.publisher,
        url: s.url,
        tier: s.tier,
      })),
    };
    return buildDraftMarkdown(fallbackCandidate, null);
  }

  const dateObj =
    dossier.pubDate && !Number.isNaN(Date.parse(dossier.pubDate))
      ? new Date(dossier.pubDate)
      : new Date();
  const isoDate = dateObj.toISOString().slice(0, 10);

  const summary =
    writerOutput.summary ||
    (dossier.description.length >= 40
      ? dossier.description.slice(0, 320)
      : `${dossier.title} — candidate story queued for editorial verification.`);
  const whyItMatters =
    writerOutput.whyItMatters ||
    'TODO (Editor): Summarize the durable human, scientific, ecological, or civic impact of this milestone in 1-2 sentences.';
  const region = writerOutput.region || 'TODO: Region';
  const impactMetric = writerOutput.impactMetric || 'TODO: Metric';
  const impactLabel = writerOutput.impactLabel || 'TODO: Short context label';
  const body =
    writerOutput.body ||
    dossier.description ||
    'TODO (Editor): Expand with verified context and primary source attribution.';

  const sourcesYaml = dossier.sources
    .map(
      (s) =>
        `  - title: "${escapeYaml(s.title)}"\n    publisher: "${escapeYaml(s.publisher)}"\n    url: "${escapeYaml(s.url)}"`,
    )
    .join('\n');

  const corroborationNote =
    dossier.independentDomainCount >= 2
      ? `[x] Auto-corroborated across ${dossier.independentDomainCount} independent sources (verify factual agreement)`
      : '[ ] Add at least 1 independent corroborating source (or singlePrimarySourceReason for official releases)';

  return `---
title: "${escapeYaml(writerOutput.title)}"
summary: "${escapeYaml(summary)}"
whyItMatters: "${escapeYaml(whyItMatters)}"
category: "${escapeYaml(writerOutput.category)}"
tags: [${writerOutput.tags.map((t) => `"${escapeYaml(t)}"`).join(', ')}]
publishedAt: ${isoDate}
region: "${escapeYaml(region)}"
impactMetric: "${escapeYaml(impactMetric)}"
impactLabel: "${escapeYaml(impactLabel)}"
featured: false
sources:
${sourcesYaml}
---

<!--
  HUMAN REVIEW CHECKLIST (remove before running npm run promote):
  Discovery method: ${dossier.discoveryMethod}
  Source tier: ${dossier.tier} (primary = official/peer-reviewed, reporting = newsroom, discovery = curated feature)
  ${corroborationNote}
  [ ] Verified every factual claim, metric, and region against primary or reputable independent sources
  [ ] Confirmed strictly non-political (or documented politicsExceptionReason in frontmatter)
  [ ] Replaced any TODO placeholders and refined narrative in neutral, clear prose
  [x] Formatted by Phase 3 Template Writer Agent (pending Phase 4 Gemini + Human Gate)
-->

${body}
`;
}

/**
 * Executes Phase 3 templating for all approved dossiers.
 *
 * @param {{
 *   reviewedDossier: unknown;
 *   rules: Record<string, unknown>;
 *   draftsDir?: string;
 *   apiKey?: string;
 *   noAi?: boolean;
 *   dryRun?: boolean;
 *   fetchImpl?: typeof fetch;
 *   nowMs?: number;
 *   logger?: { warn?: (...args: unknown[]) => void };
 * }} options
 */
export async function templateDrafts({
  reviewedDossier,
  rules,
  draftsDir = DEFAULT_DRAFTS_DIR,
  apiKey = '',
  noAi = false,
  dryRun = false,
  fetchImpl = fetch,
  nowMs = Date.now(),
  logger = console,
}) {
  const dossier = validateReviewedDossier(reviewedDossier);
  const blockedRegexes = compileBlockedPatterns(rules.blockedPatterns);
  const datePrefix = new Date(nowMs).toISOString().slice(0, 10);

  if (!dryRun) {
    await fs.mkdir(draftsDir, { recursive: true });
  }

  const drafts = [];
  const usedSlugs = new Set();
  for (const item of dossier.approved) {
    let writerOutput = null;
    if (apiKey && !noAi) {
      try {
        writerOutput = await draftWithGemini({ dossier: item, apiKey, fetchImpl });
      } catch (err) {
        logger.warn?.(
          `WARN [template]: Gemini writer failed for "${item.title}" (falling back to deterministic template): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const markdown = renderDraftMarkdown(item, writerOutput);
    const strippedChecklist = markdown.replace(
      /<!--[\s\S]*?HUMAN REVIEW CHECKLIST[\s\S]*?-->\s*/g,
      '',
    );
    const hasTodo = strippedChecklist.includes('TODO');
    const preValidationErrors = validateStoryContent(strippedChecklist, blockedRegexes);

    const baseSlug = slugify(writerOutput?.title || item.title) || 'story';
    let slug = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug.slice(0, 60)}-${suffix++}`;
    }
    usedSlugs.add(slug);

    const filename = `${datePrefix}-${slug}.md`;
    const draftPath = path.join(draftsDir, filename);

    if (!dryRun) {
      await fs.writeFile(draftPath, markdown, 'utf8');
    }

    drafts.push({
      slug,
      filename,
      draftPath,
      pillar: item.pillar,
      title: writerOutput?.title || item.title,
      primarySourceUrl: item.sources[0]?.url,
      sourceCount: item.sources.length,
      discoveryMethod: item.discoveryMethod,
      hasTodo,
      preValidationErrors,
    });
  }

  return validateTemplatedManifest({
    generatedAt: new Date(nowMs).toISOString(),
    dryRun,
    drafts,
  });
}

async function main() {
  const { inPath, outPath, draftsDir, dryRun, noAi } = parseArgs(process.argv.slice(2));
  const absIn = path.resolve(ROOT, inPath);
  const absOut = path.resolve(ROOT, outPath);
  const absDrafts = path.resolve(ROOT, draftsDir);

  const reviewedDossier = JSON.parse(await fs.readFile(absIn, 'utf8'));
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const apiKey = noAi ? '' : process.env.GEMINI_API_KEY || '';

  const manifest = await templateDrafts({
    reviewedDossier,
    rules,
    draftsDir: absDrafts,
    apiKey,
    noAi,
    dryRun,
  });

  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.writeFile(absOut, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(
    `[template] mode=${dryRun ? 'dry-run' : 'write'} drafts=${manifest.drafts.length} -> ${path.relative(ROOT, absOut)}`,
  );
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR [template-drafts]: ${err.message}`);
    process.exit(1);
  });
}
