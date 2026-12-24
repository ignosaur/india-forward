import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';
import { CATEGORY_IDS } from './lib/categories';

const sourceSchema = z.object({
  title: z.string().min(3),
  publisher: z.string().min(2),
  // z.url() alone accepts javascript:/data: — only http(s) may become a rendered href
  url: z.url().refine((u) => /^https?:\/\//i.test(u), 'Source URL must be http(s)'),
});

const stories = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/stories' }),
  schema: z.object({
    title: z.string().min(12).max(160),
    summary: z.string().min(40).max(360),
    whyItMatters: z.string().min(40).max(460),
    category: z.enum(CATEGORY_IDS),
    tags: z.array(z.string().min(2).max(40)).min(2).max(7),
    publishedAt: z.coerce.date(),
    region: z.string().min(2).max(80),
    impactMetric: z.string().min(2).max(48),
    impactLabel: z.string().min(2).max(64),
    featured: z.boolean().default(false),
    sources: z.array(sourceSchema).min(2),
    editorialNote: z.string().max(320).optional(),
    politicsExceptionReason: z.string().max(320).optional(),
    singlePrimarySourceReason: z.string().max(320).optional(),
  }),
});

export const collections = { stories };
