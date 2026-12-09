import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';
import { createProstheticsCatalog, ProstheticsCatalogError } from './reference-data/prosthetics-catalog-service';
import { PROSTHETICS_WRITE_REFUSALS, type ProstheticsCatalogSelection } from './reference-data/prosthetics-catalog-contract';
import { and, desc, eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import {
    prostheticPrescriptionCreateSchema,
    prostheticPrescriptionUpdateSchema,
    type ProstheticPrescriptionCreatePayload,
    type ProstheticPrescriptionUpdatePayload,
} from './api-schemas/prescriptions';
import { dbServer, openDbServer } from './db-server';
import { readTerritorialPacks } from './territorial-pack-store';
import { territorialPackActive } from './territorial-pack-contract';
import { activePatients, ofActivePatient } from './patient-lifecycle';
import { firstUnsealedField, unsealedPrescriptionRefusal } from './unsealed-field';
import type { NetworkWriteContext } from './network-write-context';
import { buildPrescriptionVersionConflictPayload, parsePrescriptionExpectedVersion } from './prescription-concurrency';
import {
    PROSTHETIC_PRESCRIPTION_CATEGORY_SET,
    PROSTHETIC_PRESCRIPTION_SOURCE_SET,
    PROSTHETIC_PRESCRIPTION_STATUS_SET,
    isAllowedPrescriptionValue,
    optionalPrescriptionText,
    optionalPrescriptionTextForUpdate,
    parseOptionalPrescriptionDate,
    parsePrescriptionDate,
} from './prescription-domain';
import { patients, patientsToAmbulatories, prostheticPrescriptions } from './schema';
import { planProstheticStatusChange } from './clinical-status-transitions';
import {
    listChangedFields,
    auditContextFromSession,
    requestIdFromRequest,
    withAuditContextMetadata,
    writeAuditEventInTransaction,
    type AuditEventType,
    type AuditRedactedMetadata,
} from './security/audit';
import type { ServerSession } from './security/server-session';

export const NETWORK_PROSTHETIC_PRESCRIPTION_READ_CAPABILITY = 'network.replica.readonly-prosthetic-prescriptions';
export const NETWORK_PROSTHETIC_PRESCRIPTION_WRITE_CAPABILITY = 'network.replica.write-prosthetic-prescriptions';

export function readProstheticsCatalog(query: string) {
    const service = createProstheticsCatalog(dbServer.$client);
    if (service.status().count === 0) return null;
    const result = service.search(query);
    return { rows: result.entries.slice(0, 20).map(row => ({
        codeSystem: row.codeSystem, code: row.code, description: row.description,
        version: row.version, source: row.source, scope: row.scope,
    })), truncated: result.truncated || result.entries.length > 20 };
}

type MutationResponse =
    | { status: 200; value: { success: true } }
    | { status: 201; value: { id: string; version: number } }
    | { status: 400 | 401 | 403 | 404 | 409 | 412 | 422; value: Record<string, unknown> };

type HostContext = {
    request: Request;
    session: ServerSession;
};

type NetworkPatientContext = NetworkWriteContext & {
    patientId: string;
};

type NetworkPrescriptionContext = NetworkWriteContext & {
    prescriptionId: string;
};

function prostheticsWriteDenial(): MutationResponse | null {
    const db = openDbServer();
    if (territorialPackActive(readTerritorialPacks(db), 'lom')) return null;
    const catalog = db.prepare(`SELECT 1 FROM prosthetics_catalog_entries e
        JOIN prosthetics_catalog_sources s ON s.id = e.source_id
        WHERE trim(s.name) <> '' AND trim(s.authority) <> '' LIMIT 1`).get();
    if (catalog) return null;
    return { status: 412, value: { code: 'PROSTHETICS_CATALOG_REQUIRED', error: PROSTHETICS_WRITE_REFUSALS.CATALOG_REQUIRED } };
}

function hasOwn(input: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(input, key);
}

function badRequest(error: string): MutationResponse {
    return { status: 400, value: { error } };
}

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];

function activeParentExists(tx: Tx, patientId: string): boolean {
    return Boolean(tx.select({ id: patients.id }).from(patients)
        .where(and(eq(patients.id, patientId), activePatients())).get());
}

