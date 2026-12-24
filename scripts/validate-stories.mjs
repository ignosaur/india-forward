#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');
const DEFAULT_RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');

export const ALLOWED_CATEGORIES = new Set([
  'technology',
  'science-space',
  'humanitarian',
  'climate',
  'infrastructure',
  'culture-society',
]);

/**
 * @typedef {Record<string, string>} StorySource
 * @typedef {{
 *   title?: string;
 *   summary?: string;
 *   whyItMatters?: string;
 *   category?: string;
 *   tags?: string[];
 *   publishedAt?: string;
 *   region?: string;
 *   impactMetric?: string;
 *   impactLabel?: string;
 *   featured?: boolean;
 *   sources?: StorySource[];
 *   politicsExceptionReason?: string;
 *   singlePrimarySourceReason?: string;
 *   [key: string]: unknown;
 * }} StoryFrontmatter
 */

/**
 * @param {string} raw
 * @returns {{ data: StoryFrontmatter; body: string } | null}
 */
export function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return null;
  const fmText = match[1];
  const body = match[2].trim();

  /** @type {StoryFrontmatter} */
  const data = {};
  const lines = fmText.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) {
      i++;
      continue;
    }

    if (line.startsWith('sources:')) {
      /** @type {StorySource[]} */
      const sources = [];
      i++;
      /** @type {StorySource | null} */
      let current = null;
      while (i < lines.length && (/^\s+/.test(lines[i]) || !lines[i].trim())) {
        const sub = lines[i].trim();
        if (sub.startsWith('- ')) {
          if (current) sources.push(current);
          current = {};
          const rest = sub.slice(2);
          const kv = rest.match(/^(\w+):\s*(.*)$/);
          if (kv) current[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
        } else if (sub && current) {
          const kv = sub.match(/^(\w+):\s*(.*)$/);
          if (kv) current[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
        }
        i++;
      }
      if (current) sources.push(current);
      data.sources = sources;
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv) {
      const key = kv[1];
      const val = kv[2].trim();
      if (val.startsWith('[') && val.endsWith(']')) {
        data[key] = val
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean);
      } else if (val === 'true' || val === 'false') {
        data[key] = val === 'true';
      } else {
        data[key] = val.replace(/^["']|["']$/g, '');
      }
    }
    i++;
  }

  return { data, body };
}

export function compileBlockedPatterns(patterns) {
  return patterns.map((p) => new RegExp(p, 'i'));
}

export function validateStoryContent(raw, blockedRegexes) {
  const parsed = parseFrontmatter(raw);
  const errors = [];

  if (!parsed) {
    return ['Missing valid YAML frontmatter block.'];
  }

  const { data, body } = parsed;

  for (const reqField of [
    'title',
    'summary',
    'whyItMatters',
    'category',
    'publishedAt',
    'region',
    'impactMetric',
    'impactLabel',
  ]) {
    if (!data[reqField] || String(data[reqField]).trim().length < 2) {
      errors.push(`Missing or empty required field: ${reqField}`);
    }
  }

  if (data.category && !ALLOWED_CATEGORIES.has(data.category)) {
    errors.push(`Invalid category "${data.category}". Allowed: ${Array.from(ALLOWED_CATEGORIES).join(', ')}`);
  }

  if (!Array.isArray(data.tags) || data.tags.length < 2) {
    errors.push('Must provide at least 2 tags.');
  }

  if (!Array.isArray(data.sources) || data.sources.length < 2) {
    errors.push('Must cite at least 2 sources to corroborate factual claims.');
  } else {
    const uniqueHosts = new Set();
    const uniquePublishers = new Set();
    for (const src of data.sources) {
      if (!src.title || !src.publisher || !src.url || !/^https?:\/\//i.test(src.url)) {
        errors.push(`Invalid source entry (needs title, publisher, and http/https url): ${JSON.stringify(src)}`);
      } else {
        try {
          uniqueHosts.add(new URL(src.url).hostname.toLowerCase().replace(/^www\./, ''));
        } catch {
          errors.push(`Invalid source URL: ${src.url}`);
        }
        uniquePublishers.add(src.publisher.trim().toLowerCase());
      }
    }
    if (!data.singlePrimarySourceReason && (uniqueHosts.size < 2 || uniquePublishers.size < 2)) {
      errors.push(
        'Must cite at least 2 independent sources (distinct publishers and domains). For official single-agency releases, add "singlePrimarySourceReason" to frontmatter.',
      );
    }
  }

  // Body is rendered as HTML by Astro (<Content />): raw HTML / unsafe link schemes = stored XSS
  const hasRawHtml = /<\/?[a-z][^>]*>/i.test(body);
  const hasUnsafeMarkdownScheme =
    /(?:\]\s*\(\s*<?|^\s*\[[^\]]+\]:\s*<?)(?:javascript|vbscript|data)\s*:/im.test(body);
  if (hasRawHtml || hasUnsafeMarkdownScheme) {
    errors.push('Story body contains raw HTML or an unsafe URL scheme (javascript:/data:/vbscript:).');
  }

  if (body.length < 150) {
    errors.push('Story body is too short (must be at least 150 characters).');
  }

  // Non-political editorial audit (overridable only with explicit politicsExceptionReason)
  if (!data.politicsExceptionReason) {
    const auditText = `${data.title || ''} ${data.summary || ''} ${data.whyItMatters || ''}`;
    for (const rx of blockedRegexes) {
      if (rx.test(auditText)) {
        errors.push(
          `Matched non-political filter (${rx}). If this story has a compelling public-good exception, add "politicsExceptionReason" to frontmatter.`,
        );
      }
    }
  }

  return errors;
}

