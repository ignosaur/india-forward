# India Forward

**India Forward** is a fast, static publication highlighting verified breakthroughs in science, technology, humanitarian impact, climate conservation, infrastructure, and culture from India—curated to surface durable progress without partisan political noise.

## Architecture

- **Framework:** [Astro 7](https://astro.build) (100% static output, zero backend required) + Tailwind CSS v4 + TypeScript
- **Content Store:** Git-backed Markdown collection in `src/content/stories/` validated by Zod (`src/content.config.ts`)
- **Search & Filters:** Instant client-side full-text search + category, state/region, timeframe, and tag filtering on `/explore/` with bi-directional URL query sync (`?q=&category=&region=&timeframe=&tag=&sort=`) and a build-time `/search-index.json`
- **Syndication:** RSS 2.0 feed at `/rss.xml` and XML sitemap at `/sitemap-index.xml`
- **Curation Pipeline:** Human-in-the-loop RSS + optional Gemini AI intake (`scripts/ingest-feeds.mjs`) with deterministic anti-politics filtering (`curation/editorial-rules.json`) and weekly PR automation (`.github/workflows/intake-drafts.yml`)
- **Hosting:** Ready for Cloudflare Workers static assets (`wrangler.jsonc`, `public/_headers`) or any static CDN

## Quick Start

Requires **Node.js `>=22.23.4`** (pinned via `.nvmrc`).

```bash
npm install
npm run dev
```

Open `http://localhost:4321` locally.

## Common Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start Astro local dev server |
| `npm run validate` | Run schema, source citation, and non-political editorial checks on all stories |
| `npm run lint` | Run ESLint 10 across `.ts`, `.astro`, `.mjs`, and test files |
| `npm run check` | Run Astro + TypeScript diagnostics |
| `npm run typecheck` | Run `astro check` and `tsc --noEmit` |
| `npm run build` | Build production static output into `dist/` |
| `npm test` | Run Node unit and build-output tests (`tests/*.test.ts`) |
| `npm run preview` | Preview the production static build locally |
| `npm run ingest:dry` | Preview candidate stories from configured RSS feeds without writing files |
| `npm run ingest` | Fetch RSS feeds, apply anti-politics filter (+ optional Gemini AI screening), and write drafts to `curation/drafts/` |
| `npm run promote -- curation/drafts/<file>.md` | Promote a reviewed draft into `src/content/stories/` and validate it |

## Adding a Story Manually

1. Create a Markdown file in `src/content/stories/<slug>.md` with the required frontmatter (`title`, `summary`, `whyItMatters`, `category`, `tags`, `publishedAt`, `region`, `impactMetric`, `impactLabel`, `featured`, `sources`).
2. Allowed `category` values: `technology`, `science-space`, `humanitarian`, `climate`, `infrastructure`, `culture-society`.
3. Run `npm run validate && npm run lint && npm run typecheck && npm run build && npm test`.
4. Commit and push to `main` — Cloudflare Pages rebuilds and deploys automatically.

### Non-Political Editorial Guardrail

Stories matching partisan, electoral, or outrage keywords fail `npm run validate` by default. If a policy-adjacent milestone delivers a concrete, verifiable public-good outcome and merits an exception, document the rationale explicitly in the story's `politicsExceptionReason` frontmatter field.

## Deploying to Cloudflare

This repository is connected to a Cloudflare Worker named `india-forward` via **Workers Builds**. `wrangler.jsonc` serves the built `dist/` directory as static assets:

```jsonc
{
  "name": "india-forward",
  "compatibility_date": "2026-12-01",
  "assets": { "directory": "./dist", "not_found_handling": "404-page" }
}
```

Workers Builds settings:

- **Build command:** `npm run validate && npm run build`
- **Deploy command:** `npx wrangler deploy`
- **Build output directory:** `dist`
- **Environment variable (optional):** `PUBLIC_SITE_URL=https://your-custom-domain.com`

Every push to `main` rebuilds and deploys automatically, publishing `/search-index.json`, `/rss.xml`, and the rest of the static site.

### Manual deploy via Wrangler

```bash
npm run build
npx wrangler deploy
```

## Enabling Weekly AI-Assisted Story Discovery

1. Add a `GEMINI_API_KEY` secret in **GitHub Repository Settings → Secrets and variables → Actions** (optional — without it, the workflow still runs deterministic RSS + keyword screening).
2. Enable workflows under the **Actions** tab. Every Monday (or manually via *Run workflow*), `.github/workflows/intake-drafts.yml` opens a Pull Request with candidate drafts in `curation/drafts/` for human review.
