import { db, type ServicePrescription, type ServicePrescriptionItem } from './db';
import { notifyDbChange } from './live-query';
import { LOCKED_FIELD_PLACEHOLDER_REJECTED } from './locked-field-write-admission';
import type { PackagePrescriptionDraft } from './territorial/lombardia/service-packages';

export const SERVICE_PRESCRIPTION_SET_ENDPOINT = '/api/service-prescription-sets';

export type ServicePrescriptionSetOutcome =
    | { kind: 'saved'; count: number }
    | { kind: 'refused'; message: string; lockedField: boolean }
    | { kind: 'unconfirmed' };

export type ServicePrescriptionWithItemsOutcome = ServicePrescriptionSetOutcome | { kind: 'notSent'; error: unknown };

export type ServicePrescriptionWithItemsDraft = Readonly<{ prescription: Readonly<Partial<ServicePrescription> & { id: string; patientId: string }>;
    items: readonly Readonly<Partial<ServicePrescriptionItem> & { id: string; prescriptionId: string }>[] }>;

const REFUSAL_MESSAGES: Record<number, string> = {
    400: 'dati della prescrizione non validi',
    401: 'sessione scaduta, sblocca e riprova',
    403: 'operazione non consentita in questa sessione',
    404: 'la scheda non è più disponibile',
    409: 'le prestazioni sono cambiate nel frattempo, ricarica la scheda',
    413: 'troppe prestazioni in un solo gesto',
};

const preparedGestures = new WeakMap<object, Promise<Record<string, unknown>[]>>();

function prepareOnce(gesture: object, prepare: () => Promise<Record<string, unknown>[]>): Promise<Record<string, unknown>[]> {
    const prepared = preparedGestures.get(gesture) ?? prepare();
    preparedGestures.set(gesture, prepared);
    prepared.catch(() => preparedGestures.delete(gesture));
    return prepared;
}

async function postServicePrescriptionSet(entries: readonly Record<string, unknown>[], expected: readonly object[], fetchImpl: typeof fetch): Promise<ServicePrescriptionSetOutcome> {
    let response: Response;
    try {
        response = await fetchImpl(SERVICE_PRESCRIPTION_SET_ENDPOINT, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries }),
        });
    } catch {
        return { kind: 'unconfirmed' };
    } finally {
        notifyDbChange('service_prescriptions');
        notifyDbChange('service_prescription_items');
    }
    const body = await response.json().catch(() => null) as { entries?: unknown; code?: unknown } | null;
    const refusal = REFUSAL_MESSAGES[response.status];
    if (refusal) return { kind: 'refused', message: refusal, lockedField: body?.code === LOCKED_FIELD_PLACEHOLDER_REJECTED };
    return response.ok && JSON.stringify(body?.entries) === JSON.stringify(expected) ? { kind: 'saved', count: expected.length } : { kind: 'unconfirmed' };
}

/** Sends the drafts as one gesture; an unconfirmed outcome is retried with the same drafts. */
export async function submitServicePrescriptionSet(drafts: readonly PackagePrescriptionDraft[], fetchImpl: typeof fetch = fetch): Promise<ServicePrescriptionSetOutcome> {
    const entries = await prepareOnce(drafts, () => Promise.all(drafts.map(async (draft) => ({
        prescription: await db.servicePrescriptions.prepareWritePayload(draft.prescription as Partial<ServicePrescription>),
        item: await db.servicePrescriptionItems.prepareWritePayload(draft.item as Partial<ServicePrescriptionItem>),
    }))));
    return postServicePrescriptionSet(entries, drafts.map(draft => ({ prescriptionId: draft.prescription.id, itemIds: [draft.item.id] })), fetchImpl);
}

/** Sends one prescription with all its items as one gesture; an unconfirmed outcome is retried with the same draft. */
export async function submitServicePrescriptionWithItems(draft: ServicePrescriptionWithItemsDraft, fetchImpl: typeof fetch = fetch): Promise<ServicePrescriptionWithItemsOutcome> {
    const entries = await prepareOnce(draft, async () => [{
        prescription: await db.servicePrescriptions.prepareWritePayload(draft.prescription),
        items: await Promise.all(draft.items.map(item => db.servicePrescriptionItems.prepareWritePayload(item))),
    }]).catch((error: unknown) => error);
    return Array.isArray(entries)
        ? postServicePrescriptionSet(entries, [{ prescriptionId: draft.prescription.id, itemIds: draft.items.map(item => item.id) }], fetchImpl)
        : { kind: 'notSent', error: entries };
}
