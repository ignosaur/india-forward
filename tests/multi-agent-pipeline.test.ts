import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_CATEGORIES, compileBlockedPatterns, validateStoryContent } from '../scripts/validate-stories.mjs';
import { compileEditorialRules } from '../scripts/ingest-feeds.mjs';
import { promoteDraftFile } from '../scripts/promote-draft.mjs';
import {
  validateGateReport,
  validatePillarResearchOutput,
  validateReviewedDossier,
  validateTemplatedManifest,
} from '../scripts/agents/schemas.mjs';
import {
  assertSafeExternalUrl,
  extractPlainTextFromHtml,
  fetchArticleText,
  fetchWithSafeRedirects,
  inferTrustTier,
  isSafeExternalUrl,
  resolveGroundingChunks,
} from '../scripts/agents/http-and-gemini.mjs';
import { discoverWebCandidatesForPillar, researchPillar } from '../scripts/agents/research-pillar.mjs';
import {
  corroborateCandidateWithGemini,
  reviewAndCorroborate,
} from '../scripts/agents/review-corroborate.mjs';
import { parseArgs as parsePipelineArgs } from '../scripts/agents/run-pipeline.mjs';
import { templateDrafts } from '../scripts/agents/template-drafts.mjs';
import { auditDraftWithGemini, runGeminiGate } from '../scripts/agents/gemini-gate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const BASE_RULES = {
  blockedPatterns: ['\\belection(s)?\\b', '\\bscandal\\b', '\\brally\\b'],
  ingestExcludePatterns: ['\\bhiring\\b', '\\bwebinar\\b'],
  positiveSignals: ['solar', 'isro', 'breakthrough', 'unesco', 'heritage', 'therapy', 'metro', 'conservation'],
  maxAgeDays: 60,
  minDescriptionLength: 40,
  minimumSignificanceScore: 7,
};

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeGeminiTextResponse(
  innerJson: unknown,
  groundingUrls: Array<{ uri: string; title?: string }> = [],
  { fenced = false } = {},
): Response {
  const serialized = JSON.stringify(innerJson);
  const text = fenced ? `\`\`\`json\n${serialized}\n\`\`\`` : serialized;
  return makeJsonResponse({
    candidates: [
      {
        content: { parts: [{ text }] },
        groundingMetadata:
          groundingUrls.length > 0
            ? { groundingChunks: groundingUrls.map((g) => ({ web: g })) }
            : undefined,
      },
    ],
  });
}

describe('multi-agent config & schemas', () => {
  it('covers all 6 pillars in curation/pillar-queries.json', async () => {
    const config = JSON.parse(
      await fs.readFile(path.join(ROOT, 'curation', 'pillar-queries.json'), 'utf8'),
    );
    assert.ok(Array.isArray(config.primaryTrustDomains) && config.primaryTrustDomains.length >= 5);
    for (const pillar of ALLOWED_CATEGORIES) {
      const entry = config.pillars[pillar];
      assert.ok(entry, `Missing pillar config for ${pillar}`);
      assert.ok(Array.isArray(entry.focusTopics) && entry.focusTopics.length >= 2);
      assert.ok(Array.isArray(entry.priorityPrimaryDomains) && entry.priorityPrimaryDomains.length >= 1);
      assert.equal(typeof entry.searchQueryHint, 'string');
      assert.ok(entry.maxWebCandidates >= 1);
    }
  });

  it('validates and rejects malformed payloads across all 4 stage contracts', () => {
    assert.throws(() => validatePillarResearchOutput({ pillar: 'invalid' }));
    assert.throws(() => validateReviewedDossier({ approved: 'not-array' }));
    assert.throws(() => validateTemplatedManifest({ dryRun: 'yes', drafts: [] }));
    assert.throws(() => validateGateReport({ mode: 'test', passed: [], quarantined: [] }));

    const validPillar = validatePillarResearchOutput({
      pillar: 'science-space',
      generatedAt: '2026-12-30T00:00:00.000Z',
      feedsChecked: 4,
      webDiscoveryEnabled: false,
      stats: { rssAccepted: 1 },
      candidates: [
        {
          title: 'ISRO Completes Orbital Test Milestone',
          link: 'https://www.isro.gov.in/test',
          canonicalUrl: 'https://www.isro.gov.in/test',
          pubDate: '2026-12-20',
          description: 'ISRO completed a key autonomous orbital breakthrough test.',
          articleText: 'Full technical details of the orbital test.',
          feedId: 'isro',
          feedName: 'ISRO',
          tier: 'primary',
          defaultCategory: 'science-space',
          signalHits: 2,
          discoveryMethod: 'rss',
        },
      ],
    });
    assert.equal(validPillar.candidates.length, 1);
  });
});

