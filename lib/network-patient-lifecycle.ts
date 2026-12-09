import { rejectLockedFieldWrite } from './locked-field-write-admission';
import { rejectUnreadFieldWrite } from './locked-field-read-proof';
import { findPatientIdentifierConflict, hasPatientIdentifierConflict, PATIENT_IDENTIFIER_DUPLICATE } from './patient-identifier-conflict';
import { archiveGenerationForSession } from './security/archive-session-generation';
import { canIncrementVersion } from './version-concurrency';
import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull } from 'drizzle-orm';
import { dbServer } from './db-server';
import { buildPatientVersionConflictPayload, parseExpectedVersion } from './patient-concurrency';
import {
    activePatients,
    buildPatientRestoreValues,
    buildPatientTombstoneValues,
} from './patient-lifecycle';
import { normalizePatientCreateInput } from './patient-write-normalization';
import { patients, patientRetiredIds, patientsToAmbulatories } from './schema';
import {
    NETWORK_FORBIDDEN_PATIENT_WRITE_FIELDS,
} from './network-patient-write';
import { requestIdFromRequest, writeAuditEventInTransaction } from './security/audit';
import type { NetworkWriteContext } from './network-write-context';
import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';
import { unsealedPatientProfileRefusal } from './unsealed-field';

export const NETWORK_PATIENT_LIFECYCLE_CAPABILITY = 'network.replica.write-patient-lifecycle';

type NetworkPatientLifecycleContext = NetworkWriteContext & {
    patientId: string;
};

type NetworkPatientLifecycleResponse =
    | { status: 200 | 201; value: { id: string; version: number } }
    | { status: 400 | 401 | 403 | 404 | 409; value: Record<string, unknown> };

type PatientLifecycleSnapshot = {
    id: string;
    version: number;
    updatedAt: Date | string | number | null;
    isArchived: boolean | null;
};

/* required lifecycle audit shares the authoritative SQLite transaction. */
function writeNetworkLifecycleAudit(
    tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
    context: NetworkWriteContext,
    patientId: string,
    eventType: 'patient.created' | 'patient.deleted' | 'patient.restored',
    resourceVersion: number,
): void {
    writeAuditEventInTransaction(tx, {
        eventType,
        outcome: 'success',
        archiveGeneration: archiveGenerationForSession(context.session), actorType: 'user',
        actorRef: context.session.userId,
        subjectType: 'patient',
        subjectRef: patientId,
        sourceSurface: 'native',
        requestId: requestIdFromRequest(context.request),
        redactedMetadata: {
            resourceVersion,
            flags: [
                'auth:paired-client',
                `paired-client:${context.pairedClient.clientId}`,
                'scope:ambulatory',
            ],
        },
    });
}

const NETWORK_CREATE_SENSITIVE_FIELDS = [
    'address',
    'phone',
    'caregiver',
    'exemptions',
    'diagnoses',
    'allergies',
    'statusReason',
    'notes',
    'archiveReason',
    'archiveNote',
] as const;

const NETWORK_CREATE_SERVER_CONTROLLED_FIELDS = [
    'version',
    'createdAt',
    'updatedAt',
    'isArchived',
    'deletedAt',
] as const;

function hasOwn(input: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(input, key);
}

// A sealed field is the two-segment envelope the client crypto emits,
// `ENC:<base64 iv>:<base64 ciphertext>` (lib/db.ts encryptFields). A keyless
// host cannot verify the encryption, but it MUST reject values that only look
// sealed by prefix: `ENC:["patient-id"]` (raw JSON) or `ENC: +39 333...` (free
// text) would otherwise land plaintext in a column contracted to hold opaque
// ciphertext. The anchored pattern requires two non-empty base64 segments, so
// accidental plaintext (brackets, quotes, spaces, hyphens) is rejected.
const SEALED_FIELD_ENVELOPE_PATTERN = /^ENC:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/;

export function isSealedValue(value: unknown): boolean {
    return typeof value === 'string' && SEALED_FIELD_ENVELOPE_PATTERN.test(value);
}

function hasRequiredString(value: unknown): boolean {
    return typeof value === 'string' && value.trim().length > 0;
}

