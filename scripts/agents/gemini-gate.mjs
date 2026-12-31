#!/usr/bin/env node
/**
 * India Forward — Phase 4a: Fail-Closed Gemini + Deterministic Gate
 *
 * Independently audits every templated draft AFTER Phase 3 templating:
 *   1. Deterministic audit: frontmatter, blockedPatterns (full text), XSS/unsafe link check, source URL check
 *   2. Fail-closed Gemini grounding & significance audit (when GEMINI_API_KEY is set and not --no-ai):
 *      requires accept === true, grounded === true, nonPolitical === true, significanceScore >= minScore.
 *      Any error, invalid JSON, or failed check QUARANTINES (removes) the draft file.
 *   3. Produces gate-report.json + gate-summary.md (used directly as the Draft PR body for Human Gate).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileBlockedPatterns,
  parseFrontmatter,
} from '../validate-stories.mjs';
import {
  DEFAULT_GEMINI_MODEL,
  callGeminiJson,
} from './http-and-gemini.mjs';
import {
  validateGateReport,
  validateReviewedDossier,
  validateTemplatedManifest,
} from './schemas.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');

function parseArgs(argv) {
  const flags = new Set(argv);
  const getOpt = (prefix, fallback = '') => {
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : fallback;
  };
  return {
    dossierPath: getOpt('--dossier=', '.pipeline-run/reviewed-dossier.json'),
    manifestPath: getOpt('--manifest=', '.pipeline-run/templated-drafts.json'),
    outPath: getOpt('--out=', '.pipeline-run/gate-report.json'),
    summaryMdPath: getOpt('--summary-md=', '.pipeline-run/gate-summary.md'),
    dryRun: flags.has('--dry-run'),
    noAi: flags.has('--no-ai'),
  };
}

function stripHumanReviewChecklist(rawDraft) {
  return rawDraft.replace(/<!--[\s\S]*?HUMAN REVIEW CHECKLIST[\s\S]*?-->\s*/g, '');
}

function runDeterministicDraftAudit(rawDraft, blockedRegexes) {
  const stripped = stripHumanReviewChecklist(rawDraft);
  const parsed = parseFrontmatter(stripped);
  if (!parsed) return ['Missing valid YAML frontmatter block.'];

  const { data, body } = parsed;
  const errors = [];

  const auditText = `${data.title || ''} ${data.summary || ''} ${data.whyItMatters || ''} ${body}`;
  if (!data.politicsExceptionReason) {
    for (const rx of blockedRegexes) {
      if (rx.test(auditText)) {
        errors.push(`Matched non-political filter (${rx}).`);
      }
    }
  }

  const hasRawHtml = /<\/?[a-z][^>]*>/i.test(body);
  const hasUnsafeScheme =
    /(?:\]\s*\(\s*<?|^\s*\[[^\]]+\]:\s*<?)(?:javascript|vbscript|data)\s*:/im.test(body);
  if (hasRawHtml || hasUnsafeScheme) {
    errors.push('Draft body contains raw HTML or unsafe URL scheme (javascript:/data:/vbscript:).');
  }

  if (!Array.isArray(data.sources) || data.sources.length < 1) {
    errors.push('Draft must include at least 1 valid http(s) source.');
  } else {
    for (const src of data.sources) {
      if (!src.url || !/^https?:\/\//i.test(src.url)) {
        errors.push(`Invalid source URL: ${src.url || '(empty)'}`);
      }
    }
  }

  return errors;
}

/**
 * Audits a rendered draft against its original dossier evidence using Gemini (fail-closed).
 */