describe('SSRF safety & HTML text extraction', () => {
  it('blocks loopback, private, link-local, credentialed, and non-http URLs', () => {
    for (const unsafe of [
      'http://127.0.0.1/admin',
      'http://localhost:8080/api',
      'http://sub.localhost/test',
      'http://service.internal/secret',
      'http://printer.local/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://172.16.5.4/internal',
      'http://192.168.1.10/router',
      'http://[::1]/loopback',
      'http://[::ffff:127.0.0.1]/mapped-loopback',
      'http://[::ffff:169.254.169.254]/mapped-metadata',
      'http://[fe80::1]/link-local',
      'http://user:pass@example.com/auth',
      'ftp://example.org/file',
      'javascript:alert(1)',
    ]) {
      assert.equal(isSafeExternalUrl(unsafe), false, `Expected blocked URL: ${unsafe}`);
    }

    assert.equal(isSafeExternalUrl('https://www.isro.gov.in/mission.html'), true);
    assert.equal(isSafeExternalUrl('https://india.mongabay.com/2026/12/wildlife/'), true);
  });

  it('infers primary vs reporting trust tiers accurately', () => {
    assert.equal(inferTrustTier('https://www.isro.gov.in/update', ['isro.gov.in']), 'primary');
    assert.equal(inferTrustTier('https://news.nature.com/article', ['nature.com']), 'primary');
    assert.equal(inferTrustTier('https://example.org/blog', ['isro.gov.in']), 'reporting');
  });

  it('strips scripts, styles, nav chrome and fetches bounded plain text', async () => {
    const html = `<!doctype html><html><head><style>body{color:red}</style><script>alert(1)</script></head>
      <body><nav>Menu Home About</nav><main><p>India&#8217;s solar capacity crossed 180 GW in 2026.</p></main><footer>Copyright</footer></body></html>`;
    const plain = extractPlainTextFromHtml(html, 200);
    assert.ok(plain.includes("India's solar capacity crossed 180 GW"));
    assert.ok(!plain.includes('alert(1)'));
    assert.ok(!plain.includes('color:red'));
    assert.ok(!plain.includes('Menu Home'));
    assert.ok(!plain.includes('Copyright'));

    const mockFetch: typeof fetch = async () =>
      new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    const fetched = await fetchArticleText('https://example.org/solar', { fetchImpl: mockFetch });
    assert.ok(fetched.includes("India's solar capacity crossed 180 GW"));

    // Unsafe URLs must short-circuit without calling fetch
    const failFetch: typeof fetch = async () => {
      throw new Error('fetch should not be called');
    };
    assert.equal(await fetchArticleText('http://127.0.0.1/secret', { fetchImpl: failFetch }), '');

    // HTTP 302 redirect to loopback/metadata must be blocked BEFORE issuing the 2nd request
    let redirectCalls = 0;
    const redirectToInternalFetch: typeof fetch = async () => {
      redirectCalls++;
      if (redirectCalls === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      throw new Error('Must never issue request to internal redirect target');
    };
    assert.equal(
      await fetchArticleText('https://public.example.org/redirect', {
        fetchImpl: redirectToInternalFetch,
      }),
      '',
    );
    assert.equal(redirectCalls, 1);
  });

  it('blocks DNS-rebinding hosts resolving to private IPs before issuing HTTP requests', async () => {
    const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const metadataLookup = async () => [{ address: '169.254.169.254', family: 4 }];
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    await assert.rejects(
      () => assertSafeExternalUrl('https://rebind.example.org/data', { lookupImpl: privateLookup }),
      /Blocked unsafe URL/,
    );
    await assert.rejects(
      () =>
        assertSafeExternalUrl('https://meta.example.org/data', { lookupImpl: metadataLookup }),
      /Blocked unsafe URL/,
    );
    await assertSafeExternalUrl('https://public.example.org/data', { lookupImpl: publicLookup });

    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response('ok', { status: 200 });
    };
    await assert.rejects(
      () =>
        fetchWithSafeRedirects(
          'https://rebind.example.org/feed.xml',
          {},
          { fetchImpl: mockFetch, lookupImpl: privateLookup },
        ),
      /Blocked unsafe URL/,
    );
    assert.equal(fetchCalls, 0);
  });

  it('blocks RSS feeds that redirect to internal hosts', async () => {
    let calls = 0;
    const warnings: string[] = [];
    const mockFetch: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      throw new Error('Must never follow redirect to internal host');
    };

    const output = await researchPillar({
      pillar: 'technology',
      feedsConfig: {
        feeds: [
          {
            id: 'redirect-feed',
            name: 'Redirect Feed',
            url: 'https://feeds.example.org/rss.xml',
            enabled: true,
            defaultCategory: 'technology',
            tier: 'reporting',
          },
        ],
      },
      rules: BASE_RULES,
      pillarQueriesConfig: { pillars: {}, primaryTrustDomains: [] },
      existingUrls: new Set(),
      rssOnly: true,
      fetchArticles: false,
      fetchImpl: mockFetch,
      logger: { warn: (msg: unknown) => warnings.push(String(msg)) },
    });

    assert.equal(calls, 1);
    assert.equal(output.stats.rssErrors, 1);
    assert.equal(output.candidates.length, 0);
    assert.ok(warnings.some((w) => w.includes('Blocked unsafe URL')));
  });
});

