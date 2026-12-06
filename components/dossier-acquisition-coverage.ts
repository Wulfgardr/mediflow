import type { DossierDocumentView } from '@/lib/document-dossier-session';
import type { DossierAcquisitionItem, DossierAcquisitionReason, DossierAcquisitionReceipt } from '@/lib/dossier-acquisition-receipt';
import { evaluateDossierCoverage, type DossierCoverage, type DossierFact, type DossierRecord } from '@/lib/domain/documents/dossier-import';
import { cdaPassageId } from '@/lib/domain/documents/pdf-cda-source';

export type DossierReceiptRead =
    | { state: 'read'; receipt: DossierAcquisitionReceipt | null }
    | { state: 'failed' };

const UNFINISHED_ACQUISITION: ReadonlySet<DossierAcquisitionReason> = new Set([
    'source_changed', 'session_changed', 'write_failed', 'comparison_changed', 'comparison_unreadable',
]);

export function handledDossierSections(record: DossierRecord, receipt: DossierAcquisitionReceipt | null) {
    const cda = record.cda;
    if (cda?.status !== 'structured' || !receipt) return new Set<string>();
    const paths = new Set(receipt.items.flatMap(item => {
        const xml = item.source?.xml;
        return xml && xml.attachmentSha256 === cda.attachmentSha256 && item.status !== 'review' ? [xml.path] : [];
    }));
    return new Set(cda.sections.filter(section => paths.has(section.path)).map(section => cdaPassageId(cda, section)));
}

export function dossierFactVisible(fact: DossierFact, handledSections: ReadonlySet<string>): boolean {
    return !(fact.origin === 'parser:cda' && fact.kind === 'document_entry' && fact.cdaEvidence && handledSections.has(fact.cdaEvidence.sectionId));
}

function blocksCompletion(item: DossierAcquisitionItem, record: DossierRecord): boolean {
    if (item.status === 'withdrawal_blocked') return true;
    if (item.status !== 'review') return false;
    if (item.reason === 'model_only') return !record.facts.some(fact => fact.factId === item.itemId);
    return item.itemId !== 'document' || UNFINISHED_ACQUISITION.has(item.reason);
}

export function dossierReviewCoverage(document: DossierDocumentView, receipt: DossierAcquisitionReceipt | null, readFailed: boolean): DossierCoverage {
    const { record, textVerified, attachment } = document;
    const settled = handledDossierSections(record, receipt);
    const gaps = settled.size ? evaluateDossierCoverage({
        ...record, facts: record.facts.filter(fact => dossierFactVisible(fact, settled)),
    }, textVerified, attachment.currentness?.sourceRef ?? '').gaps.filter(gap => gap !== 'identity_conflict') : [...document.coverage.gaps];
    if (settled.size && document.coverage.gaps.includes('identity_conflict')) gaps.push('identity_conflict');
    return {
        gaps,
        complete: gaps.length === 0 && !readFailed && !receipt?.items.some(item => blocksCompletion(item, record)),
    };
}
