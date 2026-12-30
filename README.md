# India Forward

**India Forward** is a fast, static publication highlighting verified breakthroughs in science, technology, humanitarian impact, climate conservation, infrastructure, and culture from India—curated to surface durable progress without partisan political noise.

## Architecture

- **Framework:** [Astro 7](https://astro.build) (100% static output, zero backend required) + Tailwind CSS v4 + TypeScript
- **Content Store:** Git-backed Markdown collection in `src/content/stories/` validated by Zod (`src/content.config.ts`)
- **Search & Filters:** Instant client-side full-text search + category, state/region, timeframe, and tag filtering on `/explore/` with bi-directional URL query sync (`?q=&category=&region=&timeframe=&tag=&sort=`) and a build-time `/search-index.json`
- **Syndication:** RSS 2.0 feed at `/rss.xml` and XML sitemap at `/sitemap-index.xml`
- **Curation Pipeline:** Hybrid multi-agent editorial pipeline (`scripts/agents/`) running parallel 6-pillar research (RSS + optional Gemini Google Search grounding via `curation/pillar-queries.json`), cross-pillar review & corroboration, dedicated Markdown templating, a fail-closed Gemini + Human PR gate (`.github/workflows/intake-drafts.yml`), and an Antigravity `run_workflow` script (`scripts/workflows/multi-agent-intake.py`). The legacy single-script intake (`scripts/ingest-feeds.mjs`) remains available for backwards compatibility.
- **Hosting:** Deployed to Cloudflare Pages at `https://india-forward.pages.dev` (`wrangler.jsonc`, `public/_headers`)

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
| `npm run validate:links` | Check external source URL reachability across all stories |
| `npm run lint` | Run ESLint 10 across `.ts`, `.astro`, `.mjs`, and test files |
| `npm run check` | Run Astro + TypeScript diagnostics |
| `npm run typecheck` | Run `astro check` and `tsc --noEmit` |
| `npm run build` | Build production static output into `dist/` |
| `npm test` | Run Node unit and build-output tests (`tests/*.test.ts`) |
| `npm run preview` | Preview the production static build locally |
| `npm run pipeline:dry` | Dry-run the 4-phase multi-agent pipeline (6 parallel pillars → review → template → gate) |
| `npm run pipeline` | Run the multi-agent pipeline and write passing drafts to `curation/drafts/` |
| `npm run ingest:dry` | Legacy single-script preview of candidate stories from RSS feeds |
| `npm run ingest` | Legacy single-script RSS + optional Gemini draft generator |
| `npm run promote -- curation/drafts/<file>.md` | Promote a reviewed draft into `src/content/stories/` and validate it |

## Adding a Story Manually

1. Create a Markdown file in `src/content/stories/<slug>.md` with the required frontmatter (`title`, `summary`, `whyItMatters`, `category`, `tags`, `publishedAt`, `region`, `impactMetric`, `impactLabel`, `featured`, `sources`).
2. Allowed `category` values: `technology`, `science-space`, `humanitarian`, `climate`, `infrastructure`, `culture-society`.
3. Run `npm run validate && npm run lint && npm run typecheck && npm run build && npm test`.
4. Commit and push to `main` — Cloudflare Pages rebuilds and deploys automatically.

### Non-Political Editorial Guardrail

Stories matching partisan, electoral, or outrage keywords fail `npm run validate` by default. If a policy-adjacent milestone delivers a concrete, verifiable public-good outcome and merits an exception, document the rationale explicitly in the story's `politicsExceptionReason` frontmatter field.

## Deploying to Cloudflare Pages

This repository is connected to a **Cloudflare Pages** project named `india-forward` (`https://india-forward.pages.dev`). `wrangler.jsonc` points Pages at the built `dist/` directory:

```jsonc
{
  "name": "india-forward",
  "compatibility_date": "2026-12-01",
  "pages_build_output_dir": "./dist"
}
```

Cloudflare Pages build settings:

- **Framework preset:** `Astro`
- **Build command:** `npm run validate && npm run build`
- **Build output directory:** `dist`
- **Environment variable:** `PUBLIC_SITE_URL=https://india-forward.pages.dev` (or your custom domain)

Every push to `main` rebuilds and deploys automatically, publishing `/search-index.json`, `/rss.xml`, and the rest of the static site.

### Manual deploy via Wrangler

```bash
npm run deploy
```

## Enabling Weekly Multi-Agent Story Discovery

1. Add a `GEMINI_API_KEY` secret in **GitHub Repository Settings → Secrets and variables → Actions** (optional — without it, the workflow still runs deterministic RSS discovery, cross-pillar review, templating, and rule auditing).
2. Optionally set a `GEMINI_MODEL` repository variable (defaults to `gemini-3.5-flash-lite`).
3. Enable workflows under the **Actions** tab. Every Monday at 09:00 IST (or manually via *Run workflow*), `.github/workflows/intake-drafts.yml` fans out 6 parallel pillar research jobs (RSS + grounded web search), runs review/corroboration → templating → fail-closed Gemini gate, and opens a **Draft Pull Request** with candidate drafts in `curation/drafts/` and the audit summary table.
4. **Human Gate → CI → CDN:** Review facts, run `npm run promote -- curation/drafts/<file>.md`, and merge to `main`. `ci.yml` validates (`validate`, advisory `validate:links`, `lint`, `typecheck`, `build`, `test`) and Cloudflare Pages deploys `dist/` automatically.

To run the same multi-agent flow inside Antigravity, execute [multi-agent-intake.py](scripts/workflows/multi-agent-intake.py) via `run_workflow`.
