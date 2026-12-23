#!/usr/bin/env node
/**
 * Promotes a human-reviewed draft from curation/drafts/<file>.md into src/content/stories/<slug>.md
 * and runs the story validator automatically.
 *
 * Usage: npm run promote -- curation/drafts/2026-12-23-my-story.md
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');

export function preparePromotedDraft(raw, draftFilename) {
  const cleaned = raw.replace(/<!--[\s\S]*?HUMAN REVIEW CHECKLIST[\s\S]*?-->\s*/g, '');
  if (cleaned.includes('TODO')) {
    throw new Error('Draft still contains TODO placeholders. Complete human review before promoting.');
  }

  const targetFilename = path.basename(draftFilename).replace(/^\d{4}-\d{2}-\d{2}-/, '');
  return { cleaned, targetFilename };
}

export async function promoteDraftFile(
  draftPath,
  { storiesDir = STORIES_DIR, runValidator = true } = {},
) {
  const raw = await fs.readFile(draftPath, 'utf8');
  const { cleaned, targetFilename } = preparePromotedDraft(raw, draftPath);
  const targetPath = path.join(storiesDir, targetFilename);

  await fs.mkdir(storiesDir, { recursive: true });
  await fs.writeFile(targetPath, cleaned, 'utf8');
  await fs.unlink(draftPath);

  if (runValidator) {
    const check = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-stories.mjs')], {
      stdio: 'inherit',
    });
    if (check.status !== 0) {
      throw new Error(`Validator failed with exit code ${check.status ?? 1}`);
    }
  }

  return { targetPath, targetFilename };
}

async function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    console.error('Usage: npm run promote -- curation/drafts/<draft-file>.md');
    process.exit(1);
  }

  const draftPath = path.resolve(ROOT, inputArg);
  const { targetFilename } = await promoteDraftFile(draftPath, { runValidator: false });
  console.log(`Promoted to src/content/stories/${targetFilename}. Running validator...`);

  const check = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-stories.mjs')], {
    stdio: 'inherit',
  });
  if (check.status !== 0) {
    process.exit(check.status ?? 1);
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
