import { CompanyInput, Source } from '@sponzilla/shared';
import crypto from 'crypto';
import { SourceVerifier } from './source.verifier';
import { getSearchProvider } from './research/search-provider.factory';

export interface ISourceProvider {
  fetchSources(input: CompanyInput): Promise<Source[]>;
}

export function extractDomain(urlStr: string): string {
  try {
    const u = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function isCareerUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('career') ||
    lower.includes('careers') ||
    lower.includes('/jobs') ||
    lower.includes('/job/') ||
    lower.includes('jobs.') ||
    lower.includes('greenhouse.io') ||
    lower.includes('lever.co') ||
    lower.includes('workday') ||
    lower.includes('linkedin.com/company/') ||
    lower.includes('linkedin.com/jobs') ||
    lower.includes('job-boards') ||
    lower.includes('recruitment') ||
    lower.includes('work-with-us') ||
    lower.includes('join-our-team') ||
    lower.includes('talent') ||
    lower.includes('hiring') ||
    lower.includes('open-positions') ||
    lower.includes('vacancies') ||
    lower.includes('/apply') ||
    lower.includes('employment')
  );
}

export function isCareerOrIrrelevantUrl(url: string, companyName: string, companyWebsiteUrl: string): boolean {
  if (isCareerUrl(url)) return true;

  const lowerUrl = url.toLowerCase();

  // Exclude generic administrative / login / policy / search / social media links
  if (
    lowerUrl.includes('google.') ||
    lowerUrl.includes('duckduckgo.') ||
    lowerUrl.includes('bing.com') ||
    lowerUrl.includes('facebook.com') ||
    lowerUrl.includes('twitter.com') ||
    lowerUrl.includes('x.com') ||
    lowerUrl.includes('instagram.com') ||
    lowerUrl.includes('tiktok.com') ||
    lowerUrl.includes('youtube.com') ||
    lowerUrl.includes('/login') ||
    lowerUrl.includes('/privacy') ||
    lowerUrl.includes('/terms') ||
    lowerUrl.includes('/cart') ||
    lowerUrl.includes('/checkout') ||
    lowerUrl.includes('/account') ||
    lowerUrl.includes('/register') ||
    lowerUrl.includes('/signup')
  ) {
    return true;
  }

  // Exclude third-party e-commerce marketplaces / resellers / unrelated aggregators
  const targetDomain = extractDomain(companyWebsiteUrl);
  const candidateDomain = extractDomain(url);

  const isTargetDomain =
    candidateDomain &&
    (candidateDomain === targetDomain ||
      candidateDomain.endsWith('.' + targetDomain) ||
      targetDomain.endsWith('.' + candidateDomain));

  if (!isTargetDomain) {
    const BLACKLISTED_AGGREGATORS = [
      'myntra.com',
      'amazon.',
      'ebay.',
      'flipkart.com',
      'hypefly.co.in',
      'culture-circle.com',
      'sneakflyy.in',
      'walmart.com',
      'target.com',
      'etsy.com',
      'aliexpress.com',
      'poshmark.com',
      'depop.com',
      'stockx.com',
      'goat.com',
      'liquide.life',
      'liquid.trade',
      'chemistrylearner.com'
    ];

    if (BLACKLISTED_AGGREGATORS.some(black => candidateDomain.includes(black))) {
      return true; // Exclude third-party marketplace/reseller/unrelated links
    }
  }

  return false;
}

export class SourceProvider implements ISourceProvider {
  private verifier = new SourceVerifier();

  async fetchSources(input: CompanyInput): Promise<Source[]> {
    const candidateUrls = new Set<string>();
    const companyName = input.companyName.trim();
    const websiteUrl = input.websiteUrl.trim();

    // 1. Add direct company domain
    try {
      const baseUrl = websiteUrl.startsWith('http') ? websiteUrl : `https://${websiteUrl}`;
      if (!isCareerOrIrrelevantUrl(baseUrl, companyName, websiteUrl)) {
        candidateUrls.add(baseUrl);
      }
    } catch {}

    // 2. Resolve Search Provider via Factory & perform search
    const provider = getSearchProvider();
    console.log(`[SourceProvider] Using search provider: "${provider.name}" for company "${companyName}"`);

    const currentYear = new Date().getUTCFullYear();
    const searchQueries = [
      `"${companyName}" ${input.category || ''} product launch expansion partnership ${currentYear} ${currentYear - 1}`,
      `"${companyName}" marketing campaign sponsorship brand partnership announcement`,
      `"${companyName}" marketing partnerships hiring new market launch ${currentYear}`,
    ];
    const searchResults = await Promise.allSettled(
      searchQueries.map(query => provider.search(query, companyName)),
    );

    for (const [index, result] of searchResults.entries()) {
      if (result.status === 'rejected') {
        console.warn(`[SourceProvider] Search query ${index + 1}/${searchQueries.length} failed:`, result.reason instanceof Error ? result.reason.message : result.reason);
        continue;
      }
      for (const item of result.value) {
        if (item.url && item.url.startsWith('http') && !isCareerOrIrrelevantUrl(item.url, companyName, websiteUrl)) {
          candidateUrls.add(item.url);
        }
      }
    }

    // 3. Verify Reachability, Relevance, and Priority Score for all candidate URLs
    const verifiedCandidates: { source: Source; priorityScore: number }[] = [];
    const now = new Date().toISOString();

    const verificationResults = await Promise.all(
      [...candidateUrls].map(async (url) => ({
        url,
        result: isCareerOrIrrelevantUrl(url, companyName, websiteUrl)
          ? null
          : await this.verifier.verifyUrl(url, companyName, websiteUrl),
      })),
    );
    for (const { result: verification } of verificationResults) {
      if (!verification) continue;
      if (verification.isVerified && verification.snippet.length > 20) {
        verifiedCandidates.push({
          source: {
            id: `src_${crypto.randomBytes(6).toString('hex')}`,
            url: verification.url,
            title: verification.title,
            publishedDate: verification.publishedDate,
            snippet: verification.snippet,
            verificationStatus: 'VERIFIED_LIVE',
            capturedAt: now,
            content: verification.content,
            contentHash: verification.contentHash,
            retrievedAt: verification.retrievedAt,
            priorityScore: verification.priorityScore,
          },
          priorityScore: verification.priorityScore
        });
      }
    }

    // Sort by priorityScore descending and return top 6 sources
    verifiedCandidates.sort((a, b) => b.priorityScore - a.priorityScore);
    return verifiedCandidates.slice(0, 6).map(item => item.source);
  }
}
