#!/usr/bin/env node
/**
 * India Forward — Unified Multi-Agent Pipeline Planner CLI
 *
 * Orchestrates all 4 phases locally:
 *   1. Parallel fan-out across 6 Pillar Research agents (RSS + optional grounded web discovery)
 *   2. Cross-pillar Review & Corroboration agent
 *   3. Dedicated Template Writer agent
 *   4. Fail-closed Gemini + Deterministic Gate (produces gate-summary.md for Human Gate)
 *
 * Never commits directly to main or pushes to CDN — stops at curation/drafts/ for human review.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_CATEGORIES } from '../validate-stories.mjs';
import { researchPillar } from './research-pillar.mjs';
import { reviewAndCorroborate } from './review-corroborate.mjs';
import { templateDrafts } from './template-drafts.mjs';
import { runGeminiGate } from './gemini-gate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const FEEDS_PATH = path.join(ROOT, 'curation', 'feeds.json');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');
const PILLAR_QUERIES_PATH = path.join(ROOT, 'curation', 'pillar-queries.json');
const DRAFTS_DIR = path.join(ROOT, 'curation', 'drafts');

export function parseArgs(argv) {
  const flags = new Set(argv);
  const getOpt = (prefix, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  const rawPillars = getOpt('--pillars=', '');
  const pillars = rawPillars
    ? rawPillars
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : Array.from(ALLOWED_CATEGORIES);

  for (const p of pillars) {
    if (!ALLOWED_CATEGORIES.has(p)) {
      throw new Error(`Invalid pillar "${p}". Allowed: ${Array.from(ALLOWED_CATEGORIES).join(', ')}`);
    }
  }

  return {
    pillars,
    dryRun: flags.has('--dry-run'),
    noAi: flags.has('--no-ai'),
    rssOnly: flags.has('--rss-only'),
    limit: Math.max(1, Number.parseInt(getOpt('--limit=', '5'), 10) || 5),
    maxPerPillar: Math.max(1, Number.parseInt(getOpt('--max-per-pillar=', '6'), 10) || 6),
    workDir: path.resolve(ROOT, getOpt('--work-dir=', '.pipeline-run')),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const feedsConfig = JSON.parse(await fs.readFile(FEEDS_PATH, 'utf8'));
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const pillarQueriesConfig = JSON.parse(await fs.readFile(PILLAR_QUERIES_PATH, 'utf8'));
  const apiKey = opts.noAi ? '' : process.env.GEMINI_API_KEY || '';

  await fs.mkdir(opts.workDir, { recursive: true });

  console.log(
    `India Forward Multi-Agent Pipeline — mode: ${opts.dryRun ? 'DRY RUN' : 'WRITE DRAFTS'} | AI: ${apiKey ? 'enabled' : 'disabled'} | web discovery: ${apiKey && !opts.rssOnly ? 'enabled' : 'rss-only'} | pillars: ${opts.pillars.length} | limit: ${opts.limit}`,
  );

  // Phase 1: Parallel Pillar Research Fan-Out
  const pillarOutputs = await Promise.all(
    opts.pillars.map(async (pillar) => {
      const output = await researchPillar({
        pillar,
        feedsConfig,
        rules,
        pillarQueriesConfig,
        apiKey,
        rssOnly: opts.rssOnly,
        noAi: opts.noAi,
        maxPerPillar: opts.maxPerPillar,
      });
      await fs.writeFile(
        path.join(opts.workDir, `pillar-${pillar}.json`),
        `${JSON.stringify(output, null, 2)}\n`,
        'utf8',
      );
      console.log(
        `  [Phase 1] ${pillar}: rss=${output.stats.rssAccepted} web=${output.stats.web.accepted} returned=${output.candidates.length}`,
      );
      return output;
    }),
  );

  // Phase 2: Review & Corroboration
  const reviewedDossier = await reviewAndCorroborate({
    pillarOutputs,
    rules,
    primaryTrustDomains: pillarQueriesConfig.primaryTrustDomains || [],
    limit: opts.limit,
    apiKey,
    noAi: opts.noAi,
  });
  await fs.writeFile(
    path.join(opts.workDir, 'reviewed-dossier.json'),
    `${JSON.stringify(reviewedDossier, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `  [Phase 2] approved=${reviewedDossier.approved.length} corroborated=${reviewedDossier.approved.filter((a) => a.corroborated).length} rejected=${reviewedDossier.rejected.length}`,
  );

  // Phase 3: Template Writer
  const manifest = await templateDrafts({
    reviewedDossier,
    rules,
    draftsDir: DRAFTS_DIR,
    apiKey,
    noAi: opts.noAi,
    dryRun: opts.dryRun,
  });
  await fs.writeFile(
    path.join(opts.workDir, 'templated-drafts.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  console.log(`  [Phase 3] templated=${manifest.drafts.length}`);

  // Phase 4a: Fail-Closed Gemini + Deterministic Gate
  const gateReport = await runGeminiGate({
    reviewedDossier,
    manifest,
    rules,
    apiKey,
    noAi: opts.noAi,
    dryRun: opts.dryRun,
  });
  await fs.writeFile(
    path.join(opts.workDir, 'gate-report.json'),
    `${JSON.stringify(gateReport, null, 2)}\n`,
    'utf8',
  );
  await fs.writeFile(
    path.join(opts.workDir, 'gate-summary.md'),
    gateReport.summaryMarkdown,
    'utf8',
  );
  console.log(
    `  [Phase 4a] gate passed=${gateReport.passed.length} quarantined=${gateReport.quarantined.length}`,
  );

  console.log(`\n${gateReport.summaryMarkdown}`);
  console.log(
    'Human Gate: Review drafts in curation/drafts/, run `npm run promote -- curation/drafts/<file>.md`, then merge via PR -> ci.yml -> Cloudflare Pages CDN.',
  );
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR [run-pipeline]: ${err.message}`);
    process.exit(1);
  });
}
