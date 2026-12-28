import crypto from 'crypto';
import type { Source } from '@sponzilla/shared';
import { config } from '../../config';
import { DateExtractor } from '../date.extractor';
import { canonicalizeUrl, ProviderHealthTracker } from '../../lib/url-utils';

export type SiteReaderName = 'firecrawl' | 'jina' | 'nativeFetch';

export interface SiteReadResult {
  url: string;
  title: string;
  snippet: string;
  content: string;
  publishedDate: string | null;
  contentHash: string;
  retrievedAt: string;
  reader: SiteReaderName;
}

export interface SiteReaderOptions {
  firecrawlApiKey?: string;
  jinaApiKey?: string;
  firecrawlTimeoutMs?: number;
  jinaTimeoutMs?: number;
  fetchTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

const SOFT_404_TITLE_PATTERNS = [
  '404',
  'not found',
  'page not found',
  'access denied',
  'cannot be found',
  'no longer available',
  'error 404',
  'just a moment',
  'attention required',
];

function isSoft404Title(title: string): boolean {
  const lower = title.toLowerCase();
  return SOFT_404_TITLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function hostVariants(url: string): string[] {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const alternateHost = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
    const alternate = new URL(url);
    alternate.hostname = alternateHost;
    return [url, alternate.toString()];
  } catch {
    return [url];
  }
}

export function sanitizeHtmlToText(html: string): {
  title: string;
  description: string;
  text: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch ? titleMatch[1] : '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  const metaDescMatch =
    html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i);
  const description = (metaDescMatch ? metaDescMatch[1] : '').replace(/\s+/g, ' ').trim();

  const text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();

  return { title, description, text };
}

export function buildCompanyTargetUrls(websiteUrl: string): string[] {
  const normalized = websiteUrl.startsWith('http://') || websiteUrl.startsWith('https://')
    ? websiteUrl
    : `https://${websiteUrl}`;
  const parsed = new URL(normalized);
  const origin = parsed.origin;
  const candidates = [
    normalized,
    `${origin}/`,
    `${origin}/about`,
    `${origin}/events`,
    `${origin}/partnerships`,
  ];

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const url of candidates) {
    const key = canonicalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(url);
  }
  return unique;
}

