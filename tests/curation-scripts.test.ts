import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  compileBlockedPatterns,
  parseFrontmatter,
  validateStoryContent,
} from '../scripts/validate-stories.mjs';
import {
  buildDraftMarkdown,
  compileEditorialRules,
  decodeXmlEntities,
  parseRssOrAtom,
  rankCandidatesBalanced,
  screenCandidateItem,
} from '../scripts/ingest-feeds.mjs';
import {
  preparePromotedDraft,
  promoteDraftFile,
} from '../scripts/promote-draft.mjs';

const SAMPLE_BODY =
  'Indian researchers and community partners launched an open, scalable program that expands clean energy access and publishes transparent monitoring metrics for rural districts across multiple states.';

function makeStory(overrides: {
  title?: string;
  summary?: string;
  whyItMatters?: string;
  category?: string;
  tags?: string;
  publishedAt?: string;
  region?: string;
  impactMetric?: string;
  impactLabel?: string;
  sourceUrl?: string;
  politicsExceptionReason?: string;
  body?: string;
} = {}): string {
  const exceptionLine = overrides.politicsExceptionReason
    ? `politicsExceptionReason: "${overrides.politicsExceptionReason}"\n`
    : '';
  return `---
title: "${overrides.title ?? 'Clean Solar Microgrids Reach 200 Rural Villages'}"
summary: "${overrides.summary ?? 'Community-owned solar microgrids brought reliable daytime power to 200 remote villages in 2026.'}"
whyItMatters: "${overrides.whyItMatters ?? 'Reliable clean power enables cold storage, evening schooling, and local entrepreneurship without diesel generators.'}"
category: "${overrides.category ?? 'climate'}"
tags: ${overrides.tags ?? '["solar", "rural"]'}
publishedAt: ${overrides.publishedAt ?? '2026-10-12'}
region: "${overrides.region ?? 'Odisha'}"
impactMetric: "${overrides.impactMetric ?? '200 Villages'}"
impactLabel: "${overrides.impactLabel ?? 'Solar microgrids operational'}"
featured: false
${exceptionLine}sources:
  - title: "Microgrid Impact Study"
    publisher: "Example Science"
    url: "${overrides.sourceUrl ?? 'https://example.org/microgrid-study'}"
---

${overrides.body ?? SAMPLE_BODY}
`;
}

describe('validate-stories helpers', () => {
  const blocked = compileBlockedPatterns(['\\belection(s)?\\b', '\\bscandal\\b']);

  it('parses frontmatter and accepts a valid story', () => {
    const raw = makeStory();
    const parsed = parseFrontmatter(raw);
    assert.ok(parsed);
    assert.equal(parsed.data.category, 'climate');
    assert.deepEqual(parsed.data.tags, ['solar', 'rural']);
    assert.equal(parsed.data.sources?.length, 1);
    assert.deepEqual(validateStoryContent(raw, blocked), []);
  });

  it('rejects missing fields, invalid category, invalid source URL, and short body', () => {
    assert.deepEqual(validateStoryContent('no frontmatter here', blocked), [
      'Missing valid YAML frontmatter block.',
    ]);

    const bad = makeStory({
      category: 'politics',
      tags: '["only-one"]',
      sourceUrl: 'ftp://invalid.example.org/file',
      body: 'Too short.',
    });
    const errors = validateStoryContent(bad, blocked);
    assert.ok(errors.some((e) => e.includes('Invalid category')));
    assert.ok(errors.some((e) => e.includes('at least 2 tags')));
    assert.ok(errors.some((e) => e.includes('Invalid source entry')));
    assert.ok(errors.some((e) => e.includes('too short')));
  });

  it('rejects raw HTML and unsafe URL schemes in the body (stored-XSS vectors)', () => {
    for (const body of [
      `${SAMPLE_BODY} <script>alert(1)</script>`,
      `${SAMPLE_BODY} <img src=x onerror=alert(1)>`,
      `${SAMPLE_BODY} [click](javascript:alert(1))`,
      `${SAMPLE_BODY} ![pic](data:image/svg+xml,<svg/>)`,
      `${SAMPLE_BODY}\n\n[ref]: vbscript:msgbox(1)`,
      `${SAMPLE_BODY} <javascript:alert(1)>`,
    ]) {
      const errors = validateStoryContent(makeStory({ body }), blocked);
      assert.ok(errors.some((e) => e.includes('raw HTML or an unsafe URL')), body);
    }

    // Ordinary prose mentioning "data:" must not trigger a false positive
    const proseWithData = `${SAMPLE_BODY} Key data: 180 GW of installed solar capacity.`;
    assert.deepEqual(validateStoryContent(makeStory({ body: proseWithData }), blocked), []);
  });

  it('blocks partisan/election language unless politicsExceptionReason is provided', () => {
    const political = makeStory({
      title: 'Local election rally promises new solar parks',
    });
    const errors = validateStoryContent(political, blocked);
    assert.ok(errors.some((e) => e.includes('non-political filter')));

    const exempted = makeStory({
      title: 'Local election commission introduces paperless solar voting',
      politicsExceptionReason: 'Documents verified green-energy deployment milestone.',
    });
    assert.deepEqual(validateStoryContent(exempted, blocked), []);
  });
});

