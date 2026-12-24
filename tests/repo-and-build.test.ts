import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStoriesDirectory } from '../scripts/validate-stories.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STORIES_DIR = path.join(ROOT, 'src', 'content', 'stories');
const DIST_DIR = path.join(ROOT, 'dist');

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe('repository content & config integrity', () => {
  it('passes validation for all curated stories in src/content/stories/', async () => {
    const result = await validateStoriesDirectory();
    assert.ok(result.fileCount >= 14, `Expected at least 14 stories, found ${result.fileCount}`);
    assert.deepEqual(result.failures, []);
  });

  it('has valid curation/feeds.json and compilable curation/editorial-rules.json regexes', async () => {
    const validTiers = new Set(['primary', 'reporting', 'discovery']);
    const feeds = JSON.parse(await fs.readFile(path.join(ROOT, 'curation', 'feeds.json'), 'utf8'));
    assert.ok(Array.isArray(feeds.feeds) && feeds.feeds.length > 0);
    for (const feed of feeds.feeds) {
      assert.equal(typeof feed.id, 'string');
      assert.equal(typeof feed.name, 'string');
      assert.match(feed.url, /^https:\/\//);
      assert.ok(validTiers.has(feed.tier), `Invalid tier "${feed.tier}" for feed ${feed.id}`);
    }

    const rules = JSON.parse(
      await fs.readFile(path.join(ROOT, 'curation', 'editorial-rules.json'), 'utf8'),
    );
    assert.ok(Array.isArray(rules.blockedPatterns) && rules.blockedPatterns.length > 0);
    assert.ok(Array.isArray(rules.ingestExcludePatterns) && rules.ingestExcludePatterns.length > 0);
    assert.ok(Array.isArray(rules.positiveSignals) && rules.positiveSignals.length > 0);
    for (const pattern of [...rules.blockedPatterns, ...rules.ingestExcludePatterns]) {
      assert.doesNotThrow(() => new RegExp(pattern, 'i'));
    }
  });
});

describe('built dist/ output verification', async () => {
  const hasDist = await exists(DIST_DIR);

  it('verifies generated static pages, RSS feed, sitemap, and search index when dist/ exists', async (t) => {
    if (!hasDist) {
      t.skip('dist/ does not exist — run npm run build first');
      return;
    }

    const storyFiles = (await fs.readdir(STORIES_DIR)).filter((f) => f.endsWith('.md'));

    for (const rel of [
      'index.html',
      'explore/index.html',
      'rss.xml',
      'search-index.json',
      'sitemap-index.xml',
      '404.html',
    ]) {
      assert.equal(await exists(path.join(DIST_DIR, rel)), true, `Missing dist/${rel}`);
    }

    const searchIndex = JSON.parse(
      await fs.readFile(path.join(DIST_DIR, 'search-index.json'), 'utf8'),
    );
    assert.equal(searchIndex.total, storyFiles.length);
    assert.equal(searchIndex.stories.length, storyFiles.length);

    const rssXml = await fs.readFile(path.join(DIST_DIR, 'rss.xml'), 'utf8');
    assert.ok(rssXml.includes('<rss'));
    for (const story of searchIndex.stories) {
      assert.ok(rssXml.includes(story.url), `RSS feed missing link for ${story.url}`);
    }

    const exploreHtml = await fs.readFile(path.join(DIST_DIR, 'explore/index.html'), 'utf8');
    const match = exploreHtml.match(
      /<script[^>]*id="india-forward-index"[^>]*>([\s\S]*?)<\/script>/,
    );
    assert.ok(match, 'explore/index.html missing embedded #india-forward-index JSON');
    const embeddedDocs = JSON.parse(match[1]);
    assert.equal(embeddedDocs.length, storyFiles.length);
    assert.ok(!match[1].includes('</script>'));
  });
});