export class SiteReaderService {
  private readonly firecrawlApiKey: string;
  private readonly jinaApiKey: string;
  private readonly firecrawlTimeoutMs: number;
  private readonly jinaTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: SiteReaderOptions = {}) {
    this.firecrawlApiKey = options.firecrawlApiKey ?? config.firecrawlApiKey;
    this.jinaApiKey = options.jinaApiKey ?? config.jinaApiKey;
    this.firecrawlTimeoutMs = options.firecrawlTimeoutMs ?? 12_000;
    this.jinaTimeoutMs = options.jinaTimeoutMs ?? 10_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 6_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Read homepage + /about, /events, /partnerships using Firecrawl -> Jina Reader -> sanitized native fetch.
   */
  async readCompanySite(
    websiteUrl: string,
    companyName: string,
    health: ProviderHealthTracker,
  ): Promise<Source[]> {
    const targetUrls = buildCompanyTargetUrls(websiteUrl);
    const results = await Promise.all(
      targetUrls.map(async (url) => {
        const readResult = await this.readUrlWithFallback(url, companyName, health);
        if (!readResult) return null;
        return this.toSource(readResult, websiteUrl);
      }),
    );

    const sources: Source[] = [];
    const seen = new Set<string>();
    for (const src of results) {
      if (!src) continue;
      const key = canonicalizeUrl(src.url);
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(src);
    }
    return sources;
  }

  async readUrlWithFallback(
    url: string,
    companyName: string,
    health: ProviderHealthTracker,
  ): Promise<SiteReadResult | null> {
    // 1. Primary: Firecrawl
    if (this.firecrawlApiKey) {
      const firecrawlResult = await this.tryFirecrawl(url, health);
      if (firecrawlResult) return firecrawlResult;
    } else {
      health.recordSkipped('firecrawl', 'FIRECRAWL_API_KEY not configured');
    }

    // 2. Fallback 1: Jina Reader
    if (this.jinaApiKey) {
      const jinaResult = await this.tryJinaReader(url, health);
      if (jinaResult) return jinaResult;
    } else {
      health.recordSkipped('jina', 'JINA_API_KEY not configured');
    }

    // 3. Fallback 2: Sanitized native fetch HTML-to-text
    return this.tryNativeFetch(url, companyName, health);
  }

  private async tryFirecrawl(
    url: string,
    health: ProviderHealthTracker,
  ): Promise<SiteReadResult | null> {
    const start = Date.now();
    try {
      const res = await this.fetchFn('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.firecrawlApiKey}`,
        },
        body: JSON.stringify({
          url,
          formats: ['markdown'],
          onlyMainContent: true,
        }),
        signal: AbortSignal.timeout(this.firecrawlTimeoutMs),
      });

      const latency = Date.now() - start;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        health.recordFailure('firecrawl', new Error(`HTTP ${res.status}: ${body.slice(0, 120)}`), latency);
        return null;
      }

      const json = (await res.json()) as {
        success?: boolean;
        data?: {
          markdown?: string;
          metadata?: {
            title?: string;
            description?: string;
            sourceURL?: string;
            publishedTime?: string;
          };
        };
      };

      const content = (json.data?.markdown || '').replace(/\s+/g, ' ').trim();
      const title = (json.data?.metadata?.title || new URL(url).hostname).trim().slice(0, 180);
      if (content.length < 80 || isSoft404Title(title)) {
        health.recordFailure('firecrawl', new Error('Empty or soft-404 response from Firecrawl'), latency);
        return null;
      }

      health.recordSuccess('firecrawl', latency);
      const retrievedAt = new Date().toISOString();
      return {
        url: json.data?.metadata?.sourceURL || url,
        title,
        snippet: (json.data?.metadata?.description || content.slice(0, 400)).slice(0, 500),
        content: content.slice(0, 20_000),
        publishedDate: json.data?.metadata?.publishedTime || null,
        contentHash: crypto.createHash('sha256').update(content).digest('hex'),
        retrievedAt,
        reader: 'firecrawl',
      };
    } catch (err) {
      health.recordFailure('firecrawl', err, Date.now() - start);
      return null;
    }
  }

  private async tryJinaReader(
    url: string,
    health: ProviderHealthTracker,
  ): Promise<SiteReadResult | null> {
    const start = Date.now();
    try {
      const target = `https://r.jina.ai/${url}`;
      const res = await this.fetchFn(target, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.jinaApiKey}`,
          Accept: 'application/json',
          'X-Return-Format': 'markdown',
        },
        signal: AbortSignal.timeout(this.jinaTimeoutMs),
      });

      const latency = Date.now() - start;
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        health.recordFailure('jina', new Error(`HTTP ${res.status}: ${body.slice(0, 120)}`), latency);
        return null;
      }

      const contentType = res.headers.get('content-type') || '';
      let title = new URL(url).hostname;
      let content = '';
      let description = '';

      if (contentType.includes('application/json')) {
        const json = (await res.json()) as {
          data?: { title?: string; content?: string; description?: string; url?: string };
        };
        title = (json.data?.title || title).trim().slice(0, 180);
        description = (json.data?.description || '').trim();
        content = (json.data?.content || '').replace(/\s+/g, ' ').trim();
      } else {
        const raw = await res.text();
        const titleLine = raw.match(/^Title:\s*(.+)$/m);
        if (titleLine) title = titleLine[1].trim().slice(0, 180);
        content = raw.replace(/\s+/g, ' ').trim();
      }

      if (content.length < 80 || isSoft404Title(title)) {
        health.recordFailure('jina', new Error('Empty or soft-404 response from Jina Reader'), latency);
        return null;
      }

      health.recordSuccess('jina', latency);
      const retrievedAt = new Date().toISOString();
      return {
        url,
        title,
        snippet: (description || content.slice(0, 400)).slice(0, 500),
        content: content.slice(0, 20_000),
        publishedDate: null,
        contentHash: crypto.createHash('sha256').update(content).digest('hex'),
        retrievedAt,
        reader: 'jina',
      };
    } catch (err) {
      health.recordFailure('jina', err, Date.now() - start);
      return null;
    }
  }

  private async tryNativeFetch(
    url: string,
    companyName: string,
    health: ProviderHealthTracker,
  ): Promise<SiteReadResult | null> {
    const start = Date.now();
    let lastError: unknown = new Error('Native fetch failed');

    for (const candidateUrl of hostVariants(url)) {
      try {
        const res = await this.fetchFn(candidateUrl, {
          method: 'GET',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.7',
            'Accept-Language': 'en-US,en;q=0.9',
          },
          signal: AbortSignal.timeout(this.fetchTimeoutMs),
        });

        if (!res.ok) {
          lastError = new Error(`HTTP ${res.status}`);
          continue;
        }

        const contentType = res.headers.get('content-type') || '';
        if (
          contentType &&
          !contentType.includes('text/html') &&
          !contentType.includes('text/plain') &&
          !contentType.includes('xml') &&
          !contentType.includes('json')
        ) {
          lastError = new Error(`Unsupported content-type: ${contentType}`);
          continue;
        }

        const html = await res.text();
        if (!html || html.length < 50) {
          lastError = new Error('Response body too short');
          continue;
        }

        const { title, description, text } = sanitizeHtmlToText(html);
        const resolvedTitle = title || new URL(candidateUrl).hostname;
        if (text.length < 80 || isSoft404Title(resolvedTitle)) {
          lastError = new Error('Empty or soft-404 HTML page');
          continue;
        }

        const recencyInfo = DateExtractor.extractDate(html);
        health.recordSuccess('nativeFetch', Date.now() - start);
        const retrievedAt = new Date().toISOString();
        return {
          url: candidateUrl,
          title: resolvedTitle || `${companyName} Official Page`,
          snippet: (description || text.slice(0, 400)).slice(0, 500),
          content: text.slice(0, 20_000),
          publishedDate: recencyInfo.publishedDate,
          contentHash: crypto.createHash('sha256').update(text).digest('hex'),
          retrievedAt,
          reader: 'nativeFetch',
        };
      } catch (err) {
        lastError = err;
      }
    }

    health.recordFailure('nativeFetch', lastError, Date.now() - start);
    return null;
  }

  private toSource(read: SiteReadResult, websiteUrl: string): Source {
    let priorityScore = 85;
    try {
      const readPath = new URL(read.url).pathname.replace(/\/+$/, '');
      const basePath = new URL(websiteUrl.startsWith('http') ? websiteUrl : `https://${websiteUrl}`).pathname.replace(/\/+$/, '');
      if (readPath === '' || readPath === basePath) {
        priorityScore = 100;
      } else if (readPath.includes('/partnerships') || readPath.includes('/events')) {
        priorityScore = 90;
      }
    } catch {
      // keep default 85
    }

    return {
      id: `src_${crypto.randomBytes(6).toString('hex')}`,
      url: read.url,
      title: read.title,
      publishedDate: read.publishedDate,
      snippet: read.snippet,
      verificationStatus: 'VERIFIED_LIVE',
      capturedAt: read.retrievedAt,
      content: read.content,
      contentHash: read.contentHash,
      retrievedAt: read.retrievedAt,
      priorityScore,
    };
  }
}