describe('Phase 1 grounded web discovery', () => {
  it('uses two-call grounded search -> JSON structuring and accepts only verified URLs', async () => {
    const compiledRules = compileEditorialRules(BASE_RULES);
    const nowMs = Date.parse('2026-12-30T00:00:00Z');
    const geminiBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('vertexaisearch.cloud.google.com/grounding-api-redirect/abc')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://www.unesco.org/en/articles/india-stepwell-heritage' },
        });
      }
      const reqBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      geminiBodies.push(reqBody);

      // Call 1: Plain-text grounded search
      if (Array.isArray(reqBody.tools)) {
        return makeJsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: 'UNESCO recognized Indian stepwell heritage conservation.' }],
              },
              groundingMetadata: {
                webSearchQueries: ['India UNESCO heritage stepwell 2026'],
                groundingChunks: [
                  {
                    web: {
                      uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc',
                      title: 'UNESCO',
                    },
                  },
                  {
                    web: {
                      uri: 'https://news.example.org/election-rally',
                      title: 'Daily Wire',
                    },
                  },
                ],
              },
            },
          ],
        });
      }

      // Call 2: Structured JSON extraction (no search tool)
      return makeGeminiTextResponse({
        items: [
          {
            title: 'UNESCO Recognizes Indian Stepwell Heritage Conservation Milestone',
            url: 'https://www.unesco.org/en/articles/india-stepwell-heritage',
            publisher: 'UNESCO',
            description:
              'UNESCO documented a verified heritage conservation effort across traditional stepwells in India.',
            pubDate: '2026-12-20',
          },
          {
            title: 'Hallucinated URL Story About Indian Solar Breakthrough',
            url: 'https://invented.example.com/fake-solar-story',
            publisher: 'Fake Desk',
            description:
              'This solar breakthrough URL is not backed by groundingChunks and must be dropped.',
            pubDate: '2026-12-22',
          },
          {
            title: 'Election Rally Promises New Heritage Funds in India',
            url: 'https://news.example.org/election-rally',
            publisher: 'Daily Wire',
            description:
              'An election rally speech discussed heritage funds without concrete outcomes.',
            pubDate: '2026-12-23',
          },
        ],
      });
    };

    const res = await discoverWebCandidatesForPillar({
      pillar: 'culture-society',
      pillarConfig: {
        label: 'Culture & Society',
        focusTopics: ['UNESCO heritage'],
        priorityPrimaryDomains: ['unesco.org'],
        searchQueryHint: 'India UNESCO heritage',
        maxWebCandidates: 4,
      },
      primaryTrustDomains: ['unesco.org'],
      compiledRules,
      existingUrls: new Set(),
      apiKey: 'test-key',
      fetchImpl: mockFetch,
      nowMs,
      logger: { warn: () => {} },
    });

    assert.equal(geminiBodies.length, 2);
    assert.deepEqual(geminiBodies[0].tools, [{ google_search: {} }]);
    assert.equal(
      (geminiBodies[0].generationConfig as Record<string, unknown>)?.responseMimeType,
      undefined,
    );
    assert.equal(geminiBodies[1].tools, undefined);
    assert.equal(
      (geminiBodies[1].generationConfig as Record<string, unknown>)?.responseMimeType,
      'application/json',
    );

    assert.equal(res.candidates.length, 1);
    assert.equal(res.candidates[0].discoveryMethod, 'web-grounded');
    assert.equal(
      res.candidates[0].link,
      'https://www.unesco.org/en/articles/india-stepwell-heritage',
    );
    assert.equal(res.candidates[0].tier, 'primary');
    assert.equal(res.stats.groundingUrls, 2);
    assert.deepEqual(res.stats.webSearchQueries, ['India UNESCO heritage stepwell 2026']);
    assert.equal(res.stats.rejectedUngrounded, 1);
    assert.equal(res.stats.rejectedRules, 1);
  });

  it('skips structuring call and logs warning when grounded search returns zero groundingChunks', async () => {
    const compiledRules = compileEditorialRules(BASE_RULES);
    const warnings: string[] = [];
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls++;
      return makeJsonResponse({
        candidates: [{ content: { parts: [{ text: 'Unverified answer from memory.' }] } }],
      });
    };

    const res = await discoverWebCandidatesForPillar({
      pillar: 'technology',
      pillarConfig: {
        label: 'Technology',
        focusTopics: ['AI'],
        priorityPrimaryDomains: ['pib.gov.in'],
        searchQueryHint: 'India tech breakthrough',
        maxWebCandidates: 4,
      },
      primaryTrustDomains: ['pib.gov.in'],
      compiledRules,
      existingUrls: new Set(),
      apiKey: 'test-key',
      fetchImpl: mockFetch,
      nowMs: Date.parse('2026-12-30T00:00:00Z'),
      logger: { warn: (msg: unknown) => warnings.push(String(msg)) },
    });

    assert.equal(calls, 1);
    assert.equal(res.candidates.length, 0);
    assert.equal(res.stats.groundingUrls, 0);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('no groundingChunks'));
  });
});

