import { dossierFactId, findExplicitDocumentDate, unitText, type DossierEvidence, type DossierFact, type DossierUnit } from './dossier-import';
import { sameClinicalValue } from './dossier-clinical-equality';
import { dossierObservationFieldsWritten } from './dossier-prepared';
import { cdaPassageId, linkCdaPagePassages, resolveCdaPassage,
    type CdaFactEvidence, type CdaPdfSteps, type CdaSection, type DossierCda } from './pdf-cda-source';

const compact = (value: string) => value.replace(/\s+/gu, ' ').trim();

function exactPassage(text: string, units: readonly DossierUnit[], literal: string): DossierEvidence | null {
    if (literal.length > 2048 || !/[\p{L}\p{N}]/u.test(literal)) return null;
    const pattern = compact(literal).split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+');
    const exact = new RegExp(`(?<![\\p{L}\\p{N}])(?=(${pattern})(?![\\p{L}\\p{N}]))`, 'gu');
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

function sectionEvidence(section: CdaSection, text: string, units: readonly DossierUnit[], page: number): DossierEvidence | null {
    const evidence = exactPassage(text, units, section.narrative);
    const unit = units.find(({ index }) => index === evidence?.unit);
    return evidence && (unit?.kind !== 'page' || unit.index === page) ? evidence : null;
}

function textWithinEvidence(fact: DossierFact, section: CdaSection): boolean {
    const { values, evidence } = fact;
    if (!evidence || fact.negated || (fact.origin === 'prepared' && values.preparedCheck !== 'verified')) return false;
    const displayed = compact(evidence.excerpt);
    if (!displayed || !section.narrative.includes(displayed)) return false;
    if (fact.origin === 'parser:cda') return fact.kind === 'document_entry' && Boolean(values.text)
        && compact(values.text) === section.narrative && !values.textSource;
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
        && (!values.date || findExplicitDocumentDate(section.narrative, '')?.date === values.date)
        && !values.subject && !values.temporality && !values.certainty && !values.preparedNotes;
}

function evidenceContains(outer: DossierEvidence, inner: DossierEvidence | null): boolean {
    return Boolean(inner && outer.unit === inner.unit && inner.start >= outer.start && inner.end <= outer.end);
}

export function cdaDossierFacts(cda: DossierCda, map: CdaPdfSteps | undefined, text: string | null, units: readonly DossierUnit[],
    candidates: readonly DossierFact[]): DossierFact[] {
    if (cda.status !== 'structured' || !text) return [];
    const located = linkCdaPagePassages(cda, map);
    return cda.sections.flatMap((section) => {
        const sectionId = cdaPassageId(cda, section);
        const page = located.get(sectionId);
        if (!page) return [];
        const evidence = sectionEvidence(section, text, units, page.page);
        if (!evidence) return [];
        const cdaEvidence: CdaFactEvidence = { sectionId, ...page };
        const backed = candidates.filter((candidate) => textWithinEvidence(candidate, section) && evidenceContains(evidence, candidate.evidence));
        if (backed.length) return backed.map((fact) => ({ ...fact, cdaEvidence }));
        const values = { title: section.title, text: section.narrative, date: findExplicitDocumentDate(section.narrative, '')?.date ?? '' };
        return [{
            factId: dossierFactId('document_entry', evidence.unit, evidence.start, values), kind: 'document_entry',
            origin: 'parser:cda', evidence, cdaEvidence, negated: false, values, decision: 'pending',
        }];
    });
}

export function cdaFactIsSupported(fact: DossierFact, cda: DossierCda | undefined, text: string | null, units: readonly DossierUnit[]): boolean {
    if (!fact.cdaEvidence) return fact.origin !== 'parser:cda' && (!cda || fact.origin === 'manual');
    if (!text || cda?.status !== 'structured' || cda.coverage === 'partial') return false;
    const section = resolveCdaPassage(cda, fact.cdaEvidence.sectionId);
    if (!section || !('narrative' in section) || !textWithinEvidence(fact, section)) return false;
    const location = sectionEvidence(section, text, units, fact.cdaEvidence.page);
    if (!location || !evidenceContains(location, fact.evidence)) return false;
    const unit = units.find(({ index }) => index === fact.evidence?.unit);
    return Boolean(unit && fact.evidence && compact(unitText(text, unit).slice(fact.evidence.start, fact.evidence.end)) === compact(fact.evidence.excerpt));
}
