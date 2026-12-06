import { z } from 'zod';
import { readDossierStepMap } from './dossier-step-map';
import { DOSSIER_PRESCRIPTION_FIELDS, readDossierPrescription, verifyDossierPrescriptionRow,
    type DossierPrescriptionCitation, type DossierPrescriptionIssue, type DossierPrescriptionHeader } from './dossier-prescription';
import { nativeAcquisitionMap, dossierReview, verifyAcquisitionSubject,
    type AcquisitionPatient, type DossierAcquisitionCandidate, type DossierAcquisitionDecision, type DossierAcquisitionReason,
    type DossierAcquisitionSource } from './dossier-acquisition';
import type { DossierHostExtraction } from './dossier-import';

const MAX_ITEMS = 128;

function reasonForIssue(issue: DossierPrescriptionIssue): DossierAcquisitionReason {
    if (issue.code === 'multiple_subjects') return 'multiple_subjects';
    if (issue.code === 'uncertain_status') return 'not_definitive';
    if (issue.code === 'outside_cell' || issue.code === 'unreadable') return 'passage_missing';
    if (issue.code === 'unresolved_table_text') return 'table_text_unresolved';
    if (issue.code === 'conflict' || issue.code === 'role_conflict') return 'source_values_conflict';
    if (issue.code === 'unassigned_subject_code') return 'identity_unverified';
    if (issue.code === 'missing' && issue.field && issue.field !== 'total' && issue.field !== 'prescriber') return `missing_${issue.field}`;
    return 'profile_unqualified';
}

function rowPassages(row: DossierPrescriptionHeader, map: ReturnType<typeof readDossierStepMap>): DossierAcquisitionSource['passages'] {
    if (map?.kind !== 'paged') return [];
    const citations: readonly DossierPrescriptionCitation[] = [
        ...Object.values(row.fields).flatMap(field => field?.citations ?? []),
        ...row.prescriber?.citations ?? [],
        ...row.issues.flatMap(issue => issue.citations ?? []),
    ];
    const positions = new Map<string, DossierAcquisitionSource['passages'][number]>();
    for (const { sourceSha256, page, stepId, bounds, field } of citations) {
        const step = map.pages.find(item => item.page === page)?.steps.find(item => item.id === stepId);
        if (!step?.bounds || sourceSha256 !== map.sourceSha256
            || step.bounds.x !== bounds.x || step.bounds.y !== bounds.y
            || step.bounds.width !== bounds.width || step.bounds.height !== bounds.height) continue;
        positions.set(`${field}:${stepId}`, { page, stepId, bounds, field });
    }
    return [...positions.values()];
}

export function decidePrescriptionAcquisition(input: {
    extraction: DossierHostExtraction; sha256: string; patients: readonly AcquisitionPatient[]; patientId: string;
    qualify: (id: string) => { qualified: boolean; sha256?: string };
}): DossierAcquisitionDecision {
    const { extraction, sha256, patients, patientId, qualify } = input;
    const review = (reason: DossierAcquisitionReason): DossierAcquisitionDecision => ({ candidates: [], items: [dossierReview(reason)] });
    const parsedMap = readDossierStepMap(extraction.stepMap, sha256);
    if (!parsedMap) return review('map_unavailable');
    const read = readDossierPrescription(parsedMap, extraction.prescriptionProfiles);
    if (read.status !== 'recognized') return review(read.status === 'unreadable' ? 'map_unavailable' : 'profile_unqualified');
    const map = extraction.status === 'extracted' ? nativeAcquisitionMap(parsedMap, sha256) : undefined;
    if (read.rows.length > MAX_ITEMS) return review('profile_unqualified');
    if (!read.rows.length) {
        const headers = read.headers.slice(0, MAX_ITEMS).map((header, index) => {
            const issue = header.issues.find(item => item.field !== undefined);
            return dossierReview(issue ? reasonForIssue(issue) : 'no_readable_rows', `prescription-header-${index + 1}`, {
                profile: 'prescription-reminder-v1', readerProfile: header.profile, sourceSha256: sha256,
                passages: rowPassages(header, parsedMap).slice(0, 64),
            });
        });
        return headers.length ? { candidates: [], items: headers } : review('no_readable_rows');
    }
    const candidates: DossierAcquisitionCandidate[] = [];
    const items: DossierAcquisitionDecision['items'][number][] = [];
    for (const [index, row] of read.rows.entries()) {
        const itemId = `prescription-row-${index + 1}`;
        const qualification = qualify(row.profile);
        const passages = rowPassages(row, parsedMap);
        const source = { profile: 'prescription-reminder-v1' as const, readerProfile: row.profile, sourceSha256: sha256,
            ...(qualification.sha256 ? { readerProfileSha256: qualification.sha256 } : {}), passages: passages.slice(0, 64) };
        const blocked = (reason: DossierAcquisitionReason) => items.push(dossierReview(reason, itemId, source));
        if (row.sourceSha256 !== sha256) {
            blocked('map_unavailable');
            continue;
        }
        const { subject, nre, date, kind, description, quantity, code } = row.fields;
        const preciseIssue = row.issues.find(item => item.code === 'uncertain_status' || item.code === 'multiple_subjects'
            || item.code === 'conflict' || item.code === 'role_conflict' || item.code === 'unassigned_subject_code');
        const fieldIssue = row.issues.find(item => item.field !== undefined && item.field !== 'total');
        const missing = DOSSIER_PRESCRIPTION_FIELDS.find(field => !row.fields[field]);
        const identity = verifyAcquisitionSubject(subject?.value ?? '', patients, patientId);
        if (preciseIssue || missing || fieldIssue || identity) {
            blocked(preciseIssue ? reasonForIssue(preciseIssue) : missing ? `missing_${missing}`
                : fieldIssue ? reasonForIssue(fieldIssue) : identity ?? 'identity_unverified');
            continue;
        }
        if (!map) {
            blocked('map_unavailable');
            continue;
        }
        if (!qualification.qualified) {
            blocked('profile_unqualified');
            continue;
        }
        if (!verifyDossierPrescriptionRow(read, row) || !subject || !nre || !date || !kind || !description || !quantity || !code || !row.role
            || (kind.value === 'medication' ? row.role !== 'prescribed_medication' : row.role !== 'requested_service')
            || !row.prescriber || row.prescriber.value === subject.value || !z.iso.date().safeParse(date.value).success) {
            blocked('source_values_conflict');
            continue;
        }
        if (passages.length > 64 || DOSSIER_PRESCRIPTION_FIELDS.some(field => !source.passages.some(citation => citation.field === field))) {
            blocked('passage_missing');
            continue;
        }
        const title = row.role === 'prescribed_medication' ? 'Farmaco prescritto' : 'Prestazione richiesta';
        const prescription = { nre: nre.value, subject: subject.value, date: date.value, kind: row.role,
            description: description.value, quantity: quantity.value, code: code.value };
        const text = [
            description.value, `Quantità ${quantity.value}`, `Codice ${code.value}`,
            `Data di prescrizione ${date.value.split('-').reverse().join('/')}`, `NRE ${nre.value}`, `Codice fiscale dell’assistito ${subject.value}`,
        ].join('\n');
        candidates.push({ itemId, source, role: row.role, title: `${title} · ${description.value}`, text, date: date.value, prescription });
    }
    return { candidates, items };
}