function patientIsInScope(
    tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
    patientId: string,
    scopeAmbulatoryId: string
): boolean {
    const row = tx.select({ patientId: patientsToAmbulatories.patientId })
        .from(patientsToAmbulatories)
        .where(and(eq(patientsToAmbulatories.patientId, patientId), eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId)))
        .get();
    return Boolean(row);
}

function normalizeCreate(
    body: ProstheticPrescriptionCreatePayload
): { ok: true; values: typeof prostheticPrescriptions.$inferInsert } | { ok: false; error: string } {
    const patientId = optionalPrescriptionText(body.patientId);
    const description = optionalPrescriptionText(body.description);
    const prescribedAt = parsePrescriptionDate(body.prescribedAt);
    const status = optionalPrescriptionText(body.status) ?? 'prescribed';
    const category = optionalPrescriptionText(body.category) ?? 'standard';
    const source = optionalPrescriptionText(body.source) ?? 'manual';

    if (!patientId || !description || !prescribedAt) return { ok: false, error: 'Missing required prosthetic prescription fields' };
    if (!isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_STATUS_SET, status) || !isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_CATEGORY_SET, category) || !isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_SOURCE_SET, source)) {
        return { ok: false, error: 'Unsupported prosthetic prescription status, category, or source' };
    }

    return {
        ok: true,
        values: {
            id: optionalPrescriptionText(body.id) ?? uuidv4(),
            patientId,
            prescribedAt,
            status,
            category,
            isoCode: optionalPrescriptionText(body.isoCode),
            description,
            measures: optionalPrescriptionText(body.measures),
            clinicalReason: optionalPrescriptionText(body.clinicalReason),
            regionalPrescriptionId: optionalPrescriptionText(body.regionalPrescriptionId),
            supplier: optionalPrescriptionText(body.supplier),
            // WUL-800: solo una voce collaudata ha la data del collaudo, e la ha sempre.
            collaudoAt: status === 'tested' ? parsePrescriptionDate(body.collaudoAt) ?? new Date() : null,
            collaudoOutcome: optionalPrescriptionText(body.collaudoOutcome),
            source,
            documentRefs: optionalPrescriptionText(body.documentRefs),
            notes: optionalPrescriptionText(body.notes),
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    };
}

function normalizeUpdate(
    body: ProstheticPrescriptionUpdatePayload
): { ok: true; values: Partial<typeof prostheticPrescriptions.$inferInsert> } | { ok: false; error: string } {
    const updateData: Partial<typeof prostheticPrescriptions.$inferInsert> = { updatedAt: new Date() };
    const nullableTextFields = ['isoCode', 'measures', 'clinicalReason', 'regionalPrescriptionId', 'supplier', 'collaudoOutcome', 'documentRefs', 'notes'] as const;

    for (const field of nullableTextFields) {
        if (hasOwn(body, field)) updateData[field] = optionalPrescriptionTextForUpdate(body[field]) as never;
    }

    const prescribedAt = parseOptionalPrescriptionDate(body.prescribedAt);
    if (prescribedAt instanceof Date) updateData.prescribedAt = prescribedAt;
    const collaudoAt = parseOptionalPrescriptionDate(body.collaudoAt);
    if (collaudoAt instanceof Date || collaudoAt === null) updateData.collaudoAt = collaudoAt;

    const description = optionalPrescriptionTextForUpdate(body.description);
    if (hasOwn(body, 'description')) {
        if (!description) return { ok: false, error: 'Description cannot be empty' };
        updateData.description = description;
    }

    const status = optionalPrescriptionTextForUpdate(body.status);
    if (hasOwn(body, 'status')) {
        if (!isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_STATUS_SET, status)) return { ok: false, error: 'Unsupported prosthetic prescription status' };
        updateData.status = status;
    }

    const category = optionalPrescriptionTextForUpdate(body.category);
    if (hasOwn(body, 'category')) {
        if (!isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_CATEGORY_SET, category)) return { ok: false, error: 'Unsupported prosthetic prescription category' };
        updateData.category = category;
    }

    const source = optionalPrescriptionTextForUpdate(body.source);
    if (hasOwn(body, 'source')) {
        if (!isAllowedPrescriptionValue(PROSTHETIC_PRESCRIPTION_SOURCE_SET, source)) return { ok: false, error: 'Unsupported prosthetic prescription source' };
        updateData.source = source;
    }

    return { ok: true, values: updateData };
}