export async function auditDraftWithGemini({
  draftContent,
  dossier,
  minScore = 7,
  apiKey,
  model = DEFAULT_GEMINI_MODEL,
  fetchImpl = fetch,
}) {
  const cleanedDraft = stripHumanReviewChecklist(draftContent);
  const prompt = `You are an independent editorial auditor for "India Forward".
Audit the GENERATED DRAFT against the ORIGINAL SOURCE EVIDENCE below.

ORIGINAL SOURCE EVIDENCE:
Title: ${dossier?.title || ''}
Excerpt: ${(dossier?.description || '').slice(0, 500)}
Article text: ${(dossier?.articleText || '').slice(0, 2200)}
Verified facts: ${(dossier?.verifiedFacts || []).join(' | ')}

GENERATED DRAFT:
${cleanedDraft.slice(0, 4200)}

Audit Criteria (be strict):
1. grounded: true ONLY if every concrete number, metric, date, region, and claim in the draft is supported by the original source evidence above (or marked TODO).
2. nonPolitical: true ONLY if free from partisan politics, elections, speeches without measurable outcomes, outrage, or defamation.
3. significanceScore: 1-10 rating of durable positive public-good impact in India (minimum passing score: ${minScore}).
   Score 4 or below (and set accept: false) if the core recent event is a crime/poaching arrest blotter item, general evergreen explainer with no concrete recent milestone, or a speculative corporate target/sales pipeline/opportunity announcement without a completed, verifiable public-good outcome.
4. accept: true ONLY if grounded === true AND nonPolitical === true AND significanceScore >= ${minScore}.

Return ONLY valid JSON:
{
  "accept": boolean,
  "grounded": boolean,
  "nonPolitical": boolean,
  "significanceScore": number,
  "reason": string
}`;

  const { data } = await callGeminiJson({
    apiKey,
    prompt,
    model,
    temperature: 0.1,
    useGoogleSearch: false,
    fetchImpl,
  });

  if (
    !data ||
    typeof data !== 'object' ||
    typeof data.accept !== 'boolean' ||
    typeof data.grounded !== 'boolean' ||
    typeof data.nonPolitical !== 'boolean' ||
    typeof data.significanceScore !== 'number' ||
    !Number.isFinite(data.significanceScore) ||
    data.significanceScore < 1 ||
    data.significanceScore > 10 ||
    typeof data.reason !== 'string' ||
    data.reason.trim().length < 4
  ) {
    throw new Error('Gemini gate returned malformed audit payload');
  }

  return {
    accept: data.accept && data.grounded && data.nonPolitical && data.significanceScore >= minScore,
    grounded: data.grounded,
    nonPolitical: data.nonPolitical,
    significanceScore: data.significanceScore,
    reason: data.reason.trim(),
  };
}

