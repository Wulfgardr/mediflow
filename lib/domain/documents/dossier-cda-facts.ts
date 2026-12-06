import { dossierFactId, findExplicitDocumentDate, unitText, type DossierEvidence, type DossierFact, type DossierUnit } from './dossier-import';
import { sameClinicalValue } from './dossier-clinical-equality';
import { dossierObservationFieldsWritten } from './dossier-prepared';
import { cdaDocumentDateForNarrative, cdaFactUsesVerifiedDocumentDate, findCdaDocumentDateEvidence,
    type CdaDocumentDateEvidence } from './dossier-cda-date';
import { cdaPassageId, linkCdaPagePassages, MAX_CDA_NARRATIVE_CHARS, resolveCdaPassage,
    type CdaFactEvidence, type CdaPageReference, type CdaPdfSteps, type CdaSection, type DossierCda } from './pdf-cda-source';

const compact = (value: string) => value.replace(/\s+/gu, ' ').trim();
const escapeLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function exactPassage(text: string, units: readonly DossierUnit[], literal: string,
    additionalSteps: CdaPageReference['additionalSteps']): DossierEvidence | null {
    if (literal.length > MAX_CDA_NARRATIVE_CHARS || !/[\p{L}\p{N}]/u.test(literal)) return null;
    const narrative = compact(literal);
    const starts = [0, ...(additionalSteps ?? []).map((step) => step.narrativeStart)];
    const markdownStepSeparator = '(?:\\s+(?:^#{1,6}[\\t ]+)?)?';
    const pattern = starts.map((start, index) => {
        const next = starts[index + 1] ?? narrative.length + 1;
        return escapeLiteral(narrative.slice(start, next - 1)).replace(/ /gu, '\\s+');
    }).join(markdownStepSeparator);
    const exact = new RegExp(`(?<![\\p{L}\\p{N}])(?=(${pattern})(?![\\p{L}\\p{N}]))`, 'gmu');
    let passage: DossierEvidence | null = null;
    for (const unit of units) {
        const body = unitText(text, unit);
        for (const match of body.matchAll(exact)) {
            if (passage) return null;
            passage = { unit: unit.index, start: match.index, end: match.index + match[1].length, excerpt: compact(match[1]) };
        }
    }
    return passage;
}

function sectionEvidence(section: CdaSection, text: string, units: readonly DossierUnit[], reference: CdaPageReference): DossierEvidence | null {
    const evidence = exactPassage(text, units, section.narrative, reference.additionalSteps);
    const unit = units.find(({ index }) => index === evidence?.unit);
    return evidence && (unit?.kind !== 'page' || unit.index === reference.page) ? evidence : null;
}

function cdaEntryValues(section: CdaSection, documentDate?: CdaDocumentDateEvidence) {
    return { title: section.title, text: section.narrative,
        date: findExplicitDocumentDate(section.narrative, '')?.date ?? documentDate?.xml.day ?? '' };
}

function textTitleIsWritten(title: string, section: CdaSection): boolean {
    const literal = compact(title || '');
    return Boolean(literal) && (literal === section.title
        || (literal.length <= section.narrative.length
            && new RegExp(`(?<![\\p{L}\\p{N}])${escapeLiteral(literal)}(?![\\p{L}\\p{N}])`, 'u').test(section.narrative)));
}

function textWithinEvidence(fact: DossierFact, section: CdaSection, documentDate?: CdaDocumentDateEvidence): boolean {
    const { values, evidence } = fact;
    if (!evidence || fact.negated || (fact.origin === 'prepared' && values.preparedCheck !== 'verified')) return false;
    const hasQualifiers = Boolean(values.subject || values.temporality || values.certainty || values.preparedNotes);
    const dated = fact.cdaEvidence?.documentDate;
    if (dated && !cdaFactUsesVerifiedDocumentDate(fact, section.narrative, documentDate)) return false;
    if (fact.origin === 'parser:cda') {
        const expected = cdaEntryValues(section, dated);
        return fact.kind === 'document_entry' && !hasQualifiers && !values.textSource
            && values.title === expected.title && values.text === expected.text && values.date === expected.date;
    }
    const displayed = compact(evidence.excerpt);
    if (!displayed || !section.narrative.includes(displayed)) return false;
    if (fact.kind === 'observation') {
        const printed: readonly string[] = displayed.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? [];
        return section.codes.some((item) => item.path.includes('/entry[') && /\/observation\[\d+\]\/code\[1\]$/u.test(item.path)
            && item.codeSystem === '2.16.840.1.113883.6.1' && item.code === values.code
            && item.quantity?.unit === values.unitCode && sameClinicalValue(item.quantity?.value, values.value))
            && Boolean(values.display && values.code && values.value && values.unitCode)
            && printed.includes(values.code)
            && dossierObservationFieldsWritten({ ...values, unit: values.unitCode }, displayed, 0, displayed.length)
            && (!values.observedAt || findExplicitDocumentDate(section.narrative, '')?.date === values.observedAt);
    }
    return ['document_entry', 'assessment', 'imaging_report', 'care_context', 'anamnesis'].includes(fact.kind)
        && values.textSource !== 'document' && Boolean(values.text && displayed.includes(compact(values.text)))
        && textTitleIsWritten(values.title, section)
        && (!values.date || findExplicitDocumentDate(section.narrative, '')?.date === values.date)
        && !hasQualifiers;
}

