import { clinicalDayInRome } from './clinical-date';
import { createHash } from 'node:crypto';
import { and, eq, sql, desc } from 'drizzle-orm';
import { dbServer } from './db-server';
import { attachments, auditEvents, checkups, entries, patients, patientsToAmbulatories, therapies, prostheticPrescriptions, drugs, exemptions } from './schema';
import { assertArchiveGeneration } from './archive-generation';
import { activePatients } from './patient-lifecycle';
import { buildPatientVersionConflictPayload } from './patient-concurrency';
import { entryOperator } from './entry-write-operation';
import { readCatalogStatus } from './aifa-catalog-server';
import { getWhoCatalogStore, whoCatalogEnabled } from './reference-data/icd11-embedded-production';
import { createProstheticsCatalog, ProstheticsCatalogError } from './reference-data/prosthetics-catalog-service';
import { prepareScaleSubmission } from './scale-submission';
import { ScaleValidationError } from './scale-validation';
import { stableStringify } from './backup-artifact';
import { writeAuditEventInTransaction, type RequiredAuditContext } from './security/audit';
import { decisionId, decisionPrefix, type VisitCommit, type VisitItem, type VisitReceipt } from './visit-commit-contract';

export class VisitCommitDenied extends Error {
    constructor(readonly status: number, readonly value: { code: string; error?: string }) { super(value.code); }
    static unauthenticated() {
        return new VisitCommitDenied(401, { code: 'UNAUTHENTICATED', error: 'Sblocca MediFlow e riprova a registrare la visita.' });
    }
}

const deny = (status: number, code: string): never => { throw new VisitCommitDenied(status, { code }); };
function catalogUnavailable(kind: 'diagnosis' | 'therapy'): never {
    throw new VisitCommitDenied(422, kind === 'diagnosis'
        ? { code: 'VISIT_DIAGNOSIS_CATALOG_UNAVAILABLE', error: 'Catalogo ICD-11 non disponibile. Riprova quando il catalogo è pronto.' }
        : { code: 'VISIT_DRUG_CATALOG_UNAVAILABLE', error: 'Catalogo dei farmaci non disponibile. Riprova quando il catalogo è pronto.' });
}
const requireWrite = (result: { changes: number }) => {
    if (result.changes !== 1) throw new Error('Visit write incomplete');
};

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
type VisitSource = { patientId: string; sourceEntryId: string; date: Date; recordedBy: string | null };

function validateDiagnosis(item: Pick<Extract<VisitItem, { kind: 'diagnosis' }>, 'code' | 'description' | 'canonicalUri' | 'datasetSnapshotId'>) {
    if (!whoCatalogEnabled()) return catalogUnavailable('diagnosis');
    const catalog = getWhoCatalogStore();
    const status = catalog.status();
    if (status.state !== 'ready' || !status.manifest) return catalogUnavailable('diagnosis');
    const row = catalog.findCode(item.code);
    if (!row || row.code !== item.code || row.title !== item.description || row.uri !== item.canonicalUri
        || item.datasetSnapshotId !== 'sha256:' + status.manifest.sha256) return deny(422, 'VISIT_DIAGNOSIS_UNKNOWN');
}

function recordItem(tx: Tx, item: VisitItem, source: VisitSource) {
    const { patientId, sourceEntryId, date, recordedBy } = source;
    const identity = { id: item.id, patientId, sourceEntryId };
    switch (item.kind) {
        case 'diagnosis': return validateDiagnosis(item);
        case 'exemption': {
            const row = tx.select().from(exemptions).where(eq(exemptions.code, item.code)).get();
            if (!row || row.code !== item.code || row.description !== item.description || (row.updatedAt?.toISOString() ?? null) !== item.catalogUpdatedAt) {
                return deny(422, 'VISIT_EXEMPTION_UNKNOWN');
            }
            break;
        }
        case 'therapy': {
            const catalog = readCatalogStatus(tx);
            const manifest = catalog.manifest ?? catalog.source;
            if (catalog.state !== 'ready' || !manifest) return catalogUnavailable('therapy');
            const row = tx.select().from(drugs).where(eq(drugs.aic, item.aic)).get();
            if (!row || manifest.version !== item.catalogVersion || manifest.sha256 !== item.catalogSha256
                || row.name !== item.drugName) return deny(422, 'VISIT_DRUG_UNKNOWN');
            requireWrite(tx.insert(therapies).values({ ...identity, drugName: row.name, activePrinciple: row.activePrinciple,
                atc: row.atc, aic: row.aic, dosage: item.dosage, motivation: item.motivation, status: 'active',
                ...(item.reported ? { startDate: null, reportSource: 'patient',
                    reportedOn: clinicalDayInRome(date) } : { startDate: date }) }).run());
            break;
        }
        case 'prosthetic': {
            const snapshot = createProstheticsCatalog(dbServer.$client).snapshot(item.selection);
            if (snapshot.description !== item.catalogDescription) return deny(422, 'VISIT_DEVICE_CHANGED');
            requireWrite(tx.insert(prostheticPrescriptions).values({ ...identity, status: 'draft', category: 'standard', source: 'manual',
                catalogSnapshot: snapshot, isoCode: snapshot.code, prescribedAt: date, description: item.description,
                measures: item.measures, clinicalReason: item.clinicalReason }).run());
            break;
        }
        case 'scale':
            prepareScaleSubmission(item.scaleId, item.answers);
            requireWrite(tx.insert(entries).values({ ...identity, date, recordedBy, type: 'scale', title: item.title,
                content: item.content, metadata: item.metadata }).run());
            break;
        case 'checkup': {
            const when = new Date(item.date);
            if (!Number.isFinite(when.getTime())) return deny(400, 'VISIT_INPUT_INVALID');
            requireWrite(tx.insert(checkups).values({
                id: item.id, patientId, date: when, title: item.title,
                notes: item.notes ?? null, status: 'pending', source: 'manual', version: 1,
            }).run());
            break;
        }
    }
}

