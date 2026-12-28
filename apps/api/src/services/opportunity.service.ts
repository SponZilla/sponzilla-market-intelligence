import { AIAnalysisResult, AIAnalyzer } from './ai.service';
import { EvidenceExtractor } from './evidence.service';
import { CompanyInput, CompanyInputSchema, Opportunity, ResearchRun, Source } from '@sponzilla/shared';
import { SignalDetector } from './signal.service';
import { isCareerOrIrrelevantUrl } from './source.provider';
import { SourceVerifier } from './source.verifier';
import { SiteReaderService } from './research/site-reader.service';
import { ParallelMarketSearchService } from './research/parallel-search.service';
import { buildOpportunityV1 } from './opportunity.mapper';
import {
  DecisionMakerFinder,
  IDecisionMakerFinder,
} from './research/decision-maker.finder';
import {
  GTMHandoffService,
  gtmHandoffService,
} from './gtm/gtm-handoff.service';
import { config } from '../config';
import {
  opportunityRepository,
  type OpportunityRepository,
} from '../repositories/opportunity.repository';
import {
  RESEARCH_CACHE_TTL_MS,
  researchRepository,
  type ResearchRepository,
} from '../repositories/research.repository';
import {
  canonicalizeUrl,
  normalizeRootDomain,
  ProviderHealthTracker,
} from '../lib/url-utils';
import crypto from 'crypto';

export interface OpportunityServiceDependencies {
  siteReader?: SiteReaderService;
  parallelSearch?: ParallelMarketSearchService;
  sourceVerifier?: SourceVerifier;
  aiAnalyzer?: AIAnalyzer;
}

export class OpportunityService {
  private readonly siteReader: SiteReaderService;
  private readonly parallelSearch: ParallelMarketSearchService;
  private readonly sourceVerifier: SourceVerifier;
  private readonly evidenceExtractor = new EvidenceExtractor();
  private readonly signalDetector = new SignalDetector();
  private readonly aiAnalyzer: AIAnalyzer;
  private readonly decisionMakerFinder: IDecisionMakerFinder;

  constructor(
    private readonly researchStore: ResearchRepository = researchRepository,
    private readonly opportunityStore: OpportunityRepository = opportunityRepository,
    private readonly gtmHandoff: GTMHandoffService = gtmHandoffService,
    decisionMakerFinder?: IDecisionMakerFinder,
    deps: OpportunityServiceDependencies = {},
  ) {
    this.decisionMakerFinder = decisionMakerFinder || new DecisionMakerFinder();
    this.siteReader = deps.siteReader ?? new SiteReaderService();
    this.parallelSearch = deps.parallelSearch ?? new ParallelMarketSearchService();
    this.sourceVerifier = deps.sourceVerifier ?? new SourceVerifier();
    this.aiAnalyzer = deps.aiAnalyzer ?? new AIAnalyzer();
  }

