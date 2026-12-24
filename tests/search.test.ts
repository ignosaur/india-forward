import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SEARCH_STATE,
  escapeHtml,
  filterAndSortDocuments,
  getLatestReferenceMs,
  matchesTimeframe,
  parseQueryState,
  safeStoryUrl,
  scoreSearch,
  serializeQueryState,
  serializeSafeJson,
  type SearchDocument,
} from '../src/lib/search.ts';

function makeDoc(overrides: Partial<SearchDocument>): SearchDocument {
  return {
    slug: 'sample',
    url: '/stories/sample/',
    title: 'Sample Story',
    summary: 'Summary of a constructive Indian milestone.',
    whyItMatters: 'Improves public infrastructure and resilience.',
    category: 'technology',
    categoryLabel: 'Technology & AI',
    categoryShortLabel: 'Tech & AI',
    tags: ['innovation', 'india'],
    region: 'Pan-India',
    publishedAt: '2026-12-01',
    publishedDisplay: '1 Dec 2026',
    year: 2026,
    impactMetric: '100+',
    impactLabel: 'Units deployed',
    featured: false,
    readingMinutes: 2,
    sourcePublishers: ['ISRO'],
    sourceCount: 1,
    bodyText: 'Detailed report body content.',
    ...overrides,
  };
}

describe('escaping & safe JSON serialization', () => {
  it('escapes HTML special characters', () => {
    assert.equal(
      escapeHtml(`<script>"a" & 'b'</script>`),
      '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;',
    );
  });

  it('escapes </script> sequences in serialized JSON while preserving round-trip equality', () => {
    const payload = { text: '</script><script>alert(1)</script>', count: 2 };
    const serialized = serializeSafeJson(payload);
    assert.ok(!serialized.includes('</script>'));
    assert.ok(serialized.includes('\\u003c/script>'));
    assert.deepEqual(JSON.parse(serialized), payload);
  });
});

describe('safeStoryUrl', () => {
  it('allows local story paths, blocks script/data/protocol-relative URLs', () => {
    assert.equal(safeStoryUrl('/stories/abc-123/'), '/stories/abc-123/');
    assert.equal(safeStoryUrl('javascript:alert(1)'), '#');
    assert.equal(safeStoryUrl('data:text/html,<script>1</script>'), '#');
    assert.equal(safeStoryUrl('//evil.example/phish'), '#');
    assert.equal(safeStoryUrl('https://evil.example/phish'), '#');
  });
});

describe('query state parsing and serialization', () => {
  it('round-trips full filter state and trims whitespace in q', () => {
    const parsed = parseQueryState(
      '?q=%20ISRO%20&category=science-space&region=Karnataka&timeframe=2025&tag=SpaDeX&sort=oldest',
    );
    assert.deepEqual(parsed, {
      q: 'ISRO',
      category: 'science-space',
      region: 'Karnataka',
      timeframe: '2025',
      tag: 'SpaDeX',
      sort: 'oldest',
    });

    const query = serializeQueryState(parsed);
    assert.deepEqual(parseQueryState(query), parsed);
  });

  it('omits defaults and safely ignores invalid timeframe or sort values', () => {
    assert.equal(serializeQueryState(DEFAULT_SEARCH_STATE), '');
    const parsed = parseQueryState('?timeframe=invalid&sort=bogus');
    assert.equal(parsed.timeframe, 'all');
    assert.equal(parsed.sort, 'newest');
  });
});

