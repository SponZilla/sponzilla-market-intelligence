import type { ProviderHealth, ProviderHealthEntry } from '@sponzilla/shared';

const TWO_PART_SUFFIXES = new Set([
  'co.in',
  'co.uk',
  'com.au',
  'org.in',
  'net.in',
  'ac.in',
  'edu.in',
  'gov.in',
  'co.jp',
  'com.sg',
  'com.br',
  'co.nz',
  'co.za',
]);

/**
 * Normalize a website URL to its root domain (e.g. "https://www.shop.redbull.com/in-en" -> "redbull.com").
 */
export function normalizeRootDomain(urlStr: string): string {
  try {
    const trimmed = urlStr.trim();
    const u = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.').filter(Boolean);
    if (parts.length <= 2) {
      return host;
    }
    const lastTwo = parts.slice(-2).join('.');
    if (TWO_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) {
      return parts.slice(-3).join('.');
    }
    return lastTwo;
  } catch {
    return '';
  }
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'ref',
  'mc_cid',
  'mc_eid',
]);

/**
 * Canonicalize a URL for deduplication: strips fragments, tracking params,
 * normalizes hostname casing, and trims trailing slashes on non-root paths.
 */
export function canonicalizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    let pathname = parsed.pathname.replace(/\/+$/, '');
    if (!pathname) pathname = '/';
    parsed.pathname = pathname;
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Accumulates per-provider attempt/success/failure/latency metrics for a pipeline run.
 */
export class ProviderHealthTracker {
  private readonly entries = new Map<string, {
    attempts: number;
    successes: number;
    failures: number;
    totalLatencyMs: number;
    latencyCount: number;
    lastError: string | null;
    skippedReason: string | null;
  }>();

  private ensure(provider: string) {
    let entry = this.entries.get(provider);
    if (!entry) {
      entry = {
        attempts: 0,
        successes: 0,
        failures: 0,
        totalLatencyMs: 0,
        latencyCount: 0,
        lastError: null,
        skippedReason: null,
      };
      this.entries.set(provider, entry);
    }
    return entry;
  }

  recordSuccess(provider: string, latencyMs?: number): void {
    const entry = this.ensure(provider);
    entry.attempts += 1;
    entry.successes += 1;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      entry.totalLatencyMs += latencyMs;
      entry.latencyCount += 1;
    }
  }

  recordFailure(provider: string, error: unknown, latencyMs?: number): void {
    const entry = this.ensure(provider);
    entry.attempts += 1;
    entry.failures += 1;
    entry.lastError = error instanceof Error ? error.message : String(error || 'Unknown error');
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      entry.totalLatencyMs += latencyMs;
      entry.latencyCount += 1;
    }
  }

  recordSkipped(provider: string, reason: string): void {
    const entry = this.ensure(provider);
    if (entry.attempts === 0 && !entry.skippedReason) {
      entry.skippedReason = reason;
      entry.lastError = reason;
    }
  }

  toJSON(): ProviderHealth {
    const out: ProviderHealth = {};
    for (const [provider, entry] of this.entries.entries()) {
      let status: ProviderHealthEntry['status'] = 'SKIPPED';
      if (entry.attempts === 0) {
        status = 'SKIPPED';
      } else if (entry.failures === 0) {
        status = 'OK';
      } else if (entry.successes > 0) {
        status = 'DEGRADED';
      } else {
        status = 'FAILED';
      }

      out[provider] = {
        status,
        attempts: entry.attempts,
        successes: entry.successes,
        failures: entry.failures,
        latencyMs: entry.latencyCount > 0 ? Math.round(entry.totalLatencyMs / entry.latencyCount) : null,
        lastError: entry.lastError,
      };
    }
    return out;
  }
}
