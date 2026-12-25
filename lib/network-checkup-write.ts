import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';
import { archiveGenerationForSession } from './security/archive-session-generation';
import { checkupCreateIdSchema } from './api-schemas/clinical-writes';
/* paired checkup boundary preserves current capability, normalization and ENC semantics. */
import { v4 as uuidv4 } from 'uuid';
import { listChangedFields, requestIdFromRequest } from './security/audit';
import { normalizeCheckupCreateInput, normalizeCheckupUpdateInput } from './api-v1-clinical-write-normalization';
import type { NetworkWriteContext } from './network-write-context';
import { parseExpectedVersion } from './version-concurrency';
import { isSealedValue, validateNetworkDeletionReason } from './network-patient-lifecycle';
import { createCheckupOperation, updateCheckupOperation } from './checkup-write-operation';

export const NETWORK_CHECKUP_WRITE_CAPABILITY = 'network.replica.write-checkups';

type NetworkCheckupMutationResponse = { status: 200 | 201 | 400 | 401 | 403 | 404 | 409; value: Record<string, unknown> };

type NetworkCheckupMutationContext = NetworkWriteContext & { patientId: string };
type NetworkCheckupUpdateContext = NetworkCheckupMutationContext & { checkupId: string };

const NETWORK_FORBIDDEN_CHECKUP_WRITE_FIELDS = new Set([
    'aiSummary',
    'documentInsights',
    'documentInsightId',
    'sourceDocumentId',
]);
const NETWORK_CHECKUP_CREATE_FIELDS = new Set(['id', 'date', 'title', 'notes', 'status', 'source']);
const NETWORK_CHECKUP_UPDATE_FIELDS = new Set(['version', 'date', 'title', 'notes', 'status', 'source', 'deletedAt', 'deletionReason']);

function validateNetworkCheckupMutationBoundary(
    body: Record<string, unknown>,
    allowedFields: Set<string>
): NetworkCheckupMutationResponse | null {
    const fields = Object.keys(body);
    if (fields.some(field => NETWORK_FORBIDDEN_CHECKUP_WRITE_FIELDS.has(field))) {
        return { status: 403, value: { error: 'Network checkup write boundary excludes AI/document-derived fields' } };
    }
    const refused = fields.find(field => !allowedFields.has(field));
    if (refused !== undefined) {
        return { status: 400, value: { error: `Network checkup write boundary rejects client-controlled ${refused}` } };
    }

    const notes = body.notes;
    if (notes !== undefined && notes !== null && !isSealedValue(notes)) {
        return {
            status: 400,
            value: {
                error: 'Network checkup notes must be sealed with ENC:',
            },
        };
    }

    const deletionReason = validateNetworkDeletionReason(body.deletionReason);
    if (!deletionReason.ok) return deletionReason;

    return null;
}


export function requiredAuditContext(context: NetworkCheckupMutationContext) {
    return {
        archiveGeneration: archiveGenerationForSession(context.session), actorType: 'user' as const,
        actorRef: context.session.userId,
        sourceSurface: 'native' as const,
        requestId: requestIdFromRequest(context.request),
        flags: ['auth:paired-client', `paired-client:${context.pairedClient.clientId}`, 'scope:ambulatory'],
    };
}

export function prepareNetworkCheckupCreate(body: Record<string, unknown>, patientId: string) {
    const refuse = (response: NetworkCheckupMutationResponse) => ({ ok: false as const, response });
    const boundaryError = validateNetworkCheckupMutationBoundary(body, NETWORK_CHECKUP_CREATE_FIELDS);
    if (boundaryError) return refuse(boundaryError);
    const parsedId = checkupCreateIdSchema.safeParse(body.id);
    if (!parsedId.success) return refuse({ status: 400, value: { error: 'Invalid id' } });
    const normalized = normalizeCheckupCreateInput(body, { id: parsedId.data ?? uuidv4(), patientId });
    if (!normalized.ok) return refuse({ status: 400, value: { error: normalized.error } });
    return { ok: true as const, input: { patientId, checkupId: normalized.values.id, values: normalized.values,
        changedFields: listChangedFields(body, ['id']) } };
}

/* boundary precedes shared IMMEDIATE admission, mutation and required audit. */
export async function createNetworkScopedCheckup(
    context: NetworkCheckupMutationContext, body: Record<string, unknown>
): Promise<NetworkCheckupMutationResponse> {
    const prepared = prepareNetworkCheckupCreate(body, context.patientId);
    if (!prepared.ok) return prepared.response;
    return createCheckupOperation({
        authorizeCommit: await prepareNetworkPatientCommitGuard(context, NETWORK_CHECKUP_WRITE_CAPABILITY),
        patientId: context.patientId, checkupId: prepared.input.checkupId, values: prepared.input.values,
        changedFields: prepared.input.changedFields, mode: 'network',
        scopeAmbulatoryId: context.scopeAmbulatoryId, audit: requiredAuditContext(context),
    });
}

export async function updateNetworkScopedCheckup(
    context: NetworkCheckupUpdateContext, body: Record<string, unknown>
): Promise<NetworkCheckupMutationResponse> {
    const expectedVersion = parseExpectedVersion(body.version);
    if (expectedVersion === null) return { status: 400, value: { error: 'Version is required' } };
    const boundaryError = validateNetworkCheckupMutationBoundary(body, NETWORK_CHECKUP_UPDATE_FIELDS);
    if (boundaryError) return boundaryError;
    const normalized = normalizeCheckupUpdateInput(body);
    if (!normalized.ok) return { status: 400, value: { error: normalized.error } };
    return updateCheckupOperation({ request: context.request,
        authorizeCommit: await prepareNetworkPatientCommitGuard(context, NETWORK_CHECKUP_WRITE_CAPABILITY),
        patientId: context.patientId, checkupId: context.checkupId, expectedVersion,
        values: normalized.values, changedFields: listChangedFields(body, ['version']), mode: 'network',
        scopeAmbulatoryId: context.scopeAmbulatoryId, audit: requiredAuditContext(context),
    });
}
