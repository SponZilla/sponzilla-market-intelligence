import { AIInference, CompanyInput, Evidence, MarketLandscapeSourceV1, MarketLandscapeV1, Signal } from '@sponzilla/shared';
import { z } from 'zod';
import { config } from '../config';
import { canonicalizeUrl, ProviderHealthTracker } from '../lib/url-utils';

export interface AIAnalysisResult {
  audience: string;
  marketingNeed: string;
  aiInference: AIInference;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  confidenceReason: string;
  recommendation: string;
  marketLandscape: MarketLandscapeV1 | null;
  fitScore: number;
  fitRationale: string;
  status: 'NEW' | 'no_verified_opportunity_found';
  nextAction: string;
}

const AIAnalysisResponseSchema = z.object({
  audience: z.string().min(1),
  marketingNeed: z.string().min(1),
  summary: z.string().min(1),
  groundedReasoning: z.string().min(1),
  assumptions: z.array(z.string()),
  unsupportedClaimsWarning: z.string().nullable().optional(),
  confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
  confidenceReason: z.string().min(1),
  recommendation: z.string().min(1),
  nextAction: z.string().min(1),
  fitScore: z.number().min(0).max(100),
  fitRationale: z.string().min(1),
  marketLandscape: z.object({
    category: z.string().min(1),
    overview: z.string().min(1),
    competitors: z.array(z.object({ name: z.string().min(1), positioning: z.string().min(1), sourceUrl: z.string().url() })).default([]),
    trends: z.array(z.object({ claim: z.string().min(1), sourceUrl: z.string().url() })).default([]),
    whitespace: z.string().min(1),
    confidence: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    limitations: z.array(z.string()).default([]),
  }).nullable().optional(),
});

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

export function computeDeterministicFitScore(
  input: CompanyInput,
  evidence: Evidence[],
  signals: Signal[],
): { fitScore: number; fitRationale: string } {
  if (!evidence.length || !signals.length) {
    return {
      fitScore: 0,
      fitRationale: 'No verified commercial signals or evidence found to support campus/community fit.',
    };
  }

  let score = 25;
  const reasons: string[] = [];
  const signalTypes = new Set(signals.map((s) => s.type));

  if (signalTypes.has('youth_campus_campaign') || signalTypes.has('college_event_activity')) {
    score += 30;
    reasons.push('direct youth/campus campaign activity');
  }
  if (signalTypes.has('influencer_campaign')) {
    score += 15;
    reasons.push('creator/influencer marketing activity');
  }
  if (signalTypes.has('event_sponsorship') || signalTypes.has('sponsorship_announcement')) {
    score += 15;
    reasons.push('active event/sponsorship signal');
  }
  if (signalTypes.has('marketing_campaign') || signalTypes.has('product_launch')) {
    score += 10;
    reasons.push('active brand campaign or launch');
  }
  if (signalTypes.has('regional_expansion') || signalTypes.has('local_expansion') || signalTypes.has('store_opening')) {
    score += 10;
    reasons.push('geographic or retail expansion');
  }

  const combinedText = `${input.location || ''} ${evidence.map((e) => e.fact).join(' ')}`.toLowerCase();
  if (combinedText.includes('india')) {
    score += 10;
    reasons.push('verified India presence');
  }

  const uniqueSources = new Set(evidence.map((e) => e.source.url)).size;
  if (uniqueSources >= 3) score += 5;

  const clamped = Math.max(0, Math.min(100, score));
  const rationale = reasons.length
    ? `SponZilla campus/community fit scored ${clamped}/100 based on: ${reasons.join(', ')}.`
    : `SponZilla campus/community fit scored ${clamped}/100 from ${signals.length} verified signal(s) across ${uniqueSources} source(s).`;

  return { fitScore: clamped, fitRationale: rationale };
}

function unverifiedMarketBaseline(input: CompanyInput, sources: MarketLandscapeSourceV1[]): MarketLandscapeV1 | null {
  if (!sources.length) return null;
  return {
    category: input.category || 'Category needs confirmation',
    overview: 'Public search returned market and competitor discovery leads. These have not been independently verified.',
    competitors: [],
    trends: [],
    whitespace: 'No market whitespace conclusion is available until the search leads are checked and supported.',
    confidence: 'LOW',
    sources,
    limitations: ['Search result snippets are unverified discovery leads.', 'Competitors and market size have not been confirmed.'],
  };
}

