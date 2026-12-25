'use client';

import { patientDisplayName, PatientIdentifierConflictError } from '@/lib/patient-identity';
import surface from '@/components/record-surface.module.css';
import styles from './new-patient.module.css';

import { Suspense, useCallback, useReducer, useRef, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { db } from '@/lib/db';
import { useRouter, useSearchParams } from 'next/navigation';
import { readWorkspacePatientDirectory } from '@/lib/workspace-patient-directory';
import { v4 as uuidv4 } from 'uuid';
import PatientForm from '@/components/patient-form';
import { DossierNewPatientImport } from '@/components/dossier-import-panel';
import { useRuntimeTwinDesign } from '@/components/runtime-twin-design';
import { focusPatientCreationTarget } from '@/lib/patient-creation-focus';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Kree8WorkspaceShell } from '@/components/kree8/kree8-workspace-shell';
import PrivacyBlur from '@/components/privacy-blur';
import { tooltipProps } from '@/lib/ui/tooltip';

type Mode = 'compila' | 'documenti' | 'voce';
type FlowMode = Exclude<Mode, 'compila'>;

const MODES: readonly { mode: Mode; label: string; hint: string }[] = [
    { mode: 'compila', label: 'Compila', hint: 'Scrivi tu anagrafica e dati clinici nel modulo' },
    { mode: 'documenti', label: 'Da documenti', hint: 'Parti da referti o lettere: i dati letti restano da verificare' },
    { mode: 'voce', label: 'A voce', hint: 'Detta i dati: la trascrizione resta da verificare' },
];

type ModeState = { chosen: { hash: string; mode: Mode } | null; flow: FlowMode | null };
type ModeAction = { kind: 'choose'; hash: string; mode: Mode } | { kind: 'flow'; hash: string; active: boolean };

function modeFromHash(hash: string): Mode {
    if (hash === '#documento') return 'documenti';
    if (hash === '#registrazione') return 'voce';
    return 'compila';
}

function shownMode(state: ModeState, hash: string): Mode {
    if (state.flow) return state.flow;
    return state.chosen?.hash === hash ? state.chosen.mode : modeFromHash(hash);
}

function reduceMode(state: ModeState, action: ModeAction): ModeState {
    if (action.kind === 'choose') return state.flow ? state : { ...state, chosen: { hash: action.hash, mode: action.mode } };
    if (!action.active) return state.flow ? { ...state, flow: null } : state;
    if (state.flow) return state;
    return { ...state, flow: shownMode(state, action.hash) === 'voce' ? 'voce' : 'documenti' };
}

function subscribeToHash(onChange: () => void) {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
}

export default function NewPatientPage() {
    return <Suspense><NewPatientContent /></Suspense>;
}

function NewPatientContent() {
    const router = useRouter();
    const params = useSearchParams();
    const withoutId = params.get('senzaId') === '1';
    const { showToast } = useToast();
    const confirm = useConfirm();
    const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash, () => '');
    const [modeState, dispatchMode] = useReducer(reduceMode, { chosen: null, flow: null });
    const { pendingVoice } = useRuntimeTwinDesign();
    const mode = pendingVoice ? 'voce' : shownMode(modeState, hash);
    const onFlowActiveChange = useCallback((active: boolean) => dispatchMode({ kind: 'flow', hash: window.location.hash, active }), []);
    const enteredManualForm = useRef(false);
    const focusManualEntry = useCallback((container: HTMLDivElement | null) => {
        if (!container || enteredManualForm.current) return;
        enteredManualForm.current = true;
        if (window.location.hash) return;
        const firstName = container.querySelector('form')?.elements.namedItem('firstName');
        if (firstName instanceof HTMLInputElement) focusPatientCreationTarget(firstName);
    }, []);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onSubmit = async (data: any) => {
        try {
            if (data.taxCode) {
                const existing = (await readWorkspacePatientDirectory(db.getSessionReadSignal())).find(patient => patient.taxCode === data.taxCode && patient.identifierType === data.identifierType);
                if (existing) {
                    const { confirmed } = await confirm({
                        title: 'Scheda già esistente',
                        message: <>Esiste già una scheda con questo identificativo: <PrivacyBlur>{patientDisplayName(existing)}</PrivacyBlur>. Vuoi aprire la scheda esistente invece di crearne una nuova?</>,
                        confirmLabel: 'Apri scheda esistente',
                        cancelLabel: 'Annulla',
                    });
                    if (confirmed) router.push(`/patients/${existing.id}`);
                    return;
                }
            }

            const patientId = uuidv4();
            const { checkups, ...patientData } = data;

            await db.patients.add({
                id: patientId,
                ...patientData,
                birthDate: patientData.birthDate ? new Date(patientData.birthDate) : undefined,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            if (checkups && checkups.length > 0) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const toPut = checkups.map((c: any) => ({
                    id: uuidv4(),
                    patientId: patientId,
                    date: new Date(c.date),
                    title: c.title,
                    notes: c.notes,
                    status: c.status || 'pending',
                    source: c.source || 'manual',
                    createdAt: new Date()
                }));
                await db.checkups.bulkPut(toPut);
            }

            if (params.get('da') === 'ricerca') router.replace(`/patients/${patientId}/modules`);
            else router.push('/?area=incarico');
        } catch (error) {
            console.error("Failed to save patient", error);
            showToast({ tone: 'error', title: 'Errore durante il salvataggio', description: error instanceof PatientIdentifierConflictError ? error.message : 'Controlla i dati e riprova.' });
        }
    };

    return (
        <Kree8WorkspaceShell title="Nuova scheda">
            <div className={styles.content}>
                <div className={`${surface.segmented} ${styles.modes}`} role="group" aria-label="Da che cosa parti">
                    {MODES.map((item) => <button {...tooltipProps(item.hint)} key={item.mode} type="button" aria-pressed={mode === item.mode}
                        disabled={(pendingVoice || modeState.flow !== null) && item.mode !== mode}
                        onClick={() => dispatchMode({ kind: 'choose', hash: window.location.hash, mode: item.mode })}>{item.label}</button>)}
                </div>

                <section id="documento" className={styles.documentSection} data-record-island hidden={mode === 'compila'}>
                    <DossierNewPatientImport source={mode === 'voce' ? 'voice' : 'documents'} onActiveChange={onFlowActiveChange} />
                </section>

                <div id="dati" ref={focusManualEntry} className={styles.manualSection} data-record-island hidden={mode !== 'compila'}>
                    <PatientForm key={String(withoutId)} {...(withoutId && { defaultValues: { identifierType: 'none' } })} prioritizeBirthOrder={withoutId} onSubmit={onSubmit} />
                </div>

                <p className={styles.bulkImport}>
                    Più pazienti insieme:
                    <Link {...tooltipProps('Crea più schede insieme da un file CSV')} href="/patients/import" className="mf-button-text">Importa elenco CSV</Link>
                    <Link {...tooltipProps('Legge i documenti di una cartella e prepara le schede da verificare')} href="/patients/import/dossier" className="mf-button-text">Importa documenti da cartella</Link>
                </p>
            </div>
        </Kree8WorkspaceShell>
    );
}