describe('ingest-feeds helpers', () => {
  const rules = compileEditorialRules({
    blockedPatterns: ['\\belection(s)?\\b', '\\bscandal\\b'],
    positiveSignals: ['solar', 'breakthrough', 'isro', 'conservation'],
    minimumSignificanceScore: 7,
  });

  it('decodes XML entities including numeric/hex entities and strips HTML tags', () => {
    assert.equal(
      decodeXmlEntities(
        '<![CDATA[<p>India&#8217;s &amp; libraries &#038; <b>ISRO</b>&#x2014;&quot;Milestone&quot;&nbsp;it&apos;s</p>]]>',
      ),
      `India's & libraries & ISRO —"Milestone" it's`,
    );
  });

  it('ranks candidates round-robin across pillars while prioritizing stronger signals', () => {
    const ranked = rankCandidatesBalanced([
      { title: 'H1', defaultCategory: 'humanitarian', signalHits: 6 },
      { title: 'H2', defaultCategory: 'humanitarian', signalHits: 5 },
      { title: 'H3', defaultCategory: 'humanitarian', signalHits: 4 },
      { title: 'T1', defaultCategory: 'technology', signalHits: 2 },
      { title: 'S1', defaultCategory: 'science-space', signalHits: 3 },
      { title: 'S2', defaultCategory: 'science-space', signalHits: 1 },
    ]);
    assert.deepEqual(
      ranked.map((c) => c.title),
      ['H1', 'S1', 'T1', 'H2', 'S2', 'H3'],
    );
  });

  it('parses RSS 2.0 items and Atom entries', () => {
    const rss = `<rss><channel><item>
      <title><![CDATA[ISRO Tests Solar Thruster]]></title>
      <link>https://example.org/isro-solar</link>
      <description><![CDATA[<p>Major breakthrough for satellites.</p>]]></description>
      <pubDate>Mon, 12 Oct 2026 09:00:00 GMT</pubDate>
    </item></channel></rss>`;
    const rssItems = parseRssOrAtom(rss);
    assert.equal(rssItems.length, 1);
    assert.equal(rssItems[0].title, 'ISRO Tests Solar Thruster');
    assert.equal(rssItems[0].link, 'https://example.org/isro-solar');
    assert.equal(rssItems[0].description, 'Major breakthrough for satellites.');

    const atom = `<feed><entry>
      <title>Wildlife Conservation Gain</title>
      <link href="https://example.org/wildlife" />
      <summary>Species recovery reported.</summary>
      <published>2026-10-14T10:00:00Z</published>
    </entry></feed>`;
    const atomItems = parseRssOrAtom(atom);
    assert.equal(atomItems.length, 1);
    assert.equal(atomItems[0].link, 'https://example.org/wildlife');
    assert.equal(atomItems[0].description, 'Species recovery reported.');
  });

  it('screens candidates for duplicates, India keyword, blocked terms, and positive signals', () => {
    const existing = new Set(['https://example.org/existing']);
    const feed = { indiaKeywordRequired: false };
    const indiaFeed = { indiaKeywordRequired: true };

    assert.equal(
      screenCandidateItem(
        { title: 'Solar win', description: 'Great', link: 'https://example.org/existing/' },
        feed,
        rules,
        existing,
      ).reason,
      'duplicate_url',
    );
    assert.equal(
      screenCandidateItem(
        { title: 'Solar win in Spain', description: 'Clean energy', link: 'https://example.org/spain' },
        indiaFeed,
        rules,
        existing,
      ).reason,
      'missing_india_keyword',
    );
    assert.ok(
      screenCandidateItem(
        { title: 'Election scandal update', description: 'Solar mentioned', link: 'https://example.org/pol' },
        feed,
        rules,
        existing,
      ).reason?.startsWith('blocked:'),
    );
    assert.equal(
      screenCandidateItem(
        { title: 'Weekly weather note', description: 'Clear skies ahead.', link: 'https://example.org/wx' },
        feed,
        rules,
        existing,
      ).reason,
      'no_positive_signal',
    );

    const passed = screenCandidateItem(
      {
        title: 'ISRO solar breakthrough',
        description: 'Conservation satellites expand monitoring.',
        link: 'https://example.org/good',
      },
      indiaFeed,
      rules,
      existing,
    );
    assert.equal(passed.accepted, true);
    assert.equal(passed.signalHits, 4);
  });

  it('builds draft markdown with YAML escaping and optional AI metadata', () => {
    const candidate = {
      title: 'India\'s "Green" Grid Milestone',
      link: 'https://example.org/green-grid',
      description: 'Renewable output hit a record high in Q3 2026 across multiple states.',
      pubDate: '2026-10-12T00:00:00Z',
      feedName: 'Science Desk',
      defaultCategory: 'climate',
    };

    const withoutAi = buildDraftMarkdown(candidate, null);
    assert.ok(withoutAi.includes('title: "India\'s \\"Green\\" Grid Milestone"'));
    assert.ok(withoutAi.includes('TODO (Editor):'));
    assert.ok(withoutAi.includes('HUMAN REVIEW CHECKLIST'));

    const withAi = buildDraftMarkdown(candidate, {
      significanceScore: 9,
      reason: 'High verified renewable milestone',
      category: 'climate',
      region: 'Gujarat',
      summary: 'Renewable power generation reached a new quarterly milestone in India.',
      whyItMatters: 'Cuts emissions and lowers electricity costs for industrial hubs.',
      impactMetric: 'Record Q3',
      impactLabel: 'Clean power share',
      tags: ['solar', 'grid', 'climate'],
    });
    const withoutChecklist = withAi.replace(/<!--[\s\S]*?HUMAN REVIEW CHECKLIST[\s\S]*?-->\s*/g, '');
    assert.ok(!withoutChecklist.includes('TODO'));
    assert.ok(withAi.includes('region: "Gujarat"'));
    assert.ok(withAi.includes('AI Pre-screened (score 9/10)'));
  });
});

