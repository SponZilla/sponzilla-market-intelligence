import {
  parseOpportunityV1,
  type CompanyInput,
  type DecisionMakerV1,
  type Evidence,
  type MarketLandscapeV1,
  type OpportunityV1,
  type Signal,
} from '@sponzilla/shared';

function companyContractId(name: string, websiteUrl: string): string {
  let host = 'unknown';
  try {
    host = new URL(websiteUrl).hostname.replace(/^www\./, '');
  } catch {
    host = websiteUrl.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
  }
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `company_${slug}_${host}`;
}

export interface BuildOpportunityV1Input {
  id: string;
  companyInput: CompanyInput;
  evidence: Evidence[];
  signals: Signal[];
  audience: string;
  marketingNeed: string;
  aiInference: OpportunityV1['aiInference'];
  confidence: OpportunityV1['confidence'];
  confidenceReason: string | null;
  recommendation: string;
  nextActionHint: string;
  /** AI analyzer legacy status → mapped to qualificationStatus */
  aiStatus: 'NEW' | 'no_verified_opportunity_found';
  decisionMakers?: DecisionMakerV1[];
  marketLandscape?: MarketLandscapeV1 | null;
  fitScore?: number | null;
  fitRationale?: string | null;
  producedAt: string;
}

/**
 * Single producer map: MI pipeline fields → canonical OpportunityV1.
 * No other reshape between MI and GTM.
 */
export function buildOpportunityV1(
  input: BuildOpportunityV1Input,
): OpportunityV1 {
  const {
    companyInput,
    aiStatus,
    nextActionHint,
    producedAt,
    ...rest
  } = input;

  const fitScore =
    typeof rest.fitScore === 'number' && Number.isFinite(rest.fitScore)
      ? Math.max(0, Math.min(100, Math.round(rest.fitScore)))
      : null;
  const fitRationale = rest.fitRationale ?? null;
  const icpAssessment =
    fitScore !== null
      ? {
          fit: (fitScore >= 70
            ? 'STRONG'
            : fitScore >= 40
              ? 'MODERATE'
              : fitScore > 0
                ? 'WEAK'
                : 'UNKNOWN') as 'STRONG' | 'MODERATE' | 'WEAK' | 'UNKNOWN',
          reasons: fitRationale ? [fitRationale] : [],
          score: Number((fitScore / 100).toFixed(2)),
          assessedAt: producedAt,
        }
      : null;

  const raw = {
    contractVersion: 'v1' as const,
    id: rest.id,
    origin: 'MARKET_INTELLIGENCE' as const,
    company: {
      contractId: companyContractId(
        companyInput.companyName,
        companyInput.websiteUrl,
      ),
      name: companyInput.companyName,
      websiteUrl: companyInput.websiteUrl,
      location: companyInput.location ?? null,
      industry: companyInput.category ?? null,
    },
    signals: rest.signals,
    evidence: rest.evidence,
    marketLandscape: rest.marketLandscape ?? null,
    audience: rest.audience,
    marketingNeed: rest.marketingNeed,
    aiInference: rest.aiInference,
    confidence: rest.confidence,
    confidenceReason: rest.confidenceReason,
    recommendation: rest.recommendation,
    nextActionHint,
    qualificationStatus:
      aiStatus === 'no_verified_opportunity_found'
        ? ('NO_VERIFIED_OPPORTUNITY' as const)
        : ('QUALIFIED' as const),
    icpAssessment,
    fitScore,
    fitRationale,
    buyerPersonas: [],
    decisionMakers: rest.decisionMakers ?? [],
    producedAt,
  };

  return parseOpportunityV1(raw);
}
