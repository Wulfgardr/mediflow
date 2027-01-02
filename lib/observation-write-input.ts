/* ordinary observation JSON and own-key validation; shared clinical normalizers remain unchanged. */
import { v4 as uuidv4 } from 'uuid';
import { clinicalDateValue as dateValue, clinicalJsonObject as observationJsonObject, incrementableVersion as safeObservationExpectedVersion } from './clinical-write-input';
import { readBoundedJsonBody } from './bounded-request-body';

export type ObservationSurface = 'web' | 'network';
export type ObservationMutation = 'create' | 'update' | 'delete';
type Invalid = { ok: false; status: 400; error: string };
const invalid = (error = 'Invalid JSON body'): Invalid => ({ ok: false, status: 400, error });
const LOCAL_OBSERVATION_JSON_MAX_BYTES = 4_194_304;
const CLINICAL_FIELDS = ['codeSystem', 'code', 'display', 'unitSystem', 'unitCode', 'value',
    'notes', 'refLow', 'refHigh', 'refText', 'observedAt', 'source'];
const CREATE_FIELDS = new Set(['id', ...CLINICAL_FIELDS]);
const UPDATE_FIELDS = new Set(['version', ...CLINICAL_FIELDS, 'deletedAt', 'deletionReason']);
const DELETE_FIELDS = new Set(['version', 'deletedAt', 'deletionReason']);

export { observationJsonObject, safeObservationExpectedVersion };

/* only local ingress uses this NEW byte cap, after the route auth gate. */
export async function readObservationJsonObject(request: Request) {
    const parsed = await readBoundedJsonBody(request, LOCAL_OBSERVATION_JSON_MAX_BYTES, 'request-json');
    if (!parsed.ok) return parsed.status === 413
        ? { ok: false as const, status: 413 as const, error: 'Richiesta troppo grande.' }
        : invalid();
    const body = observationJsonObject(parsed.value);
    return body ? { ok: true as const, body } : invalid();
}

const webFields = ['updatedAt', 'servicePrescriptionItemId'];
const allowedFields = {
    network: { create: CREATE_FIELDS, update: UPDATE_FIELDS, delete: DELETE_FIELDS },
    web: { create: new Set([...CREATE_FIELDS, ...webFields, 'patientId', 'createdAt']),
        update: new Set([...UPDATE_FIELDS, ...webFields]), delete: DELETE_FIELDS },
};

export function validateObservationInput(body: Record<string, unknown>, surface: ObservationSurface,
    operation: ObservationMutation): Invalid | null {
    if (!Object.keys(body).every((name) => allowedFields[surface][operation].has(name))) return invalid();
    if (operation === 'create' && (body.source === 'document_review' || Object.hasOwn(body, 'createdAt') && Object.hasOwn(body, 'refText') && !body.notes)) {
        return invalid('Controlla il referto e inserisci il risultato a mano in Parametri.');
    }
    if (operation === 'create' && Object.hasOwn(body, 'id') && (typeof body.id !== 'string' || !body.id.trim())) {
        return invalid('Invalid id');
    }
    if (operation === 'delete') return null;
    for (const name of ['observedAt', 'updatedAt', 'createdAt', 'deletedAt'] as const) {
        if (!Object.hasOwn(body, name)) continue;
        if (!dateValue(body[name], name === 'deletedAt')) return invalid(`Invalid ${name}`);
    }
    return null;
}

export function observationCreateId(body: Record<string, unknown>): string {
    return Object.hasOwn(body, 'id') ? body.id as string : uuidv4();
}

export function parseObservationDeleteInput(body: Record<string, unknown>, defaultReason: string) {
    const shape = validateObservationInput(body, 'web', 'delete');
    if (shape) return shape;
    if (Object.hasOwn(body, 'deletedAt') && (body.deletedAt === null || body.deletedAt === '' || !dateValue(body.deletedAt))) {
        return invalid('Invalid deletedAt');
    }
    const deletionReason = Object.hasOwn(body, 'deletionReason') ? body.deletionReason : defaultReason;
    if (typeof deletionReason !== 'string' || !deletionReason.trim()) return invalid('Invalid deletionReason');
    const expectedVersion = safeObservationExpectedVersion(body.version);
    if (expectedVersion === null) return invalid('Version is required');
    return { ok: true as const, expectedVersion, body: {
        deletedAt: Object.hasOwn(body, 'deletedAt') ? body.deletedAt : new Date(), deletionReason: deletionReason.trim(),
    } };
}

export function observationChangedFields(values: Record<string, unknown>, body: Record<string, unknown>): string[] {
    return Object.keys(body).filter((name) => Object.hasOwn(values, name) && values[name] !== undefined
        && !['id', 'patientId', 'version', 'createdAt'].includes(name)
        && !(name === 'updatedAt' && Object.hasOwn(values, 'id')));
}
