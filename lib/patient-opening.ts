'use client';

import { db } from './db';
import { subscribeDbChange } from './live-query';
import { ARCHIVE_REPLACED_EVENT, captureClientAccountAuthority, subscribeClientAccountAuthority } from './security/client-auth-api';
import { clientAmbulatoryCookie } from './workspace-list-client';

const options = { rejectAuthUnavailable: true };
const reads = {
    patient: (id: string) => db.patients.get(id),
    diary: (id: string) => db.entries.query({ patientId: id, includeDeleted: true }).toArray({ rejectAuthUnavailable: true }),
    checkups: (patientId: string) => db.checkups.query({ patientId }).toArray(options),
    attachments: (patientId: string) => db.attachments.query({ patientId, metadataOnly: true }).toArray({ rejectAuthUnavailable: true, signal: db.getSessionReadSignal() }),
    observations: (patientId: string) => db.observations.query({ patientId }).toArray(options),
    therapies: (patientId: string) => db.therapies.query({ patientId }).toArray(options),
};
type Section = keyof typeof reads;
const readers: { [K in Section]: (id: string) => ReturnType<typeof reads[K]> } = reads;
type Opening = { [K in Section]?: ReturnType<typeof reads[K]> };
let pending: { id: string; results: Opening; current: () => boolean; timer: ReturnType<typeof setTimeout> } | undefined;
let revision = 0;

function clearPending() {
    clearTimeout(pending?.timer);
    pending = undefined;
}

function retire() {
    revision++;
    clearPending();
}

subscribeDbChange(clearPending, ['patients', 'patients_to_ambulatories', 'entries', 'checkups', 'attachments', 'observations', 'therapies']);
subscribeClientAccountAuthority(retire);
if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', retire);
    window.addEventListener(ARCHIVE_REPLACED_EVENT, retire);
    window.cookieStore?.addEventListener('change', event => {
        if ([...event.changed, ...event.deleted].some(cookie => cookie.name === 'ambulatory_id')) retire();
    });
}

export function beginPatientOpening(id: string) {
    retire();
    const session = db.getSessionReadSignal();
    const authorized = captureClientAccountAuthority();
    if (session.aborted || !authorized()) return;
    let cookie: string | null;
    try { cookie = clientAmbulatoryCookie(); } catch (error) { console.error('Patient navigation scope unavailable', error); return; }
    const started = revision;
    const current = () => revision === started && !session.aborted && session === db.getSessionReadSignal()
        && authorized() && cookie === clientAmbulatoryCookie();
    const results: Opening = {};
    for (const [section, read] of Object.entries(reads)) {
        const result = read(id);
        void result.catch(() => undefined);
        Object.assign(results, { [section]: result });
    }
    const timer = setTimeout(() => { pending = undefined; }, 500);
    pending = { id, results, current, timer };
}

export async function readPatientSection<K extends Section>(id: string, section: K): Promise<Awaited<ReturnType<typeof reads[K]>>> {
    if (pending && pending.id !== id) clearPending();
    const opening = pending;
    const request = opening?.current() ? opening.results[section] : undefined;
    if (!request || !opening) return await readers[section](id);
    delete opening.results[section];
    const value = await request;
    if (!opening.current()) throw new DOMException('Sessione di lettura scaduta.', 'AbortError');
    return value;
}
