import { useSyncExternalStore } from 'react';
import { buildClinicalEntryCatalog, parseClinicalEntryCatalogPayload, type ClinicalEntryCatalog } from './catalog-payload';

export type CatalogIndexState =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; catalog: ClinicalEntryCatalog; builtInMs: number }
    | { status: 'error' };

const IDLE: CatalogIndexState = { status: 'idle' };
let state: CatalogIndexState = IDLE;
const listeners = new Set<() => void>();

function publish(next: CatalogIndexState) {
    state = next;
    for (const listener of listeners) listener();
}

const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

export function loadClinicalEntryCatalog(fetcher: typeof fetch = (...args) => fetch(...args)): void {
    if (state.status === 'loading' || state.status === 'ready') return;
    publish({ status: 'loading' });
    void (async () => {
        try {
            const response = await fetcher('/api/clinical-entry/catalogs', { credentials: 'same-origin', cache: 'no-store' });
            if (!response.ok) throw new Error('Cataloghi locali non disponibili.');
            const payload = parseClinicalEntryCatalogPayload(await response.json());
            await nextTask();
            const started = performance.now();
            const catalog = buildClinicalEntryCatalog(payload);
            publish({ status: 'ready', catalog, builtInMs: performance.now() - started });
        } catch {
            publish({ status: 'error' });
        }
    })();
}

export function resetClinicalEntryCatalog(): void {
    publish(IDLE);
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function useClinicalEntryCatalog(): CatalogIndexState {
    return useSyncExternalStore(subscribe, () => state, () => IDLE);
}