describe('timeframe matching & search scoring', () => {
  const refMs = Date.parse('2026-12-20T00:00:00Z');

  it('filters correctly across all, 30d, 90d, 2026, and 2025', () => {
    const recent = { publishedAt: '2026-12-05', year: 2026 };
    const mid = { publishedAt: '2026-10-15', year: 2026 };
    const old2025 = { publishedAt: '2025-07-15', year: 2025 };

    assert.equal(matchesTimeframe(old2025, 'all', refMs), true);
    assert.equal(matchesTimeframe(recent, '30d', refMs), true);
    assert.equal(matchesTimeframe(mid, '30d', refMs), false);
    assert.equal(matchesTimeframe(mid, '90d', refMs), true);
    assert.equal(matchesTimeframe(old2025, '90d', refMs), false);
    assert.equal(matchesTimeframe(mid, '2026', refMs), true);
    assert.equal(matchesTimeframe(old2025, '2026', refMs), false);
    assert.equal(matchesTimeframe(old2025, '2025', refMs), true);
  });

  it('computes reference timestamp as max of now and latest published date', () => {
    const docs = [{ publishedAt: '2026-12-20' }, { publishedAt: '2025-01-01' }];
    assert.equal(
      getLatestReferenceMs(docs, Date.parse('2026-12-01T00:00:00Z')),
      Date.parse('2026-12-20T00:00:00Z'),
    );
    assert.equal(
      getLatestReferenceMs(docs, Date.parse('2027-01-01T00:00:00Z')),
      Date.parse('2027-01-01T00:00:00Z'),
    );
  });

  it('requires all tokens to match, is case-insensitive, and weights title over body', () => {
    const titleHit = makeDoc({
      title: 'Solar Breakthrough in Gujarat',
      bodyText: 'Clean energy expansion.',
    });
    const bodyHit = makeDoc({
      title: 'Grid Modernization',
      summary: 'Power transmission upgrade.',
      whyItMatters: 'Improves reliability.',
      tags: ['grid'],
      bodyText: 'Supports solar integration across the state.',
    });

    assert.ok(scoreSearch(titleHit, ['solar']) > scoreSearch(bodyHit, ['solar']));
    assert.equal(scoreSearch(titleHit, ['SOLAR', 'gujarat']) > 0, true);
    assert.equal(scoreSearch(titleHit, ['solar', 'nonexistent']), 0);
    assert.equal(scoreSearch(titleHit, []), 1);
  });
});

describe('filterAndSortDocuments', () => {
  const refMs = Date.parse('2026-12-20T00:00:00Z');
  const docs: SearchDocument[] = [
    makeDoc({
      slug: 'solar',
      title: 'Alpha Solar Surge',
      category: 'climate',
      region: 'Pan-India',
      tags: ['solar', 'clean-tech'],
      publishedAt: '2026-12-20',
      year: 2026,
      featured: false,
    }),
    makeDoc({
      slug: 'nisar',
      title: 'Zeta NASA-ISRO NISAR',
      category: 'science-space',
      region: 'Andhra Pradesh',
      tags: ['ISRO', 'open-data'],
      publishedAt: '2026-11-08',
      year: 2026,
      featured: true,
    }),
    makeDoc({
      slug: 'spadex',
      title: 'Beta ISRO SpaDeX',
      category: 'science-space',
      region: 'Karnataka',
      tags: ['ISRO', 'orbital-docking'],
      publishedAt: '2025-04-22',
      year: 2025,
      featured: false,
      bodyText: 'Mentions solar panels briefly.',
    }),
  ];

  it('filters by category, region, case-insensitive tag, and timeframe', () => {
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, category: 'climate' }, refMs).map((d) => d.slug),
      ['solar'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, region: 'Karnataka' }, refMs).map((d) => d.slug),
      ['spadex'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, tag: 'isro' }, refMs).map((d) => d.slug),
      ['nisar', 'spadex'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, timeframe: '2025' }, refMs).map((d) => d.slug),
      ['spadex'],
    );
  });

  it('orders search results by relevance ahead of sort order', () => {
    const res = filterAndSortDocuments(
      docs,
      { ...DEFAULT_SEARCH_STATE, q: 'solar', sort: 'oldest' },
      refMs,
    );
    assert.deepEqual(res.map((d) => d.slug), ['solar', 'spadex']);
  });

  it('supports newest, oldest, featured, and az sort modes', () => {
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, sort: 'newest' }, refMs).map((d) => d.slug),
      ['solar', 'nisar', 'spadex'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, sort: 'oldest' }, refMs).map((d) => d.slug),
      ['spadex', 'nisar', 'solar'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, sort: 'featured' }, refMs).map((d) => d.slug),
      ['nisar', 'solar', 'spadex'],
    );
    assert.deepEqual(
      filterAndSortDocuments(docs, { ...DEFAULT_SEARCH_STATE, sort: 'az' }, refMs).map((d) => d.slug),
      ['solar', 'spadex', 'nisar'],
    );
  });
});
