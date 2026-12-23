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

async function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    console.error('Usage: npm run promote -- curation/drafts/<draft-file>.md');
    process.exit(1);
  }

  const draftPath = path.resolve(ROOT, inputArg);
  const raw = await fs.readFile(draftPath, 'utf8');

  if (raw.includes('TODO')) {
    console.error('ERROR: Draft still contains TODO placeholders. Complete human review before promoting.');
    process.exit(1);
  }

  const cleaned = raw.replace(/<!--[\s\S]*?HUMAN REVIEW CHECKLIST[\s\S]*?-->\s*/g, '');
  const baseName = path.basename(draftPath).replace(/^\d{4}-\d{2}-\d{2}-/, '');
  const targetPath = path.join(STORIES_DIR, baseName);

  await fs.writeFile(targetPath, cleaned, 'utf8');
  await fs.unlink(draftPath);

  console.log(`Promoted to src/content/stories/${baseName}. Running validator...`);
  const check = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate-stories.mjs')], {
    stdio: 'inherit',
  });
  if (check.status !== 0) {
    process.exit(check.status ?? 1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
