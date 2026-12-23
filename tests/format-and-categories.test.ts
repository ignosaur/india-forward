import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateReadingMinutes,
  formatDisplayDate,
  formatIsoDate,
  stripMarkdown,
} from '../src/lib/format.ts';
import {
  CATEGORY_IDS,
  CATEGORY_LIST,
  getCategoryMeta,
} from '../src/lib/categories.ts';

describe('format helpers', () => {
  it('formats display dates in en-IN UTC format', () => {
    assert.equal(formatDisplayDate('2026-11-08'), '8 Nov 2026');
    assert.equal(formatDisplayDate(new Date('2025-01-16T00:00:00Z')), '16 Jan 2025');
  });

  it('formats ISO date strings as YYYY-MM-DD', () => {
    assert.equal(formatIsoDate('2026-12-20T18:30:00Z'), '2026-12-20');
    assert.equal(formatIsoDate(new Date('2025-07-15T00:00:00Z')), '2025-07-15');
  });

  it('estimates reading minutes with a minimum of 1 minute', () => {
    assert.equal(estimateReadingMinutes(''), 1);
    assert.equal(estimateReadingMinutes('short text'), 1);
    const words420 = Array.from({ length: 420 }, () => 'word').join(' ');
    assert.equal(estimateReadingMinutes(words420), 2);
    const words630 = Array.from({ length: 630 }, () => 'word').join(' ');
    assert.equal(estimateReadingMinutes(words630), 3);
  });

  it('strips markdown headings, links, emphasis, and blockquotes', () => {
    const md = `## Heading One

This has **bold**, *italic*, \`code\`, ~~strike~~, and a [link](https://example.com).
> Quoted line`;
    const stripped = stripMarkdown(md);
    assert.equal(
      stripped,
      'Heading One This has bold, italic, code, strike, and a link. Quoted line',
    );
  });
});

describe('categories metadata', () => {
  it('defines the 6 expected coverage pillars', () => {
    assert.equal(CATEGORY_IDS.length, 6);
    assert.equal(CATEGORY_LIST.length, 6);
    assert.deepEqual(
      CATEGORY_LIST.map((c) => c.id),
      [...CATEGORY_IDS],
    );
  });

  it('returns metadata for known category IDs and falls back to technology for unknown IDs', () => {
    assert.equal(getCategoryMeta('science-space').shortLabel, 'Science & Space');
    assert.equal(getCategoryMeta('climate').id, 'climate');
    assert.equal(getCategoryMeta('unknown-pillar').id, 'technology');
  });
});
