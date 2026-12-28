import type { CompanyInput, MarketLandscapeSourceV1 } from '@sponzilla/shared';
import { getSearchProvider } from './research/search-provider.factory';

/**
 * Collect public market discovery leads separately from company evidence.
 * Search snippets are explicitly unverified and must never qualify a lead.
 */
export async function fetchMarketLandscapeSources(
  input: CompanyInput,
): Promise<MarketLandscapeSourceV1[]> {
  const provider = getSearchProvider();
  const year = new Date().getUTCFullYear();
  const scope = [input.category, input.location].filter(Boolean).join(' ');
  const queries = [
    `"${input.companyName}" competitors ${scope} ${year}`,
    `${input.category || input.companyName} marketing sponsorship market trends ${scope} ${year}`,
  ];

  const settled = await Promise.allSettled(queries.map(query => provider.search(query, input.companyName)));
  const unique = new Map<string, MarketLandscapeSourceV1>();
  for (const result of settled) {
    if (result.status === 'rejected') {
      console.warn('[MarketResearch] Market search failed:', result.reason instanceof Error ? result.reason.message : result.reason);
      continue;
    }
    for (const item of result.value) {
      if (!item.url || !/^https?:\/\//i.test(item.url) || !item.snippet?.trim()) continue;
      let parsedUrl: URL;
      try { parsedUrl = new URL(item.url); } catch { continue; }
      if (!['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) continue;
      const normalized = parsedUrl.toString().split('#')[0].replace(/\/$/, '');
      if (unique.has(normalized)) continue;
      unique.set(normalized, {
        url: parsedUrl.toString(),
        title: (item.title || parsedUrl.hostname).slice(0, 180),
        snippet: item.snippet.trim().slice(0, 900),
        publishedAt: item.publishedDate || null,
        verified: false,
      });
    }
  }
  return [...unique.values()].slice(0, 8);
}
