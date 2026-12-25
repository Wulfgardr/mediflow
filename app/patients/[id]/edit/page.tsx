'use client';


import { db } from '@/lib/db';
import { writeFailureMessage } from '@/lib/write-failure-message';
import { patientDisplayName } from '@/lib/patient-identity';
import { useRouter, useParams } from 'next/navigation';
import PatientEditForm, { type PatientEditLoadedRecord } from '@/components/patient-edit-form';
import { useLiveQueryState } from '@/lib/live-query';
import { ViewState } from '@/components/ui/view-state';
import PatientActionModal, { ActionData } from '@/components/patient-action-modal';
import { useEffect, useState } from 'react';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { patientAllergiesForHeader } from '@/lib/patient-allergies';
import { Kree8WorkspaceShell } from '@/components/kree8/kree8-workspace-shell';
import PrivacyBlur from '@/components/privacy-blur';
import surface from '@/components/record-surface.module.css';
import workspaceStyles from '@/components/kree8/kree8-workspace-shell.module.css';
import styles from '@/components/clinical-register.module.css';
import { buildValidationMessage, type ValidatePatientExportResponse } from '@/lib/fse-validate-patient-contract';
import { FhirExportPrecheckError } from '@/lib/fhir/export-precheck';
import { buildFhirExportBlockingToast } from '@/lib/fhir/export-error-message';
import { tooltipProps } from '@/lib/ui/tooltip';

const RELOAD_AND_RETRY = 'Ricarica la pagina e riprova.';

