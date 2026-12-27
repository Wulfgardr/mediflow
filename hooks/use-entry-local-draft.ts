'use client';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { db } from '@/lib/db';
import { clinicalRichTextToPlainText } from '@/lib/clinical-rich-text';
import { useLiveQuery } from '@/lib/live-query';
import { useSecurity } from '@/components/security-provider';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import { createEntryLocalDraft, entryDraftStorageKey, entryDraftToPersist, type EntryLocalDraft } from '@/lib/entry-local-draft';

const draftChanged = 'mediflow:entry-draft-changed';

function storedEntryDraft(user: string, patient: string) {
    try {
        return window.localStorage.getItem(entryDraftStorageKey({ archive: clientArchiveGeneration(), user, patient }));
    } catch {
        return null;
    }
}

export function hasEntryDraft(user: string, patient: string) {
    return storedEntryDraft(user, patient) !== null;
}

function subscribeToDrafts(notify: () => void) {
    window.addEventListener('storage', notify);
    window.addEventListener(draftChanged, notify);
    return () => {
        window.removeEventListener('storage', notify);
        window.removeEventListener(draftChanged, notify);
    };
}

const absent = () => false;

export function useEntryDraftMarker(patient: string) {
    const { user } = useSecurity();
    const read = useCallback(() => Boolean(user && hasEntryDraft(user.id, patient)), [user, patient]);
    return useSyncExternalStore(subscribeToDrafts, read, absent);
}

const DRAFT_NOT_SAVED = 'Bozza non conservata. Tieni aperta la pagina per non perdere il testo. Controlla le altre schede e lo spazio nel browser. Per evitare doppioni, rileggi il diario prima di registrare.';
const absentText = () => null;
const words = new Intl.Segmenter('it', { granularity: 'word' });

export function useEntryDraftWords(patient: string) {
    const user = useSecurity().user?.id;
    const read = useCallback(() => user ? storedEntryDraft(user, patient) : null, [user, patient]);
    const ciphertext = useSyncExternalStore(subscribeToDrafts, read, absentText);
    const result = useLiveQuery(async () => {
        if (!user || !ciphertext) return null;
        const scope = { archive: clientArchiveGeneration(), user, patient };
        const owner = createEntryLocalDraft(scope, window.localStorage, db, navigator.locks);
        const draft = await owner.read();
        if (!draft || read() !== ciphertext) return null;
        const text = clinicalRichTextToPlainText(draft.content) || draft.dictatedDraft;
        let count = 0;
        for (const word of words.segment(text)) if (word.isWordLike) count++;
        return { ciphertext, user, patient, count };
    }, [ciphertext, user, patient, read], null, []);
    return result && result.ciphertext === ciphertext && result.patient === patient && result.user === user ? result.count : null;
}

export function useEntryLocalDraft(patient: string, value: EntryLocalDraft, restore: (value: EntryLocalDraft) => void) {
    const user = useSecurity().user?.id;
    const [state, setState] = useState<'loading' | 'ready' | 'recovered' | 'failed'>('loading');
    const restoreRef = useRef(restore);
    useEffect(() => { restoreRef.current = restore; }, [restore]);
    const [savedValue, setSavedValue] = useState<EntryLocalDraft>();
    const revision = useRef(0);
    const [error, setError] = useState('');
    const owner = useMemo(() => typeof window === 'undefined' || !user ? null
        : createEntryLocalDraft({ archive: clientArchiveGeneration(), user, patient }, window.localStorage, db, navigator.locks), [patient, user]);
    useEffect(() => {
        if (!owner) return;
        let current = true;
        setState('loading');
        void owner.read().then(draft => {
            if (!current) return;
            if (draft) restoreRef.current(draft);
            setState(draft ? 'recovered' : 'ready');
        }).catch(() => { if (current) { setState('failed'); setError('La bozza conservata non è leggibile. Non verrà sovrascritta.'); } });
        return () => { current = false; };
    }, [owner]);
    useEffect(() => {
        if (!owner || state === 'loading' || state === 'failed' || value.editState === 'pristine') return;
        const current = ++revision.current;
        void owner.save(value).then(() => {
            window.dispatchEvent(new Event(draftChanged));
            if (current === revision.current) { setSavedValue(value); setError(''); }
        })
            .catch(() => { if (current === revision.current) setError(DRAFT_NOT_SAVED); });
    }, [owner, value, state]);
    const preserveAttempt = async (entryAttempt: string) => {
        try {
            if (!owner || state !== 'ready' && state !== 'recovered') throw new Error('Bozza non disponibile.');
            if (!await owner.save({ ...value, entryAttempt })) throw new Error('Bozza non conservata.');
            window.dispatchEvent(new Event(draftChanged));
            setError('');
            return true;
        } catch {
            setError(DRAFT_NOT_SAVED);
            return false;
        }
    };
    const clear = async () => {
        if (owner) {
            await owner.discard();
            window.dispatchEvent(new Event(draftChanged));
        }
    };
    const hasDraft = entryDraftToPersist(value) !== null;
    return { state, saved: hasDraft && savedValue === value && !error, error, clear, hasDraft, preserveAttempt };
}
