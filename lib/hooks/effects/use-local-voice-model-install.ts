'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { readLocalVoiceModelState, type LocalVoiceModelState } from '@/lib/local-voice/model-install.mjs';
import { localVoiceModelJustInstalled } from '@/lib/local-voice/model-install-view';

const unread = { phase: 'unavailable', reason: 'unread', total: 0, received: 0 };

async function read(init?: RequestInit): Promise<LocalVoiceModelState> {
    const deadline = AbortSignal.timeout(10_000);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    try {
        const response = await fetch('/api/local-voice/model', { cache: 'no-store', ...init, signal });
        return response.ok ? readLocalVoiceModelState(await response.json()) ?? unread : unread;
    } catch { return unread; }
}

/** Reads the installer once, then follows it every half second while a download runs; says when an installation ends well. */
export function useLocalVoiceModelInstall(onInstalled: () => void = () => {}, revision = 0) {
    const [state, setState] = useState<LocalVoiceModelState | null>(null);
    const [mode, setMode] = useState<'poll' | 'sending' | 'unconfirmed'>('poll');
    const [tick, setTick] = useState(0);
    const previous = useRef<LocalVoiceModelState | null>(null);
    const installed = useEffectEvent(onInstalled);
    useEffect(() => {
        if (mode !== 'poll') return;
        const reading = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        void read({ signal: reading.signal }).then(next => {
            if (reading.signal.aborted) return;
            if (localVoiceModelJustInstalled(previous.current, next)) installed();
            previous.current = next;
            setState(next);
            if (next.phase === 'running') timer = setTimeout(() => setTick(value => value + 1), 500);
        });
        return () => { reading.abort(); if (timer) clearTimeout(timer); };
    }, [tick, mode, revision]);
    const command = useCallback(async (value: 'start' | 'cancel') => {
        setMode('sending');
        const next = await read({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: value }) });
        if (next.phase === 'unavailable') return setMode('unconfirmed');
        if (next.phase !== 'done') previous.current = next;
        setState(next);
        setMode('poll');
    }, []);
    const refresh = () => { setMode('poll'); setTick(current => current + 1); };
    return { state, busy: mode === 'sending', unconfirmed: mode === 'unconfirmed', command, refresh };
}