export function validateNetworkPatientCreateBody(
    body: Record<string, unknown>,
    scopeAmbulatoryId: string
): { ok: true } | { ok: false; status: 400 | 403; value: Record<string, unknown> } {
    for (const field of NETWORK_FORBIDDEN_PATIENT_WRITE_FIELDS) {
        if (hasOwn(body, field)) {
            return {
                ok: false,
                status: 403,
                value: { error: 'Network patient write boundary excludes AI fields' },
            };
        }
    }

    for (const field of NETWORK_CREATE_SERVER_CONTROLLED_FIELDS) {
        if (hasOwn(body, field)) {
            return {
                ok: false,
                status: 400,
                value: { error: 'Network create excludes server-controlled fields' },
            };
        }
    }

    if (hasOwn(body, 'ambulatoryId') && body.ambulatoryId !== scopeAmbulatoryId) {
        return {
            ok: false,
            status: 403,
            value: { error: 'Network scope violation' },
        };
    }

    const refused = rejectLockedFieldWrite('patients', body);
    if (refused) return { ok: false, ...refused };

    for (const field of NETWORK_CREATE_SENSITIVE_FIELDS) {
        const value = body[field];
        if (value !== undefined && value !== null && !isSealedValue(value)) {
            return { ok: false, ...unsealedPatientProfileRefusal(field, 'create') };
        }
    }

    if (!hasRequiredString(body.firstName) || !hasRequiredString(body.lastName) || (body.identifierType !== 'none' && !hasRequiredString(body.taxCode))) {
        return {
            ok: false,
            status: 400,
            value: { error: 'Missing required fields' },
        };
    }

    return { ok: true };
}

export function validateNetworkDeletionReason(
    deletionReason: unknown
): { ok: true } | { ok: false; status: 400; value: { error: string } } {
    if (deletionReason === undefined || deletionReason === null) return { ok: true };
    if (isSealedValue(deletionReason)) return { ok: true };
    return {
        ok: false,
        status: 400,
        value: { error: 'Network delete requires a sealed deletion reason' },
    };
}

function selectActivePatientSnapshot(
    tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
    patientId: string
): PatientLifecycleSnapshot | null {
    const current = tx
        .select({
            id: patients.id,
            version: patients.version,
            updatedAt: patients.updatedAt,
            isArchived: patients.isArchived,
        })
        .from(patients)
        .where(and(eq(patients.id, patientId), activePatients()))
        .get();

    return current ?? null;
}

function selectTombstonedPatientSnapshot(
    tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
    patientId: string
): PatientLifecycleSnapshot | null {
    const current = tx
        .select({
            id: patients.id,
            version: patients.version,
            updatedAt: patients.updatedAt,
            isArchived: patients.isArchived,
        })
        .from(patients)
        .where(and(eq(patients.id, patientId), isNotNull(patients.deletedAt)))
        .get();

    return current ?? null;
}

export async function createNetworkScopedPatient(
    context: NetworkWriteContext,
    body: Record<string, unknown>
): Promise<NetworkPatientLifecycleResponse> {
    const boundaryError = validateNetworkPatientCreateBody(body, context.scopeAmbulatoryId);
    if (!boundaryError.ok) return boundaryError;

    const normalized = normalizePatientCreateInput(body, {
        id: randomUUID,
        ambulatoryId: context.scopeAmbulatoryId,
    });
    if (!normalized.ok) {
        return { status: 400, value: { error: normalized.error } };
    }

    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
    const denied = dbServer.transaction((tx) => {
        const denied = authorizeCommit(tx);
        if (denied) return denied;
        if (tx.select({ id: patientRetiredIds.id }).from(patientRetiredIds).where(eq(patientRetiredIds.id, normalized.values.id)).get()
            || tx.select({ id: patients.id }).from(patients).where(eq(patients.id, normalized.values.id)).get()) {
            return { status: 409 as const, value: { error: 'Patient create conflict' } };
        }
        if (hasPatientIdentifierConflict(tx, { ...normalized.values, identifierType: normalized.values.identifierType ?? 'cf' })) return { status: 409 as const, value: PATIENT_IDENTIFIER_DUPLICATE };
        tx.insert(patients).values(normalized.values).run();
        tx.insert(patientsToAmbulatories)
            .values({
                patientId: normalized.values.id,
                ambulatoryId: context.scopeAmbulatoryId,
            })
            .onConflictDoNothing()
            .run();
        writeNetworkLifecycleAudit(tx, context, normalized.values.id, 'patient.created', 1);
        return undefined;
    }, { behavior: 'immediate' });
    if (denied) return denied;

    return { status: 201, value: { id: normalized.values.id, version: 1 } };
}

