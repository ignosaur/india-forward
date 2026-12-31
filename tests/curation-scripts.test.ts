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
  canonicalizeUrl,
  compileEditorialRules,
  decodeXmlEntities,
  groupCorroboratingCandidates,
  parseRssOrAtom,
  rankCandidatesBalanced,
  screenCandidateItem,
  slugify,
  validateAiEvaluation,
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
  secondSourceUrl?: string;
  secondSourcePublisher?: string;
  includeSecondSource?: boolean;
  politicsExceptionReason?: string;
  singlePrimarySourceReason?: string;
  body?: string;
} = {}): string {
  const exceptionLine = overrides.politicsExceptionReason
    ? `politicsExceptionReason: "${overrides.politicsExceptionReason}"\n`
    : '';
  const singleSourceLine = overrides.singlePrimarySourceReason
    ? `singlePrimarySourceReason: "${overrides.singlePrimarySourceReason}"\n`
    : '';
  const secondSource =
    overrides.includeSecondSource === false
      ? ''
      : `\n  - title: "Independent Verification Report"\n    publisher: "${overrides.secondSourcePublisher ?? 'National Science Desk'}"\n    url: "${overrides.secondSourceUrl ?? 'https://news.example.net/microgrid-verified'}"`;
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
${exceptionLine}${singleSourceLine}sources:
  - title: "Microgrid Impact Study"
    publisher: "Example Science"
    url: "${overrides.sourceUrl ?? 'https://example.org/microgrid-study'}"${secondSource}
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
    assert.equal(parsed.data.sources?.length, 2);
    assert.deepEqual(validateStoryContent(raw, blocked), []);
  });

  it('requires at least 2 independent sources unless singlePrimarySourceReason is set', () => {
    const oneSource = makeStory({ includeSecondSource: false });
    assert.ok(validateStoryContent(oneSource, blocked).some((e) => e.includes('at least 2 sources')));

    const samePublisher = makeStory({
      secondSourceUrl: 'https://example.org/follow-up',
      secondSourcePublisher: 'Example Science',
    });
    assert.ok(
      validateStoryContent(samePublisher, blocked).some((e) => e.includes('independent sources')),
    );

    const exempted = makeStory({
      secondSourceUrl: 'https://example.org/follow-up',
      secondSourcePublisher: 'Example Science',
      singlePrimarySourceReason: 'Both links are distinct official agency releases.',
    });
    assert.deepEqual(validateStoryContent(exempted, blocked), []);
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

    const politicalBody = makeStory({
      body: `${SAMPLE_BODY} Speakers referenced a partisan election campaign later in the release.`,
    });
    assert.ok(
      validateStoryContent(politicalBody, blocked).some((e) => e.includes('non-political filter')),
    );

    const exempted = makeStory({
      title: 'Local election commission introduces paperless solar voting',
      politicsExceptionReason: 'Documents verified green-energy deployment milestone.',
    });
    assert.deepEqual(validateStoryContent(exempted, blocked), []);
  });

  it('enforces src/content.config.ts min/max field bounds and date validity', () => {
    const outOfBounds = makeStory({
      title: 'Short',
      summary: 'Too short summary.',
      whyItMatters: 'Too short impact.',
      tags: '["a", "two", "three", "four", "five", "six", "seven", "eight"]',
      publishedAt: 'not-a-date',
      region: 'x'.repeat(81),
      impactMetric: 'm'.repeat(49),
      impactLabel: 'l'.repeat(65),
      politicsExceptionReason: 'r'.repeat(321),
    });
    const errors = validateStoryContent(outOfBounds, blocked);
    assert.ok(errors.some((e) => e.includes('title') && e.includes('12')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('summary') && e.includes('40')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('whyItMatters') && e.includes('40')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('tags') && e.includes('7')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('Tag') && e.includes('2')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('publishedAt')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('region') && e.includes('80')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('impactMetric') && e.includes('48')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('impactLabel') && e.includes('64')), errors.join('\n'));
    assert.ok(errors.some((e) => e.includes('politicsExceptionReason') && e.includes('320')), errors.join('\n'));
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
        '<![CDATA[<p>India&#8217;s &amp; libraries &#038; <b>ISRO</b>&#x2014;&quot;Milestone&quot;&nbsp;it&apos;s &ldquo;verified&rdquo; &lsquo;2025&ndash;26&rsquo;&mdash;ready&hellip;</p>]]>',
      ),
      `India's & libraries & ISRO —"Milestone" it's "verified" '2025–26'—ready…`,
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

  it('slugifies titles without leaving trailing hyphens after 64-char truncation', () => {
    const title = 'Tata Power Targets Over 3.8 GW in Data Centre Opportunities for 2027';
    const slug = slugify(title);
    assert.ok(slug.length <= 64);
    assert.ok(!slug.endsWith('-'), `Expected no trailing hyphen, got "${slug}"`);
    assert.ok(!slug.startsWith('-'), `Expected no leading hyphen, got "${slug}"`);
    assert.equal(slug, 'tata-power-targets-over-3-8-gw-in-data-centre-opportunities-for');
  });

  it('canonicalizes URLs and groups corroborating cross-feed candidates by title', () => {
    assert.equal(
      canonicalizeUrl('https://WWW.Example.ORG/story/?utm_source=rss&id=42&fbclid=abc#top'),
      'https://www.example.org/story?id=42',
    );

    const grouped = groupCorroboratingCandidates([
      {
        title: 'Surat Metro Phase 1 Records Final Tunnel Breakthrough',
        link: 'https://blog.example.org/surat-metro?utm_source=rss',
        feedId: 'feed-discovery',
        feedName: 'Discovery Outlet',
        tier: 'discovery',
        defaultCategory: 'infrastructure',
        signalHits: 2,
      },
      {
        title: 'Surat Metro Phase 1 Records Final Tunnel Breakthrough Today',
        link: 'https://news.example.net/surat-metro-tunnel',
        feedId: 'feed-primary',
        feedName: 'Primary Engineering',
        tier: 'primary',
        defaultCategory: 'infrastructure',
        signalHits: 3,
      },
    ]);

    assert.equal(grouped.length, 1);
    assert.equal(grouped[0].tier, 'primary');
    assert.equal(grouped[0].feedName, 'Primary Engineering');
    assert.equal(grouped[0].corroboratingSources.length, 1);
    assert.equal(grouped[0].corroboratingSources[0].publisher, 'Discovery Outlet');
    assert.equal(grouped[0].signalHits, 3);
  });

  it('rejects excluded noise, stale items, short excerpts, and canonical duplicate URLs', () => {
    const strictRules = compileEditorialRules({
      blockedPatterns: ['\\belection(s)?\\b'],
      ingestExcludePatterns: ['\\bphd\\s+admission(s)?\\b'],
      positiveSignals: ['iit', 'solar'],
      maxAgeDays: 30,
      minDescriptionLength: 40,
      minimumSignificanceScore: 7,
    });
    const nowMs = Date.parse('2026-12-24T00:00:00Z');
    const existing = new Set(['https://example.org/existing']);
    const feed = { indiaKeywordRequired: false };

    assert.equal(
      screenCandidateItem(
        {
          title: 'Solar update',
          description: 'A long enough description about solar expansion in India.',
          link: 'https://example.org/existing/?utm_source=rss',
          pubDate: '2026-12-20T00:00:00Z',
        },
        feed,
        strictRules,
        existing,
        nowMs,
      ).reason,
      'duplicate_url',
    );
    assert.equal(
      screenCandidateItem(
        {
          title: 'Solar win',
          description: 'Too short.',
          link: 'https://example.org/short',
          pubDate: '2026-12-20T00:00:00Z',
        },
        feed,
        strictRules,
        existing,
        nowMs,
      ).reason,
      'description_too_short',
    );
    assert.equal(
      screenCandidateItem(
        {
          title: 'Solar win',
          description: 'A detailed description of an old solar project announcement.',
          link: 'https://example.org/old',
          pubDate: '2026-09-01T00:00:00Z',
        },
        feed,
        strictRules,
        existing,
        nowMs,
      ).reason,
      'stale_item',
    );
    assert.ok(
      screenCandidateItem(
        {
          title: 'PhD Admission at IIT Kharagpur',
          description: 'Applications are invited for the upcoming PhD admission cycle at IIT.',
          link: 'https://example.org/phd',
          pubDate: '2026-12-20T00:00:00Z',
        },
        feed,
        strictRules,
        existing,
        nowMs,
      ).reason?.startsWith('excluded:'),
    );
  });

  it('validates Gemini evaluation payloads and nulls unsupported optional fields', () => {
    assert.throws(() => validateAiEvaluation({ accept: true, significanceScore: 8, category: 'politics', reason: 'Bad category' }));
    assert.throws(() => validateAiEvaluation({ accept: true, significanceScore: 12, category: 'climate', reason: 'Out of range' }));

    const checked = validateAiEvaluation({
      accept: true,
      significanceScore: 8,
      reason: 'Measurable clean energy expansion.',
      category: 'climate',
      region: null,
      summary: 'A verified solar manufacturing expansion reached operational status in 2026.',
      whyItMatters: 'Short',
      impactMetric: '2 GW',
      impactLabel: null,
      tags: ['Solar', 'BAD TAG!', 'energy'],
    });
    assert.equal(checked.region, null);
    assert.equal(checked.whyItMatters, null);
    assert.equal(checked.impactMetric, '2 GW');
    assert.equal(checked.impactLabel, null);
    assert.deepEqual(checked.tags, ['solar', 'energy']);
  });

  it('builds draft markdown with YAML escaping and optional AI metadata', () => {
    const candidate = {
      title: 'India\'s "Green" Grid Milestone',
      link: 'https://example.org/green-grid',
      description: 'Renewable output hit a record high in Q3 2026 across multiple states.',
      pubDate: '2026-10-12T00:00:00Z',
      feedName: 'Science Desk',
      tier: 'primary',
      defaultCategory: 'climate',
      corroboratingSources: [
        { title: 'Grid Output Rises', publisher: 'Energy Wire', url: 'https://wire.example.net/grid' },
      ],
    };

    const withoutAi = buildDraftMarkdown(candidate, null);
    assert.ok(withoutAi.includes('title: "India\'s \\"Green\\" Grid Milestone"'));
    assert.ok(withoutAi.includes('TODO (Editor):'));
    assert.ok(withoutAi.includes('HUMAN REVIEW CHECKLIST'));
    assert.ok(withoutAi.includes('Source tier: primary'));
    assert.ok(withoutAi.includes('Auto-corroborated across 2 sources'));
    assert.ok(withoutAi.includes('publisher: "Energy Wire"'));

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
