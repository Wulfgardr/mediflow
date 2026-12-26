import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { clinicalDayNumberInRome } from '../clinical-date';
import { measuredNumber } from '../observation-range';
import { admitsFact, fact, MAX_FACTS, relativeDay, type CatalogContains, type DesktopSelection, type ReleaseRequest, type VisitSegment } from './release-contract';

export const webSource = z.strictObject({
    patientId: z.string().min(1).max(256), patientVersion: z.int().positive(),
    diagnoses: z.array(z.strictObject({ code: z.string().max(16), day: z.int().nullable() })).max(256).nullable(),
    approved: z.array(z.int().min(0).max(31)).max(32).optional(),
    page: z.int().min(0).max(1000), documentId: z.string().min(1).max(256).nullable(),
});
export type WebSource = z.infer<typeof webSource>;
type Segment = { kind: 'patient_fact'; factId: string; reporters: []; subjectId: string; dayOffset: number; value: z.infer<typeof fact> }
    | { kind: 'unrepresented' };

export function readDesktopSection(db: Database.Database, selection: DesktopSelection, input: WebSource,
    operation: ReleaseRequest['operation'], catalog: CatalogContains, today: number,
    visit?: { sourceId: string; segments: VisitSegment[]; recording?: { ref: string; unrepresented: boolean } }) {
    const patient = db.prepare('SELECT version FROM patients WHERE id=? AND deleted_at IS NULL AND NOT is_archived').get(selection.patientId) as { version: number } | undefined;
    if (input.patientId !== selection.patientId || patient?.version !== input.patientVersion) throw new Error('source_unavailable');
    const segments: Segment[] = [];
    const versions: unknown[] = [patient.version, input.page, operation, input.documentId];
    let partial = false;
    function append(id: string, day: number | null, value: unknown) {
        const parsed = fact.safeParse(value);
        const offset = relativeDay.safeParse(day === null ? null : day - today);
        if (!parsed.success || !offset.success || !admitsFact(parsed.data, operation, catalog)) { partial = true; return; }
        segments.push({ kind: 'patient_fact', subjectId: input.patientId, factId: id, reporters: [], dayOffset: offset.data, value: parsed.data });
    }
    const visitSource = operation === 'reviewed_visit' || operation === 'recorded_visit';
    const sourceId = operation === 'document' ? input.documentId : visitSource ? visit?.sourceId : operation;
    if (!sourceId) throw new Error('source_unavailable');
    if (operation === 'document') {
        const doc = db.prepare('SELECT document_source_ref,document_revision,document_freshness_epoch FROM attachments WHERE patient_id=? AND id=?')
            .get(input.patientId, input.documentId);
        if (!doc || input.page !== 0) throw new Error('source_unavailable');
        versions.push(doc);
        partial = true;
    } else if (visitSource) {
        if (!visit || input.page !== 0 || !input.approved?.length || (operation === 'recorded_visit') !== Boolean(visit.recording)) throw new Error('reviewed_source_unavailable');
        const approved = new Set(input.approved);
        if (approved.size !== input.approved.length) throw new Error('reviewed_source_unavailable');
        for (const index of approved) {
            const item = visit.segments[index];
            if (item?.kind !== 'candidate' || !admitsFact(item.value, operation, catalog)) throw new Error('reviewed_source_unavailable');
            append('visit-' + index, today + item.dayOffset, item.value);
        }
        partial = visit.recording?.unrepresented === true || visit.segments.some((item, index) => item.kind === 'candidate' && !approved.has(index));
        if (visit.recording) versions.push(visit.recording.ref);
    } else {
        const diagnoses = input.diagnoses ?? [];
        const queries = {
            measurements: 'SELECT id,version,observed_at AS at,code_system,unit_system,code,unit_code,value,ref_low AS refLow,ref_high AS refHigh,ref_text AS refText FROM observations',
            therapies: 'SELECT id,version,start_date AS at,atc,status,dosage FROM therapies',
            checkups: 'SELECT id,version,date AS at,status FROM checkups',
        };
        const sections = operation === 'history' ? ['diagnoses', 'therapies', 'checkups', 'measurements'] as const : [operation] as const;
        partial = operation === 'history' || (operation === 'diagnoses' && input.diagnoses === null);
        let remaining = MAX_FACTS - 1;
        let skip = input.page * remaining;
        for (const section of sections) {
            if (section === 'diagnoses') {
                const page = diagnoses.slice(skip, skip + remaining);
                page.forEach((dx, index) => append('dx-' + (skip + index), dx.day, { kind: 'diagnosis', icd11: dx.code, status: 'present' }));
                if (diagnoses.length > skip + page.length) partial = true;
                remaining -= page.length;
                skip = Math.max(0, skip - diagnoses.length);
                continue;
            }
            const query = queries[section] + ' WHERE patient_id=? AND deleted_at IS NULL';
            if (skip > 0) {
                const count = db.prepare('SELECT COUNT(*) FROM (' + query + ')').pluck().get(input.patientId) as number;
                if (skip >= count) { skip -= count; continue; }
            }
            const rows = db.prepare(query + ' ORDER BY at DESC,id LIMIT ? OFFSET ?').all(input.patientId, remaining + 1, skip) as {
                id: string; version: number; at: number | null; code_system: string; unit_system: string; code: string;
                unit_code: string; value: string; refLow: string | null; refHigh: string | null; refText: string | null; atc: string; status: string; dosage: string }[];
            skip = 0;
            const page = rows.slice(0, remaining);
            remaining -= page.length;
            if (rows.length > page.length) partial = true;
            for (const row of page) {
                const factId = section + '-' + row.id;
                versions.push([factId, row.version]);
                const day = clinicalDayNumberInRome(row.at === null ? null : row.at * 1000);
                if (section === 'measurements') {
                    if (row.code_system !== 'LOINC' || row.unit_system !== 'UCUM' || !/^\d+(?:[.,]\d{1,4})?$/u.test(row.value)) { partial = true; continue; }
                    append(factId, day, { kind: 'measurement', loinc: row.code, value: measuredNumber(row), unit: row.unit_code });
                } else if (section === 'therapies') {
                    const dose = /^(\d+(?:[.,]\d{1,3})?)\s*(mg|g|ug|mL|\[iU\])$/u.exec(row.dosage);
                    if (!dose) partial = true;
                    append(factId, day, { kind: 'therapy', atc: row.atc, status: row.status === 'active' ? 'active'
                        : ['completed', 'suspended'].includes(row.status) ? 'stopped' : 'uncertain',
                        dose: dose ? Number(dose[1].replace(',', '.')) : null, unit: dose?.[2] ?? null });
                } else append(factId, day, { kind: 'checkup', status: row.status === 'pending' ? 'planned'
                    : ['completed', 'cancelled'].includes(row.status) ? row.status : 'uncertain' });
            }
        }
    }
    if (partial) segments.push({ kind: 'unrepresented' });
    const revision = createHash('sha256').update(JSON.stringify([versions, segments])).digest('hex');
    return { selection, sourceId, revision, operation, segments };
}
