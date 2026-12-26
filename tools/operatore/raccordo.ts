import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { ClinicalEntry, Patient } from '@/lib/db';
import { clinicalDayInRome } from '@/lib/clinical-date';
import { patientDiaryWorkflowState, readPatientDiaryMetadata } from '@/lib/patient-diary-metadata';
import { assessment } from '@/lib/visit-assessment';
import { IDENTIFIER_TYPES, effectiveBirthDatePrecision, identifierError, inferIdentifierType, normalizeIdentifierValue } from '@/lib/patient-identity';
import { getLockedFields, isEncryptedFieldValue, isLockedDataPlaceholder } from '@/lib/locked-field-guard';
import { isAgentId } from '@/lib/agent-cassette-crypto';
import { identita } from './anagrafica';
import type { EsitoVisita } from './raccordo-visita';

export const protocollo = 'mediflow-operatore-raccordo/1';
const persona = z.strictObject({
    nome: identita.shape.nome, cognome: identita.shape.cognome, nascita: identita.shape.nascita,
    identifier_type: z.enum(IDENTIFIER_TYPES), identifier: z.string().optional(),
}).refine(p => !identifierError(p.identifier_type, p.identifier)
    && (p.identifier_type !== 'cf' || identita.safeParse({ nome: p.nome, cognome: p.cognome, nascita: p.nascita, cf: p.identifier }).success));
const campi = z.enum(['allergies', 'active_problems', 'active_medications', 'recent_labs', 'recent_visits', 'care_flags', 'document_counts']);
const base = z.strictObject({ schema: z.literal(protocollo), expected_site_id: z.string().min(1).optional(),
    expected_archive_generation: z.string().min(1).optional() });
const lettura = base.extend({ subject_ref: z.string().regex(/^sr_[0-9a-f]{64}$/u) });
export const richiestaRaccordo = z.discriminatedUnion('op', [
    base.extend({ op: z.literal('capabilities') }),
    base.extend({ op: z.literal('resolve'), identity: persona }),
    lettura.extend({ op: z.literal('summary'), fields: z.array(campi).min(1).max(7).refine(a => new Set(a).size === a.length) }),
    lettura.extend({ op: z.literal('documents'), dal: z.iso.date(), al: z.iso.date() }).refine(r => r.dal <= r.al),
    lettura.extend({ op: z.literal('visits'), dal: z.iso.date(), al: z.iso.date() })
        .refine(r => r.dal <= r.al && Date.parse(r.al) - Date.parse(r.dal) < 31 * 86_400_000),
    lettura.extend({ op: z.literal('outcome'), visit_id: z.string().refine(isAgentId) }),
]);
type Richiesta = z.output<typeof richiestaRaccordo>;
export type Campo = z.output<typeof campi>;
export type Documento = { id: string; date: string; kind: string; sha256: string; revision: number; taint?: boolean };
export type Fonti = {
    revision: string; archive_generation: string; actor: string; key: Uint8Array;
    context(): Promise<{ site_id: string; archive_generation: string }>;
    patients(): Promise<Patient[]>;
    patient(id: string): Promise<Patient | undefined>;
    summary(p: Patient, fields: Campo[]): Promise<Partial<Record<Campo, unknown>>>;
    entries(id: string): Promise<ClinicalEntry[]>;
    documents(id: string): Promise<{ rows: Documento[]; excluded: number }>;
    outcome(p: Patient, id: string): Promise<EsitoVisita>;
};

export function leggibile(value: unknown): void {
    if (isEncryptedFieldValue(value) || isLockedDataPlaceholder(value) || getLockedFields(value).length) throw new Error('locked');
    if (value && typeof value === 'object') Object.values(value).forEach(leggibile);
}

const luogo = z.enum(['home', 'ambulatory', 'hospital']).nullable();
const deposito = z.object({ visitId: z.string().refine(isAgentId) });

function origine(entry: ClinicalEntry): 'clinician' | 'agent' | 'document' {
    const meta = readPatientDiaryMetadata(entry.metadata);
    const data = meta.value;
    const state = patientDiaryWorkflowState(data);
    if (meta.state === 'unreadable' || (state !== 'recorded' && state !== 'signed')) throw new Error('unavailable');
    if (data?.dossier !== undefined || data?.dossierAcquisition !== undefined) return 'document';
    const mode = assessment.optional().parse(data?.assessment)?.mode;
    if (mode === 'per_atti') return 'document';
    if (mode === 'remoto' || (mode === 'presenza' && (!entry.setting || entry.setting === 'home'))) throw new Error('unavailable');
    if (data?.provenance !== undefined) {
        deposito.parse(data.provenance);
        return 'agent';
    }
    if (!entry.setting && !mode) throw new Error('unavailable');
    return 'clinician';
}

function visite(rows: ClinicalEntry[], patientId: string, dal: string, al: string) {
    return rows.flatMap(entry => {
        if (entry.patientId !== patientId || entry.deletedAt || entry.type !== 'visit') return [];
        const day = clinicalDayInRome(z.date().parse(entry.date));
        if (day < dal || day > al) return [];
        leggibile(entry);
        return [{ day, setting: luogo.parse(entry.setting ?? null), origin: origine(entry) }];
    }).sort((a, b) => a.day.localeCompare(b.day));
}

