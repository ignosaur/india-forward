"""
India Forward — Antigravity Multi-Agent Editorial Intake Workflow

Runs via Antigravity's `run_workflow` tool:
  Phase 1: Parallel fan-out across 6 Pillar Research agents (RSS + grounded web discovery)
  Phase 2: Cross-pillar Review & Corroboration agent
  Phase 3: Template Writer agent (formats verified dossiers into curation/drafts/*.md)
  Phase 4: Fail-closed Gemini + Deterministic Gate (outputs summary for Human Gate)

Safety guarantee: never writes to src/content/stories/, never commits to main,
and never deploys to Cloudflare Pages without explicit human review and promotion.
"""

PILLARS = [
    "technology",
    "science-space",
    "humanitarian",
    "climate",
    "infrastructure",
    "culture-society",
]

LIMIT = args.get("limit", 5) if "args" in globals() and isinstance(args, dict) else 5
DRY_RUN = bool(args.get("dry_run", False)) if "args" in globals() and isinstance(args, dict) else False
RSS_ONLY = bool(args.get("rss_only", False)) if "args" in globals() and isinstance(args, dict) else False
NO_AI = bool(args.get("no_ai", False)) if "args" in globals() and isinstance(args, dict) else False

COMMON_STAGE_FLAGS = [f for f in ["--dry-run" if DRY_RUN else "", "--no-ai" if NO_AI else ""] if f]
STAGE_FLAG_STR = " ".join(COMMON_STAGE_FLAGS)

PILLAR_RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "pillar": {"type": "string"},
        "outputFile": {"type": "string"},
        "rssAccepted": {"type": "integer"},
        "webAccepted": {"type": "integer"},
        "returned": {"type": "integer"},
        "notes": {"type": "string"},
    },
    "required": ["pillar", "outputFile", "rssAccepted", "webAccepted", "returned", "notes"],
}

STAGE_RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "outputFile": {"type": "string"},
        "summary": {"type": "string"},
    },
    "required": ["outputFile", "summary"],
}


async def run_intake(scope):
    phase("1. Parallel Pillar Research")
    research_flags = " ".join(f for f in ["--rss-only" if RSS_ONLY else "", "--no-ai" if NO_AI else ""] if f)
    pillar_results = await parallel(
        PILLARS,
        lambda pillar: agent(
            f"""Research the "{pillar}" pillar for India Forward.

Run:
  node scripts/agents/research-pillar.mjs --pillar={pillar} --out=.pipeline-run/pillar-{pillar}.json {research_flags}

Inspect .pipeline-run/pillar-{pillar}.json after it completes. Do NOT edit src/content/stories/ or curation/drafts/.
If you have web search tools available and a strong candidate lacks excerpts or secondary coverage, you may verify facts and note them in `notes` (do not invent URLs).
Return the structured stats via `finish`.""",
            schema=PILLAR_RESULT_SCHEMA,
            role=f"Research: {pillar}",
            model="flash",
        ),
    )
    for res in pillar_results:
        log(f"[Phase 1] {res['pillar']}: rss={res['rssAccepted']} web={res['webAccepted']} returned={res['returned']}")

    phase("2. Review & Corroborate")
    review_flags = "--no-ai" if NO_AI else ""
    review_res = await agent(
        f"""You are the Editor & Corroboration Reviewer for India Forward.

Run:
  node scripts/agents/review-corroborate.mjs --in-dir=.pipeline-run --out=.pipeline-run/reviewed-dossier.json --limit={LIMIT} {review_flags}

Verify:
1. Cross-pillar duplicates are merged with the highest trust tier promoted (primary > reporting > discovery).
2. No partisan political framing, crime, or outrage passed into `approved[]`.
3. Corroborated counts and independent domain counts are recorded accurately in .pipeline-run/reviewed-dossier.json.
Do NOT modify src/content/stories/ or curation/drafts/. Return a concise summary via `finish`.""",
        schema=STAGE_RESULT_SCHEMA,
        role="Review & Corroborate",
        model="inherit",
    )
    log(f"[Phase 2] {review_res['summary']}")

    phase("3. Template Drafts")
    template_res = await agent(
        f"""You are the Template Writer Agent for India Forward.

Run:
  node scripts/agents/template-drafts.mjs --in=.pipeline-run/reviewed-dossier.json --out=.pipeline-run/templated-drafts.json {STAGE_FLAG_STR}

Confirm every generated draft in curation/drafts/ follows src/content.config.ts bounds, preserves the HUMAN REVIEW CHECKLIST comment, contains zero raw HTML or unsafe link schemes, and includes no fabricated metrics.
Never touch src/content/stories/. Return a concise summary via `finish`.""",
        schema=STAGE_RESULT_SCHEMA,
        role="Template Writer",
        model="inherit",
    )
    log(f"[Phase 3] {template_res['summary']}")

    phase("4. Gemini + Human Gate")
    gate_res = await agent(
        f"""You are the independent Editorial Gate Auditor for India Forward.

Run:
  node scripts/agents/gemini-gate.mjs --dossier=.pipeline-run/reviewed-dossier.json --manifest=.pipeline-run/templated-drafts.json --out=.pipeline-run/gate-report.json --summary-md=.pipeline-run/gate-summary.md {STAGE_FLAG_STR}

Read .pipeline-run/gate-summary.md and return its full markdown summary inside `summary`.
Stop here — do NOT run `npm run promote`, do NOT commit to main, and do NOT deploy to Cloudflare Pages. Human approval is required next.""",
        schema=STAGE_RESULT_SCHEMA,
        role="Gemini Gate Auditor",
        model="inherit",
    )
    log(f"[Phase 4] Gate complete. Tokens used: {tokens_used(scope)['total_tokens']}")
    return {
        "pillars": pillar_results,
        "review": review_res,
        "template": template_res,
        "gate": gate_res,
    }


result = await with_budget(run_intake, max_tokens=1_500_000, max_agents=14, max_seconds=600)
print(result["gate"]["summary"])
