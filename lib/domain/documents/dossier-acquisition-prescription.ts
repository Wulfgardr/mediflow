import { z } from 'zod';
import { readDossierStepMap } from './dossier-step-map';
import { DOSSIER_PRESCRIPTION_FIELDS, readDossierPrescription, verifyDossierPrescriptionRow,
    type DossierPrescriptionCitation, type DossierPrescriptionIssue, type DossierPrescriptionRow } from './dossier-prescription';
import { nativeAcquisitionMap, dossierReview, verifyAcquisitionSubject,
    type AcquisitionPatient, type DossierAcquisitionCandidate, type DossierAcquisitionDecision, type DossierAcquisitionReason,
    type DossierAcquisitionSource } from './dossier-acquisition';
import type { DossierHostExtraction } from './dossier-import';

const QUALIFIED_PROFILE = 'dm-2011-allegato-2:v1';
const MAX_ITEMS = 128;

function reasonForIssue(issue: DossierPrescriptionIssue): DossierAcquisitionReason {
    if (issue.code === 'multiple_subjects') return 'multiple_subjects';
    if (issue.code === 'uncertain_status') return 'not_definitive';
    if (issue.code === 'outside_cell' || issue.code === 'unreadable') return 'passage_missing';
    if (issue.code === 'conflict' || issue.code === 'role_conflict') return 'source_values_conflict';
    if (issue.code === 'unassigned_subject_code') return 'identity_unverified';
    if (issue.code === 'missing' && issue.field && issue.field !== 'total' && issue.field !== 'prescriber') return `missing_${issue.field}`;
    return 'profile_unqualified';
}

function rowPassages(row: DossierPrescriptionRow, map: ReturnType<typeof nativeAcquisitionMap>): DossierAcquisitionSource['passages'] {
    if (!map) return [];
    const fieldSet = new Set<string>(DOSSIER_PRESCRIPTION_FIELDS);
    const citations: readonly DossierPrescriptionCitation[] = [
        ...DOSSIER_PRESCRIPTION_FIELDS.flatMap(field => row.fields[field]?.citations ?? []),
        ...row.issues.flatMap(issue => issue.citations ?? []),
    ];
    const positions = new Map<string, DossierAcquisitionSource['passages'][number]>();
    for (const { sourceSha256, page, stepId, bounds, field } of citations) {
        const step = map.pages.find(item => item.page === page)?.steps.find(item => item.id === stepId);
        if (!step?.bounds || sourceSha256 !== map.sourceSha256 || !fieldSet.has(field)
            || step.bounds.x !== bounds.x || step.bounds.y !== bounds.y
            || step.bounds.width !== bounds.width || step.bounds.height !== bounds.height) continue;
        positions.set(`${field}:${stepId}`, { page, stepId, bounds, field: field as typeof DOSSIER_PRESCRIPTION_FIELDS[number] });
    }
    return [...positions.values()].slice(0, 64);
}

export function decidePrescriptionAcquisition(input: {
    extraction: DossierHostExtraction; sha256: string; patients: readonly AcquisitionPatient[]; patientId: string;
}): DossierAcquisitionDecision {
    const { extraction, sha256, patients, patientId } = input;
    const review = (reason: DossierAcquisitionReason): DossierAcquisitionDecision => ({ candidates: [], items: [dossierReview(reason)] });
    const parsedMap = readDossierStepMap(extraction.stepMap, sha256);
    if (extraction.status !== 'extracted' || !parsedMap) return review('map_unavailable');
    const read = readDossierPrescription(parsedMap, extraction.prescriptionProfiles);
    if (read.status !== 'recognized') return review(read.status === 'unreadable' ? 'map_unavailable' : 'profile_unqualified');
    const map = nativeAcquisitionMap(parsedMap, sha256);
    if (!read.rows.length || read.rows.length > MAX_ITEMS) return review('profile_unqualified');
    const candidates: DossierAcquisitionCandidate[] = [];
    const items: DossierAcquisitionDecision['items'][number][] = [];
    for (const [index, raw] of read.rows.entries()) {
        const itemId = `prescription-row-${index + 1}`;
        const row = raw;
        const source = { profile: 'prescription-reminder-v1' as const, readerProfile: raw.profile,
            sourceSha256: sha256, passages: rowPassages(raw, map) };
        const blocked = (reason: DossierAcquisitionReason) => items.push(dossierReview(reason, itemId, source));
        if (row.sourceSha256 !== sha256) {
            blocked('map_unavailable');
            continue;
        }
        if (row.profile !== QUALIFIED_PROFILE) {
            blocked('profile_unqualified');
            continue;
        }
        const { subject, nre, date, kind, description, quantity, code } = row.fields;
        const issue = row.issues.find(item => item.code !== 'missing') ?? row.issues[0];
        const missing = DOSSIER_PRESCRIPTION_FIELDS.find(field => !row.fields[field]);
        const identity = verifyAcquisitionSubject(subject?.value ?? '', patients, patientId);
        if (issue || missing || identity) {
            blocked(issue ? reasonForIssue(issue) : missing ? `missing_${missing}` : identity ?? 'identity_unverified');
            continue;
        }
        if (!map || !verifyDossierPrescriptionRow(read, row) || !subject || !nre || !date || !kind || !description || !quantity || !code || !row.role
            || (kind.value === 'medication' ? row.role !== 'prescribed_medication' : row.role !== 'requested_service')
            || row.prescriber?.value === subject.value || !z.iso.date().safeParse(date.value).success) {
            blocked('source_values_conflict');
            continue;
        }
        if (DOSSIER_PRESCRIPTION_FIELDS.some(field => !source.passages.some(citation => citation.field === field))) {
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