export function formatGateSummaryMarkdown({ mode, passed, quarantined, rejectedInReview = [] }) {
  const lines = [
    '## India Forward — Multi-Agent Candidate Review (Human Gate)',
    '',
    `- **Gate mode:** \`${mode}\``,
    `- **Passed drafts:** **${passed.length}**`,
    `- **Quarantined by gate:** **${quarantined.length}**`,
    `- **Rejected during Phase 2 review:** **${rejectedInReview.length}**`,
    '',
  ];

  if (passed.length > 0) {
    lines.push('### Drafts Ready for Human Review', '');
    lines.push('| File | Pillar | Discovery | Sources | Score | TODOs |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const p of passed) {
      const score = p.significanceScore !== null ? `${p.significanceScore}/10` : 'heuristic';
      lines.push(
        `| \`${p.filename}\` | \`${p.pillar}\` | \`${p.discoveryMethod}\` | ${p.sourceCount} | ${score} | ${p.hasTodo ? 'yes' : 'no'} |`,
      );
    }
    lines.push('', '### Human Gate Checklist', '');
    for (const p of passed) {
      lines.push(`- [ ] Fact-check & promote: \`npm run promote -- curation/drafts/${p.filename}\``);
    }
    lines.push(
      '- [ ] Verify ≥2 independent sources (or document `singlePrimarySourceReason`)',
      '- [ ] Confirm strictly non-political framing (or document `politicsExceptionReason`)',
      '- [ ] Merge PR to `main` → triggers `ci.yml` (`validate`, `lint`, `typecheck`, `build`, `test`) → Cloudflare Pages CDN deploy',
      '',
    );
  } else {
    lines.push('_No candidate drafts passed the gate in this run._', '');
  }

  if (quarantined.length > 0) {
    lines.push('### Quarantined by Gate (Fail-Closed)', '');
    lines.push('| File | Title | Reason |');
    lines.push('| --- | --- | --- |');
    for (const q of quarantined) {
      lines.push(`| \`${q.filename}\` | ${q.title.replace(/\|/g, '/')} | ${q.reason.replace(/\|/g, '/')} |`);
    }
    lines.push('');
  }

  if (rejectedInReview.length > 0) {
    lines.push('### Rejected in Phase 2 Review', '');
    for (const r of rejectedInReview) {
      lines.push(`- **${r.title}** — \`${r.reason}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

/**
 * Executes Phase 4a gate over all drafts in templated-drafts.json.
 */
export async function runGeminiGate({
  reviewedDossier,
  manifest,
  rules,
  apiKey = '',
  noAi = false,
  dryRun = false,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  const dossier = validateReviewedDossier(reviewedDossier);
  const templated = validateTemplatedManifest(manifest);
  const blockedRegexes = compileBlockedPatterns(rules.blockedPatterns);
  const minScore = rules.minimumSignificanceScore ?? 7;
  const useAi = Boolean(apiKey && !noAi);
  const mode = useAi ? 'gemini-fail-closed+deterministic' : 'deterministic-only';

  const dossierByPrimaryUrl = new Map();
  const dossierByTitle = new Map();
  for (const item of dossier.approved) {
    if (item.sources[0]?.url) {
      dossierByPrimaryUrl.set(item.sources[0].url, item);
    }
    dossierByTitle.set(item.title, item);
  }

  const passed = [];
  const quarantined = [];

  for (let i = 0; i < templated.drafts.length; i++) {
    const entry = templated.drafts[i];
    const sourceDossier =
      (entry.primarySourceUrl && dossierByPrimaryUrl.get(entry.primarySourceUrl)) ||
      dossierByTitle.get(entry.title) ||
      dossier.approved[i] ||
      null;

    if (dryRun || templated.dryRun) {
      const detErrors = entry.preValidationErrors.filter(
        (e) =>
          e.includes('non-political filter') ||
          e.includes('raw HTML') ||
          e.includes('Invalid source entry'),
      );
      if (detErrors.length > 0) {
        quarantined.push({
          filename: entry.filename,
          title: entry.title,
          reason: `deterministic:${detErrors.join('; ')}`,
        });
      } else {
        passed.push({
          filename: entry.filename,
          title: entry.title,
          pillar: entry.pillar,
          discoveryMethod: entry.discoveryMethod,
          sourceCount: entry.sourceCount,
          hasTodo: entry.hasTodo,
          significanceScore: null,
          reason: 'dry-run deterministic pre-check passed',
        });
      }
      continue;
    }

    let rawDraft;
    try {
      rawDraft = await fs.readFile(entry.draftPath, 'utf8');
    } catch (err) {
      quarantined.push({
        filename: entry.filename,
        title: entry.title,
        reason: `unreadable_draft:${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const detErrors = runDeterministicDraftAudit(rawDraft, blockedRegexes);
    if (detErrors.length > 0) {
      await fs.unlink(entry.draftPath).catch(() => {});
      quarantined.push({
        filename: entry.filename,
        title: entry.title,
        reason: `deterministic:${detErrors.join('; ')}`,
      });
      continue;
    }

    if (useAi) {
      try {
        const audit = await auditDraftWithGemini({
          draftContent: rawDraft,
          dossier: sourceDossier,
          minScore,
          apiKey,
          fetchImpl,
        });
        if (!audit.accept) {
          await fs.unlink(entry.draftPath).catch(() => {});
          quarantined.push({
            filename: entry.filename,
            title: entry.title,
            reason: `gemini_rejected(score=${audit.significanceScore},grounded=${audit.grounded},nonPolitical=${audit.nonPolitical}): ${audit.reason}`,
          });
          continue;
        }
        passed.push({
          filename: entry.filename,
          title: entry.title,
          pillar: entry.pillar,
          discoveryMethod: entry.discoveryMethod,
          sourceCount: entry.sourceCount,
          hasTodo: entry.hasTodo,
          significanceScore: audit.significanceScore,
          reason: audit.reason,
        });
      } catch (err) {
        // Fail closed: remove unvetted draft on Gemini error
        await fs.unlink(entry.draftPath).catch(() => {});
        quarantined.push({
          filename: entry.filename,
          title: entry.title,
          reason: `gemini_error_fail_closed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }

    passed.push({
      filename: entry.filename,
      title: entry.title,
      pillar: entry.pillar,
      discoveryMethod: entry.discoveryMethod,
      sourceCount: entry.sourceCount,
      hasTodo: entry.hasTodo,
      significanceScore: null,
      reason: 'Passed deterministic editorial & security audit (no AI key configured)',
    });
  }

  const summaryMarkdown = formatGateSummaryMarkdown({
    mode,
    passed,
    quarantined,
    rejectedInReview: dossier.rejected,
  });

  return validateGateReport({
    generatedAt: new Date(nowMs).toISOString(),
    mode,
    passed,
    quarantined,
    summaryMarkdown,
  });
}

async function main() {
  const { dossierPath, manifestPath, outPath, summaryMdPath, dryRun, noAi } = parseArgs(
    process.argv.slice(2),
  );
  const reviewedDossier = JSON.parse(await fs.readFile(path.resolve(ROOT, dossierPath), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(path.resolve(ROOT, manifestPath), 'utf8'));
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const apiKey = noAi ? '' : process.env.GEMINI_API_KEY || '';

  const report = await runGeminiGate({
    reviewedDossier,
    manifest,
    rules,
    apiKey,
    noAi,
    dryRun,
  });

  const absOut = path.resolve(ROOT, outPath);
  const absSummary = path.resolve(ROOT, summaryMdPath);
  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.mkdir(path.dirname(absSummary), { recursive: true });
  await fs.writeFile(absOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  await fs.writeFile(absSummary, report.summaryMarkdown, 'utf8');

  console.log(
    `[gate] mode=${report.mode} passed=${report.passed.length} quarantined=${report.quarantined.length} -> ${path.relative(ROOT, absOut)}`,
  );
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR [gemini-gate]: ${err.message}`);
    process.exit(1);
  });
}