  async executeResearchPipeline(rawInput: CompanyInput, operatorId?: string): Promise<ResearchRun> {
    // 1. Validate Input against canonical schema
    const input = CompanyInputSchema.parse(rawInput);
    const rootDomain = normalizeRootDomain(input.websiteUrl);

    // 2. 24h Domain Cache Check (skip only when forceRefresh: true)
    if (!input.forceRefresh && rootDomain) {
      const cachedRun = await this.researchStore.findRecentCompletedByDomain(
        rootDomain,
        RESEARCH_CACHE_TTL_MS,
      );
      if (cachedRun) {
        console.log(
          `[OpportunityService] Cache hit (24h) for domain "${rootDomain}" (Run ID: ${cachedRun.id})`,
        );
        return {
          ...cachedRun,
          cached: true,
        };
      }
    }

    const runId = `run_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const health = new ProviderHealthTracker();

    console.log(`\n[OpportunityService] Starting research pipeline (Run ID: ${runId}) for company: "${input.companyName}" (${input.websiteUrl})`);

    const initialRun: ResearchRun = {
      id: runId,
      companyInput: input,
      status: 'IN_PROGRESS',
      sources: [],
      evidence: [],
      signals: [],
      opportunity: null,
      gtmHandoff: null,
      providerHealth: {},
      cached: false,
      error: null,
      createdAt: now,
      completedAt: null,
    };

    await this.researchStore.save(initialRun);

    try {
      // 3. Site Reader Fallback Chain + Parallel Market & Signal Search
      console.log(`[OpportunityService] [Step 1/5] Reading company site & running parallel market/signal search...`);
      const [siteSources, searchOutput] = await Promise.all([
        this.siteReader.readCompanySite(input.websiteUrl, input.companyName, health),
        this.parallelSearch.searchAll(input, health),
      ]);

      const seenUrls = new Set(siteSources.map((s) => canonicalizeUrl(s.url)));
      const candidateUrls = searchOutput.signalCandidateUrls.filter((url) => {
        const canonical = canonicalizeUrl(url);
        if (seenUrls.has(canonical)) return false;
        if (isCareerOrIrrelevantUrl(url, input.companyName, input.websiteUrl)) return false;
        seenUrls.add(canonical);
        return true;
      });

      const verifiedSearchSources: Source[] = [];
      const companyKeywords = input.companyName
        .toLowerCase()
        .split(/\s+/)
        .filter((k) => k.length > 2);

      const verificationResults = await Promise.all(
        candidateUrls.map(async (url) => {
          const direct = await this.sourceVerifier.verifyUrl(
            url,
            input.companyName,
            input.websiteUrl,
          );
          if (direct.isVerified && direct.snippet.length > 20) {
            return direct;
          }

          // Fallback to Firecrawl/Jina reader when direct fetch is blocked (e.g. 403/Cloudflare)
          const fallback = await this.siteReader.readUrlWithFallback(
            url,
            input.companyName,
            health,
          );
          if (!fallback) return direct;

          const hay = `${fallback.title} ${fallback.content} ${fallback.url}`.toLowerCase();
          const isRelevant =
            companyKeywords.length === 0 ||
            companyKeywords.some((kw) => hay.includes(kw));
          if (!isRelevant) return direct;

          return {
            isVerified: true,
            url: fallback.url,
            title: fallback.title,
            snippet: fallback.snippet,
            publishedDate: fallback.publishedDate,
            priorityScore: 75,
            content: fallback.content,
            contentHash: fallback.contentHash,
            retrievedAt: fallback.retrievedAt,
          };
        }),
      );
      for (const verification of verificationResults) {
        if (verification.isVerified && verification.snippet.length > 20) {
          verifiedSearchSources.push({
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
          });
        }
      }

      const sources = [...siteSources, ...verifiedSearchSources]
        .sort((a, b) => (b.priorityScore ?? 0) - (a.priorityScore ?? 0))
        .slice(0, 10);

      console.log(`[OpportunityService] Discovered & verified ${sources.length} live sources (${siteSources.length} site, ${verifiedSearchSources.length} search).`);

      // 4. Evidence Extraction (Real facts bound to verified source URLs)
      console.log(`[OpportunityService] [Step 2/5] Extracting verified evidence items...`);
      const evidence = this.evidenceExtractor.extractEvidence(sources, input.companyName);
      console.log(`[OpportunityService] Extracted ${evidence.length} evidence facts.`);

      // 5. Signal Detection
      console.log(`[OpportunityService] [Step 3/5] Detecting signals...`);
      const signals = this.signalDetector.detectSignals(input.companyName, evidence);
      console.log(`[OpportunityService] Detected ${signals.length} signals: ${signals.map(s => s.type).join(', ')}`);

      const marketSources = searchOutput.marketSources;
      console.log(`[OpportunityService] Collected ${marketSources.length} deduplicated market discovery source(s).`);

      // 6. Grounded AI Analysis (Sarvam-105B with JSON-repair retry & honesty gates)
      console.log(`[OpportunityService] [Step 4/5] Executing AI analysis...`);
      const aiAnalysis: AIAnalysisResult = await this.aiAnalyzer.analyze(
        input,
        evidence,
        signals,
        marketSources,
        health,
      );

      // 6b. Grounded LinkedIn Decision-Maker Discovery
      console.log(`[OpportunityService] [Step 4b/5] Discovering real LinkedIn decision-makers...`);
      let decisionMakers: Opportunity['decisionMakers'] = [];
      if (aiAnalysis.status === 'NEW') {
        decisionMakers = await this.decisionMakerFinder.findDecisionMakers(input.companyName).catch((err) => {
          console.warn(`[OpportunityService] Decision-maker discovery warning:`, err?.message || err);
          return [];
        });
      } else {
        console.log('[OpportunityService] Skipping decision-maker discovery because no qualified opportunity was found.');
      }
      console.log(`[OpportunityService] Discovered ${decisionMakers.length} verified LinkedIn decision-maker profiles.`);

      // 7. Build & Validate Opportunity Object via canonical mapper
      const oppId = `opp_${crypto.randomBytes(8).toString('hex')}`;
      console.log(`[OpportunityService] [Step 5/5] Building & validating OpportunityV1 contract schema...`);
      const opportunity: Opportunity = buildOpportunityV1({
        id: oppId,
        companyInput: input,
        evidence,
        signals,
        audience: aiAnalysis.audience,
        marketingNeed: aiAnalysis.marketingNeed,
        aiInference: aiAnalysis.aiInference,
        confidence: aiAnalysis.confidence,
        confidenceReason: aiAnalysis.confidenceReason,
        recommendation: aiAnalysis.recommendation,
        nextActionHint: aiAnalysis.nextAction,
        aiStatus: aiAnalysis.status,
        decisionMakers,
        marketLandscape: aiAnalysis.marketLandscape,
        fitScore: aiAnalysis.fitScore,
        fitRationale: aiAnalysis.fitRationale,
        producedAt: now,
      });
      console.log(`[OpportunityService] OpportunityV1 successfully validated! (Status: ${opportunity.qualificationStatus}, Confidence: ${opportunity.confidence}, FitScore: ${opportunity.fitScore})`);

      // 8. Auto-POST qualified OpportunityV1 to GTM ingest (Handoff)
      let gtmHandoffResult = null;
      if (config.enableGtmAutoHandoff) {
        console.log(`[OpportunityService] [Handoff] Initiating automatic GTM ingest handoff...`);
        gtmHandoffResult = await this.gtmHandoff.postOpportunityToGTM(opportunity, operatorId);
      }

      const completedRun: ResearchRun = {
        ...initialRun,
        status: 'COMPLETED',
        sources,
        evidence,
        signals,
        opportunity,
        gtmHandoff: gtmHandoffResult,
        providerHealth: health.toJSON(),
        cached: false,
        completedAt: new Date().toISOString(),
      };

      await this.researchStore.save(completedRun);
      await this.opportunityStore.save(opportunity);

      return completedRun;
    } catch (err: any) {
      console.error(`[OpportunityService] Pipeline execution error:`, err?.message || err);
      const failedRun: ResearchRun = {
        ...initialRun,
        status: 'FAILED',
        providerHealth: health.toJSON(),
        cached: false,
        error: err?.message || 'Research pipeline execution failure',
        completedAt: new Date().toISOString(),
      };
      await this.researchStore.save(failedRun);
      return failedRun;
    }
  }

  async getResearchRun(runId: string): Promise<ResearchRun | undefined> {
    return this.researchStore.findById(runId);
  }

  async getOpportunity(oppId: string): Promise<Opportunity | undefined> {
    return this.opportunityStore.findById(oppId);
  }

  async getAllOpportunities(): Promise<Opportunity[]> {
    return this.opportunityStore.list();
  }
}
