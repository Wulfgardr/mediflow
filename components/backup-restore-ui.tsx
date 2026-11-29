'use client';

import { checkAuthHealthRequest, readUnlockParameters } from '@/lib/security/client-auth-api';
import { deriveUnlockMaterial } from '@/lib/security/unlock-credential';
import { planUnlock, LONG_PIN_NOTICE, LONG_PIN_CONFIRM_LABEL } from '@/lib/security/unlock-plan';
import { formatCountLabel } from '@/lib/format-count';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Upload, AlertTriangle, CheckCircle, RefreshCw, ShieldCheck } from 'lucide-react';
import { BackupRestoreBlockedError, BackupRestorePreflightError, BackupRestoreResponseLostError, exportRawDatabase, importRawDatabase, verifyRawDatabase, type PreparedBackupRestore } from '@/lib/db';
import { BackupRestoreKeyError } from '@/lib/backup-restore-key-check';
import { forgetRestoreReceipt, pendingRestoreReceipt, readWebRestoreReceipt, rememberRestoreReceipt } from '@/lib/web-restore-receipt-client';
import { useSecurity } from './security-provider';
import { RecoveryBackupUI } from './recovery-backup-ui';
import { Disclosure } from './disclosure';
import composition from './settings/backup-composition.module.css';

// WUL-297: parola chiave richiesta per confermare il restore.
const RESTORE_CONFIRM_KEYWORD = 'RIPRISTINA';
const uncertainRestore: Outcome = { type: 'info', message: 'Esito del ripristino non accertato.' };

// Each outcome names its state and says what to do next: a created backup is not a verified one,
// a verified one is not a proven restore, and a blocked restore has changed nothing.
type Outcome = {
    type: 'success' | 'error' | 'info';
    title?: string;
    message: string;
    nextStep?: string;
    preflight?: BackupRestorePreflightError['preflight'];
};

const BLOCKED_NEXT_STEP: Record<string, string> = {
    audit: 'Lo storico di audit del backup è in conflitto con quello di questo archivio. Controlla di aver scelto un backup di questo studio.',
    runtime_fence: 'Riavvia MediFlow e riprova.',
};

function retiredPatientsLabel(count: number): string {
    return count === 1 ? '1 fascicolo ritirato' : `${count.toLocaleString('it-IT')} fascicoli ritirati`;
}

function failedOutcome(err: unknown, action: 'verify' | 'restore'): Outcome {
    const message = err instanceof TypeError ? 'Impossibile contattare MediFlow.'
        : err instanceof Error ? err.message : 'Il file potrebbe essere corrotto.';
    if (err instanceof BackupRestorePreflightError) {
        return {
            type: 'error', message, preflight: err.preflight,
            title: action === 'verify' ? 'Backup non valido' : 'Ripristino bloccato',
            nextStep: action === 'verify'
                ? 'Non usarlo per un ripristino: crea un backup nuovo.'
                : 'I dati attuali non sono stati modificati. Scegli un altro backup o crea un backup nuovo.',
        };
    }
    if (err instanceof BackupRestoreKeyError) {
        return {
            type: 'error', message,
            title: action === 'verify' ? 'Backup non leggibile con questa chiave' : 'Ripristino bloccato',
            nextStep: 'Sblocca MediFlow con le credenziali dello studio che ha creato il backup.',
        };
    }
    if (err instanceof BackupRestoreBlockedError) {
        if (err.reason === 'snapshot' || err.reason === 'source') {
            const changed = err.reason === 'snapshot' ? 'L’archivio è cambiato' : 'Il file è cambiato';
            return {
                type: 'error',
                title: 'Ripristino bloccato',
                message: changed + ' dopo la verifica. I dati sono rimasti intatti.',
                nextStep: 'Verifica di nuovo il file selezionandolo per il ripristino.',
            };
        }
        if (['legal_hold', 'retention_unreadable', 'retired_patient_material'].includes(err.reason ?? '')) {
            return { type: 'error', title: 'Ripristino bloccato', message };
        }
        return { type: 'error', title: 'Ripristino bloccato', message, nextStep: BLOCKED_NEXT_STEP[err.reason ?? ''] ?? 'Riprova; se si ripete, conserva il backup e segnala il problema.' };
    }
    return { type: 'error', title: action === 'verify' ? 'Verifica non riuscita' : 'Ripristino non riuscito', message };
}

