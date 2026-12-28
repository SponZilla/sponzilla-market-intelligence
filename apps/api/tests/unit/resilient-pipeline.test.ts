import { test, describe } from 'node:test';
import assert from 'node:assert';
import fastify from 'fastify';
import { OpportunityService } from '../../src/services/opportunity.service';
import { createInMemoryOpportunityRepository } from '../../src/repositories/opportunity.repository';
import { createInMemoryResearchRepository } from '../../src/repositories/research.repository';
import { GTMHandoffService } from '../../src/services/gtm/gtm-handoff.service';
import { SiteReaderService } from '../../src/services/research/site-reader.service';
import { ParallelMarketSearchService } from '../../src/services/research/parallel-search.service';
import { AIAnalyzer } from '../../src/services/ai.service';
import { SourceVerifier } from '../../src/services/source.verifier';
import {
  canonicalizeUrl,
  normalizeRootDomain,
  ProviderHealthTracker,
} from '../../src/lib/url-utils';
import type { ISearchProvider } from '../../src/services/research/search-provider.interface';
import { researchRoutes } from '../../src/routes/research.routes';

describe('Resilient Market Intelligence Pipeline', () => {
  test('normalizeRootDomain and canonicalizeUrl normalize URLs consistently', () => {
    assert.strictEqual(normalizeRootDomain('https://www.shop.redbull.com/in-en/energy'), 'redbull.com');
    assert.strictEqual(normalizeRootDomain('https://events.brand.co.in/campus'), 'brand.co.in');
    assert.strictEqual(
      canonicalizeUrl('https://www.example.com/news/?utm_source=twitter&b=2&a=1#top'),
      'https://example.com/news?a=1&b=2',
    );
  });

  test('SiteReaderService executes Firecrawl -> Jina -> native fetch fallback chain', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);

      // Firecrawl fails on all URLs
      if (url.startsWith('https://api.firecrawl.dev/')) {
        return new Response('rate limited', { status: 429 });
      }

      // Jina succeeds on /about, fails on others
      if (url.startsWith('https://r.jina.ai/')) {
        if (url.includes('/about')) {
          return new Response(
            JSON.stringify({
              data: {
                title: 'About Campus Brand',
                description: 'Youth marketing brand in India',
                content: 'Campus Brand launched a nationwide college festival sponsorship program in India for 2026.',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('upstream error', { status: 502 });
      }

      // Native fetch succeeds on homepage
      if (url === 'https://campusbrand.in' || url === 'https://campusbrand.in/') {
        return new Response(
          '<html><head><title>Campus Brand India</title><meta name="description" content="Youth brand"></head><body><script>bad()</script><p>Campus Brand announced a new student creator campaign across Indian universities this year.</p></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const reader = new SiteReaderService({
      firecrawlApiKey: 'fc-key',
      jinaApiKey: 'jina-key',
      fetchFn: mockFetch,
    });

    const health = new ProviderHealthTracker();
    const sources = await reader.readCompanySite('https://campusbrand.in', 'Campus Brand', health);

    assert.strictEqual(sources.length >= 2, true);
    assert.strictEqual(calls.some((u) => u.startsWith('https://api.firecrawl.dev/')), true);
    assert.strictEqual(calls.some((u) => u.startsWith('https://r.jina.ai/')), true);

    const summary = health.toJSON();
    assert.strictEqual(summary.firecrawl.status, 'FAILED');
    assert.strictEqual(summary.jina.status, 'DEGRADED');
    assert.strictEqual(summary.nativeFetch.status, 'DEGRADED');
  });

  test('ParallelMarketSearchService runs Tavily + Serper in parallel, deduplicates, and tolerates failure', async () => {
    const failingTavily: ISearchProvider = {
      name: 'tavily',
      async search() {
        throw new Error('Tavily 429 rate limit');
      },
    };

    const workingSerper: ISearchProvider = {
      name: 'serper',
      async search(query) {
        return [
          {
            url: 'https://news.example.com/campus-campaign?utm_source=serper',
            title: 'Campus Campaign India',
            snippet: `Match for ${query}`,
            publishedDate: '2026-10-01',
          },
          {
            url: 'https://news.example.com/campus-campaign?utm_source=duplicate#sec',
            title: 'Duplicate URL',
            snippet: 'Should be deduplicated by canonical URL',
          },
        ];
      },
    };

    const parallelSearch = new ParallelMarketSearchService({
      tavilyProvider: failingTavily,
      serperProvider: workingSerper,
    });

    const health = new ProviderHealthTracker();
    const output = await parallelSearch.searchAll(
      {
        companyName: 'Campus Brand',
        websiteUrl: 'https://campusbrand.in',
        category: 'Beverages',
        location: 'India',
      },
      health,
    );

    assert.strictEqual(output.marketSources.length, 1);
    assert.strictEqual(output.signalCandidateUrls.length, 1);
    const healthJson = health.toJSON();
    assert.strictEqual(healthJson.tavily.status, 'FAILED');
    assert.strictEqual(healthJson.serper.status, 'OK');
  });

  test('AIAnalyzer uses Sarvam-105B with 1 JSON-repair retry and enforces citation honesty gates', async () => {
    let attempt = 0;
    const mockFetch: typeof fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        // Malformed JSON on first attempt
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{ invalid json' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // Valid JSON on repair retry, including one fabricated citation URL that must be stripped
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  audience: 'College students in India',
                  marketingNeed: 'Campus festival activation support',
                  summary: 'Strong campus sponsorship fit.',
                  groundedReasoning: 'Backed by official youth campaign announcement.',
                  assumptions: ['Budget needs confirmation'],
                  unsupportedClaimsWarning: null,
                  confidence: 'HIGH',
                  confidenceReason: 'Multiple verified sources.',
                  recommendation: 'Pitch a 5-campus pilot.',
                  nextAction: 'Reach out to brand marketing lead.',
                  fitScore: 88,
                  fitRationale: 'Active youth campus campaign in India.',
                  marketLandscape: {
                    category: 'Beverages',
                    overview: 'Competitive youth beverage market.',
                    competitors: [
                      {
                        name: 'Real Rival',
                        positioning: 'Campus energy',
                        sourceUrl: 'https://market.example.com/report',
                      },
                      {
                        name: 'Hallucinated Rival',
                        positioning: 'Fake',
                        sourceUrl: 'https://invented.example.com/fake',
                      },
                    ],
                    trends: [
                      {
                        claim: 'Gen-Z campus activations growing',
                        sourceUrl: 'https://market.example.com/report',
                      },
                      {
                        claim: 'Fake trend',
                        sourceUrl: 'https://not-in-sources.example.com/nope',
                      },
                    ],
                    whitespace: 'Tier-2 college fests',
                    confidence: 'MEDIUM',
                    limitations: [],
                  },
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const analyzer = new AIAnalyzer({
      sarvamApiKey: 'sarvam-test-key',
      sarvamModel: 'sarvam-105b',
      fetchFn: mockFetch,
    });

    const health = new ProviderHealthTracker();
    const result = await analyzer.analyze(
      { companyName: 'Campus Brand', websiteUrl: 'https://campusbrand.in', location: 'India' },
      [
        {
          id: 'ev_1',
          claim: 'Campus Brand launched a youth campus campaign across Indian colleges.',
          fact: 'Campus Brand launched a youth campus campaign across Indian colleges.',
          aiInference: 'Inferred fit',
          suggestedAngle: null,
          source: {
            title: 'Campus Brand News',
            url: 'https://campusbrand.in/events',
            type: 'Company Announcement',
            publishedAt: '2026-11-01',
            verified: true,
          },
          sourceId: 'src_1',
          confidenceScore: 0.85,
          retrievedAt: new Date().toISOString(),
        },
      ],
      [
        {
          id: 'sig_1',
          type: 'youth_campus_campaign',
          title: 'Youth & Campus Campaign Signal for Campus Brand',
          summary: 'Detected youth campus campaign',
          evidenceIds: ['ev_1'],
          sourceUrl: 'https://campusbrand.in/events',
          sourceTitle: 'Campus Brand News',
          detectedAt: new Date().toISOString(),
        },
      ],
      [
        {
          url: 'https://market.example.com/report',
          title: 'India Youth Beverage Report',
          snippet: 'Gen-Z campus activations growing.',
          publishedAt: null,
          verified: false,
        },
      ],
      health,
    );

    assert.strictEqual(attempt, 2);
    assert.strictEqual(result.fitScore, 88);
    assert.strictEqual(result.fitRationale, 'Active youth campus campaign in India.');
    assert.strictEqual(result.marketLandscape?.competitors.length, 1);
    assert.strictEqual(result.marketLandscape?.competitors[0].name, 'Real Rival');
    assert.strictEqual(result.marketLandscape?.trends.length, 1);
    assert.strictEqual(health.toJSON().sarvam.status, 'OK');
  });

  test('OpportunityService caches COMPLETED runs for 24h by root domain and skips cache on forceRefresh', async () => {
    let readerCalls = 0;
    const mockSiteReader = {
      async readCompanySite() {
        readerCalls += 1;
        return [
          {
            id: 'src_site_1',
            url: 'https://campusbrand.in/events',
            title: 'Campus Brand Events',
            publishedDate: new Date().toISOString(),
            snippet: 'Campus Brand launched a youth campus sponsorship campaign in India.',
            content: 'Campus Brand launched a youth campus sponsorship campaign across 20 universities in India this semester.',
            contentHash: 'abc123',
            verificationStatus: 'VERIFIED_LIVE' as const,
            capturedAt: new Date().toISOString(),
            retrievedAt: new Date().toISOString(),
            priorityScore: 90,
          },
        ];
      },
    } as unknown as SiteReaderService;

    const mockSearch = {
      async searchAll() {
        return { marketSources: [], signalCandidateUrls: [] };
      },
    } as unknown as ParallelMarketSearchService;

    const mockAnalyzer = new AIAnalyzer({ sarvamApiKey: '' });
    let gtmPosts = 0;
    const mockGtm = new GTMHandoffService({
      ingestUrl: 'https://gtm.example.com/api/v1/opportunities/ingest',
      adminApiKey: 'gtm-service-token',
      fetchFn: async (_url, init) => {
        gtmPosts += 1;
        const headers = init?.headers as Record<string, string>;
        assert.strictEqual(headers['Authorization'], 'Bearer gtm-service-token');
        return new Response(JSON.stringify({ data: { opportunity: { id: 'gtm_opp_1' } } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const service = new OpportunityService(
      createInMemoryResearchRepository(),
      createInMemoryOpportunityRepository(),
      mockGtm,
      { findDecisionMakers: async () => [] },
      {
        siteReader: mockSiteReader,
        parallelSearch: mockSearch,
        sourceVerifier: new SourceVerifier(),
        aiAnalyzer: mockAnalyzer,
      },
    );

    const firstRun = await service.executeResearchPipeline({
      companyName: 'Campus Brand',
      websiteUrl: 'https://www.shop.campusbrand.in/products',
      location: 'India',
    });

    assert.strictEqual(firstRun.status, 'COMPLETED');
    assert.strictEqual(firstRun.cached, false);
    assert.strictEqual(readerCalls, 1);
    assert.strictEqual(gtmPosts, 1);
    assert.strictEqual(firstRun.gtmHandoff?.status, 'SUCCESS');
    assert.ok(firstRun.opportunity?.fitScore !== null && firstRun.opportunity?.fitScore !== undefined);
    assert.ok(firstRun.providerHealth);

    // Second call on same root domain should return cached run
    const cachedRun = await service.executeResearchPipeline({
      companyName: 'Campus Brand',
      websiteUrl: 'https://campusbrand.in/about',
    });
    assert.strictEqual(cachedRun.id, firstRun.id);
    assert.strictEqual(cachedRun.cached, true);
    assert.strictEqual(readerCalls, 1);
    assert.strictEqual(gtmPosts, 1);

    // forceRefresh: true bypasses cache
    const refreshedRun = await service.executeResearchPipeline({
      companyName: 'Campus Brand',
      websiteUrl: 'https://campusbrand.in',
      forceRefresh: true,
    });
    assert.notStrictEqual(refreshedRun.id, firstRun.id);
    assert.strictEqual(refreshedRun.cached, false);
    assert.strictEqual(readerCalls, 2);
    assert.strictEqual(gtmPosts, 2);
  });

  test('POST /api/v1/research returns expected response envelope including providerHealth and gtmHandoff', async () => {
    const app = fastify();
    process.env.RESEARCH_API_KEY = 'test-research-key';
    const testService = new OpportunityService(
      createInMemoryResearchRepository(),
      createInMemoryOpportunityRepository(),
      new GTMHandoffService({ ingestUrl: 'https://gtm.example.com/api/v1/opportunities/ingest' }),
      { findDecisionMakers: async () => [] },
      {
        siteReader: new SiteReaderService({
          firecrawlApiKey: '',
          jinaApiKey: '',
          fetchFn: async () => new Response('Not found', { status: 404 }),
        }),
        parallelSearch: new ParallelMarketSearchService({
          tavilyProvider: null,
          serperProvider: null,
        }),
        aiAnalyzer: new AIAnalyzer({ sarvamApiKey: '' }),
      },
    );
    await app.register(researchRoutes, { opportunityService: testService });
    await app.ready();

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/research',
        headers: { authorization: 'Bearer test-research-key' },
        payload: {
          companyName: 'Unreachable Test Corp',
          websiteUrl: 'https://nonexistent-domain-xyz-12345.invalid',
          forceRefresh: true,
        },
      });

      assert.strictEqual(response.statusCode, 201);
      const body = JSON.parse(response.body);
      assert.strictEqual(body.status, 'COMPLETED');
      assert.ok(body.companyInput);
      assert.ok(Array.isArray(body.sources));
      assert.ok(Array.isArray(body.evidence));
      assert.ok(Array.isArray(body.signals));
      assert.ok(body.opportunity);
      assert.ok('gtmHandoff' in body);
      assert.ok('providerHealth' in body);
    } finally {
      await app.close();
    }
  });
});
