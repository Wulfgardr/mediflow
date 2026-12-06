'use client';

import { readDossierRecordPrescription, type DossierDocumentView, type DossierPorts } from '@/lib/document-dossier-session';
import type { DossierAcquisitionItem, DossierAcquisitionReceipt } from '@/lib/dossier-acquisition-receipt';
import { evaluateDossierCoverage, type DossierRecord } from '@/lib/domain/documents/dossier-import';
import { cdaPassageId } from '@/lib/domain/documents/pdf-cda-source';
import { readDossierStepMap } from '@/lib/domain/documents/dossier-step-map';
import { acquisitionEvidence, acquisitionReason, ACQUISITION_STATUS } from './dossier-acquisition-presentation';
import { DossierSourceButton } from './dossier-source-button';
import PrivacyBlur from './privacy-blur';
import styles from './patient-bulk-import-panel.module.css';

export type DossierReceiptRead =
    | { state: 'read'; receipt: DossierAcquisitionReceipt | null }
    | { state: 'failed' };

export function handledDossierSections(record: DossierRecord, receipt: DossierAcquisitionReceipt | null) {
    const cda = record.cda;
    if (cda?.status !== 'structured' || !receipt) return new Set<string>();
    const paths = new Set(receipt.items.flatMap(item => {
        const xml = item.source?.xml;
        return xml && xml.attachmentSha256 === cda.attachmentSha256 && item.status !== 'review' ? [xml.path] : [];
    }));
    return new Set(cda.sections.filter(section => paths.has(section.path)).map(section => cdaPassageId(cda, section)));
}

export function dossierReviewCoverage(document: DossierDocumentView, receipt: DossierAcquisitionReceipt | null, readFailed: boolean) {
    const { record, textVerified, attachment } = document;
    const settled = handledDossierSections(record, receipt);
    const gaps = settled.size ? evaluateDossierCoverage({
        ...record, facts: record.facts.filter(fact => !fact.cdaEvidence || !settled.has(fact.cdaEvidence.sectionId)),
    }, textVerified, attachment.currentness?.sourceRef ?? '').gaps.filter(gap => gap !== 'identity_conflict') : [...document.coverage.gaps];
    if (settled.size && document.coverage.gaps.includes('identity_conflict')) gaps.push('identity_conflict');
    return {
        gaps,
        complete: gaps.length === 0 && !readFailed && !receipt?.items.some(item => item.status === 'review' || item.status === 'withdrawal_blocked'),
    };
}

export function DossierAcquisitionReview({ document, ports, read, busy, onWithdraw, onReload }: {
    document: DossierDocumentView; ports: DossierPorts; read?: DossierReceiptRead; busy: boolean;
    onWithdraw: (itemId?: string) => void; onReload: () => void;
}) {
    const { attachment, record } = document;
    const sourceSha256 = record.source.sha256;
    const receipt = read?.state === 'read' ? read.receipt : null;
    const items = receipt?.items.filter(item => item.reason !== 'model_only'
        || !record.facts.some(fact => fact.factId === item.itemId)) ?? [];
    const map = readDossierStepMap(record.extraction.stepMap, sourceSha256);
    const stepText = new Map(map?.kind === 'paged' ? map.pages.flatMap(({ steps }) => steps.map(step => [step.id, step.text] as const)) : []);
    const prescription = items.length ? readDossierRecordPrescription(record) : undefined;
    const imagePassages = record.source.kind === 'image' && map?.kind === 'paged'
        ? map.pages.flatMap(({ page, steps }) => steps.flatMap(step => step.bounds
            ? [{ page, stepId: step.id, bounds: step.bounds, field: 'text' }] : [])).slice(0, 64) : [];
    const byPrescription = (item: DossierAcquisitionItem) => prescription?.rows.find(row =>
        item.source?.readerProfile === row.profile && row.fields.description?.citations.some(citation =>
            item.source?.passages.some(passage => passage.field === 'description' && passage.stepId === citation.stepId)));
    const title = (item: DossierAcquisitionItem) => item.source?.passages
        .filter(passage => passage.field === 'description' || passage.field === 'title')
        .map(passage => stepText.get(passage.stepId)).filter(Boolean).join(' ');
    const target = { ports, patientId: attachment.patientId, attachmentId: attachment.id,
        sourceSha256, fileName: attachment.name, mediaType: attachment.type };
    return <section aria-label="Acquisizione dal documento" data-testid="dossier-acquisition">
        <div className={styles.actions}>
            <DossierSourceButton {...target} evidence={acquisitionEvidence()} disabled={busy} />
            {items.some(item => item.status === 'acquired') ? <button type="button" className="mf-button-secondary"
                disabled={busy} onClick={() => onWithdraw()}>Ritira acquisizione del documento</button> : null}
        </div>
        {read?.state === 'failed' ? <div className={styles.actions}>
            <p role="alert">Esito dell’acquisizione non leggibile.</p>
            <button type="button" className="mf-button-secondary" disabled={busy} onClick={onReload}>Rileggi esito</button>
        </div> : null}
        {items.length ? <ul className="my-3 space-y-3" aria-label="Esiti delle voci">
            {items.map(item => {
                const row = byPrescription(item);
                const role = row?.role === 'prescribed_medication' ? 'Farmaco prescritto'
                    : row?.role === 'requested_service' ? 'Prestazione richiesta' : null;
                const description = row?.fields.description?.value ?? title(item);
                const headerIndex = /^prescription-header-(\d+)$/u.exec(item.itemId)?.[1];
                const header = headerIndex ? prescription?.headers[Number(headerIndex) - 1] : undefined;
                const ocrPassages = item.itemId === 'document' && item.status === 'review' && ['map_unavailable', 'profile_unqualified'].includes(item.reason)
                    ? imagePassages : [];
                const roleConflict = item.reason === 'source_values_conflict'
                    && (row ?? header)?.issues.some(issue => issue.code === 'role_conflict');
                const reason = roleConflict ? 'Il ruolo dell’assistito o del prescrittore non è univoco.'
                    : ocrPassages.length ? 'Lettura OCR da verificare sull’immagine.' : acquisitionReason(item);
                const evidence = acquisitionEvidence(item, {
                    passages: ocrPassages, initialPage: row?.page ?? header?.page, issue: reason,
                });
                return <li key={item.itemId} data-testid="dossier-acquisition-item" data-status={item.status}
                    className="rounded border border-[color:var(--lume-rule)] p-3">
                    <p><strong>{ACQUISITION_STATUS[item.status]}</strong>
                        {role ? <> · {role}</> : null}
                        {description ? <> · <PrivacyBlur>{description}</PrivacyBlur></> : null}</p>
                    {reason ? <p>{reason}</p> : null}
                    <div className={styles.actions}>
                        {item.source || reason ? <DossierSourceButton {...target} evidence={evidence} label="Apri fonte" disabled={busy} /> : null}
                        {item.status === 'acquired' ? <button type="button" className="mf-button-secondary"
                            disabled={busy} onClick={() => onWithdraw(item.itemId)}>Ritira voce</button> : null}
                    </div>
                </li>;
            })}
        </ul> : null}
    </section>;
}
