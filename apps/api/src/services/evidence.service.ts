import { Evidence, Source } from '@sponzilla/shared';
import crypto from 'crypto';

export class EvidenceExtractor {
  extractEvidence(sources: Source[], companyName: string): Evidence[] {
    const evidenceList: Evidence[] = [];
    const commercialAction = /\b(announc(?:e|ed|es|ing)|launch(?:ed|es|ing)?|unveil(?:ed|s|ing)?|introduc(?:e|ed|es|ing)|releas(?:e|ed|es|ing)|roll(?:ed)? out|open(?:ed|s|ing)?|expand(?:ed|s|ing)?|enter(?:ed|s|ing)?|partner(?:ed|s|ing)?|sign(?:ed|s|ing)?|renew(?:ed|s|ing)?|hir(?:e|ed|es|ing)|recruit(?:ed|s|ing)?|rais(?:e|ed|es|ing)|acquir(?:e|ed|es|ing)|appoint(?:ed|s|ing)?|sponsor(?:ed|s|ing)?)\b/i;
    const navigationOrBoilerplate = /^(home|about us|contact us|privacy policy|terms of (?:use|service)|cookie policy|skip to content|menu|search|read more|learn more)[.!: ]*$/i;

    for (const src of sources) {
      if (src.verificationStatus !== 'VERIFIED_LIVE') continue;

      const sourceContent = (src.content || src.snippet || '').trim();
      // A short page title or empty shell is reachability, not usable evidence.
      if (sourceContent.length < 80) continue;
      const publishedAt = src.publishedDate ? new Date(src.publishedDate) : null;
      if (publishedAt && Number.isFinite(publishedAt.getTime())) {
        const ageDays = (Date.now() - publishedAt.getTime()) / 86_400_000;
        if (ageDays > 548) continue;
      }
      // Normalize markdown headings/bullets/newlines into clean sentence boundaries
      // so Firecrawl/Jina markdown output extracts reliably alongside HTML text.
      const normalizedContent = sourceContent
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[#*_`>]+/g, ' ')
        .replace(/\r?\n+/g, '. ')
        .replace(/\s+/g, ' ')
        .trim();

      // Require a concrete commercial action in the page content. Homepage
      // titles, category words and navigation labels do not become evidence.
      const sentences = normalizedContent
        .split(/(?<=[.!?])\s+/)
        .map(s => s.trim())
        .filter(
          s =>
            s.length >= 45 &&
            s.length <= 600 &&
            commercialAction.test(s) &&
            !navigationOrBoilerplate.test(s) &&
            !s.toLowerCase().includes('javascript') &&
            !s.toLowerCase().includes('cookie') &&
            !s.toLowerCase().includes('enable cookies') &&
            !/^(?:we|our company|our team) (?:are|is) (?:a|an)\b/i.test(s)
        );

      const selectedSentences = [...new Set(sentences)].slice(0, 3);
      if (!selectedSentences.length) continue;

      const sourceType = this.getSourceType(src.url, companyName);
      const corroborationCount = sources.filter((candidate) =>
        candidate.content && candidate.content.toLowerCase().includes(companyName.toLowerCase().split(/\s+/)[0] || ''),
      ).length;

      for (const factSnippet of selectedSentences) {
        const claim = factSnippet;
        const fact = factSnippet;
        const aiInference = `Possible commercial relevance to ${companyName}'s growth or marketing activity; this is an interpretation of the sourced fact, not a confirmed buyer need.`;
        const suggestedAngle = null;

        const start = sourceContent.indexOf(factSnippet);
        const evidenceBase = {
          id: `ev_${crypto.randomBytes(6).toString('hex')}`,
          claim,
          source: {
            title: src.title,
            url: src.url,
            type: sourceType,
            publishedAt: src.publishedDate || null,
            verified: true
          },
          fact,
          aiInference,
          suggestedAngle,
          sourceId: src.id,
          confidenceScore: this.calculateConfidence(src, sourceType, corroborationCount),
          sourceContentHash: src.contentHash,
          sourceExcerpt: factSnippet,
          sourceExcerptStart: start >= 0 ? start : 0,
          sourceExcerptEnd: start >= 0 ? start + factSnippet.length : factSnippet.length,
          retrievedAt: src.retrievedAt || src.capturedAt,
        };
        evidenceList.push(evidenceBase);
      }
    }

    return evidenceList;
  }

  private getSourceType(url: string, companyName: string): string {
    const urlLower = url.toLowerCase();
    if (urlLower.includes('/careers') || urlLower.includes('/jobs') || urlLower.includes('greenhouse')) {
      return 'Careers / Hiring Portal';
    }
    if (urlLower.includes('/press') || urlLower.includes('/news') || urlLower.includes('/blog')) {
      return 'Newsroom / Press Release';
    }
    return urlLower.includes(companyName.toLowerCase().replace(/[^a-z0-9]/g, ''))
      ? 'Company Announcement'
      : 'Industry Publication';
  }

  private calculateConfidence(source: Source, sourceType: string, corroborationCount: number): number {
    let score = source.verificationStatus === 'VERIFIED_LIVE' ? 0.35 : 0;
    if (source.content && source.content.length >= 500) score += 0.2;
    if (source.contentHash) score += 0.15;
    if (sourceType === 'Company Announcement') score += 0.15;
    if (source.publishedDate) score += 0.05;
    if (corroborationCount > 1) score += 0.1;
    return Math.min(1, Number(score.toFixed(2)));
  }
}