export default function EditPatientPage() {
    const router = useRouter();
    const params = useParams();
    const id = params.id as string;
    const { showToast } = useToast();
    const confirm = useConfirm();

    const { data: livePatient, error: readError, loading, refresh } = useLiveQueryState(async () => {
        const p = await db.patients.get(id);
        if (!p) return null;

        // Fetch relations
        const checkups = await db.checkups.query({ patientId: id }).toArray();
        return { ...p, checkups };
    }, [id], undefined, ['patients', 'checkups']);

    /* a missing live reread must not unmount an interrupted draft/journal.
       Keep the last available record for this route; writes still use the editor's
       original CAS tokens and the server remains authoritative for availability. */
    const [lastAvailablePatient, setLastAvailablePatient] = useState<typeof livePatient>(undefined);
    const [reloadedPatient, setReloadedPatient] = useState<PatientEditLoadedRecord | null>(null);
    useEffect(() => {
        if (livePatient?.id === id) setLastAvailablePatient(livePatient);
    }, [livePatient, id]);
    const availablePatient = livePatient?.id === id ? livePatient
        : lastAvailablePatient?.id === id ? lastAvailablePatient : null;
    /* a late live-query result cannot replace an explicitly validated reread. */
    const patient = reloadedPatient?.id === id
        && reloadedPatient.version !== undefined
        && (availablePatient?.version ?? -1) <= reloadedPatient.version
        ? reloadedPatient : availablePatient;

    const [isActionModalOpen, setIsActionModalOpen] = useState(false);
    const [actionType, setActionType] = useState<'delete' | 'archive' | 'export'>('archive');

    const handleAction = async (data: ActionData) => {
        if (!patient) return;
        if (typeof patient.version !== 'number') {
            showToast({ tone: 'error', title: 'Versione paziente non disponibile', description: 'Ricarica la pagina e riprova.' });
            return;
        }
        const patientVersion = patient.version;

        if (actionType === 'export') {
            try {
                const validationResponse = await fetch(`/api/fse/validate-patient?patientId=${encodeURIComponent(id)}`);
                if (!validationResponse.ok) {
                    throw new Error('Validation pre-check failed');
                }
                const validation = await validationResponse.json() as ValidatePatientExportResponse;

                if (validation.hasErrors) {
                    showToast({ tone: 'error', title: 'Esportazione bloccata', description: `Correggi i dati segnalati dal controllo locale prima del download. ${buildValidationMessage(validation)}` });
                    return;
                }

                if (validation.hasWarnings) {
                    const { confirmed } = await confirm({
                        title: 'Controllo locale dell\'esportazione: avvisi',
                        message: `${buildValidationMessage(validation)}\n\nVuoi esportare comunque?`,
                        confirmLabel: 'Prosegui',
                        cancelLabel: 'Annulla',
                    });
                    if (!confirmed) return;
                }

                // Dynamic import for bundle generator
                const { generatePatientBundle, buildFhirDiagnosisWarningMessage } = await import('@/lib/fhir/bundle-generator');
                const bundle = await generatePatientBundle(id, async (warnings) => {
                    const { confirmed } = await confirm({
                        title: 'Diagnosi esportate senza codifica',
                        message: buildFhirDiagnosisWarningMessage(warnings),
                        confirmLabel: 'Esporta comunque',
                        cancelLabel: 'Annulla',
                    });
                    return confirmed;
                });
                if (!bundle) return;

                const jsonString = JSON.stringify(bundle, null, 2);
                const blob = new Blob([jsonString], { type: 'application/json' });
                const url = URL.createObjectURL(blob);

                const a = document.createElement('a');
                a.href = url;
                a.download = `patient-${patient?.lastName}-${patient?.firstName}-fhir.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);

                showToast({ tone: 'success', title: 'Esportazione FHIR completata' });
            } catch (error) {
                if (error instanceof FhirExportPrecheckError) {
                    const entry = error.category === 'scale' ? await db.entries.get(error.recordId) : undefined;
                    showToast(buildFhirExportBlockingToast(error, entry?.patientId === id ? entry : undefined));
                    return;
                }
                console.error("Export failed", error);
                showToast({ tone: 'error', title: 'Errore durante l\'esportazione' });
            }
            return;
        }

        if (actionType === 'delete') {
            try {
                await db.patients.delete(id, {
                    version: patientVersion,
                    deletionReason: data.deletionReason,
                });
                router.push('/'); // Redirect to dashboard
            } catch (error) {
                showToast({ tone: 'error', title: 'Eliminazione non riuscita', description: writeFailureMessage(error, RELOAD_AND_RETRY) });
            }
        } else { // This is for archive
            try {
                await db.patients.update(id, {
                    isArchived: true,
                    archiveReason: data.archiveReason,
                    archiveNote: data.archiveNote ?? null,
                    version: patientVersion,
                    updatedAt: new Date()
                });
                router.push('/'); // Redirect to dashboard
            } catch (error) {
                showToast({ tone: 'error', title: 'Archiviazione non riuscita', description: writeFailureMessage(error, RELOAD_AND_RETRY) });
            }
        }
    };

    const handleRestore = async () => {
        const { confirmed } = await confirm({
            title: 'Riattivare il paziente?',
            message: 'Il paziente tornerà tra quelli attivi.',
            confirmLabel: 'Riattiva',
            cancelLabel: 'Annulla',
        });
        if (!confirmed) return;
        if (!patient || typeof patient.version !== 'number') {
            showToast({ tone: 'error', title: 'Versione paziente non disponibile', description: 'Ricarica la pagina e riprova.' });
            return;
        }

        try {
            await db.patients.update(id, {
                isArchived: false,
                version: patient.version,
                updatedAt: new Date()
            });
        } catch (error) {
            showToast({ tone: 'error', title: 'Ripristino non riuscito', description: writeFailureMessage(error, RELOAD_AND_RETRY) });
        }
        // Stay on page but refresh UI (automatic via liveQuery)
    };

    if (!patient || patient.id !== id) {
        return (
            <Kree8WorkspaceShell title="Modifica dati">
                {loading ? <div className={workspaceStyles.loadingCard}>Caricamento scheda...</div>
                    : <ViewState state={readError ? 'error' : 'unavailable'} title="Scheda non disponibile" action={{ label: 'Riprova', onClick: refresh }} />}
            </Kree8WorkspaceShell>
        );
    }

    return (
        <Kree8WorkspaceShell
            title="Modifica dati"
            patientDetails={patientAllergiesForHeader(patient.allergies)}
            patientLabel={patientDisplayName(patient)}
        >
            <div className={styles.patientEditPage}>
                {patient.isArchived && (
                    <p className={styles.archivedNotice}>
                        <span className={surface.pillWarning}>Archiviata</span>
                        {(patient.archiveReason || patient.archiveNote) && <PrivacyBlur className="type-meta">
                            {patient.archiveReason ? `Motivo: ${patient.archiveReason === 'assigned_mmg' ? 'Assegnato a MMG' : patient.archiveReason === 'deceased' ? 'Decesso' : 'Altro'}` : null}
                            {patient.archiveReason && patient.archiveNote ? ' · ' : null}
                            {patient.archiveNote}
                        </PrivacyBlur>}
                        <button {...tooltipProps('Riporta la scheda tra i pazienti in carico')} type="button" onClick={handleRestore} className="mf-button-text">Riattiva scheda</button>
                    </p>
                )}

                <div id="dati" className={workspaceStyles.anchorStack}>
                    <PatientEditForm
                        key={id}
                        initialRecord={patient}
                        onSaved={() => router.push(`/patients/${id}`)}
                        onReloaded={(record) => setReloadedPatient(current => current?.id === id
                            && (current.version ?? -1) > (record.version ?? -1) ? current : record)}
                    />
                </div>

                <section id="azioni" aria-labelledby="patient-actions-title" className={styles.patientActions}>
                    <h2 id="patient-actions-title">Archiviazione ed eliminazione</h2>
                    <div className={styles.patientActionRow}>
                        <p>Esporta la scheda in formato FHIR.</p>
                        <button {...tooltipProps('Scarica la scheda in formato FHIR per il Fascicolo o un altro sistema')} type="button" onClick={() => { setActionType('export'); setIsActionModalOpen(true); }} className="mf-button-secondary">Esporta FHIR</button>
                    </div>
                    {!patient.isArchived ? <div className={styles.patientActionRow}>
                        <p>La scheda esce dall’elenco degli attivi. Si può riattivare.</p>
                        <button {...tooltipProps('Toglie la scheda dai pazienti in carico senza cancellarla')} type="button" onClick={() => { setActionType('archive'); setIsActionModalOpen(true); }} className="mf-button-secondary">Archivia</button>
                    </div> : <div className={styles.patientActionRow}>
                        <p>La scheda è archiviata. Riattivata, torna fra gli attivi.</p>
                        <button {...tooltipProps('Riporta la scheda tra i pazienti in carico')} type="button" onClick={handleRestore} className="mf-button-secondary">Riattiva</button>
                    </div>}
                    <div className={styles.patientActionRow}>
                        <p>La scheda va nel Cestino con il motivo indicato. Si ripristina dall’app per iPhone e iPad.</p>
                        <button {...tooltipProps('Sposta la scheda nel cestino dopo una conferma')} type="button" onClick={() => { setActionType('delete'); setIsActionModalOpen(true); }} className="mf-button-destructive">Elimina</button>
                    </div>
                </section>

                <PatientActionModal
                    isOpen={isActionModalOpen}
                    onClose={() => setIsActionModalOpen(false)}
                    onConfirm={handleAction}
                    patientName={patientDisplayName(patient, 'given-first')}
                    actionType={actionType}
                />
            </div>
        </Kree8WorkspaceShell>
    );
}