export default function BackupRestoreUI({ recoveryPrimary = true, onRestorePendingChange, children }: {
    recoveryPrimary?: boolean;
    onRestorePendingChange?: (pending: boolean) => void;
    children?: ReactNode;
}) {
    const { isAuthenticated, lock, unlockCredential } = useSecurity();
    const [restoreSecret, setRestoreSecret] = useState('');
    const [longPinConfirmed, setLongPinConfirmed] = useState(false);
    const [longPinNotice, setLongPinNotice] = useState(false);
    const [exportConfirmed, setExportConfirmed] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [status, setStatus] = useState<Outcome | null>(null);
    const [pendingRestoreFile, setPendingRestoreFile] = useState<(PreparedBackupRestore & { name: string }) | null>(null);
    const [restoreConfirmText, setRestoreConfirmText] = useState('');
    const [receiptId, setReceiptId] = useState(pendingRestoreReceipt);
    const resumeAttempted = useRef(false);

    const verifyReceipt = useCallback(async (id: string) => {
        setIsLoading(true);
        try {
            const result = await readWebRestoreReceipt(id);
            if (result.status === 'locked') {
                window.location.reload();
                return;
            }
            if (result.status === 'found') {
                forgetRestoreReceipt(id);
                setReceiptId(null);
                const { excludedRetiredPatients } = result.receipt;
                const exclusions = excludedRetiredPatients > 0 ? ` con esclusione di ${retiredPatientsLabel(excludedRetiredPatients)}` : '';
                setStatus({ type: 'success', message: `Ripristino completato${exclusions} (ricevuta ${result.receipt.id}).` });
            } else {
                setStatus({ type: 'info', message: 'Nessun ripristino registrato finora.' });
            }
        } catch {
            setStatus(uncertainRestore);
        } finally {
            setIsLoading(false);
        }
    }, []);

    const resumeReceipt = useCallback((element: HTMLDivElement | null) => {
        if (!element || resumeAttempted.current) return;
        resumeAttempted.current = true;
        const id = pendingRestoreReceipt();
        if (id) void verifyReceipt(id);
    }, [verifyReceipt]);

    const restorePending = pendingRestoreFile !== null || receiptId !== null;
    useEffect(() => { onRestorePendingChange?.(restorePending); }, [restorePending, onRestorePendingChange]);

    const handleExport = async () => {
        setIsLoading(true);
        setStatus(null);
        try {
            const json = await exportRawDatabase();
            const blob = new Blob([json], { type: 'application/json' });
            const url = URL.createObjectURL(blob);

            const a = document.createElement('a');
            a.href = url;
            a.download = `mediflow-backup-v1-${new Date().toISOString().slice(0, 10)}.mediflow`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);

            setStatus({
                type: 'success', title: 'Backup creato', message: 'Il file è stato scaricato.',
                nextStep: 'Non è ancora verificato: selezionalo con «Verifica un backup» e conservane una copia fuori da questo computer.',
            });
        } catch (e) {
            console.error(e);
            setStatus({ type: 'error', title: 'Backup non creato', message: 'Errore durante l\'export del backup.' });
        } finally {
            setIsLoading(false);
        }
    };

    // Same key check and preflight as a restore, through a route that cannot write.
    const handleVerifyFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || isLoading) return;

        setIsLoading(true);
        setStatus({ type: 'info', message: 'Verifica in corso...' });
        try {
            const verified = await verifyRawDatabase(file);
            const exclusions = verified.excludedRetiredPatients > 0
                ? ` Il ripristino escluderà ${retiredPatientsLabel(verified.excludedRetiredPatients)}.` : '';
            const created = verified.createdAt ? `, creato il ${new Date(verified.createdAt).toLocaleString('it-IT')}` : '';
            setStatus({
                type: 'success', title: 'Backup verificato',
                message: `Formato e integrità sono validi e la chiave sbloccata lo legge: ${verified.records.toLocaleString('it-IT')} record in ${formatCountLabel(verified.collections, 'collezione', 'collezioni')}${created}.${exclusions}`,
                nextStep: 'Verificato non significa provato: che un backup si ripristini lo dimostra la prova di ripristino, descritta qui sotto.',
            });
        } catch (err) {
            console.error(err);
            setStatus(failedOutcome(err, 'verify'));
        } finally {
            setIsLoading(false);
        }
    };

    const cancelRestore = () => {
        setPendingRestoreFile(null);
        setRestoreConfirmText('');
        setRestoreSecret('');
        setLongPinConfirmed(false);
        setLongPinNotice(false);
    };

    const handleRestoreFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || pendingRestoreFile || receiptId || isLoading) return;

        cancelRestore();
        setIsLoading(true);
        setStatus({ type: 'info', message: 'Verifica in corso...' });
        try {
            const verification = await verifyRawDatabase(file);
            setPendingRestoreFile({ name: file.name, id: crypto.randomUUID(), source: file, verification });
            setStatus(null);
        } catch (err) {
            setStatus(failedOutcome(err, 'verify'));
        } finally {
            setIsLoading(false);
        }
    };

    const restoreConfirmed = restoreConfirmText.trim().toUpperCase() === RESTORE_CONFIRM_KEYWORD;

    const confirmRestore = async () => {
        if (!pendingRestoreFile || !restoreConfirmed || !restoreSecret || isLoading) return;

        setIsLoading(true);
        setStatus({ type: 'info', message: 'Ripristino in corso...' });

        try {
            const health = await checkAuthHealthRequest({ fresh: true });
            const plan = planUnlock({ shown: unlockCredential, current: readUnlockParameters(health.payload?.unlock),
                secret: restoreSecret, longPinConfirmed });
            if (plan.action === 'refuse') throw new Error(plan.message);
            if (plan.action === 'confirm-long-pin') {
                setLongPinNotice(true);
                setStatus({ type: 'error', message: LONG_PIN_NOTICE });
                return;
            }
            const credential = plan.action === 'derive'
                ? { verifier: (await deriveUnlockMaterial(restoreSecret, Uint8Array.from(atob(plan.salt), c => c.charCodeAt(0)))).verifier }
                : { pin: restoreSecret };
            setRestoreSecret('');
            const { excludedRetiredPatients } = await importRawDatabase(pendingRestoreFile, credential);
            cancelRestore();
            setStatus({ type: 'success', title: 'Ripristino completato', message: excludedRetiredPatients > 0
                ? `Il ripristino ha escluso ${retiredPatientsLabel(excludedRetiredPatients)}.`
                : 'I dati del backup sono stati ripristinati.' });

            // Wait a sec then lock/reload
            setTimeout(() => {
                lock();
                window.location.reload();
            }, 2000);

        } catch (err) {
            if (err instanceof BackupRestoreResponseLostError) {
                rememberRestoreReceipt(pendingRestoreFile.id);
                setReceiptId(pendingRestoreFile.id);
                cancelRestore();
                setStatus(uncertainRestore);
                return;
            }
            console.error(err);
            if (err instanceof BackupRestoreBlockedError && (err.reason === 'snapshot' || err.reason === 'source'
                || err.reason === 'legal_hold' || err.reason === 'retired_patient_material' || err.reason === 'retention_unreadable')) {
                cancelRestore();
            } else {
                setRestoreSecret('');
            }
            setStatus(failedOutcome(err, 'restore'));
        } finally {
            setIsLoading(false);
        }
    };

    if (!isAuthenticated) return null;
    const outcome = status ?? (receiptId ? uncertainRestore : null);

    return (
        <div className={composition.workspace} ref={resumeReceipt}>
            <RecoveryBackupUI primary={recoveryPrimary && !pendingRestoreFile} />
            {children}
            <section className={composition.section}>
                <h3 className={composition.sectionTitle}>
                    Esportazione portabile
                </h3>
                <p className="mb-4 mt-2 text-sm" style={{ color: 'var(--lume-ink-muted)' }}>
                    Scarica un file <code>.mediflow</code> con le collezioni esportabili. Non è il backup completo di recupero: non contiene gli account e gli involucri delle chiavi. Il ripristino valida formato, versione e integrità prima di sovrascrivere i dati.
                    <br />
                    <span className="font-semibold text-[color:var(--lume-signal-warning)]">Nota:</span> il restore copre le collezioni esportabili via API locale; i dati non validi vengono rifiutati prima della scrittura.
                </p>
                <label className="mb-4 flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={exportConfirmed} onChange={e => setExportConfirmed(e.target.checked)} />
                    <span>Il file portabile contiene categorie leggibili in chiaro: nomi, codici fiscali, date di nascita,
                        farmaci e dosaggi, valori di laboratorio e titoli dei controlli. Confermo che lo salverò in una
                        destinazione locale protetta, senza sincronizzazione o condivisione non autorizzata.</span>
                </label>
                <div className={composition.actions}>
                <button
                    onClick={handleExport}
                    disabled={isLoading || !exportConfirmed}
                    className="mf-btn-secondary lume-press px-5 py-2.5 disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {isLoading ? <RefreshCw className="w-4 h-4" /> : <Download className="w-4 h-4" />}
                    Scarica Backup
                </button>
                <label className={`mf-btn-secondary lume-press w-fit cursor-pointer ${composition.fileControl}`}>
                    <ShieldCheck className="w-4 h-4" />
                    Verifica un backup
                    <input
                        type="file"
                        accept=".mediflow,.json"
                        onChange={handleVerifyFileSelected}
                        disabled={isLoading}
                        data-testid="backup-verify-input"
                        className="sr-only"
                    />
                </label>
                </div>
                <p className="mt-4 text-sm" style={{ color: 'var(--lume-ink-muted)' }}>
                    <strong>Verificare</strong> controlla formato, integrità e chiave senza toccare i dati.{' '}
                    <strong>Provare un ripristino</strong> è un passo diverso: chiedi assistenza per usare una copia separata
                    dell’archivio e confrontare pazienti, diario e documenti dopo il recupero. Conserva l’originale e non usare l’archivio di lavoro per la prova.
                </p>
            </section>

            <section className={composition.section}>
                <h3 className={composition.sectionTitle}>
                    Ripristino del file portabile
                </h3>
                <div className="mf-alert mf-alert-warning mt-2 mb-4 p-4 flex gap-3 text-sm">
                    <AlertTriangle className="w-5 h-5 flex-shrink-0" />
                    <p>
                        Il ripristino <strong>sostituirà pazienti, voci, allegati e gli altri dati del formato portabile</strong> con quelli del file.
                        Account e chiavi restano invariati. Le attestazioni attive tornano inattive. Lo storico viene conservato; gli eventi importati sono segnalati da eventi locali di importazione. Usa solo file di provenienza fidata: il checksum non autentica chi li ha creati.
                        Il file viene verificato prima della scrittura e rifiutato se il manifest non coincide.
                    </p>
                </div>

                <label className={`mf-btn-secondary lume-press w-fit cursor-pointer ${composition.fileControl}`}>
                    {isLoading ? <RefreshCw className="w-4 h-4" /> : <Upload className="w-4 h-4" />}
                    Seleziona file .mediflow v1
                    <input
                        type="file"
                        accept=".mediflow,.json"
                        onChange={handleRestoreFileSelected}
                        disabled={isLoading || receiptId !== null || pendingRestoreFile !== null}
                        className="sr-only"
                    />
                </label>

                {pendingRestoreFile && (
                    // WUL-297: superficie di conferma esplicita per il restore.
                    <div
                        data-testid="restore-confirmation-panel"
                        className="mf-alert mf-alert-critical mt-4 space-y-3 p-4"
                    >
                        <div className="flex items-start gap-2 text-sm font-semibold">
                            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                            <p>
                                ATTENZIONE: <strong>I dati del formato portabile verranno sostituiti</strong> con quelli del file selezionato.
                                Account e chiavi restano invariati. Le attestazioni attive tornano inattive. Lo storico viene conservato; gli eventi importati sono segnalati da eventi locali di importazione. Usa solo file di provenienza fidata: il checksum non autentica chi li ha creati.
                                L&apos;operazione non è reversibile. Le altre schede verranno ricaricate;
                                i dispositivi abbinati dovranno essere abbinati e sincronizzati di nuovo.
                            </p>
                        </div>
                        <p className="text-xs">
                            <code>{pendingRestoreFile.name}</code>{' · '}
                            {formatCountLabel(pendingRestoreFile.verification.records, 'record', 'record')}
                            {pendingRestoreFile.verification.createdAt && (' · ' + new Date(pendingRestoreFile.verification.createdAt).toLocaleString('it-IT'))}
                        </p>
                        {pendingRestoreFile.verification.excludedRetiredPatients > 0 && (
                            <p>Il ripristino escluderà {retiredPatientsLabel(pendingRestoreFile.verification.excludedRetiredPatients)}.</p>
                        )}
                        <label className="block text-sm mb-3">
                            {unlockCredential === 'passphrase' ? 'Passphrase amministrativa' : 'PIN amministrativo'}
                            <input type="password" autoComplete="current-password" value={restoreSecret}
                                onChange={e => { setRestoreSecret(e.target.value); setLongPinConfirmed(false); setLongPinNotice(false); }}
                                className="mf-input mt-1 w-full" />
                        </label>
                        {longPinNotice && <label className="block text-sm mb-3">
                            <input type="checkbox" checked={longPinConfirmed} onChange={e => setLongPinConfirmed(e.target.checked)} />
                            {LONG_PIN_CONFIRM_LABEL}
                        </label>}
                        <label className="block text-xs font-medium">
                            Scrivi <strong>{RESTORE_CONFIRM_KEYWORD}</strong> per procedere
                            <input
                                type="text"
                                value={restoreConfirmText}
                                onChange={(e) => setRestoreConfirmText(e.target.value)}
                                placeholder={RESTORE_CONFIRM_KEYWORD}
                                autoComplete="off"
                                spellCheck={false}
                                data-testid="restore-confirmation-input"
                                className="mf-input mt-1 w-full px-3 py-2 text-sm"
                            />
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={cancelRestore}
                                disabled={isLoading}
                                data-backup-primary="true"
                                className="ui-btn-primary inline-flex items-center px-4 py-2 text-xs font-semibold disabled:opacity-50"
                            >
                                Annulla
                            </button>
                            <button
                                type="button"
                                onClick={confirmRestore}
                                disabled={!restoreConfirmed || !restoreSecret || isLoading}
                                data-testid="restore-confirmation-submit"
                                className="mf-button-destructive inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                {isLoading ? <RefreshCw className="w-3.5 h-3.5" /> : <Upload className="w-3.5 h-3.5" />}
                                Ripristina adesso
                            </button>
                        </div>
                    </div>
                )}
            </section>

            {outcome && (
                <div className={`mf-alert p-4 flex items-center gap-3 ${outcome.type === 'success' ? 'mf-alert-success' :
                        outcome.type === 'error' ? 'mf-alert-critical' :
                            'mf-alert-info'
                    }`}>
                    {outcome.type === 'success' && <CheckCircle className="w-5 h-5" />}
                    {outcome.type === 'error' && <AlertTriangle className="w-5 h-5" />}
                    <div className="space-y-3" data-testid="backup-outcome" role={outcome.type === 'error' ? 'alert' : 'status'}>
                        {outcome.title && <p className="font-semibold">{outcome.title}</p>}
                        <p className="font-medium">{outcome.message}</p>
                        {receiptId && <div className="flex gap-2">
                            <button type="button" className="mf-btn-secondary px-3 py-1" disabled={isLoading}
                                onClick={() => void verifyReceipt(receiptId)}>Verifica</button>
                            <button type="button" className="mf-btn-secondary px-3 py-1" disabled={isLoading} onClick={() => {
                                forgetRestoreReceipt(receiptId);
                                setReceiptId(null);
                                setStatus(null);
                            }}>Chiudi</button>
                        </div>}
                        {outcome.nextStep && <p className="text-sm">{outcome.nextStep}</p>}
                        {outcome.preflight && (
                            <Disclosure title="Dettagli della verifica">
                                <div className="border-t border-[color:var(--lume-rule)] py-2">
                                    <p className="font-semibold">Preflight restore</p>
                                    <p>
                                        Data dir: <code>{outcome.preflight.target.dataDir ?? 'n/d'}</code>
                                    </p>
                                    <p>
                                        Database target: <code>{outcome.preflight.target.dbPath ?? 'n/d'}</code>
                                    </p>
                                </div>
                                <div className="space-y-2">
                                    {outcome.preflight.checks.map((check) => (
                                        <div key={check.id} className="border-t border-[color:var(--lume-rule)] py-2">
                                            <p className="font-semibold">
                                                {check.status === 'pass' ? 'PASS' : 'FAIL'} · <code>{check.id}</code>
                                            </p>
                                            <p>{check.message}</p>
                                            {check.remediation && <p className="opacity-80">{check.remediation}</p>}
                                        </div>
                                    ))}
                                </div>
                            </Disclosure>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
