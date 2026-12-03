import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { admitsFact, fact, MAX_FACTS, type CatalogContains, type DesktopSelection, type ReleaseRequest, type VisitSegment } from './release-contract';

export const webSource = z.strictObject({
    patientId: z.string().min(1).max(256), patientVersion: z.int().positive(),
    diagnoses: z.array(z.strictObject({ code: z.string().max(16), day: z.int().nullable() })).max(256).nullable(),
    approved: z.array(z.int().min(0).max(31)).max(32).optional(),
    page: z.int().min(0).max(1000), documentId: z.string().min(1).max(256).nullable(),
});
export type WebSource = z.infer<typeof webSource>;
type Fact = z.infer<typeof fact>;
type Segment = { kind: 'patient_fact'; factId: string; reporters: []; subjectId: string; dayOffset: number; value: Fact }
    | { kind: 'unrepresented' };
type Operation = ReleaseRequest['operation'];

export function readDesktopSection(db: Database.Database, selection: DesktopSelection, input: WebSource,
    operation: Operation, catalog: CatalogContains, today: number,
    visit?: { sourceId: string; segments: VisitSegment[]; recording?: { ref: string; unrepresented: boolean } }) {
    const patient = db.prepare('SELECT version FROM patients WHERE id=? AND deleted_at IS NULL AND NOT is_archived').get(selection.patientId) as { version: number } | undefined;
    if (input.patientId !== selection.patientId || patient?.version !== input.patientVersion) throw new Error('source_unavailable');
    const pageSize = MAX_FACTS - 1;
    const segments: Segment[] = [];
    const versions: unknown[] = [patient.version, input.page, operation, input.documentId];
    let partial = false;
    function append(id: string, day: number | null, value: unknown) {
        const parsed = fact.safeParse(value);
        if (!parsed.success || !admitsFact(parsed.data, operation, catalog) || day === null
            || day - today < -3650 || day - today > 365) { partial = true; return; }
        segments.push({ kind: 'patient_fact', subjectId: input.patientId, factId: id, reporters: [],
            dayOffset: day - today, value: parsed.data });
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
            measurements: 'SELECT id,version,observed_at AS at,code_system,unit_system,code,unit_code,value FROM observations',
            therapies: 'SELECT id,version,start_date AS at,atc,status,dosage FROM therapies',
            checkups: 'SELECT id,version,date AS at,status FROM checkups',
        };
        const sections = operation === 'history' ? ['diagnoses', 'therapies', 'checkups', 'measurements'] as const : [operation] as const;
        partial = operation === 'history' || (operation === 'diagnoses' && input.diagnoses === null);
        let skip = input.page * pageSize;
        let remaining = pageSize;
        for (const section of sections) {
            if (section === 'diagnoses') {
                const start = skip;
                const page = diagnoses.slice(start, start + remaining);
                page.forEach((dx, index) => append('dx-' + (start + index), dx.day, { kind: 'diagnosis', icd11: dx.code, status: 'present' }));
                remaining -= page.length;
                skip = Math.max(0, skip - diagnoses.length);
                if (diagnoses.length > start + page.length) partial = true;
                continue;
            }
            const query = queries[section] + ' WHERE patient_id=? AND deleted_at IS NULL';
            if (skip > 0) {
                const count = db.prepare('SELECT COUNT(*) FROM (' + query + ')').pluck().get(input.patientId) as number;
                if (skip >= count) { skip -= count; continue; }
            }
            const rows = db.prepare(query + ' ORDER BY at DESC,id LIMIT ? OFFSET ?').all(input.patientId, remaining + 1, skip) as {
                id: string; version: number; at: number; code_system: string; unit_system: string; code: string;
                unit_code: string; value: string; atc: string; status: string; dosage: string }[];
            skip = 0;
            const page = rows.slice(0, remaining);
            remaining -= page.length;
            if (rows.length > page.length) partial = true;
            for (const row of page) {
                const factId = section + '-' + row.id;
                versions.push([factId, row.version]);
                const day = Math.floor(row.at / 86400);
                if (section === 'measurements') {
                    if (row.code_system !== 'LOINC' || row.unit_system !== 'UCUM' || !/^\d+(?:[.,]\d{1,3})?$/u.test(row.value)) { partial = true; continue; }
                    append(factId, day, { kind: 'measurement', loinc: row.code, value: Number(row.value.replace(',', '.')), unit: row.unit_code });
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
