'use client';

import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { db } from '@/lib/db';
import { LocalVoiceRecorder } from '@/lib/local-voice/recorder';
import { loadedActivePrinciples } from '@/lib/entry-surface/catalog-index-store';

export function useLocalVoiceRecorder(subject: string) {
    const signal = db.getSessionReadSignal();
    const [initial] = useState(() => new LocalVoiceRecorder(subject, loadedActivePrinciples));
    const [active, setActive] = useState<{ recorder: LocalVoiceRecorder; signal: AbortSignal } | null>(null);
    useLayoutEffect(() => {
        if (signal.aborted) return;
        let recorder: LocalVoiceRecorder;
        const open = () => {
            if (signal.aborted) return;
            recorder = new LocalVoiceRecorder(subject, loadedActivePrinciples);
            setActive({ recorder, signal });
            void recorder.refresh();
        };
        const retire = () => recorder.dispose();
        const restore = (event: PageTransitionEvent) => { if (event.persisted) open(); };
        open();
        signal.addEventListener('abort', retire, { once: true });
        window.addEventListener('pagehide', retire);
        window.addEventListener('pageshow', restore);
        return () => {
            window.removeEventListener('pageshow', restore);
            window.removeEventListener('pagehide', retire);
            signal.removeEventListener('abort', retire);
            retire();
        };
    }, [subject, signal]);
    const recorder = active?.recorder.subject === subject && active.signal === signal ? active.recorder : initial;
    const view = useSyncExternalStore(recorder.subscribe, recorder.getSnapshot, recorder.getSnapshot);
    return [view, recorder] as const;
}