export async function validateStoriesDirectory({
  storiesDir = DEFAULT_STORIES_DIR,
  rulesPath = DEFAULT_RULES_PATH,
} = {}) {
  const rules = JSON.parse(await fs.readFile(rulesPath, 'utf8'));
  const blockedRegexes = compileBlockedPatterns(rules.blockedPatterns);

  const files = (await fs.readdir(storiesDir)).filter((f) => f.endsWith('.md')).sort();
  if (files.length === 0) {
    throw new Error(`No story markdown files found in ${storiesDir}`);
  }

  const failures = [];
  for (const file of files) {
    const raw = await fs.readFile(path.join(storiesDir, file), 'utf8');
    const errors = validateStoryContent(raw, blockedRegexes);
    if (errors.length > 0) {
      failures.push({ file, errors });
    }
  }

  return { fileCount: files.length, failures };
}

async function probeUrl(url, timeoutMs = 10000) {
  const headers = { 'User-Agent': 'IndiaForwardBot/1.0 (+https://github.com/ignosaur/india-forward)' };
  for (const method of ['HEAD', 'GET']) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method, signal: controller.signal, headers, redirect: 'follow' });
      clearTimeout(timer);
      if (method === 'HEAD' && (res.status === 403 || res.status === 405 || res.status === 501)) {
        continue;
      }
      return { ok: res.status >= 200 && res.status < 400, status: res.status, finalUrl: res.url };
    } catch (err) {
      clearTimeout(timer);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { ok: false, error: 'Unreachable' };
}

export async function checkStoryLinks(storiesDir = DEFAULT_STORIES_DIR, { concurrency = 6 } = {}) {
  const files = (await fs.readdir(storiesDir)).filter((f) => f.endsWith('.md')).sort();
  const entries = [];
  for (const file of files) {
    const raw = await fs.readFile(path.join(storiesDir, file), 'utf8');
    const parsed = parseFrontmatter(raw);
    for (const src of parsed?.data?.sources ?? []) {
      if (src.url && /^https?:\/\//i.test(src.url)) {
        entries.push({ file, url: src.url, publisher: src.publisher });
      }
    }
  }

  const broken = [];
  const blocked = [];
  for (let i = 0; i < entries.length; i += concurrency) {
    const batch = entries.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(async (e) => ({ ...e, ...(await probeUrl(e.url)) })));
    for (const r of results) {
      if (r.ok) continue;
      if (r.status === 403 || r.status === 429) {
        blocked.push(r);
      } else {
        broken.push(r);
      }
    }
  }
  return { checkedCount: entries.length, broken, blocked };
}

async function main() {
  const checkLinks = process.argv.includes('--check-links');
  const { fileCount, failures } = await validateStoriesDirectory();

  let errorCount = 0;
  for (const failure of failures) {
    errorCount += failure.errors.length;
    console.error(`FAIL ${failure.file}:`);
    for (const err of failure.errors) {
      console.error(`  - ${err}`);
    }
  }

  if (errorCount > 0) {
    console.error(`\nValidation failed with ${errorCount} issue(s) across ${fileCount} stories.`);
    process.exit(1);
  }

  console.log(`PASS: Validated ${fileCount} curated stories (schema, citations, and non-political checks).`);

  if (checkLinks) {
    console.log('Checking external source URL reachability...');
    const { checkedCount, broken, blocked } = await checkStoryLinks();
    if (blocked.length > 0) {
      console.warn(
        `WARN: ${blocked.length} of ${checkedCount} source URL(s) returned 403/429 (automated check blocked; verify manually):`,
      );
      for (const b of blocked) {
        console.warn(`  - ${b.file}: ${b.url} (${b.status})`);
      }
    }
    if (broken.length > 0) {
      console.error(`FAIL: ${broken.length} of ${checkedCount} source URL(s) are unreachable or broken:`);
      for (const b of broken) {
        console.error(`  - ${b.file}: ${b.url} (${b.status ?? b.error})`);
      }
      process.exit(1);
    }
    console.log(
      `PASS: ${checkedCount - blocked.length}/${checkedCount} source URL(s) reachable (${blocked.length} blocked/manual-check, 0 broken).`,
    );
  }
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  });
}