function applyCatalogSelection(values: Partial<typeof prostheticPrescriptions.$inferInsert>, selection: ProstheticsCatalogSelection | null | undefined): MutationResponse | null {
    if (selection === undefined) return null;
    if (selection === null) { values.catalogSnapshot = null; return null; }
    try { values.catalogSnapshot = createProstheticsCatalog(dbServer.$client).snapshot(selection); return null; }
    catch (error) {
        if (error instanceof ProstheticsCatalogError) return { status: 412, value: { error: error.message, code: error.code } };
        throw error;
    }
}

function selectConflictSnapshot(tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0], id: string) {
    return tx.select({
        id: prostheticPrescriptions.id,
        patientId: prostheticPrescriptions.patientId,
        version: prostheticPrescriptions.version,
        updatedAt: prostheticPrescriptions.updatedAt,
    }).from(prostheticPrescriptions).where(eq(prostheticPrescriptions.id, id)).get() ?? null;
}

/* audit actor and surface derive from admitted context, never request headers. */
function prostheticAuditInput(
    context: HostContext | NetworkWriteContext,
    surface: 'host' | 'network',
    eventType: AuditEventType,
    subjectRef: string,
    metadata?: AuditRedactedMetadata | null,
) {
    const actor = auditContextFromSession(context.session);
    const flags = surface === 'network'
        ? [...(metadata?.flags ?? []), 'auth:paired-client', `paired-client:${(context as NetworkWriteContext).pairedClient.clientId}`, 'scope:ambulatory']
        : metadata?.flags;
    return {
        eventType, outcome: 'success' as const,
        archiveGeneration: actor.archiveGeneration,
        actorType: surface === 'network' ? 'user' as const : actor.actorType,
        actorRef: surface === 'network' ? context.session.userId : actor.actorRef,
        subjectType: 'prosthetic_prescription' as const, subjectRef,
        sourceSurface: surface === 'network' ? 'native' as const : actor.sourceSurface,
        requestId: requestIdFromRequest(context.request),
        redactedMetadata: surface === 'network'
            ? { ...(metadata ?? {}), flags }
            : withAuditContextMetadata(actor, metadata),
    };
}

export async function listProstheticPrescriptions(patientId: string | null) {
    return dbServer.select().from(prostheticPrescriptions)
        .where(and(ofActivePatient(prostheticPrescriptions.patientId), patientId ? eq(prostheticPrescriptions.patientId, patientId) : undefined))
        .orderBy(desc(prostheticPrescriptions.prescribedAt));
}

export async function listNetworkScopedProstheticPrescriptions(patientId: string, scopeAmbulatoryId: string) {
    const rows = await dbServer.select({ item: prostheticPrescriptions })
        .from(prostheticPrescriptions)
        .innerJoin(patientsToAmbulatories, eq(prostheticPrescriptions.patientId, patientsToAmbulatories.patientId))
        .where(and(eq(prostheticPrescriptions.patientId, patientId), eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(prostheticPrescriptions.patientId)))
        .orderBy(desc(prostheticPrescriptions.prescribedAt));
    return rows.map((row) => row.item);
}

export async function createHostProstheticPrescription(context: HostContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const refused = rejectLockedFieldWrite('prosthetic_prescriptions', rawBody);
    if (refused) return refused;
    const parsed = prostheticPrescriptionCreateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    const normalized = normalizeCreate(parsed.data);
    if (!normalized.ok) return badRequest(normalized.error);

    return dbServer.transaction((tx): MutationResponse => {
        const catalogDenial = prostheticsWriteDenial();
        if (catalogDenial) return catalogDenial;
        if (!activeParentExists(tx, normalized.values.patientId)) return { status: 404, value: { error: 'Patient not found' } };
        if (tx.select({ id: prostheticPrescriptions.id }).from(prostheticPrescriptions)
            .where(eq(prostheticPrescriptions.id, normalized.values.id)).get()) {
            return { status: 409, value: { error: 'Prescription ID already exists' } };
        }
        const selectionError = applyCatalogSelection(normalized.values, parsed.data.catalogSelection);
        if (selectionError) return selectionError;
        const inserted = tx.insert(prostheticPrescriptions).values(normalized.values).run();
        if (inserted.changes !== 1) throw new Error('Prosthetic prescription create did not write exactly one row');
        writeAuditEventInTransaction(tx, prostheticAuditInput(context, 'host', 'prosthetic.prescription.created', normalized.values.id, {
            changedFields: [...new Set([...listChangedFields(rawBody, ['id']), ...(normalized.values.status === 'tested' ? ['collaudoAt'] : [])])],
            flags: [`source:${normalized.values.source}`, `status:${normalized.values.status}`, `category:${normalized.values.category}`],
            resourceVersion: 1,
        }));
        return { status: 201, value: { id: normalized.values.id, version: 1 } };
    }, { behavior: 'immediate' });
}