describe('promote-draft helpers', () => {
  it('rejects drafts containing TODO and strips checklist comment and date prefix', () => {
    assert.throws(
      () => preparePromotedDraft('impactMetric: "TODO: Metric"', '2026-12-23-story.md'),
      /TODO placeholders/,
    );

    const raw = `---
title: "Verified Milestone"
---

<!--
  HUMAN REVIEW CHECKLIST (remove before running npm run promote):
  [x] Reviewed
-->

Clean body content.
`;
    const result = preparePromotedDraft(raw, '2026-12-23-verified-milestone.md');
    assert.equal(result.targetFilename, 'verified-milestone.md');
    assert.ok(!result.cleaned.includes('HUMAN REVIEW CHECKLIST'));
    assert.ok(result.cleaned.includes('Clean body content.'));
  });

  it('moves a reviewed draft into the stories directory and deletes the source draft', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'india-forward-promote-'));
    try {
      const draftsDir = path.join(tmpDir, 'drafts');
      const storiesDir = path.join(tmpDir, 'stories');
      await fs.mkdir(draftsDir, { recursive: true });
      const draftPath = path.join(draftsDir, '2026-12-23-sample-story.md');
      await fs.writeFile(
        draftPath,
        `---\ntitle: "Sample"\n---\n\n<!--\n  HUMAN REVIEW CHECKLIST\n-->\n\nBody.\n`,
        'utf8',
      );

      const { targetPath, targetFilename } = await promoteDraftFile(draftPath, {
        storiesDir,
        runValidator: false,
      });

      assert.equal(targetFilename, 'sample-story.md');
      const promotedContent = await fs.readFile(targetPath, 'utf8');
      assert.ok(!promotedContent.includes('HUMAN REVIEW CHECKLIST'));
      assert.ok(promotedContent.includes('Body.'));
      await assert.rejects(() => fs.access(draftPath));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
