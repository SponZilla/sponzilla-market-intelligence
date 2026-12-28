import type { CompanyInput, MarketLandscapeSourceV1 } from '@sponzilla/shared';
import { config } from '../../config';
import { canonicalizeUrl, ProviderHealthTracker } from '../../lib/url-utils';
import { ISearchProvider, SearchResultItem } from './search-provider.interface';
import { TavilySearchProvider } from './tavily-search.provider';
import { SerperSearchProvider } from './serper-search.provider';

export interface ParallelSearchOutput {
  marketSources: MarketLandscapeSourceV1[];
  signalCandidateUrls: string[];
}

export interface ParallelSearchOptions {
  tavilyProvider?: ISearchProvider | null;
  serperProvider?: ISearchProvider | null;
}

type QueryBucket =
  | 'competitors'
  | 'trends'
  | 'youth_campus_creator'
  | 'india_presence'
  | 'company_news_signals';

interface SearchQuerySpec {
  bucket: QueryBucket;
  query: string;
}

export function buildParallelSearchQueries(input: CompanyInput): SearchQuerySpec[] {
  const year = new Date().getUTCFullYear();
  const company = input.companyName.trim();
  const scope = [input.category, input.location].filter(Boolean).join(' ');

  return [
    {
      bucket: 'company_news_signals',
      query: `"${company}" ${input.category || ''} product launch partnership sponsorship campaign expansion ${year} ${year - 1}`.trim(),
    },
    {
      bucket: 'competitors',
      query: `"${company}" competitors ${scope} ${year}`.trim(),
    },
    {
      bucket: 'trends',
      query: `${input.category || company} marketing sponsorship trends ${scope} ${year}`.trim(),
    },
    {
      bucket: 'youth_campus_creator',
      query: `"${company}" youth campus college creator influencer sponsorship campaign ${year} ${year - 1}`.trim(),
    },
    {
      bucket: 'india_presence',
      query: `"${company}" India launch expansion campus marketing events ${year} ${year - 1}`.trim(),
    },
  ];
}

export class ParallelMarketSearchService {
  private readonly tavilyProvider: ISearchProvider | null;
  private readonly serperProvider: ISearchProvider | null;

  constructor(options: ParallelSearchOptions = {}) {
    if (options.tavilyProvider !== undefined) {
      this.tavilyProvider = options.tavilyProvider;
    } else {
      const tavilyKey = process.env.TAVILY_API_KEY || config.tavilyApiKey;
      this.tavilyProvider = tavilyKey ? new TavilySearchProvider(tavilyKey) : null;
    }

    if (options.serperProvider !== undefined) {
      this.serperProvider = options.serperProvider;
    } else {
      const serperKey = process.env.SERPER_API_KEY || config.serperApiKey;
      this.serperProvider = serperKey ? new SerperSearchProvider(serperKey) : null;
    }
  }

  async searchAll(
    input: CompanyInput,
    health: ProviderHealthTracker,
  ): Promise<ParallelSearchOutput> {
    const queries = buildParallelSearchQueries(input);
    const activeProviders: Array<{ key: 'tavily' | 'serper'; provider: ISearchProvider }> = [];

    if (this.tavilyProvider) {
      activeProviders.push({ key: 'tavily', provider: this.tavilyProvider });
    } else {
      health.recordSkipped('tavily', 'TAVILY_API_KEY not configured');
    }

    if (this.serperProvider) {
      activeProviders.push({ key: 'serper', provider: this.serperProvider });
    } else {
      health.recordSkipped('serper', 'SERPER_API_KEY not configured');
    }

    if (activeProviders.length === 0) {
      return { marketSources: [], signalCandidateUrls: [] };
    }

    const tasks = activeProviders.flatMap(({ key, provider }) =>
      queries.map(async (spec) => {
        const start = Date.now();
        try {
          const items = await provider.search(spec.query, input.companyName);
          health.recordSuccess(key, Date.now() - start);
          return { provider: key, bucket: spec.bucket, items };
        } catch (err) {
          health.recordFailure(key, err, Date.now() - start);
          throw err;
        }
      }),
    );

    const settled = await Promise.allSettled(tasks);

    const dedupedMarket = new Map<string, MarketLandscapeSourceV1>();
    const dedupedSignalUrls = new Map<string, string>();

    for (const result of settled) {
      if (result.status === 'rejected') {
        continue;
      }
      const { bucket, items } = result.value;
      for (const item of items) {
        if (!item.url || !/^https?:\/\//i.test(item.url)) continue;
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(item.url);
        } catch {
          continue;
        }
        if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
          continue;
        }

        const canonical = canonicalizeUrl(parsedUrl.toString());

        if (
          bucket === 'company_news_signals' ||
          bucket === 'youth_campus_creator' ||
          bucket === 'india_presence'
        ) {
          if (!dedupedSignalUrls.has(canonical)) {
            dedupedSignalUrls.set(canonical, parsedUrl.toString());
          }
        }

        if (!dedupedMarket.has(canonical) && item.snippet?.trim()) {
          dedupedMarket.set(canonical, {
            url: parsedUrl.toString(),
            title: (item.title || parsedUrl.hostname).trim().slice(0, 140),
            snippet: item.snippet.trim().replace(/\s+/g, ' ').slice(0, 320),
            publishedAt: item.publishedDate || null,
            verified: false,
          });
        }
      }
    }

    return {
      marketSources: [...dedupedMarket.values()].slice(0, 6),
      signalCandidateUrls: [...dedupedSignalUrls.values()].slice(0, 8),
    };
  }
}
