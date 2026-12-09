import { useSyncExternalStore } from 'react';
import { buildClinicalEntryCatalog, parseClinicalEntryCatalogPayload, parseClinicalEntryDiagnosesPayload,
    type ClinicalEntryCatalog, type ClinicalEntryCatalogPayload, type ClinicalEntryDiagnosesPayload } from './catalog-payload';

export type DiagnosesIndexStatus = 'idle' | 'loading' | 'ready' | 'error';
type ReadyCatalogIndex = { status: 'ready'; catalog: ClinicalEntryCatalog; builtInMs: number; diagnoses: DiagnosesIndexStatus };
export type CatalogIndexState = { status: 'idle' } | { status: 'loading' } | ReadyCatalogIndex | { status: 'error' };

const IDLE: CatalogIndexState = { status: 'idle' };
const CATALOGS = '/api/clinical-entry/catalogs';
const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

async function read<T>(fetcher: typeof fetch, url: string, parse: (value: unknown) => T): Promise<T> {
    const response = await fetcher(url, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) throw new Error('Cataloghi locali non disponibili.');
    return parse(await response.json());
}

function indexed(payload: ClinicalEntryCatalogPayload, icd?: ClinicalEntryDiagnosesPayload): ReadyCatalogIndex {
    const started = performance.now();
    const catalog = buildClinicalEntryCatalog(payload, icd);
    return { status: 'ready', catalog, builtInMs: performance.now() - started, diagnoses: icd ? 'ready' : 'idle' };
}

export function createClinicalEntryCatalogStore(fetcher: typeof fetch) {
    let state = IDLE;
    let diagnoses: DiagnosesIndexStatus = 'idle';
    let diagnosesRequested = false;
    const listeners = new Set<() => void>();

    function publish(next: CatalogIndexState) {
        state = next;
        for (const listener of listeners) listener();
    }

    function readDiagnoses(ready: ReadyCatalogIndex) {
        if (diagnoses === 'loading' || diagnoses === 'ready') return;
        diagnoses = 'loading';
        void (async () => {
            await nextTask();
            publish({ ...ready, diagnoses: 'loading' });
            try {
                const icd = await read(fetcher, CATALOGS + '?part=diagnoses', parseClinicalEntryDiagnosesPayload);
                await nextTask();
                diagnoses = 'ready';
                publish(indexed(ready.catalog.payload, icd));
            } catch {
                diagnoses = 'error';
                publish({ ...ready, diagnoses: 'error' });
            }
        })();
    }

    function load(): void {
        if (state.status === 'loading' || state.status === 'ready') return;
        publish({ status: 'loading' });
        void (async () => {
            try {
                const payload = await read(fetcher, CATALOGS, parseClinicalEntryCatalogPayload);
                await nextTask();
                const ready = indexed(payload);
                publish(ready);
                if (diagnosesRequested) readDiagnoses(ready);
            } catch {
                publish({ status: 'error' });
            }
        })();
    }

    return {
        load,
        loadDiagnoses(): void {
            diagnosesRequested = true;
            if (state.status === 'ready') readDiagnoses(state);
            else load();
        },
        read: () => state,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
    };
}

const store = createClinicalEntryCatalogStore((...args) => fetch(...args));

export const loadClinicalEntryCatalog = store.load;
export const loadClinicalEntryDiagnoses = store.loadDiagnoses;

export const loadedActivePrinciples = (state = store.read()) => state.status === 'ready' ? state.catalog.payload.drugs.map((drug) => drug.activePrinciple) : [];

export function useClinicalEntryCatalog(): CatalogIndexState {
    return useSyncExternalStore(store.subscribe, store.read, () => IDLE);
}