describe('end-to-end multi-agent pipeline (mocked offline)', () => {
  it('runs review -> corroborate -> template -> fail-closed gate -> promote cleanly', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'india-forward-agents-'));
    const draftsDir = path.join(tmpRoot, 'drafts');
    const storiesDir = path.join(tmpRoot, 'stories');
    const nowMs = Date.parse('2026-12-30T00:00:00Z');

    try {
      const pillarOutputs = [
        validatePillarResearchOutput({
          pillar: 'climate',
          generatedAt: '2026-12-30T00:00:00.000Z',
          feedsChecked: 3,
          webDiscoveryEnabled: true,
          stats: {},
          candidates: [
            {
              title: 'India Solar Storage Microgrids Reach 250 Rural Villages',
              link: 'https://blog.example.org/solar-microgrids',
              canonicalUrl: 'https://blog.example.org/solar-microgrids',
              pubDate: '2026-12-20',
              description:
                'Community solar storage microgrids delivered clean daytime electricity across 250 rural villages in Odisha.',
              articleText:
                'Engineers deployed community-owned solar storage microgrids in 250 rural villages across Odisha in December 2026.',
              feedId: 'discovery-feed',
              feedName: 'Discovery Outlet',
              tier: 'discovery',
              defaultCategory: 'climate',
              signalHits: 3,
              discoveryMethod: 'rss',
            },
            {
              title: 'Election Scandal Sparks Solar Debate',
              link: 'https://wire.example.net/scandal',
              canonicalUrl: 'https://wire.example.net/scandal',
              pubDate: '2026-12-21',
              description: 'A political scandal surfaced during an election discussion.',
              articleText: 'Partisan election scandal details.',
              feedId: 'reporting-feed',
              feedName: 'Reporting Wire',
              tier: 'reporting',
              defaultCategory: 'climate',
              signalHits: 1,
              discoveryMethod: 'rss',
            },
          ],
        }),
        validatePillarResearchOutput({
          pillar: 'technology',
          generatedAt: '2026-12-30T00:00:00.000Z',
          feedsChecked: 2,
          webDiscoveryEnabled: true,
          stats: {},
          candidates: [
            // Cross-pillar near-duplicate of climate story with higher trust tier
            {
              title: 'India Solar Storage Microgrids Reach 250 Rural Villages Today',
              link: 'https://mnre.gov.in/solar-microgrids-250',
              canonicalUrl: 'https://mnre.gov.in/solar-microgrids-250',
              pubDate: '2026-12-20',
              description:
                'Official update confirming solar storage microgrids now operate across 250 villages in Odisha.',
              articleText:
                'Official release verifies 250 rural villages now receive reliable clean power from community solar microgrids.',
              feedId: 'mnre-official',
              feedName: 'MNRE',
              tier: 'primary',
              defaultCategory: 'technology',
              signalHits: 2,
              discoveryMethod: 'web-grounded',
            },
            {
              title: 'Low-Cost Indian Therapy Trial Hits Clinical Breakthrough',
              link: 'https://indiabioscience.org/therapy-trial',
              canonicalUrl: 'https://indiabioscience.org/therapy-trial',
              pubDate: '2026-12-22',
              description:
                'Indian researchers reported a verified clinical breakthrough for an affordable targeted therapy.',
              articleText:
                'Phase 2 clinical results show the indigenous therapy reduced treatment costs significantly in Karnataka.',
              feedId: 'indiabioscience',
              feedName: 'IndiaBioscience',
              tier: 'primary',
              defaultCategory: 'technology',
              signalHits: 2,
              discoveryMethod: 'rss',
            },
          ],
        }),
      ];

      // Phase 2: Review & corroborate (two-call grounded search -> JSON structuring)
      const reviewFetch: typeof fetch = async (input, init) => {
        if (String(input).includes('generativelanguage.googleapis.com')) {
          const reqBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          if (Array.isArray(reqBody.tools)) {
            return makeJsonResponse({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: 'Nature India corroborated the Phase 2 affordable therapy trial results in Karnataka.',
                      },
                    ],
                  },
                  groundingMetadata: {
                    webSearchQueries: ['Indian therapy trial Karnataka Nature India'],
                    groundingChunks: [
                      {
                        web: {
                          uri: 'https://www.nature.com/articles/indian-therapy-trial',
                          title: 'Nature India',
                        },
                      },
                    ],
                  },
                },
              ],
            });
          }
          return makeGeminiTextResponse({
            corroborating: [
              {
                title: 'Clinical Trial Results Published for Affordable Indian Therapy',
                publisher: 'Nature India',
                url: 'https://www.nature.com/articles/indian-therapy-trial',
              },
            ],
            verifiedFacts: [
              'Phase 2 clinical results were reported for an indigenous affordable therapy.',
              'Trials took place in Karnataka.',
            ],
          });
        }
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 200 });
        }
        return new Response('ok', { status: 200 });
      };

      const dossier = await reviewAndCorroborate({
        pillarOutputs,
        rules: BASE_RULES,
        primaryTrustDomains: ['mnre.gov.in', 'nature.com', 'indiabioscience.org'],
        limit: 5,
        apiKey: 'test-key',
        fetchImpl: reviewFetch,
        nowMs,
        logger: { warn: () => {} },
      });

      assert.equal(dossier.approved.length, 2);
      assert.equal(dossier.rejected.length, 1);
      assert.ok(dossier.rejected[0].reason.startsWith('blocked_full_text:'));

      const microgrid = dossier.approved.find((a: { title: string }) => a.title.includes('Microgrids'));
      assert.ok(microgrid);
      assert.equal(microgrid.tier, 'primary'); // Promoted over discovery
      assert.equal(microgrid.corroborated, true);
      assert.equal(microgrid.independentDomainCount, 2);

      const therapy = dossier.approved.find((a: { title: string }) => a.title.includes('Therapy'));
      assert.ok(therapy);
      assert.equal(therapy.corroborated, true);
      assert.equal(therapy.sources[1].origin, 'corroboration');

      // Phase 3: Template Writer (mocked Gemini returning clean prose for both)
      const writerFetch: typeof fetch = async (_input, init) => {
        const bodyText = String(init?.body || '');
        if (bodyText.includes('Microgrids')) {
          return makeGeminiTextResponse({
            title: 'Solar Storage Microgrids Reach 250 Rural Villages in Odisha',
            summary:
              'Community-owned solar storage microgrids brought reliable clean daytime electricity to 250 rural villages across Odisha in December 2026.',
            whyItMatters:
              'Reliable clean electricity enables local livelihoods, evening education, and reduced diesel dependence for remote rural households.',
            category: 'technology',
            tags: ['solar', 'microgrids', 'odisha'],
            region: 'Odisha',
            impactMetric: '250 Villages',
            impactLabel: 'Solar storage microgrids live',
            body: 'Community partners and energy engineers deployed decentralized solar storage microgrids across 250 rural villages in Odisha in December 2026.\n\n## Verified Local Impact\n\nOfficial updates confirmed that the installations deliver reliable daytime clean electricity without relying on diesel backup generators, creating a replicable model for remote districts.',
          });
        }
        return makeGeminiTextResponse({
          title: 'Indian Researchers Report Affordable Therapy Trial Breakthrough',
          summary:
            'Researchers in Karnataka reported verified Phase 2 clinical results for an affordable indigenous targeted therapy.',
          whyItMatters:
            'Lower-cost indigenous therapies expand equitable access to modern medical care across public health systems.',
          category: 'technology',
          tags: ['biotech', 'therapy', 'karnataka'],
          region: 'Karnataka',
          impactMetric: 'Phase 2',
          impactLabel: 'Clinical breakthrough reported',
          body: 'Scientists in Karnataka completed Phase 2 clinical evaluations for an indigenous targeted therapy designed to lower treatment costs for patients.\n\n## Expanding Access\n\nPeer-reviewed reporting highlighted the potential for domestic biomedical research to deliver affordable healthcare options at scale.',
        });
      };

      const manifest = await templateDrafts({
        reviewedDossier: dossier,
        rules: BASE_RULES,
        draftsDir,
        apiKey: 'test-key',
        fetchImpl: writerFetch,
        nowMs,
        logger: { warn: () => {} },
      });

      assert.equal(manifest.drafts.length, 2);
      assert.equal(manifest.drafts.every((d: { hasTodo: boolean }) => !d.hasTodo), true);
      assert.equal(
        manifest.drafts.every((d: { preValidationErrors: string[] }) => d.preValidationErrors.length === 0),
        true,
      );

      // Phase 4a: Gemini Gate — pass 1st draft, fail-closed error on 2nd draft
      let gateCall = 0;
      const gateFetch: typeof fetch = async () => {
        gateCall++;
        if (gateCall === 1) {
          return makeGeminiTextResponse({
            accept: true,
            grounded: true,
            nonPolitical: true,
            significanceScore: 8,
            reason: 'Well-grounded clean energy deployment milestone.',
          });
        }
        return new Response('server error', { status: 500 });
      };

      const gateReport = await runGeminiGate({
        reviewedDossier: dossier,
        manifest,
        rules: BASE_RULES,
        apiKey: 'test-key',
        fetchImpl: gateFetch,
        nowMs,
      });

      assert.equal(gateReport.passed.length, 1);
      assert.equal(gateReport.quarantined.length, 1);
      assert.ok(gateReport.quarantined[0].reason.includes('gemini_error_fail_closed'));
      assert.ok(gateReport.summaryMarkdown.includes('npm run promote -- curation/drafts/'));

      // Verify quarantined draft file was removed (fail-closed)
      const quarantinedPath = path.join(draftsDir, gateReport.quarantined[0].filename);
      await assert.rejects(() => fs.access(quarantinedPath));

      // Verify passed draft promotes cleanly and passes validateStoryContent
      const passedDraftPath = path.join(draftsDir, gateReport.passed[0].filename);
      const { targetPath } = await promoteDraftFile(passedDraftPath, {
        storiesDir,
        runValidator: false,
      });
      const promoted = await fs.readFile(targetPath, 'utf8');
      assert.deepEqual(validateStoryContent(promoted, compileBlockedPatterns(BASE_RULES.blockedPatterns)), []);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Phase 4a Gemini gate prompt & conjunction hardening', () => {
  it('strips HUMAN REVIEW CHECKLIST, tightens rubric, and rejects accept=true when grounded=false', async () => {
    const capturedPrompts: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as {
        contents?: Array<{ parts?: Array<{ text?: string }> }>;
      };
      capturedPrompts.push(body.contents?.[0]?.parts?.[0]?.text ?? '');
      return makeGeminiTextResponse({
        accept: true,
        grounded: false,
        nonPolitical: true,
        significanceScore: 9,
        reason: 'Ungrounded metric detected.',
      });
    };

    const draftWithChecklist = `---
title: "Sample Milestone Story"
---

<!--
  HUMAN REVIEW CHECKLIST (remove before running npm run promote):
  [ ] Verify source independence
-->

Story body content here.`;

    const result = await auditDraftWithGemini({
      draftContent: draftWithChecklist,
      dossier: { title: 'Sample Milestone Story', description: 'Excerpt.', articleText: '', verifiedFacts: [] },
      minScore: 7,
      apiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    assert.equal(capturedPrompts.length, 1);
    assert.ok(!capturedPrompts[0].includes('HUMAN REVIEW CHECKLIST'));
    assert.ok(capturedPrompts[0].includes('poaching'));
    assert.ok(capturedPrompts[0].includes('pipeline'));
    assert.equal(result.accept, false);
  });

  it('handles dry-run mode deterministically without filesystem access', async () => {
    const dossier = {
      generatedAt: '2026-12-30T00:00:00.000Z',
      maxDrafts: 2,
      approved: [
        {
          title: 'Clean Solar Grid Milestone Reaches Rural Districts',
          pillar: 'climate',
          pubDate: '2026-12-20',
          description: 'Rural solar grid expansion reached operational status.',
          articleText: '',
          tier: 'primary',
          signalHits: 2,
          discoveryMethod: 'rss',
          sources: [
            {
              title: 'Clean Solar Grid Milestone',
              publisher: 'MNRE',
              url: 'https://mnre.gov.in/solar-grid',
              tier: 'primary',
              origin: 'feed',
            },
          ],
          independentDomainCount: 1,
          corroborated: false,
          verifiedFacts: [],
        },
        {
          title: 'Partisan Rally Headline',
          pillar: 'climate',
          pubDate: '2026-12-20',
          description: 'Rally coverage.',
          articleText: '',
          tier: 'reporting',
          signalHits: 1,
          discoveryMethod: 'rss',
          sources: [
            {
              title: 'Partisan Rally Headline',
              publisher: 'Wire',
              url: 'https://wire.example.org/rally',
              tier: 'reporting',
              origin: 'feed',
            },
          ],
          independentDomainCount: 1,
          corroborated: false,
          verifiedFacts: [],
        },
      ],
      rejected: [],
    };
    const manifest = {
      generatedAt: '2026-12-30T00:00:00.000Z',
      dryRun: true,
      drafts: [
        {
          slug: 'clean-solar-grid',
          filename: '2026-12-30-clean-solar-grid.md',
          draftPath: '/nonexistent/clean.md',
          pillar: 'climate',
          title: 'Clean Solar Grid Milestone Reaches Rural Districts',
          primarySourceUrl: 'https://mnre.gov.in/solar-grid',
          sourceCount: 1,
          discoveryMethod: 'rss',
          hasTodo: false,
          preValidationErrors: [],
        },
        {
          slug: 'partisan-rally',
          filename: '2026-12-30-partisan-rally.md',
          draftPath: '/nonexistent/rally.md',
          pillar: 'climate',
          title: 'Partisan Rally Headline',
          primarySourceUrl: 'https://wire.example.org/rally',
          sourceCount: 1,
          discoveryMethod: 'rss',
          hasTodo: false,
          preValidationErrors: ['Matched non-political filter (/rally/i).'],
        },
      ],
    };

    const report = await runGeminiGate({
      reviewedDossier: dossier,
      manifest,
      rules: BASE_RULES,
      dryRun: true,
      noAi: true,
    });
    assert.equal(report.passed.length, 1);
    assert.equal(report.passed[0].significanceScore, null);
    assert.equal(report.quarantined.length, 1);
    assert.ok(report.quarantined[0].reason.startsWith('deterministic:'));
  });
});