type Authority = { actorRef: string; archiveGeneration: string; ambulatoryId: string; expiresAt: number };

export function commitVisit(input: VisitCommit, patientId: string, host: Authority): VisitReceipt {
    if (input.patientId !== patientId || input.ambulatoryId !== host.ambulatoryId) return deny(404, 'PATIENT_NOT_FOUND');
    const { entryAttempt, decision } = input;
    const digest = createHash('sha256').update(stableStringify(input)).digest('hex');

    const audit: RequiredAuditContext = { archiveGeneration: host.archiveGeneration, actorRef: host.actorRef, actorType: 'user',
        sourceSurface: 'web', flags: ['auth:session'], requestId: entryAttempt };
    try {
        return dbServer.transaction(tx => {
            if (Date.now() >= host.expiresAt) throw VisitCommitDenied.unauthenticated();
            assertArchiveGeneration(tx, host.archiveGeneration);
            const patient = tx.select({ id: patients.id, isArchived: patients.isArchived, version: patients.version, updatedAt: patients.updatedAt }).from(patients)
                .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
                .where(and(eq(patients.id, patientId), activePatients(), eq(patients.isArchived, false),
                    eq(patientsToAmbulatories.ambulatoryId, host.ambulatoryId))).get();
            if (!patient) return deny(404, 'PATIENT_NOT_FOUND');
            const prior = tx.select().from(auditEvents).where(and(eq(auditEvents.requestId, entryAttempt),
                eq(auditEvents.eventType, 'visit.committed'))).get();
            const chain = decision ? tx.select({ id: entries.id }).from(entries).where(and(eq(entries.patientId, patientId),
                sql`${entries.id} GLOB ${decisionPrefix(decision.diagnosisId) + '*'}`)).orderBy(desc(entries.id)).all() : [];
            const entryId = decision ? prior?.subjectRef ?? decisionId(decision, chain.length, entryAttempt) : entryAttempt;
            const items = input.items.map(({ kind, id }) => ({ kind, id, sourceEntryId: entryId }));
            const existing = tx.select({ patientId: entries.patientId }).from(entries).where(eq(entries.id, entryId)).get();
            if (prior) {
                const metadata = JSON.parse(prior.redactedMetadata ?? '{}');
                if (prior.actorRef !== host.actorRef || existing?.patientId !== patientId || metadata.reasonCode !== digest
                    || prior.subjectRef !== entryId) return deny(409, 'VISIT_ATTEMPT_CONFLICT');
                return { entryId, items, auditEventId: prior.eventId, patientVersion: metadata.resourceVersion };
            }
            if (existing) return deny(409, 'VISIT_ATTEMPT_CONFLICT');
            if (input.expectedVersion !== patient.version) {
                throw new VisitCommitDenied(409, buildPatientVersionConflictPayload(input.expectedVersion, patientId, patient));
            }
            if (decision) {
                const latest = chain.at(0)?.id ?? null;
                if (latest !== decision.previous || (!decision.selection && (!latest || latest.includes('.revoca.')))) return deny(409, 'DIAGNOSIS_CHAIN_CHANGED');
                if (decision.selection) validateDiagnosis(decision.selection);
            }
            const recordedBy = entryOperator(tx, audit);
            const date = decision ? new Date() : new Date(input.entry.date);
            for (const attachmentId of input.attachmentIds ?? []) {
                const attachment = tx.select({ id: attachments.id }).from(attachments)
                    .where(and(eq(attachments.id, attachmentId), eq(attachments.patientId, patientId))).get();
                if (!attachment) return deny(422, 'VISIT_ATTACHMENT_UNKNOWN');
            }
            requireWrite(tx.insert(entries).values({ ...input.entry, id: entryId, patientId, date, recordedBy }).run());
            for (const item of input.items) recordItem(tx, item, { patientId, sourceEntryId: entryId, date, recordedBy });
            const patientVersion = patient.version + 1;
            requireWrite(tx.update(patients).set({ ...input.profile, updatedAt: new Date(), version: patientVersion })
                .where(and(eq(patients.id, patientId), activePatients(), eq(patients.version, patient.version))).run());
            if (Date.now() >= host.expiresAt) throw VisitCommitDenied.unauthenticated();
            const auditEventId = writeAuditEventInTransaction(tx, { ...audit, subjectType: 'entry', subjectRef: entryId,
                eventType: 'visit.committed', outcome: 'success', redactedMetadata: { resourceVersion: patientVersion, reasonCode: digest,
                    counts: items.length, flags: [...audit.flags, ...items.map(item => item.kind + ':' + item.id),
                        ...(decision ? ['diagnosis:' + entryId.split('.')[3], decision.diagnosisId] : [])] } });
            return { entryId, items, auditEventId, patientVersion };
        }, { behavior: 'immediate' });
    } catch (error) {
        if (error instanceof ScaleValidationError) return deny(422, 'VISIT_SCALE_INVALID');
        if (error instanceof ProstheticsCatalogError) return deny(error.status, error.code);
        for (const failure of [error, error instanceof Error ? error.cause : undefined]) {
            if (failure && typeof failure === 'object' && 'code' in failure
                && (failure.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || failure.code === 'SQLITE_CONSTRAINT_UNIQUE')) {
                return deny(409, 'VISIT_ITEM_CONFLICT');
            }
        }
        throw error;
    }
}
