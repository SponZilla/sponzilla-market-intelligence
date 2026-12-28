import { isCareerOrIrrelevantUrl, extractDomain } from './source.provider';
import { DateExtractor } from './date.extractor';
import crypto from 'crypto';

export interface VerifiedSourceResult {
  isVerified: boolean;
  url: string;
  title: string;
  snippet: string;
  publishedDate: string | null;
  priorityScore: number;
  content: string;
  contentHash: string;
  retrievedAt: string;
}

const REPUTABLE_MEDIA_DOMAINS = [
  'prnewswire.com',
  'businesswire.com',
  'reuters.com',
  'bloomberg.com',
  'techcrunch.com',
  'adweek.com',
  'adage.com',
  'forbes.com',
  'wsj.com',
  'ft.com',
  'cnbc.com',
  'esports.net',
  'esportsadvocate.net',
  'fnatic.com',
  'wikipedia.org',
  'retail-week.com',
  'marketingweek.com',
  'theverge.com',
  'businessinsider.com',
  'fashionunited.com',
  'ampverse.com',
  'etruesports.com',
  'advice4media.com',
  'amworldgroup.com',
  'globenewswire.com',
  'yahoo.com',
  'inc42.com',
  'yourstory.com',
  'entrackr.com',
  'economictimes.indiatimes.com',
  'timesofindia.indiatimes.com',
  'livemint.com',
  'business-standard.com',
  'financialexpress.com',
  'moneycontrol.com',
  'exchange4media.com',
  'afaqs.com',
  'storyboard18.com',
  'campaignindia.in',
  'socialsamosa.com',
  'adgully.com',
  'marketingmind.in',
  'medianama.com',
  'vccircle.com',
  'hindustantimes.com',
  'indianexpress.com',
  'thehindu.com',
  'ndtv.com',
  'businessinsider.in',
  'forbesindia.com',
];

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

export class SourceVerifier {
  /**
   * Verifies that a candidate URL is live (200 OK), relevant to companyName, and not an irrelevant third-party or career link
   */
  async verifyUrl(
    candidateUrl: string,
    companyName: string,
    companyWebsiteUrl: string = ''
  ): Promise<VerifiedSourceResult> {
    const unverified: VerifiedSourceResult = {
      isVerified: false,
      url: candidateUrl,
      title: '',
      snippet: '',
      publishedDate: null,
      priorityScore: 0,
      content: '',
      contentHash: '',
      retrievedAt: new Date().toISOString()
    };

    try {
      // 1. Strict Career, Irrelevant, Marketplace & Reseller Check
      if (isCareerOrIrrelevantUrl(candidateUrl, companyName, companyWebsiteUrl)) {
        return unverified;
      }

      const parsedUrl = new URL(candidateUrl);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        return unverified;
      }

      const candidateDomain = extractDomain(candidateUrl);
      const targetDomain = companyWebsiteUrl ? extractDomain(companyWebsiteUrl) : '';
      const isOfficialDomain =
        targetDomain &&
        (candidateDomain === targetDomain ||
          candidateDomain.endsWith('.' + targetDomain) ||
          targetDomain.endsWith('.' + candidateDomain));

      const isReputableMedia = REPUTABLE_MEDIA_DOMAINS.some(media => candidateDomain.includes(media));

      // Allow official domain, recognized media, or any non-blacklisted editorial/news page
      // whose live fetched content explicitly references the company (checked below via isRelevant).
      const isThirdPartyDirectory =
        candidateDomain.includes('tracxn.com') ||
        candidateDomain.includes('zoominfo.com') ||
        candidateDomain.includes('semrush.com') ||
        candidateDomain.includes('similarweb.com') ||
        candidateDomain.includes('gripsintelligence.com') ||
        candidateDomain.includes('sitemetrics.com') ||
        candidateDomain.includes('bouncewatch.com');

      if (!isOfficialDomain && !isReputableMedia && isThirdPartyDirectory) {
        return unverified;
      }

      /*
       * Some brands serve the apex domain differently from www (duolingo.com
       * fails to resolve while www.duolingo.com is fine). Trying the alternate
       * host avoids recording a live official page as an unverified source.
       */
      let fetchedUrl = candidateUrl;
      let res: Response | undefined;

      for (const url of hostVariants(candidateUrl)) {
        try {
          const candidateRes = await fetch(url, {
            method: 'GET',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9'
            },
            signal: AbortSignal.timeout(6000)
          });

          if (candidateRes.ok) {
            res = candidateRes;
            fetchedUrl = url;
            break;
          }
        } catch {
          // Try the next host variant.
        }
      }

