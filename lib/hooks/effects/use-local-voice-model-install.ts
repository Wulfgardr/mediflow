'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import type { LocalVoiceModelState } from '@/lib/local-voice/model-install.mjs';
import { localVoiceModelJustInstalled } from '@/lib/local-voice/model-install-view';

const ROUTE = '/api/local-voice/model';

async function read(init?: RequestInit): Promise<LocalVoiceModelState | null> {
    const response = await fetch(ROUTE, { cache: 'no-store', ...init });
    return response.ok ? await response.json() as LocalVoiceModelState : null;
}

/** Reads the installer once, then follows it every half second while a download runs; says when an installation ends well. */
export function useLocalVoiceModelInstall(onInstalled: () => void = () => {}) {
    const [state, setState] = useState<LocalVoiceModelState | null>(null);
    const [busy, setBusy] = useState(false);
    const [tick, setTick] = useState(0);
    const alive = useRef(true);
    const previous = useRef<LocalVoiceModelState | null>(null);
    const installed = useEffectEvent(onInstalled);
    useEffect(() => {
        alive.current = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        void read().then(next => {
            if (!alive.current) return;
            if (localVoiceModelJustInstalled(previous.current, next)) installed();
            previous.current = next;
            setState(next);
            if (next?.phase === 'running') timer = setTimeout(() => setTick(value => value + 1), 500);
        }).catch(() => {});
        return () => { alive.current = false; if (timer) clearTimeout(timer); };
    }, [tick]);
    const command = useCallback(async (value: 'start' | 'cancel') => {
        setBusy(true);
        try {
            const next = await read({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: value }) });
            if (next) { previous.current = next; setState(next); }
            setTick(current => current + 1);
        } finally { setBusy(false); }
    }, []);
    return { state, busy, command };
}