describe('negative unit tests for CLI args, grounding redirects, and corroboration', () => {
  it('validates run-pipeline parseArgs flags and rejects invalid pillars', () => {
    assert.throws(() => parsePipelineArgs(['--pillars=invalid-pillar']), /Invalid pillar/);
    const parsed = parsePipelineArgs([
      '--pillars=climate,science-space',
      '--dry-run',
      '--rss-only',
      '--no-ai',
      '--limit=3',
      '--max-per-pillar=4',
    ]);
    assert.deepEqual(parsed.pillars, ['climate', 'science-space']);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.rssOnly, true);
    assert.equal(parsed.noAi, true);
    assert.equal(parsed.limit, 3);
    assert.equal(parsed.maxPerPillar, 4);
  });

  it('resolveGroundingChunks ignores unsafe redirect targets and survives HEAD failures', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const urlStr = String(input);
      if (urlStr.includes('/unsafe')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1/internal' },
        });
      }
      throw new Error('timeout');
    };

    const resolved = await resolveGroundingChunks(
      [
        { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/unsafe', title: 'Unsafe' },
        { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/fail', title: 'Fail' },
      ],
      { fetchImpl: mockFetch },
    );
    assert.equal(
      resolved[0].resolvedUrl,
      'https://vertexaisearch.cloud.google.com/grounding-api-redirect/unsafe',
    );
    assert.equal(
      resolved[1].resolvedUrl,
      'https://vertexaisearch.cloud.google.com/grounding-api-redirect/fail',
    );
  });

  it('corroborateCandidateWithGemini drops empty grounding, same-host, same-publisher, and 404 URLs', async () => {
    const warnings: string[] = [];
    let emptyCalls = 0;
    const emptyRes = await corroborateCandidateWithGemini({
      candidate: { title: 'Test Story', feedName: 'ISRO', link: 'https://isro.gov.in/a', description: '', articleText: '' },
      existingSources: [{ title: 'Test Story', publisher: 'ISRO', url: 'https://isro.gov.in/a' }],
      apiKey: 'test-key',
      fetchImpl: async () => {
        emptyCalls++;
        return makeJsonResponse({ candidates: [{ content: { parts: [{ text: 'No chunks.' }] } }] });
      },
      logger: { warn: (msg: unknown) => warnings.push(String(msg)) },
    });
    assert.equal(emptyCalls, 1);
    assert.equal(emptyRes.extraSources.length, 0);
    assert.equal(warnings.length, 1);

    const filterFetch: typeof fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.includes('generativelanguage.googleapis.com')) {
        const reqBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        if (Array.isArray(reqBody.tools)) {
          return makeJsonResponse({
            candidates: [
              {
                content: { parts: [{ text: 'Found links.' }] },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: 'https://isro.gov.in/same-host', title: 'Same Host' } },
                    { web: { uri: 'https://mirror.example.org/same-pub', title: 'Same Pub' } },
                    { web: { uri: 'https://dead.example.org/404', title: 'Dead' } },
                  ],
                },
              },
            ],
          });
        }
        return makeGeminiTextResponse({
          corroborating: [
            { title: 'Same Host Copy', publisher: 'Other Pub', url: 'https://isro.gov.in/same-host' },
            { title: 'Same Publisher Copy', publisher: 'isro', url: 'https://mirror.example.org/same-pub' },
            { title: 'Dead Link', publisher: 'Dead Desk', url: 'https://dead.example.org/404' },
          ],
          verifiedFacts: ['A verified fact longer than ten characters.'],
        });
      }
      return new Response(null, { status: 404 });
    };

    const filteredRes = await corroborateCandidateWithGemini({
      candidate: { title: 'Test Story', feedName: 'ISRO', link: 'https://isro.gov.in/a', description: '', articleText: '' },
      existingSources: [{ title: 'Test Story', publisher: 'ISRO', url: 'https://isro.gov.in/a' }],
      apiKey: 'test-key',
      fetchImpl: filterFetch,
      logger: { warn: () => {} },
    });
    assert.equal(filteredRes.extraSources.length, 0);
    assert.equal(filteredRes.verifiedFacts.length, 1);
  });
});
