import type { APIRoute } from 'astro';
import { getSortedStories, toSearchDocument } from '../lib/stories';

export const GET: APIRoute = async () => {
  const stories = await getSortedStories();
  const documents = stories.map(toSearchDocument);

  return new Response(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        total: documents.length,
        stories: documents,
      },
      null,
      2,
    ),
    {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
      },
    },
  );
};