function anagrafica(p: Patient) {
    return { nome: p.firstName, cognome: p.lastName, nascita: p.birthDate?.toISOString().slice(0, 10),
        identifier_type: p.identifierType ?? inferIdentifierType(p.taxCode), identifier: p.taxCode ?? '' };
}

function cerca(rows: Patient[], target: z.output<typeof persona>) {
    const type = target.identifier_type;
    const code = normalizeIdentifierValue(type, target.identifier ?? '');
    const same = (p: Patient) => p.firstName.toUpperCase() === target.nome.toUpperCase()
        && p.lastName.toUpperCase() === target.cognome.toUpperCase() && anagrafica(p).nascita === target.nascita;
    const matches = rows.filter(p => same(p) || (code && normalizeIdentifierValue(type, p.taxCode ?? '') === code));
    if (matches.length > 1) return 'ambiguous';
    const [p] = matches;
    if (!p || !p.version || !same(p) || p.isArchived || p.deletedAt || effectiveBirthDatePrecision(p) !== 'exact'
        || anagrafica(p).identifier_type !== type || (type === 'none' && p.identifierType !== 'none')
        || normalizeIdentifierValue(type, p.taxCode ?? '') !== code) return 'not_found';
    return p;
}

export async function raccordo(input: Richiesta, f: Fonti) {
    const schema = protocollo;
    try {
        const scope = await f.context();
        const { site_id, archive_generation } = scope;
        const info = { schema, ...scope };
        if (archive_generation !== f.archive_generation || (input.expected_archive_generation && input.expected_archive_generation !== archive_generation))
            return { ...info, status: 'archive_changed' };
        if (input.expected_site_id && input.expected_site_id !== site_id) return { ...info, status: 'site_changed' };
        const ref = (p: Patient) => 'sr_' + createHmac('sha256', f.key)
            .update(JSON.stringify([f.actor, site_id, archive_generation, p.id, anagrafica(p)])).digest('hex');
        const resolve = async (r: Exclude<Richiesta, { op: 'capabilities' }>) => {
            const rows = await f.patients();
            rows.forEach(p => leggibile(anagrafica(p)));
            const target = r.op === 'resolve' ? r.identity : rows.find(p => ref(p) === r.subject_ref);
            if (!target) return 'not_found';
            const identity = 'id' in target ? persona.parse(anagrafica(target)) : target;
            const found = cerca(rows, identity);
            if (typeof found === 'string') return found;
            const p = await f.patient(found.id);
            if (!p || p.id !== found.id || found.version !== p.version || ref(found) !== ref(p) || typeof cerca([p], identity) === 'string') return 'not_found';
            leggibile(p);
            return p;
        };
        const read = async () => {
            if (input.op === 'capabilities') return { ...info, revision: f.revision, capabilities: ['resolve', 'summary', 'documents', 'visits', 'outcome'], identifier_types: IDENTIFIER_TYPES };
            const p = await resolve(input);
            if (typeof p === 'string') return { ...info, status: p };
            const identifier_type = anagrafica(p).identifier_type;
            const subject = { ...info, subject_ref: ref(p), identifier_type, certainty: identifier_type === 'none' ? 'exact_demographics' : 'verified_identifier' };
            if (input.op !== 'resolve' && subject.subject_ref !== input.subject_ref) return { ...info, status: 'not_found' };
            const metadata = { ...subject, source_revision: f.revision };
            const project = async (patient: Patient) => {
                if (input.op === 'resolve') return { ...subject, status: 'matched' };
                if (input.op === 'outcome') return { ...metadata, ...await f.outcome(patient, input.visit_id) };
                if (input.op === 'visits') {
                    const visits = visite(await f.entries(patient.id), patient.id, input.dal, input.al);
                    return { ...metadata, visits, period_applied: true, coverage: ['visits'], as_of: new Date().toISOString() };
                }
                if (input.op === 'documents') {
                    const { rows, excluded } = await f.documents(patient.id);
                    const documents = rows.filter(d => d.date >= input.dal && d.date <= input.al);
                    return { ...metadata, documents, period_applied: true, excluded };
                }
                const values = await f.summary(patient, input.fields);
                const summary = Object.fromEntries(input.fields.map(field => {
                    if (values[field] === undefined) throw new Error('unavailable');
                    return [field, values[field]];
                }));
                return { ...metadata, summary, coverage: input.fields, as_of: new Date().toISOString() };
            }
            const result = await project(p);
            leggibile(result);
            const after = await resolve(input);
            if (typeof after === 'string') return { ...info, status: after };
            if (after.version !== p.version || ref(after) !== ref(p)) return { ...info, status: 'not_found' };
            return result;
        };
        const result = await read();
        const after = await f.context();
        if (after.archive_generation !== archive_generation) return { schema, status: 'archive_changed' };
        if (after.site_id !== site_id) return { schema, status: 'site_changed' };
        return result;
    } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        return { schema, status: reason === 'ARCHIVE_REPLACED' ? 'archive_changed' : reason === 'locked' ? 'locked' : 'unavailable' };
    }
}
