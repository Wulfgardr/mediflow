'use client';

import { useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import type { ClinicalEditorFocus } from '@/components/clinical-rich-text-editor';
import type { SheetSourceSelection } from '@/components/patient-sheet-sources';
import type { ClinicalEntry } from '@/lib/db';
import { loadClinicalEntryCatalog, loadClinicalEntryDiagnoses } from '@/lib/entry-surface/catalog-index-store';
import { ADD_KINDS, FINDER_TITLE, type FinderKind } from './finder-kinds';
import { RecordToolbar } from '@/components/record-toolbar';
import styles from './entry-surface.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

type Composer = typeof import('@/components/patient-entry-composer').PatientEntryComposer;
let composer: { status: 'idle' | 'loading' | 'failed' } | { status: 'ready'; component: Composer } = { status: 'idle' };
const composerListeners = new Set<() => void>();

function loadComposer() {
    if (composer.status === 'loading' || composer.status === 'ready') return;
    composer = { status: 'loading' };
    import('@/components/patient-entry-composer').then(module => { composer = { status: 'ready', component: module.PatientEntryComposer }; },
        () => { composer = { status: 'failed' }; }).finally(() => { for (const listener of composerListeners) listener(); });
}

function useComposer() {
    return useSyncExternalStore(listener => { composerListeners.add(listener); return () => { composerListeners.delete(listener); }; },
        () => composer, () => composer);
}

export type EntrySurfaceOpening = { finder?: FinderKind };

function activate(opening: EntrySurfaceOpening) {
    loadComposer();
    if (opening.finder === 'vaccination') return;
    if (opening.finder === 'diagnosis') loadClinicalEntryDiagnoses();
    else loadClinicalEntryCatalog();
}

function RestSurface({ seed, onSeed, onOpen, opening, hasDraft }: { seed: string; onSeed: (value: string) => void; onOpen: (opening: EntrySurfaceOpening) => void; opening: boolean | 'failed'; hasDraft: boolean }) {
    return <section className={styles.rest} aria-label="Nuova voce clinica" data-testid="entry-surface-rest" onPointerEnter={loadComposer}>
        <div className={styles.restHead}>
            <h2>Nuova voce</h2>
            <p role="status">{opening === 'failed' ? 'Bozza non disponibile: ricarica la pagina.' : opening ? 'Apertura della bozza…' : hasDraft ? 'Bozza conservata' : 'Nessuna bozza'}</p>
        </div>
        <textarea className={styles.restInput} rows={1} value={seed} aria-label="Scrivi la visita"
            placeholder="Scrivi o detta la visita"
            onFocus={() => { activate({}); onOpen({}); }}
            onChange={event => onSeed(event.target.value)} />
        <RecordToolbar className={styles.addRow} label="Aggiungi">
            <span className={styles.sub}>Aggiungi</span>
            {ADD_KINDS.map(({ kind, label }) => <button {...tooltipProps(kind === 'vaccination' ? 'Aggiunge una vaccinazione alla voce' : `Cerca e ${FINDER_TITLE[kind].charAt(0).toLowerCase()}${FINDER_TITLE[kind].slice(1)} alla voce`)} key={kind} type="button" className={styles.addButton} aria-label={FINDER_TITLE[kind]}
                onFocus={loadComposer} onClick={() => { activate({ finder: kind }); onOpen({ finder: kind }); }}>{label}</button>)}
        </RecordToolbar>
    </section>;
}

export function EntrySurface({ writing, hasDraft, opening, onOpen, focusRef, sources, entries, chat }: {
    writing: boolean;
    sources?: SheetSourceSelection;
    entries?: ClinicalEntry[];
    hasDraft: boolean;
    opening: EntrySurfaceOpening | null;
    onOpen: (opening: EntrySurfaceOpening) => void;
    focusRef?: Ref<ClinicalEditorFocus>;
    chat?: ReactNode;
}) {
    const [seed, setSeed] = useState('');
    const [generation, setGeneration] = useState(0);
    const [ready, setReady] = useState(false);
    const loaded = useComposer();
    if (writing && loaded.status === 'idle') loadComposer();
    const Composer = writing && loaded.status === 'ready' ? loaded.component : null;
    if (!Composer && ready) setReady(false);
    return <div className={styles.surface} id="nuova-voce" data-testid="entry-surface">
        {Composer ? <Composer key={generation} focusRef={focusRef} seed={seed} initialFinder={generation ? undefined : opening?.finder} sheetSource={sources} sheetEntries={entries}
            chat={chat} onReady={() => setReady(true)} onDiscarded={() => { setSeed(''); setReady(false); setGeneration(value => value + 1); }} /> : null}
        {Composer && ready ? null : <RestSurface seed={seed} onSeed={setSeed} onOpen={onOpen} opening={writing && loaded.status === 'failed' ? 'failed' : writing} hasDraft={hasDraft} />}
    </div>;
}
