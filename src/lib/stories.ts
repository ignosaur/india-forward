import { getCollection, type CollectionEntry } from 'astro:content';
import { getCategoryMeta } from './categories';
import { estimateReadingMinutes, formatDisplayDate, formatIsoDate, stripMarkdown } from './format';

export type StoryEntry = CollectionEntry<'stories'>;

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

export async function getSortedStories(): Promise<StoryEntry[]> {
  const entries = await getCollection('stories');
  return entries.sort(
    (a, b) => b.data.publishedAt.getTime() - a.data.publishedAt.getTime(),
  );
}

export function getUniqueRegions(stories: StoryEntry[]): string[] {
  const regions = Array.from(new Set(stories.map((s) => s.data.region)));
  return regions.sort((a, b) => {
    if (a === 'Pan-India') return -1;
    if (b === 'Pan-India') return 1;
    return a.localeCompare(b);
  });
}

export function getTopTags(stories: StoryEntry[], limit = 18): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const story of stories) {
    for (const tag of story.data.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, limit);
}

export function toSearchDocument(story: StoryEntry): SearchDocument {
  const cat = getCategoryMeta(story.data.category);
  const plainBody = stripMarkdown(story.body ?? '');
  return {
    slug: story.id,
    url: `/stories/${story.id}/`,
    title: story.data.title,
    summary: story.data.summary,
    whyItMatters: story.data.whyItMatters,
    category: story.data.category,
    categoryLabel: cat.label,
    categoryShortLabel: cat.shortLabel,
    tags: story.data.tags,
    region: story.data.region,
    publishedAt: formatIsoDate(story.data.publishedAt),
    publishedDisplay: formatDisplayDate(story.data.publishedAt),
    year: story.data.publishedAt.getUTCFullYear(),
    impactMetric: story.data.impactMetric,
    impactLabel: story.data.impactLabel,
    featured: story.data.featured,
    readingMinutes: estimateReadingMinutes(plainBody),
    sourcePublishers: story.data.sources.map((s) => s.publisher),
    sourceCount: story.data.sources.length,
    bodyText: plainBody.slice(0, 1400),
  };
}