export async function deleteNetworkScopedPatient(
    context: NetworkPatientLifecycleContext,
    body: Record<string, unknown>
): Promise<NetworkPatientLifecycleResponse> {
    const expectedVersion = parseExpectedVersion(body.version);
    if (expectedVersion === null) {
        return { status: 400, value: { error: 'Version is required' } };
    }

    const reasonError = validateNetworkDeletionReason(body.deletionReason);
    if (!reasonError.ok) return reasonError;

    const deletionReason = typeof body.deletionReason === 'string' ? body.deletionReason : 'paired-delete';
    const nextVersion = expectedVersion + 1;

    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
    const commit = dbServer.transaction((tx): NetworkPatientLifecycleResponse => {
        const denied = authorizeCommit(tx) ?? rejectUnreadFieldWrite('patients', body, context.request, context.patientId);
        if (denied) return denied;
        const existing = tx
            .select({ patient: patients })
            .from(patients)
            .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
            .where(and(
                eq(patients.id, context.patientId),
                eq(patientsToAmbulatories.ambulatoryId, context.scopeAmbulatoryId),
                activePatients(),
            ))
            .get();

        if (!existing) {
            return { status: 404, value: { error: 'Not found' } };
        }

        if (existing.patient.version !== expectedVersion || !canIncrementVersion(existing.patient.version)) return {
            status: 409, value: buildPatientVersionConflictPayload(expectedVersion, context.patientId, existing.patient),
        };

        const updateResult = tx
            .update(patients)
            .set(buildPatientTombstoneValues(expectedVersion, deletionReason))
            .where(and(eq(patients.id, context.patientId), eq(patients.version, expectedVersion), activePatients()))
            .run();

        if (updateResult.changes === 0) {
            return {
                status: 409,
                value: buildPatientVersionConflictPayload(
                    expectedVersion,
                    context.patientId,
                    selectActivePatientSnapshot(tx, context.patientId),
                ),
            };
        }

        writeNetworkLifecycleAudit(tx, context, context.patientId, 'patient.deleted', nextVersion);
        return { status: 200, value: { id: context.patientId, version: nextVersion } };
    }, { behavior: 'immediate' });

    if (commit.status !== 200) return commit;

    return commit;
}

export async function restoreNetworkScopedPatient(
    context: NetworkPatientLifecycleContext,
    body: Record<string, unknown>
): Promise<NetworkPatientLifecycleResponse> {
    const expectedVersion = parseExpectedVersion(body.version);
    if (expectedVersion === null) {
        return { status: 400, value: { error: 'Version is required' } };
    }

    const nextVersion = expectedVersion + 1;
    const authorizeCommit = await prepareNetworkPatientCommitGuard(context, NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
    const commit = dbServer.transaction((tx): NetworkPatientLifecycleResponse => {
        const denied = authorizeCommit(tx);
        if (denied) return denied;
        const existing = tx
            .select({ patient: patients })
            .from(patients)
            .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
            .where(and(
                eq(patients.id, context.patientId),
                eq(patientsToAmbulatories.ambulatoryId, context.scopeAmbulatoryId),
                isNotNull(patients.deletedAt),
            ))
            .get();

        if (!existing) {
            return { status: 404, value: { error: 'Not found' } };
        }

        if (existing.patient.version !== expectedVersion || !canIncrementVersion(existing.patient.version)) return {
            status: 409, value: buildPatientVersionConflictPayload(expectedVersion, context.patientId, existing.patient),
        };

        const conflict = findPatientIdentifierConflict(tx, [existing.patient], { visibleAmbulatoryId: context.scopeAmbulatoryId });
        if (conflict) return { status: 409, value: conflict };

        const updateResult = tx
            .update(patients)
            .set(buildPatientRestoreValues(expectedVersion))
            .where(and(eq(patients.id, context.patientId), eq(patients.version, expectedVersion), isNotNull(patients.deletedAt)))
            .run();

        if (updateResult.changes === 0) {
            return {
                status: 409,
                value: buildPatientVersionConflictPayload(
                    expectedVersion,
                    context.patientId,
                    selectTombstonedPatientSnapshot(tx, context.patientId),
                ),
            };
        }

        writeNetworkLifecycleAudit(tx, context, context.patientId, 'patient.restored', nextVersion);
        return { status: 200, value: { id: context.patientId, version: nextVersion } };
    }, { behavior: 'immediate' });

    if (commit.status !== 200) return commit;

    return commit;
}