export async function updateHostProstheticPrescription(context: HostContext & { id: string }, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const parsed = prostheticPrescriptionUpdateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateProstheticPrescription(context, parsed.data, 'host');
}

async function updateProstheticPrescription(
    context: (HostContext | NetworkWriteContext) & { id: string },
    body: ProstheticPrescriptionUpdatePayload,
    surface: 'host' | 'network'
): Promise<MutationResponse> {
    const expectedVersion = parsePrescriptionExpectedVersion(body.version);
    if (expectedVersion === null) return badRequest('Version is required');
    const unread = rejectUnreadFieldWrite('prosthetic_prescriptions', body, context.request, context.id);
    if (unread) return unread;
    const normalized = normalizeUpdate(body);
    if (!normalized.ok) return badRequest(normalized.error);

    const authorizeCommit = surface === 'network' ? await prepareNetworkPatientCommitGuard(context as NetworkWriteContext, NETWORK_PROSTHETIC_PRESCRIPTION_WRITE_CAPABILITY) : null;
    const commit = dbServer.transaction((tx): MutationResponse => {
        const denial = authorizeCommit?.(tx);
        if (denial) return denial;
        const catalogDenial = prostheticsWriteDenial();
        if (catalogDenial) return catalogDenial;
        const existing = surface === 'network'
            ? tx.select({ item: prostheticPrescriptions }).from(prostheticPrescriptions)
                .innerJoin(patientsToAmbulatories, eq(prostheticPrescriptions.patientId, patientsToAmbulatories.patientId))
                .where(and(eq(prostheticPrescriptions.id, context.id), eq(patientsToAmbulatories.ambulatoryId, (context as NetworkWriteContext).scopeAmbulatoryId))).get()?.item
            : tx.select().from(prostheticPrescriptions).where(eq(prostheticPrescriptions.id, context.id)).get();
        if (!existing) return { status: 404, value: { error: surface === 'host' ? 'Prosthetic prescription not found' : 'Not found' } };
        if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== expectedVersion) return { status: 409, value: buildPrescriptionVersionConflictPayload(
            'prosthetic_prescription', expectedVersion, context.id, selectConflictSnapshot(tx, context.id)) };

        // WUL-800: passaggio di stato e collaudo coerenti, prima di qualunque scrittura.
        const plan = planProstheticStatusChange(
            { status: existing.status, collaudoAt: existing.collaudoAt ?? null },
            { status: normalized.values.status, collaudoAt: normalized.values.collaudoAt },
            normalized.values.updatedAt ?? new Date());
        if (!plan.ok) return plan.denial;
        const values = plan.collaudo ? { ...normalized.values, ...plan.collaudo } : normalized.values;
        const changedFields = [...new Set([...listChangedFields(body as Record<string, unknown>, ['version']), ...Object.keys(plan.collaudo ?? {})])];

        const selectionError = applyCatalogSelection(values, body.catalogSelection);
        if (selectionError) return selectionError;
        const updateResult = tx.update(prostheticPrescriptions)
            .set({ ...values, version: expectedVersion + 1 })
            .where(and(eq(prostheticPrescriptions.id, context.id), eq(prostheticPrescriptions.version, expectedVersion)))
            .run();
        if (updateResult.changes !== 1) throw new Error('Prosthetic prescription update did not write exactly one row');
        writeAuditEventInTransaction(tx, prostheticAuditInput(context, surface, 'prosthetic.prescription.updated', context.id, {
            changedFields,
            resourceVersion: expectedVersion + 1,
        }));
        return { status: 200, value: { success: true } };
    }, { behavior: 'immediate' });
    return commit;
}

