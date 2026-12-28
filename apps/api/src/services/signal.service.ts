import { Evidence, Signal, SignalType } from '@sponzilla/shared';
import crypto from 'crypto';

interface SignalPattern {
  type: SignalType;
  keywords: string[];
  action: RegExp;
  titleTemplate: (company: string) => string;
}

const SIGNAL_PATTERNS: SignalPattern[] = [
  {
    type: 'product_launch',
    keywords: ['product', 'feature', 'service', 'collection', 'line', 'platform'],
    action: /\b(launch(?:ed|es|ing)?|unveil(?:ed|s|ing)?|roll(?:ed)? out|announc(?:e|ed|es|ing)|releas(?:e|ed|es|ing)|introduc(?:e|ed|es|ing))\b/i,
    titleTemplate: (co) => `Product Launch Signal for ${co}`
  },
  {
    type: 'store_opening',
    keywords: ['store', 'retail', 'shop', 'flagship'],
    action: /\b(open(?:ed|s|ing)?|launch(?:ed|es|ing)?|unveil(?:ed|s|ing)?)\b/i,
    titleTemplate: (co) => `Store Opening Signal for ${co}`
  },
  {
    type: 'regional_expansion',
    keywords: ['regional', 'statewide', 'nationwide', 'region', 'country', 'market', 'international'],
    action: /\b(expand(?:ed|s|ing)?|enter(?:ed|s|ing)?|launch(?:ed|es|ing)?)\b/i,
    titleTemplate: (co) => `Regional Expansion Signal for ${co}`
  },
  {
    type: 'local_expansion',
    keywords: ['local', 'city', 'metro', 'neighborhood', 'community', 'district', 'location'],
    action: /\b(open(?:ed|s|ing)?|expand(?:ed|s|ing)?|enter(?:ed|s|ing)?|launch(?:ed|es|ing)?)\b/i,
    titleTemplate: (co) => `Local Expansion Signal for ${co}`
  },
  {
    type: 'marketing_campaign',
    keywords: ['campaign', 'marketing', 'advertising', 'promotion', 'brand activation'],
    action: /\b(launch(?:ed|es|ing)?|announc(?:e|ed|es|ing)|roll(?:ed)? out|start(?:ed|s|ing)?)\b/i,
    titleTemplate: (co) => `Marketing Campaign Signal for ${co}`
  },
  {
    type: 'youth_campus_campaign',
    keywords: ['youth', 'campus', 'student', 'gen-z', 'university', 'college', 'ambassador'],
    action: /\b(launch(?:ed|es|ing)?|announc(?:e|ed|es|ing)|sponsor(?:ed|s|ing)?|partner(?:ed|s|ing)?)\b/i,
    titleTemplate: (co) => `Youth & Campus Campaign Signal for ${co}`
  },
  {
    type: 'sponsorship_announcement',
    keywords: ['sponsorship', 'sponsor', 'partnership', 'official partner'],
    action: /\b(announc(?:e|ed|es|ing)|sign(?:ed|s|ing)?|renew(?:ed|s|ing)?|nam(?:e|ed|es|ing)|partner(?:ed|s|ing)?|became)\b/i,
    titleTemplate: (co) => `Sponsorship Announcement Signal for ${co}`
  },
  {
    type: 'event_sponsorship',
    keywords: ['event', 'festival', 'concert', 'marathon', 'tournament', 'esports', 'expo', 'championship'],
    action: /\b(sponsor(?:ed|s|ing)?|announc(?:e|ed|es|ing)|sign(?:ed|s|ing)?|partner(?:ed|s|ing)?)\b/i,
    titleTemplate: (co) => `Event Sponsorship Signal for ${co}`
  },
  {
    type: 'marketing_hiring',
    keywords: ['hiring', 'field marketing', 'marketing', 'brand', 'partnership', 'growth'],
    action: /\b(hir(?:e|ed|es|ing)|recruit(?:ed|s|ing)?|seeking|looking for|role is open|position is open)\b/i,
    titleTemplate: (co) => `Marketing Hiring Signal for ${co}`
  },
  {
    type: 'new_location',
    keywords: ['location', 'branch', 'office', 'headquarters', 'facility'],
    action: /\b(open(?:ed|s|ing)?|relocat(?:e|ed|es|ing)|mov(?:e|ed|es|ing)|expand(?:ed|s|ing)?)\b/i,
    titleTemplate: (co) => `New Location Signal for ${co}`
  },
  {
    type: 'influencer_campaign',
    keywords: ['influencer', 'creator', 'ambassador'],
    action: /\b(launch(?:ed|es|ing)?|announc(?:e|ed|es|ing)|sign(?:ed|s|ing)?|partner(?:ed|s|ing)?|hir(?:e|ed|es|ing))\b/i,
    titleTemplate: (co) => `Influencer Campaign Signal for ${co}`
  },
  {
    type: 'college_event_activity',
    keywords: ['college event', 'mascot', 'collegiate', 'campus activation', 'student challenge'],
    action: /\b(host(?:ed|s|ing)?|announc(?:e|ed|es|ing)|sponsor(?:ed|s|ing)?|launch(?:ed|es|ing)?|held|organiz(?:e|ed|es|ing))\b/i,
    titleTemplate: (co) => `College/Event Activity Signal for ${co}`
  }
];

export class SignalDetector {
  detectSignals(companyName: string, evidence: Evidence[]): Signal[] {
    // HONESTY RULE: If no evidence exists, return 0 signals
    if (!evidence || evidence.length === 0) {
      return [];
    }

    const signals: Signal[] = [];
    const now = new Date().toISOString();

    for (const pattern of SIGNAL_PATTERNS) {
      const matchingEvidence = evidence.filter(ev =>
        pattern.action.test(ev.fact) && pattern.keywords.some(kw => ev.fact.toLowerCase().includes(kw))
      );

      if (matchingEvidence.length > 0) {
        const evidenceIds = matchingEvidence.map(e => e.id);
        const firstEv = matchingEvidence[0];

        const trimmedFact =
          firstEv.fact.length > 180
            ? `${firstEv.fact.slice(0, 177).trimEnd()}...`
            : firstEv.fact;

        signals.push({
          id: `sig_${crypto.randomBytes(6).toString('hex')}`,
          type: pattern.type,
          title: pattern.titleTemplate(companyName),
          summary: `${firstEv.source.title}: "${trimmedFact}"`,
          evidenceIds,
          sourceUrl: firstEv.source.url,
          sourceTitle: firstEv.source.title,
          detectedAt: now
        });
      }
    }

    // Do not invent a general-growth signal from company presence alone.
    return signals;
  }
}