      if (!res?.ok) {
        return unverified;
      }

      const contentType = res.headers.get('content-type') || '';
      if (
        !contentType.includes('text/html') &&
        !contentType.includes('xml') &&
        !contentType.includes('json') &&
        !contentType.includes('text/plain')
      ) {
        return unverified;
      }

      const html = await res.text();
      if (!html || html.length < 50) {
        return unverified;
      }

      // Extract HTML Title
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      let title = titleMatch ? titleMatch[1].trim() : parsedUrl.hostname;
      title = title.replace(/\s+/g, ' ').substring(0, 150);

      // Check title for career indicators or soft 404 errors
      const titleLower = title.toLowerCase();
      if (
        titleLower.includes('career') ||
        titleLower.includes('job application') ||
        titleLower.includes('jobs at') ||
        titleLower.includes('work with us') ||
        titleLower.includes('hiring') ||
        titleLower.includes('404') ||
        titleLower.includes('not found') ||
        titleLower.includes('page not found') ||
        titleLower.includes('access denied') ||
        titleLower.includes('cannot be found') ||
        titleLower.includes('no longer available') ||
        titleLower.includes('error 404') ||
        titleLower.includes('store unavailable') ||
        titleLower.includes('domain for sale')
      ) {
        return unverified;
      }

      // Extract meta description or initial paragraph snippet
      const metaDescMatch =
        html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i);

      const content = html
        .replace(/<script[^>]*>([\s\S]*?)<\/script>/gi, '')
        .replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const snippet = metaDescMatch ? metaDescMatch[1].trim() : content.substring(0, 400);
      const retrievedAt = new Date().toISOString();
      const contentHash = crypto.createHash('sha256').update(content).digest('hex');

      // Extract publication date & recency
      const recencyInfo = DateExtractor.extractDate(html);

      // Verify relevance: title, domain, or snippet must explicitly contain companyName keywords
      const companyKeywords = companyName.toLowerCase().split(/\s+/).filter(k => k.length > 2);
      const textToSearch = (title + ' ' + content + ' ' + parsedUrl.hostname).toLowerCase();

      const isRelevant =
        companyKeywords.some(kw => textToSearch.includes(kw)) ||
        parsedUrl.hostname.toLowerCase().includes(companyKeywords[0] || '');

      if (!isRelevant) {
        return unverified;
      }

      // Calculate Priority Score:
      // Official company domain: 100
      // Official newsroom/press: 90
      // Reputable media: 75
      let priorityScore = 50;

      if (isOfficialDomain) {
        const pathname = parsedUrl.pathname.toLowerCase();
        if (pathname.includes('/news') || pathname.includes('/press')) {
          priorityScore = 90;
        } else if (pathname.includes('/blog') || pathname.includes('/about')) {
          priorityScore = 80;
        } else {
          priorityScore = 100;
        }
      } else if (isReputableMedia) {
        priorityScore = 75;
      }

      return {
        isVerified: true,
        url: fetchedUrl,
        title: title || `${companyName} Verified Source`,
        snippet: snippet.substring(0, 500),
        publishedDate: recencyInfo.publishedDate,
        priorityScore,
        content: content.substring(0, 20000),
        contentHash,
        retrievedAt,
      };
    } catch {
      return unverified;
    }
  }
}
