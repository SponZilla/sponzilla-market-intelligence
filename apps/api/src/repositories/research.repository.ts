import type { ResearchRun } from '@sponzilla/shared';
import { ensurePersistenceSchema, getPool } from '../db/pool';
import { normalizeRootDomain } from '../lib/url-utils';

export const RESEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface ResearchRepository {
  save(run: ResearchRun): Promise<ResearchRun>;
  findById(id: string): Promise<ResearchRun | undefined>;
  findRecentCompletedByDomain(domain: string, maxAgeMs?: number): Promise<ResearchRun | undefined>;
}

export const researchRepository: ResearchRepository = {
  async save(run: ResearchRun): Promise<ResearchRun> {
    await ensurePersistenceSchema();
    const domain = normalizeRootDomain(run.companyInput.websiteUrl);

    await getPool().query(
      `
        INSERT INTO research_runs (id, domain, payload, created_at, updated_at)
        VALUES ($1, $2, $3::jsonb, $4, NOW())
        ON CONFLICT (id) DO UPDATE
        SET domain = EXCLUDED.domain,
            payload = EXCLUDED.payload,
            updated_at = NOW()
      `,
      [run.id, domain || null, JSON.stringify(run), run.createdAt],
    );

    return run;
  },

  async findById(id: string): Promise<ResearchRun | undefined> {
    await ensurePersistenceSchema();

    const result = await getPool().query<{ payload: ResearchRun }>(
      'SELECT payload FROM research_runs WHERE id = $1',
      [id],
    );

    return result.rows[0]?.payload;
  },

  async findRecentCompletedByDomain(
    domain: string,
    maxAgeMs: number = RESEARCH_CACHE_TTL_MS,
  ): Promise<ResearchRun | undefined> {
    if (!domain) return undefined;
    await ensurePersistenceSchema();

    const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
    const result = await getPool().query<{ payload: ResearchRun }>(
      `
        SELECT payload FROM research_runs
        WHERE domain = $1
          AND payload->>'status' = 'COMPLETED'
          AND COALESCE(payload->>'completedAt', payload->>'createdAt')::timestamptz >= $2::timestamptz
        ORDER BY COALESCE(payload->>'completedAt', payload->>'createdAt')::timestamptz DESC
        LIMIT 1
      `,
      [domain, cutoffIso],
    );

    return result.rows[0]?.payload;
  },
};

export function createInMemoryResearchRepository(): ResearchRepository {
  const runs = new Map<string, ResearchRun>();

  return {
    async save(run) {
      runs.set(run.id, run);
      return run;
    },
    async findById(id) {
      return runs.get(id);
    },
    async findRecentCompletedByDomain(domain, maxAgeMs = RESEARCH_CACHE_TTL_MS) {
      if (!domain) return undefined;
      const cutoffMs = Date.now() - maxAgeMs;
      let latest: ResearchRun | undefined;
      let latestTime = -1;

      for (const run of runs.values()) {
        if (run.status !== 'COMPLETED') continue;
        if (normalizeRootDomain(run.companyInput.websiteUrl) !== domain) continue;
        const ts = Date.parse(run.completedAt || run.createdAt);
        if (!Number.isFinite(ts) || ts < cutoffMs) continue;
        if (ts > latestTime) {
          latest = run;
          latestTime = ts;
        }
      }

      return latest;
    },
  };
}
