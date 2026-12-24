export interface SearchDocument {
  slug: string;
  url: string;
  title: string;
  summary: string;
  whyItMatters: string;
  category: string;
  categoryLabel: string;
  categoryShortLabel: string;
  tags: string[];
  region: string;
  publishedAt: string;
  publishedDisplay: string;
  year: number;
  impactMetric: string;
  impactLabel: string;
  featured: boolean;
  readingMinutes: number;
  sourcePublishers: string[];
  sourceCount: number;
  bodyText: string;
}

export interface CategoryStyle {
  label: string;
  shortLabel: string;
  badgeClass: string;
  dotClass: string;
  borderClass: string;
}

export type TimeframeOption = 'all' | '30d' | '90d' | '2026' | '2025';

export type SortOption = 'newest' | 'featured' | 'oldest' | 'az';

export interface SearchState {
  q: string;
  category: string;
  region: string;
  timeframe: TimeframeOption;
  tag: string;
  sort: SortOption;
}

export const DEFAULT_SEARCH_STATE: SearchState = {
  q: '',
  category: '',
  region: '',
  timeframe: 'all',
  tag: '',
  sort: 'newest',
};

const VALID_TIMEFRAMES = new Set<TimeframeOption>(['all', '30d', '90d', '2026', '2025']);
const VALID_SORTS = new Set<SortOption>(['newest', 'featured', 'oldest', 'az']);

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** escapeHtml does not stop javascript:/data: hrefs — only allow local story paths. */
export function safeStoryUrl(url: string): string {
  return /^\/stories\/[A-Za-z0-9\-/]*$/.test(url) ? url : '#';
}

export function serializeSafeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function parseQueryState(search: string): SearchState {
  const params = new URLSearchParams(search);
  const rawTimeframe = params.get('timeframe') ?? 'all';
  const rawSort = params.get('sort') ?? 'newest';

  const timeframe: TimeframeOption = VALID_TIMEFRAMES.has(rawTimeframe as TimeframeOption)
    ? (rawTimeframe as TimeframeOption)
    : 'all';
  const sort: SortOption = VALID_SORTS.has(rawSort as SortOption)
    ? (rawSort as SortOption)
    : 'newest';

  return {
    q: (params.get('q') ?? '').trim(),
    category: params.get('category') ?? '',
    region: params.get('region') ?? '',
    timeframe,
    tag: params.get('tag') ?? '',
    sort,
  };
}

export function serializeQueryState(state: SearchState): string {
  const params = new URLSearchParams();
  if (state.q) params.set('q', state.q);
  if (state.category) params.set('category', state.category);
  if (state.region) params.set('region', state.region);
  if (state.timeframe && state.timeframe !== 'all') params.set('timeframe', state.timeframe);
  if (state.tag) params.set('tag', state.tag);
  if (state.sort && state.sort !== 'newest') params.set('sort', state.sort);
  return params.toString();
}

export function getLatestReferenceMs(
  docs: Array<Pick<SearchDocument, 'publishedAt'>>,
  nowMs = Date.now(),
): number {
  const latestPublishedMs = docs.reduce((max, doc) => {
    const t = Date.parse(doc.publishedAt);
    return Number.isFinite(t) && t > max ? t : max;
  }, nowMs);
  return Math.max(nowMs, latestPublishedMs);
}

export function matchesTimeframe(
  doc: Pick<SearchDocument, 'publishedAt' | 'year'>,
  timeframe: TimeframeOption,
  referenceNowMs: number,
): boolean {
  if (!timeframe || timeframe === 'all') return true;
  if (timeframe === '2026' || timeframe === '2025') {
    return String(doc.year) === timeframe;
  }
  const docMs = Date.parse(doc.publishedAt);
  if (!Number.isFinite(docMs)) return true;
  const diffDays = (referenceNowMs - docMs) / (1000 * 60 * 60 * 24);
  if (timeframe === '30d') return diffDays <= 31;
  if (timeframe === '90d') return diffDays <= 92;
  return true;
}

export function scoreSearch(doc: SearchDocument, tokens: string[]): number {
  if (tokens.length === 0) return 1;
  const titleLower = doc.title.toLowerCase();
  const summaryLower = doc.summary.toLowerCase();
  const whyLower = doc.whyItMatters.toLowerCase();
  const tagsLower = doc.tags.join(' ').toLowerCase();
  const regionLower = doc.region.toLowerCase();
  const catLower = `${doc.categoryLabel} ${doc.categoryShortLabel}`.toLowerCase();
  const sourcesLower = doc.sourcePublishers.join(' ').toLowerCase();
  const bodyLower = doc.bodyText.toLowerCase();

  let score = 0;
  for (const rawToken of tokens) {
    const token = rawToken.toLowerCase();
    if (!token) continue;
    let tokenScore = 0;
    if (titleLower.includes(token)) tokenScore += 10;
    if (tagsLower.includes(token)) tokenScore += 7;
    if (regionLower.includes(token)) tokenScore += 6;
    if (catLower.includes(token)) tokenScore += 5;
    if (summaryLower.includes(token)) tokenScore += 4;
    if (whyLower.includes(token)) tokenScore += 3;
    if (sourcesLower.includes(token)) tokenScore += 2;
    if (bodyLower.includes(token)) tokenScore += 1;
    if (tokenScore === 0) return 0; // Require all terms to match
    score += tokenScore;
  }
  return score;
}

export function filterAndSortDocuments(
  docs: SearchDocument[],
  state: SearchState,
  referenceNowMs: number,
): SearchDocument[] {
  const tokens = state.q
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const scored: Array<{ doc: SearchDocument; relevance: number }> = [];
  for (const doc of docs) {
    if (state.category && doc.category !== state.category) continue;
    if (state.region && doc.region !== state.region) continue;
    if (!matchesTimeframe(doc, state.timeframe, referenceNowMs)) continue;
    if (state.tag && !doc.tags.some((t) => t.toLowerCase() === state.tag.toLowerCase())) continue;

    const relevance = scoreSearch(doc, tokens);
    if (relevance <= 0) continue;
    scored.push({ doc, relevance });
  }

  scored.sort((a, b) => {
    if (tokens.length > 0 && b.relevance !== a.relevance) {
      return b.relevance - a.relevance;
    }
    if (state.sort === 'featured') {
      if (a.doc.featured !== b.doc.featured) return a.doc.featured ? -1 : 1;
      return Date.parse(b.doc.publishedAt) - Date.parse(a.doc.publishedAt);
    }
    if (state.sort === 'oldest') {
      return Date.parse(a.doc.publishedAt) - Date.parse(b.doc.publishedAt);
    }
    if (state.sort === 'az') {
      return a.doc.title.localeCompare(b.doc.title);
    }
    return Date.parse(b.doc.publishedAt) - Date.parse(a.doc.publishedAt);
  });

  return scored.map(({ doc }) => doc);
}