function validatedMarketMap(
  input: CompanyInput,
  sources: MarketLandscapeSourceV1[],
  draft: z.infer<typeof AIAnalysisResponseSchema>['marketLandscape'],
  evidence: Evidence[] = [],
): MarketLandscapeV1 | null {
  const baseline = unverifiedMarketBaseline(input, sources);
  if (!baseline || !draft) return baseline;
  const allowedUrls = new Set([
    ...sources.map((source) => source.url),
    ...sources.map((source) => canonicalizeUrl(source.url)),
    ...evidence.map((ev) => ev.source.url),
    ...evidence.map((ev) => canonicalizeUrl(ev.source.url)),
  ]);
  const isAllowed = (url: string) => allowedUrls.has(url) || allowedUrls.has(canonicalizeUrl(url));
  const competitors = draft.competitors.filter((item) => isAllowed(item.sourceUrl)).slice(0, 8);
  const trends = draft.trends.filter((item) => isAllowed(item.sourceUrl)).slice(0, 8);
  return {
    ...draft,
    competitors,
    trends,
    sources,
    limitations: [...new Set([
      ...draft.limitations,
      'Market sources are search results and have not been independently verified.',
      ...((draft.competitors.length !== competitors.length || draft.trends.length !== trends.length)
        ? ['Unsupported market claims were removed because their citations did not match retrieved sources.']
        : []),
    ])],
  };
}

export interface AIAnalyzerOptions {
  sarvamApiKey?: string;
  sarvamModel?: string;
  sarvamApiUrl?: string;
  fetchFn?: typeof fetch;
}

