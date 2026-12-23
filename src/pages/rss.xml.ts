import rss from '@astrojs/rss';
import type { APIContext } from 'astro';
import { getCategoryMeta } from '../lib/categories';
import { getSortedStories } from '../lib/stories';

export async function GET(context: APIContext) {
  const stories = await getSortedStories();
  const site = context.site ?? new URL('https://india-forward.joy-calcutta.workers.dev');

  return rss({
    title: 'India Forward — Verified Progress & Breakthroughs from India',
    description:
      'Curated positive advancements in science, technology, humanitarian impact, climate, infrastructure, and culture from India—without partisan political noise.',
    site,
    items: stories.map((story) => {
      const cat = getCategoryMeta(story.data.category);
      return {
        title: story.data.title,
        pubDate: story.data.publishedAt,
        description: `${story.data.summary} Why it matters: ${story.data.whyItMatters}`,
        link: `/stories/${story.id}/`,
        categories: [cat.label, story.data.region, ...story.data.tags],
      };
    }),
    customData: '<language>en-in</language>',
  });
}