export async function deleteHostProstheticPrescription(context: HostContext & { id: string }, expectedVersion: number): Promise<MutationResponse> {
    const commit = dbServer.transaction((tx): MutationResponse => {
        const catalogDenial = prostheticsWriteDenial();
        if (catalogDenial) return catalogDenial;
        const existing = selectConflictSnapshot(tx, context.id);
        if (!existing) return { status: 404, value: { error: 'Prosthetic prescription not found' } };
        if (!activeParentExists(tx, existing.patientId)) return { status: 404, value: { error: 'Not found' } };
        if (existing.version !== expectedVersion) return { status: 409, value: buildPrescriptionVersionConflictPayload('prosthetic_prescription', expectedVersion, context.id, existing) };

        const deleteResult = tx.delete(prostheticPrescriptions)
            .where(and(eq(prostheticPrescriptions.id, context.id), eq(prostheticPrescriptions.version, expectedVersion)))
            .run();
        if (deleteResult.changes !== 1) throw new Error('Prosthetic prescription delete did not remove exactly one row');
        writeAuditEventInTransaction(tx, prostheticAuditInput(context, 'host', 'prosthetic.prescription.deleted', context.id,
            { resourceVersion: expectedVersion }));
        return { status: 200, value: { success: true } };
    }, { behavior: 'immediate' });
    return commit;
}

export async function createNetworkScopedProstheticPrescription(context: NetworkPatientContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('prosthetic_prescriptions', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    const parsed = prostheticPrescriptionCreateSchema.safeParse({ ...rawBody, patientId: context.patientId });
    if (!parsed.success) return badRequest('Payload non valido');
    const normalized = normalizeCreate(parsed.data);
    if (!normalized.ok) return badRequest(normalized.error);

    const authorizeCommit = await prepareNetworkPatientCommitGuard(context as NetworkWriteContext, NETWORK_PROSTHETIC_PRESCRIPTION_WRITE_CAPABILITY);
    const commit = dbServer.transaction((tx): MutationResponse => {
        const denial = authorizeCommit?.(tx);
        if (denial) return denial;
        const catalogDenial = prostheticsWriteDenial();
        if (catalogDenial) return catalogDenial;
        if (!activeParentExists(tx, context.patientId) || !patientIsInScope(tx, context.patientId, context.scopeAmbulatoryId)) return { status: 404, value: { error: 'Not found' } };
        if (tx.select({ id: prostheticPrescriptions.id }).from(prostheticPrescriptions)
            .where(eq(prostheticPrescriptions.id, normalized.values.id)).get()) {
            return { status: 409, value: { error: 'Prescription ID already exists' } };
        }
        const selectionError = applyCatalogSelection(normalized.values, parsed.data.catalogSelection);
        if (selectionError) return selectionError;
        const inserted = tx.insert(prostheticPrescriptions).values(normalized.values).run();
        if (inserted.changes !== 1) throw new Error('Prosthetic prescription create did not write exactly one row');
        writeAuditEventInTransaction(tx, prostheticAuditInput(context, 'network', 'prosthetic.prescription.created', normalized.values.id,
            { changedFields: [...new Set([...listChangedFields(rawBody, ['id']), ...(normalized.values.status === 'tested' ? ['collaudoAt'] : [])])], resourceVersion: 1 }));
        return { status: 201, value: { id: normalized.values.id, version: 1 } };
    }, { behavior: 'immediate' });
    return commit;
}

export async function updateNetworkScopedProstheticPrescription(context: NetworkPrescriptionContext, rawBody: Record<string, unknown>): Promise<MutationResponse> {
    const unsealed = firstUnsealedField('prosthetic_prescriptions', rawBody);
    if (unsealed) return unsealedPrescriptionRefusal(unsealed);
    const parsed = prostheticPrescriptionUpdateSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Payload non valido');
    return updateProstheticPrescription({ ...context, id: context.prescriptionId }, parsed.data, 'network');
}
