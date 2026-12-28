import {
  ISearchProvider,
  SearchOptions,
  SearchResultItem,
} from './search-provider.interface';

const REQUEST_TIMEOUT_MS = 15_000;

export interface SerperSearchOptions {
  apiKey?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class SerperSearchProvider implements ISearchProvider {
  readonly name = 'serper';
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(apiKeyOrOptions?: string | SerperSearchOptions) {
    if (typeof apiKeyOrOptions === 'string' || apiKeyOrOptions === undefined) {
      this.apiKey = apiKeyOrOptions || '';
      this.fetchFn = fetch;
      this.timeoutMs = REQUEST_TIMEOUT_MS;
    } else {
      this.apiKey = keyOrEmpty(keyOrOptionsFallback(apiKeyOrOptions));
      this.fetchFn = apiKeyOrOptions.fetchFn ?? fetch;
      this.timeoutMs = apiKeyOrOptions.timeoutMs ?? REQUEST_TIMEOUT_MS;
    }

    if (!this.apiKey) {
      throw new Error(
        'SEARCH_PROVIDER=serper configured, but SERPER_API_KEY environment variable is missing.',
      );
    }
  }

  async search(
    query: string,
    _companyName: string,
    options: SearchOptions = {},
  ): Promise<SearchResultItem[]> {
    const includeDomains = options.includeDomains?.filter(Boolean) ?? [];
    const domainFilter = includeDomains.length
      ? `${includeDomains.map((d) => `site:${d}`).join(' OR ')} `
      : '';

    const res = await this.fetchFn('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': this.apiKey,
      },
      body: JSON.stringify({
        q: `${domainFilter}${query}`.trim(),
        num: 10,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new Error(`Serper Search API request failed [${res.status}]: ${errorText.slice(0, 200)}`);
    }

    const data = (await res.json()) as {
      organic?: Array<{
        link?: string;
        title?: string;
        snippet?: string;
        date?: string;
      }>;
    };

    const results: SearchResultItem[] = [];
    if (Array.isArray(data.organic)) {
      for (const item of data.organic) {
        if (item.link && typeof item.link === 'string' && item.link.startsWith('http')) {
          results.push({
            url: item.link,
            title: item.title || '',
            snippet: item.snippet || '',
            publishedDate: item.date || null,
          });
        }
      }
    }

    return results;
  }
}

function keyOrEmpty(val: string | undefined): string {
  return val || '';
}

function keyOrOptionsFallback(opts: SerperSearchOptions): string | undefined {
  return opts.apiKey;
}