function evidenceContains(outer: DossierEvidence, inner: DossierEvidence | null): boolean {
    return Boolean(inner && outer.unit === inner.unit && inner.start >= outer.start && inner.end <= outer.end);
}

export function dossierCdaReferences(cda: DossierCda | undefined, map: CdaPdfSteps | undefined) {
    return { sections: linkCdaPagePassages(cda, map), documentDate: findCdaDocumentDateEvidence(cda, map) };
}

export function cdaDossierFacts(cda: DossierCda, map: CdaPdfSteps | undefined, text: string | null, units: readonly DossierUnit[],
    candidates: readonly DossierFact[]): DossierFact[] {
    if (cda.status !== 'structured' || !text) return [];
    const references = dossierCdaReferences(cda, map);
    return cda.sections.flatMap((section) => {
        const sectionId = cdaPassageId(cda, section);
        const page = references.sections.get(sectionId);
        if (!page) return [];
        const evidence = sectionEvidence(section, text, units, page);
        if (!evidence) return [];
        const cdaEvidence: CdaFactEvidence = { sectionId, ...page };
        const backed = candidates.filter((candidate) => candidate.origin !== 'parser:cda'
            && textWithinEvidence(candidate, section) && evidenceContains(evidence, candidate.evidence));
        if (backed.length) return backed.map((fact) => ({ ...fact, cdaEvidence }));
        const documentDate = cdaDocumentDateForNarrative(references.documentDate, section.narrative);
        const values = cdaEntryValues(section, documentDate);
        return [{
            factId: dossierFactId('document_entry', evidence.unit, evidence.start, values), kind: 'document_entry',
            origin: 'parser:cda', evidence, cdaEvidence: documentDate ? { ...cdaEvidence, documentDate } : cdaEvidence,
            negated: false, values, decision: 'pending',
        }];
    });
}

function sameStep(left: Pick<CdaPageReference, 'stepId' | 'bounds'>, right: typeof left): boolean {
    return left.stepId === right.stepId && left.bounds.x === right.bounds.x && left.bounds.y === right.bounds.y
        && left.bounds.width === right.bounds.width && left.bounds.height === right.bounds.height;
}

function samePageReference(reference: CdaPageReference, citation: CdaPageReference): boolean {
    const expected = reference.additionalSteps ?? [];
    const actual = citation.additionalSteps ?? [];
    return reference.page === citation.page && sameStep(reference, citation)
        && expected.length === actual.length
        && expected.every((step, index) => step.narrativeStart === actual[index].narrativeStart && sameStep(step, actual[index]));
}

export function cdaFactIsSupported(fact: DossierFact, cda: DossierCda | undefined, text: string | null, units: readonly DossierUnit[],
    references: ReadonlyMap<string, CdaPageReference>, documentDate?: CdaDocumentDateEvidence): boolean {
    if (!fact.cdaEvidence) return !cda && fact.origin !== 'parser:cda';
    if (!text || cda?.status !== 'structured' || cda.coverage === 'partial') return false;
    const citation = fact.cdaEvidence;
    const reference = references.get(citation.sectionId);
    if (!reference || !samePageReference(reference, citation)) return false;
    const section = resolveCdaPassage(cda, citation.sectionId);
    if (!section || !('narrative' in section) || !textWithinEvidence(fact, section, documentDate)) return false;
    const location = sectionEvidence(section, text, units, reference);
    const evidence = fact.evidence;
    if (!location || !evidence || !evidenceContains(location, evidence)
        || (fact.origin === 'parser:cda' && !evidenceContains(evidence, location))) return false;
    const unit = units.find(({ index }) => index === evidence.unit);
    return Boolean(unit && compact(unitText(text, unit).slice(evidence.start, evidence.end)) === compact(evidence.excerpt));
}
