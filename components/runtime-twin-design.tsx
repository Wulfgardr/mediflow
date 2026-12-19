'use client';

import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

export type TwinComposition = 'workbench' | 'stream';
type PendingForm = { pending: true | 'voice'; discard: () => Promise<void> };
const DesignContext = createContext({ enabled: false, composition: 'stream' as TwinComposition, setComposition: (_value: TwinComposition) => {}, pendingForms: false, pendingVoice: false, register: (_id: string, _form: PendingForm | null) => {}, discardPendingForms: async () => {} });
// browser-local presentation preference only; no record identifiers.
const COMPOSITION_KEY = 'mediflow.runtime-twin.composition';
const COMPOSITION_EVENT = 'mediflow:twin-composition';
const defaultComposition = (): TwinComposition => 'stream';
let transientComposition: TwinComposition | null = null;
function readComposition(): TwinComposition {
    if (transientComposition) return transientComposition;
    try {
        return window.localStorage.getItem(COMPOSITION_KEY) === 'workbench' ? 'workbench' : 'stream';
    } catch { return defaultComposition(); }
}
function subscribeComposition(notify: () => void) {
    const onStorage = (event: StorageEvent) => {
        if (event.key === COMPOSITION_KEY || event.key === null) {
            transientComposition = null;
            notify();
        }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(COMPOSITION_EVENT, notify);
    return () => {
        window.removeEventListener('storage', onStorage);
        window.removeEventListener(COMPOSITION_EVENT, notify);
    };
}
export const RuntimeTwinFolderContext = createContext<string | null>(null);
export const useRuntimeTwinDesign = () => useContext(DesignContext);
export const useRuntimeTwinFolder = () => useContext(RuntimeTwinFolderContext);

export function useRuntimeTwinPendingForm(pending: boolean | 'voice', discard?: () => Promise<void>) {
    const { register } = useRuntimeTwinDesign();
    const id = useId();
    const discardRef = useRef(discard);
    useEffect(() => { discardRef.current = discard; }, [discard]);
    useEffect(() => {
        if (!pending) return;
        register(id, { pending, discard: async () => { await discardRef.current?.(); } });
        return () => register(id, null);
    }, [id, pending, register]);
}

export function RuntimeTwinDesignProvider({ children }: { children: ReactNode }) {
    const composition = useSyncExternalStore(subscribeComposition, readComposition, defaultComposition);
    const setComposition = useCallback((value: TwinComposition) => {
        try {
            window.localStorage.setItem(COMPOSITION_KEY, value);
            transientComposition = null;
        } catch { transientComposition = value; }
        window.dispatchEvent(new Event(COMPOSITION_EVENT));
    }, []);
    const [forms, setForms] = useState(() => new Map<string, PendingForm>());
    const formsRef = useRef(forms);
    const register = useCallback((id: string, form: PendingForm | null) => {
        const next = new Map(formsRef.current); if (form) next.set(id, form); else next.delete(id);
        formsRef.current = next;
        setForms(next);
    }, []);
    const discardPendingForms = useCallback(async () => {
        for (const form of [...formsRef.current.values()].sort((a, b) => Number(b.pending === 'voice') - Number(a.pending === 'voice'))) await form.discard();
    }, []);
    useEffect(() => {
        document.documentElement.dataset.twinComposition = composition;
    }, [composition]);
    // enabled denotes the shared presentation/unsaved-form boundary, never a capability.
    return <DesignContext.Provider value={{ enabled: true, composition, setComposition, pendingForms: forms.size > 0, pendingVoice: [...forms.values()].some(form => form.pending === 'voice'), register, discardPendingForms }}>{children}</DesignContext.Provider>;
}
