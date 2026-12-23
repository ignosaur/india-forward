#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');
const RULES_PATH = path.join(ROOT, 'curation', 'editorial-rules.json');

const ALLOWED_CATEGORIES = new Set([
  'technology',
  'science-space',
  'humanitarian',
  'climate',
  'infrastructure',
  'culture-society',
]);

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return null;
  const fmText = match[1];
  const body = match[2].trim();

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
      const sources = [];
      i++;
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
      let val = kv[2].trim();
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

async function main() {
  const rules = JSON.parse(await fs.readFile(RULES_PATH, 'utf8'));
  const blockedRegexes = rules.blockedPatterns.map((p) => new RegExp(p, 'i'));

  const files = (await fs.readdir(STORIES_DIR)).filter((f) => f.endsWith('.md')).sort();
  if (files.length === 0) {
    console.error('ERROR: No story markdown files found in src/content/stories/');
    process.exit(1);
  }

  let errorCount = 0;

  for (const file of files) {
    const filePath = path.join(STORIES_DIR, file);
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = parseFrontmatter(raw);
    const errors = [];

    if (!parsed) {
      errors.push('Missing valid YAML frontmatter block.');
    } else {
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

      if (!Array.isArray(data.sources) || data.sources.length < 1) {
        errors.push('Must cite at least 1 primary or reputable source.');
      } else {
        for (const src of data.sources) {
          if (!src.title || !src.publisher || !src.url || !/^https?:\/\//i.test(src.url)) {
            errors.push(`Invalid source entry (needs title, publisher, and http/https url): ${JSON.stringify(src)}`);
          }
        }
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
    }

    if (errors.length > 0) {
      errorCount += errors.length;
      console.error(`FAIL ${file}:`);
      for (const err of errors) {
        console.error(`  - ${err}`);
      }
    }
  }

  if (errorCount > 0) {
    console.error(`\nValidation failed with ${errorCount} issue(s) across ${files.length} stories.`);
    process.exit(1);
  }

  console.log(`PASS: Validated ${files.length} curated stories (schema, citations, and non-political checks).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