export class AIAnalyzer {
  private readonly sarvamApiKey: string;
  private readonly sarvamModel: string;
  private readonly sarvamApiUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: AIAnalyzerOptions = {}) {
    this.sarvamApiKey = options.sarvamApiKey ?? (process.env.SARVAM_API_KEY || config.sarvamApiKey);
    this.sarvamModel = options.sarvamModel ?? (process.env.SARVAM_MODEL || config.sarvamModel || 'sarvam-105b');
    this.sarvamApiUrl = options.sarvamApiUrl ?? (process.env.SARVAM_API_URL || config.sarvamApiUrl || 'https://api.sarvam.ai/v2/chat/completions');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async analyze(
    input: CompanyInput,
    evidence: Evidence[],
    signals: Signal[],
    marketSources: MarketLandscapeSourceV1[] = [],
    health: ProviderHealthTracker = new ProviderHealthTracker(),
  ): Promise<AIAnalysisResult> {
    // Market mapping is useful even when no company-specific buying signal
    // qualifies. Keep that synthesis separate from the qualification decision.
    let earlyMarketLandscape = unverifiedMarketBaseline(input, marketSources);
    if ((!evidence?.length || !signals?.length) && marketSources.length) {
      if (this.sarvamApiKey) {
        try {
          earlyMarketLandscape = (await this.callSarvam(input, evidence || [], signals || [], marketSources, health))?.marketLandscape ?? earlyMarketLandscape;
        } catch (err) {
          console.warn('[AIAnalyzer] Market-only Sarvam synthesis failed; showing source leads without an AI conclusion:', err instanceof Error ? err.message : err);
        }
      } else if (process.env.GEMINI_API_KEY) {
        try {
          earlyMarketLandscape = (await this.callGemini(input, evidence || [], signals || [], marketSources))?.marketLandscape ?? earlyMarketLandscape;
        } catch (err) {
          console.warn('[AIAnalyzer] Market-only Gemini synthesis failed; showing source leads without an AI conclusion:', err instanceof Error ? err.message : err);
        }
      }
    }

    // CRITICAL HONESTY RULE (Requirement 22): If no verified evidence was found, return no_verified_opportunity_found
    if (!evidence || evidence.length === 0) {
      return {
        audience: 'Unknown / Insufficient Data',
        marketingNeed: 'No verified marketing need could be determined from reliable public sources.',
        aiInference: {
          summary: 'No verified GTM opportunity found due to lack of reachable evidence sources.',
          groundedReasoning:
            'No factual claims could be verified from public web research. SponZilla strictly refrains from inventing opportunities or fabricating sources.',
          assumptions: ['No assumptions made because zero factual evidence was verified.'],
          unsupportedClaimsWarning: 'No sufficiently reliable and verifiable source was found.'
        },
        confidence: 'LOW',
        confidenceReason: 'No sufficiently reliable and verifiable public sources reachable.',
        recommendation: 'Do not pursue GTM outreach until verified company signals are published.',
        marketLandscape: earlyMarketLandscape,
        fitScore: 0,
        fitRationale: 'No verified evidence sources were reachable; campus/community fit cannot be scored.',
        status: 'no_verified_opportunity_found',
        nextAction: 'Re-run intelligence pipeline when new press releases or public signals are available.'
      };
    }

    // Verified company facts without a concrete commercial signal are not a GTM opportunity.
    if (!signals || signals.length === 0) {
      return {
        audience: 'Unknown / Insufficient Data',
        marketingNeed: 'No specific, verified commercial signal was found to support a GTM opportunity.',
        aiInference: {
          summary: 'Verified company information was found, but it does not establish a current GTM opportunity.',
          groundedReasoning: 'No concrete product, expansion, hiring, campaign, or partnership signal was supported by the verified evidence.',
          assumptions: [],
          unsupportedClaimsWarning: 'Company presence alone is not evidence of an active opportunity.'
        },
        confidence: 'LOW',
        confidenceReason: 'No concrete commercial signal was detected in verified evidence.',
        recommendation: 'Do not create an outreach opportunity until a specific commercial signal is verified.',
        marketLandscape: earlyMarketLandscape,
        fitScore: 0,
        fitRationale: 'Verified company content lacked a concrete commercial signal for campus/community activation.',
        status: 'no_verified_opportunity_found',
        nextAction: 'Research again when a product, hiring, expansion, campaign, or partnership signal is published.'
      };
    }

    let modelFallbackReason = 'No Sarvam, Gemini, or OpenAI API key is configured; using the deterministic grounded baseline.';

    if (this.sarvamApiKey) {
      try {
        const llmResult = await this.callSarvam(input, evidence, signals, marketSources, health);
        if (llmResult) return llmResult;
        modelFallbackReason = 'Sarvam-105B did not return a usable JSON response; using the deterministic grounded baseline.';
      } catch (err) {
        modelFallbackReason = 'Sarvam-105B analysis failed or timed out; using the deterministic grounded baseline.';
        console.warn('[AIAnalyzer] Sarvam-105B analysis failed or timed out. Falling back to grounded inference engine:', err instanceof Error ? err.message : err);
      }
    } else {
      health.recordSkipped('sarvam', 'SARVAM_API_KEY not configured');
      if (process.env.GEMINI_API_KEY) {
        try {
          const llmResult = await this.callGemini(input, evidence, signals, marketSources);
          if (llmResult) return llmResult;
          modelFallbackReason = 'The configured Gemini model did not return a usable response; using the deterministic grounded baseline.';
        } catch (err) {
          modelFallbackReason = 'Gemini analysis failed or timed out; using the deterministic grounded baseline.';
          console.warn('Gemini analysis failed or timed out. Falling back to grounded inference engine:', err instanceof Error ? err.message : err);
        }
      } else if (process.env.OPENAI_API_KEY) {
        try {
          const llmResult = await this.callOpenAi(input, evidence, signals, marketSources);
          if (llmResult) return llmResult;
          modelFallbackReason = 'The configured OpenAI model did not return a usable response; using the deterministic grounded baseline.';
        } catch (err) {
          modelFallbackReason = 'OpenAI analysis failed or timed out; using the deterministic grounded baseline.';
          console.warn('OpenAI analysis failed or timed out. Falling back to grounded inference engine:', err instanceof Error ? err.message : err);
        }
      }
    }

    // Grounded Deterministic Inference Engine
    const signalTypes = signals.map(s => s.type);
    const hasCampus =
      signalTypes.includes('youth_campus_campaign') ||
      signalTypes.includes('college_event_activity') ||
      signalTypes.includes('sponsorship_announcement') ||
      signalTypes.includes('event_sponsorship');
    const hasHiring = signalTypes.includes('marketing_hiring');
    const hasStore = signalTypes.includes('store_opening') || signalTypes.includes('new_location');

    const uniqueSources = new Set(evidence.map(item => item.source.url)).size;
    const confidence: 'HIGH' | 'MEDIUM' | 'LOW' =
      evidence.length >= 4 && uniqueSources >= 3 && signals.length >= 2
        ? 'HIGH'
        : evidence.length >= 2 && uniqueSources >= 2 && signals.length >= 1
          ? 'MEDIUM'
          : 'LOW';

    const confidenceReason = `${modelFallbackReason} Grounded in ${evidence.length} evidence item(s) from ${uniqueSources} unique source(s), with ${signals.length} detected signal(s).`;

    const targetAudience = input.category
      ? `Audience fit should be validated for the ${input.category} category.`
      : 'The target audience was not established by the verified sources.';

    const signalDescriptions = signals.map(signal => signal.title.replace(new RegExp(`\\s+for ${input.companyName.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}$`, 'i'), '')).join('; ');
    const marketingNeed = `Potential SponZilla relevance to assess: ${signalDescriptions}. The sources do not establish the company's budget, target audience, or interest in sponsorship.`;

    const groundedReasoning = `Potential fit is inferred from these detected signals: ${signalDescriptions}. Source URLs: ${[...new Set(evidence.map(item => item.source.url))].join(', ')}. Validate audience, budget, timing, and buyer interest before outreach.`;
    const assumptions: string[] = [];

    const recommendation = hasCampus
      ? `Test whether a small campus or student-community pilot could support ${input.companyName}'s verified activity; confirm audience fit and timing first.`
      : hasHiring
        ? `Validate the marketing or partnership role and ask whether external activation support is in scope before proposing a pilot.`
        : hasStore
          ? `Assess whether local student-community activation could support the verified location activity; confirm geography and audience fit first.`
          : `Review the verified signal with a relevant buyer and qualify the audience, timing, and budget before proposing a SponZilla pilot.`;

    const nextAction = `Find a relevant buyer, confirm audience and timing, and validate interest before preparing a tailored proposal.`;
    const { fitScore, fitRationale } = computeDeterministicFitScore(input, evidence, signals);

    return {
      audience: targetAudience,
      marketingNeed,
      aiInference: {
        summary: `A possible SponZilla opening to validate, based on ${signalTypes.join(', ')}. This is not confirmation of buyer intent.`,
        groundedReasoning,
        assumptions,
        unsupportedClaimsWarning: null
      },
      confidence,
      confidenceReason,
      recommendation,
      marketLandscape: unverifiedMarketBaseline(input, marketSources),
      fitScore,
      fitRationale,
      status: 'NEW',
      nextAction
    };
  }

  private buildSynthesisPrompt(
    input: CompanyInput,
    evidence: Evidence[],
    signals: Signal[],
    marketSources: MarketLandscapeSourceV1[],
  ): string {
    return `
You are SponZilla's evidence-grounded GTM Architect. Analyze ${input.companyName} (${input.websiteUrl}, category: ${input.category || 'unknown'}, location: ${input.location || 'unknown'}).

VERIFIED EVIDENCE:
${evidence.map((e, i) => `${i + 1}. Fact: "${e.fact}" | Source: ${e.source.title} (${e.source.url}) | Published: ${e.source.publishedAt || 'unknown'} | Excerpt: "${e.sourceExcerpt || e.fact}"`).join('\n') || '(none)'}

DETECTED SIGNALS:
${signals.map(s => `- ${s.type}: ${s.title} — ${s.summary}`).join('\n') || '(none)'}

MARKET DISCOVERY SOURCES (unverified leads; cite exact URLs only):
${marketSources.map((source, i) => `${i + 1}. ${source.title} | ${source.url} | ${source.snippet}`).join('\n') || '(none)'}

RULES (STRICT HONESTY GATES & CONCISE OUTPUT):
- Ground every claim ONLY in the verified evidence and market discovery sources above.
- Never invent contacts, decision makers, budgets, dates, buyer intent, competitor names, or trends.
- Every competitor and trend in marketLandscape MUST cite an exact URL from MARKET DISCOVERY SOURCES or VERIFIED EVIDENCE above.
- Compute a SponZilla Campus/Community fitScore (integer 0-100) and concise fitRationale evaluating youth/campus/creator/event/India sponsorship fit.
- KEEP EVERY TEXT FIELD CRISP AND SCANNABLE FOR AN OPERATOR:
  - audience: 1 short phrase (<= 18 words)
  - marketingNeed: 1 crisp sentence (<= 28 words)
  - summary: max 2 short sentences (<= 45 words)
  - groundedReasoning: max 2-3 concise sentences citing key facts/sources (<= 60 words)
  - fitRationale: max 2 punchy sentences (<= 40 words)
  - recommendation: 1-2 crisp sentences on what SponZilla should pitch (<= 40 words)
  - nextAction: 1 short actionable step (<= 20 words)
  - marketLandscape.overview: max 2 sentences (<= 45 words)
  - marketLandscape.whitespace: 1-2 sentences (<= 35 words)
- Return ONLY valid JSON (no markdown fences, no prose) matching:
{
  "audience": "string",
  "marketingNeed": "string",
  "summary": "string",
  "groundedReasoning": "string",
  "assumptions": ["string"],
  "unsupportedClaimsWarning": "string | null",
  "confidence": "HIGH" | "MEDIUM" | "LOW",
  "confidenceReason": "string",
  "recommendation": "string",
  "nextAction": "string",
  "fitScore": 0-100,
  "fitRationale": "string",
  "marketLandscape": {
    "category": "string",
    "overview": "string",
    "competitors": [{"name": "string", "positioning": "string", "sourceUrl": "https://..."}],
    "trends": [{"claim": "string", "sourceUrl": "https://..."}],
    "whitespace": "string",
    "confidence": "HIGH" | "MEDIUM" | "LOW",
    "limitations": ["string"]
  } | null
}
`;
  }

  private async callSarvam(
    input: CompanyInput,
    evidence: Evidence[],
    signals: Signal[],
    marketSources: MarketLandscapeSourceV1[],
    health: ProviderHealthTracker,
  ): Promise<AIAnalysisResult | null> {
    const prompt = this.buildSynthesisPrompt(input, evidence, signals, marketSources);
    const start = Date.now();

    const invokeSarvam = async (messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>): Promise<string> => {
      const res = await this.fetchFn(this.sarvamApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.sarvamApiKey}`,
        },
        body: JSON.stringify({
          model: this.sarvamModel,
          messages,
          response_format: { type: 'json_object' },
          temperature: 0.1,
        }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        throw new Error(`Sarvam HTTP ${res.status}: ${errorText.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = json.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string' || !rawContent.trim()) {
        throw new Error('Sarvam response did not contain message content.');
      }
      return rawContent;
    };

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      {
        role: 'system',
        content: 'You are SponZilla’s pragmatic B2B GTM analyst. Output strict JSON only and never fabricate facts or source URLs.',
      },
      { role: 'user', content: prompt },
    ];

    try {
      const firstRaw = await invokeSarvam(messages);
      let parsed: z.infer<typeof AIAnalysisResponseSchema>;

      try {
        parsed = AIAnalysisResponseSchema.parse(JSON.parse(stripJsonCodeFences(firstRaw)));
      } catch (parseErr: any) {
        // 1 automatic JSON-repair retry
        console.warn('[AIAnalyzer] Sarvam-105B returned invalid JSON; attempting 1 automatic JSON-repair retry:', parseErr?.message || parseErr);
        const repairRaw = await invokeSarvam([
          ...messages,
          { role: 'assistant', content: firstRaw },
          {
            role: 'user',
            content: `Your previous response failed JSON/schema validation with error: ${parseErr?.message || String(parseErr)}. Return ONLY valid JSON matching the exact schema with no markdown or extra text.`,
          },
        ]);
        parsed = AIAnalysisResponseSchema.parse(JSON.parse(stripJsonCodeFences(repairRaw)));
      }

      health.recordSuccess('sarvam', Date.now() - start);
      return {
        audience: parsed.audience,
        marketingNeed: parsed.marketingNeed,
        aiInference: {
          summary: parsed.summary,
          groundedReasoning: parsed.groundedReasoning,
          assumptions: parsed.assumptions,
          unsupportedClaimsWarning: parsed.unsupportedClaimsWarning ?? null,
        },
        confidence: parsed.confidence,
        confidenceReason: `${parsed.confidenceReason} AI model: Sarvam ${this.sarvamModel}.`,
        recommendation: parsed.recommendation,
        marketLandscape: validatedMarketMap(input, marketSources, parsed.marketLandscape, evidence),
        fitScore: Math.round(parsed.fitScore),
        fitRationale: parsed.fitRationale,
        status: 'NEW',
        nextAction: parsed.nextAction,
      };
    } catch (err) {
      health.recordFailure('sarvam', err, Date.now() - start);
      throw err;
    }
  }

  private async callOpenAi(
    input: CompanyInput,
    evidence: Evidence[],
    signals: Signal[],
    marketSources: MarketLandscapeSourceV1[],
  ): Promise<AIAnalysisResult | null> {
    const prompt = `
You are SponZilla's GTM Architect. Analyze these VERIFIED FACTS for ${input.companyName}:

VERIFIED EVIDENCE:
${evidence.map((e, i) => `${i + 1}. Fact: "${e.fact}" | Source: ${e.source.title} (${e.source.url}) | Published: ${e.source.publishedAt || 'unknown'} | Excerpt: "${e.sourceExcerpt || e.fact}"`).join('\n')}

DETECTED SIGNALS:
${signals.map(s => `- ${s.type}: ${s.title}`).join('\n')}

MARKET DISCOVERY SOURCES (unverified leads; cite exact URLs only):
${marketSources.map((source, i) => `${i + 1}. ${source.title} | ${source.url} | ${source.snippet}`).join('\n') || '(none)'}

INSTRUCTIONS:
- Derive a cautious GTM recommendation grounded ONLY in the evidence provided.
- Do NOT invent facts, contacts, decision makers, or budgets.
- Do NOT claim buyer intent, target audience, marketing need, timing, or sponsorship interest unless the evidence directly supports it.
- State uncertainty and list missing information that a human must validate.
- A recommendation is a proposed experiment, not a fact or an approved action.
- Only use market discovery sources for market claims. Do not invent competitor names, market sizes or trends. Every competitor/trend must cite an exact URL listed above.
- Return valid JSON matching:
{
  "audience": "string",
  "marketingNeed": "string",
  "summary": "string",
  "groundedReasoning": "string",
  "assumptions": ["string"],
  "confidence": "HIGH" | "MEDIUM" | "LOW",
  "confidenceReason": "string",
  "recommendation": "string",
  "nextAction": "string",
  "marketLandscape": {"category":"string","overview":"string","competitors":[{"name":"string","positioning":"string","sourceUrl":"string"}],"trends":[{"claim":"string","sourceUrl":"string"}],"whitespace":"string","confidence":"HIGH|MEDIUM|LOW","limitations":["string"]} | null
}
`;

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You are a pragmatic B2B GTM analyst. Never invent unverified facts.' },
          { role: 'user', content: prompt }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.1
      }),
      signal: AbortSignal.timeout(20_000)
    });

    if (!res.ok) {
      console.warn(`[AIAnalyzer] OpenAI returned HTTP ${res.status}; using deterministic grounded analysis.`);
      return null;
    }
    const json = await res.json();
    const rawContent = json.choices?.[0]?.message?.content;
    if (typeof rawContent !== 'string') {
      throw new Error('OpenAI response did not contain a JSON message.');
    }

    const parsed = AIAnalysisResponseSchema.partial({ fitScore: true, fitRationale: true }).parse(JSON.parse(rawContent));
    const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
    const fallbackFit = computeDeterministicFitScore(input, evidence, signals);

    return {
      audience: parsed.audience,
      marketingNeed: parsed.marketingNeed,
      aiInference: {
        summary: parsed.summary,
        groundedReasoning: parsed.groundedReasoning,
        assumptions: parsed.assumptions,
        unsupportedClaimsWarning: parsed.unsupportedClaimsWarning ?? null,
      },
      confidence: parsed.confidence,
      confidenceReason: `${parsed.confidenceReason} AI model: OpenAI ${model}.`,
      recommendation: parsed.recommendation,
      marketLandscape: validatedMarketMap(input, marketSources, parsed.marketLandscape, evidence),
      fitScore: parsed.fitScore ?? fallbackFit.fitScore,
      fitRationale: parsed.fitRationale ?? fallbackFit.fitRationale,
      status: 'NEW',
      nextAction: parsed.nextAction,
    };
  }

  private async callGemini(
    input: CompanyInput,
    evidence: Evidence[],
    signals: Signal[],
    marketSources: MarketLandscapeSourceV1[],
  ): Promise<AIAnalysisResult | null> {
    const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const prompt = `
You are SponZilla's evidence-grounded GTM analyst. Analyze company ${input.companyName}.

VERIFIED EVIDENCE:
${evidence.map((item, index) => `${index + 1}. Fact: "${item.fact}" | Source: ${item.source.title} (${item.source.url}) | Published: ${item.source.publishedAt || 'unknown'} | Excerpt: "${item.sourceExcerpt || item.fact}"`).join('\n')}

DETECTED SIGNALS:
${signals.map(signal => `- ${signal.type}: ${signal.title} — ${signal.summary}`).join('\n')}

MARKET DISCOVERY SOURCES (unverified leads; cite exact URLs only):
${marketSources.map((source, index) => `${index + 1}. ${source.title} | ${source.url} | ${source.snippet}`).join('\n') || '(none)'}

RULES:
- Use only the facts above. Never invent contacts, budgets, dates, buyer intent, target audiences or company needs.
- Make uncertainty explicit and list what a human should verify.
- Recommendations are proposed experiments, not facts, approved decisions or completed actions.
- Do not claim that a generic product or homepage description proves an active opportunity.
- Only use market discovery sources for market claims. Do not invent competitor names, market sizes or trends. Every competitor/trend must cite an exact URL listed above.
- Return JSON matching exactly: {"audience":"string","marketingNeed":"string","summary":"string","groundedReasoning":"string","assumptions":["string"],"unsupportedClaimsWarning":"string|null","confidence":"HIGH|MEDIUM|LOW","confidenceReason":"string","recommendation":"string","nextAction":"string","marketLandscape":{"category":"string","overview":"string","competitors":[{"name":"string","positioning":"string","sourceUrl":"string"}],"trends":[{"claim":"string","sourceUrl":"string"}],"whitespace":"string","confidence":"HIGH|MEDIUM|LOW","limitations":["string"]}|null}
`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY || '' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      console.warn(`[AIAnalyzer] Gemini returned HTTP ${response.status}; using deterministic grounded analysis.`);
      return null;
    }
    const envelope = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const raw = envelope.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('') || '';
    if (!raw) throw new Error('Gemini response did not contain generated content.');
    const parsed = AIAnalysisResponseSchema.partial({ fitScore: true, fitRationale: true }).parse(JSON.parse(raw));
    const fallbackFit = computeDeterministicFitScore(input, evidence, signals);
    return {
      audience: parsed.audience,
      marketingNeed: parsed.marketingNeed,
      aiInference: {
        summary: parsed.summary,
        groundedReasoning: parsed.groundedReasoning,
        assumptions: parsed.assumptions,
        unsupportedClaimsWarning: parsed.unsupportedClaimsWarning ?? null,
      },
      confidence: parsed.confidence,
      confidenceReason: `${parsed.confidenceReason} AI model: Gemini ${model}.`,
      recommendation: parsed.recommendation,
      marketLandscape: validatedMarketMap(input, marketSources, parsed.marketLandscape, evidence),
      fitScore: parsed.fitScore ?? fallbackFit.fitScore,
      fitRationale: parsed.fitRationale ?? fallbackFit.fitRationale,
      status: 'NEW',
      nextAction: parsed.nextAction,
    };
  }
}
