'use client';

import { VOLUME_ACKNOWLEDGEMENT } from '@/scripts/backup-destination-policy-text';
import { formatCountLabel } from '@/lib/format-count';
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle, FolderArchive, RefreshCw, Save } from 'lucide-react';
import styles from '@/components/settings/settings-lume.module.css';
import { Disclosure } from './disclosure';
import { ViewState } from './ui/view-state';
import composition from './settings/backup-composition.module.css';

type BackupSchedulerResponse = {
    supported: boolean;
    installed: boolean | null;
    observationMessage?: string;
    plistPath: string | null;
    state: {
        revision: string;
        config: {
            enabled: boolean;
            hour: number;
            minute: number;
            destinationDir: string;
            retentionKeepArtifacts: number;
            volumeProtectionAcknowledged?: boolean;
        };
        run: {
            lastRunAt: string | null;
            lastRunStatus: 'success' | 'error' | null;
            lastRunMessage: string | null;
            lastArtifactPath: string | null;
            lastRetentionAt: string | null;
            lastRetentionDeletedCount: number | null;
            lastRetentionDeletedBytes: number | null;
            lastRetentionMode: 'auto' | 'manual' | null;
        };
    };
};

type BackupRetentionPreview = {
    destinationDir: string;
    keepArtifacts: number;
    artifactCount: number;
    orphanTempCount: number;
    deleteCount: number;
    deleteBytes: number;
    items: Array<{
        path: string;
        kind: 'artifact' | 'temp';
        reason: 'keep-last-n' | 'orphan-temp';
        sizeBytes: number;
        modifiedAt: string | null;
    }>;
};

function toTimeValue(hour: number, minute: number): string {
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function formatBytes(value: number): string {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const INPUT_CLASS = 'mf-input mt-1 p-3';
const PRIMARY_BUTTON_CLASS = 'ui-btn-primary lume-press px-5 py-2.5 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON_CLASS = 'mf-btn-secondary lume-press px-4 py-2.5 disabled:cursor-not-allowed disabled:opacity-50';

export default function BackupSchedulerUI({ primary = true }: { primary?: boolean }) {
    const [status, setStatus] = useState<BackupSchedulerResponse | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [isRunning, setIsRunning] = useState(false);
    const [isPreviewingRetention, setIsPreviewingRetention] = useState(false);
    const [isApplyingRetention, setIsApplyingRetention] = useState(false);
    const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
    const [volumeAcknowledged, setVolumeAcknowledged] = useState(false);
    const [conflicted, setConflicted] = useState(false);
    const [enabled, setEnabled] = useState(false);
    const [time, setTime] = useState('02:00');
    const [destinationDir, setDestinationDir] = useState('');
    const [retentionKeepArtifacts, setRetentionKeepArtifacts] = useState(14);
    const [retentionPreview, setRetentionPreview] = useState<BackupRetentionPreview | null>(null);

    const load = async (preserveDraft = false) => {
        setIsLoading(true);
        try {
            const response = await fetch('/api/system/backup-scheduler', { cache: 'no-store' });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload?.error || 'Failed to load backup scheduler status.');
            setStatus(payload);
            setConflicted(false);
            if (preserveDraft) return;
            setVolumeAcknowledged(false);
            setEnabled(Boolean(payload.state.config.enabled));
            setTime(toTimeValue(payload.state.config.hour, payload.state.config.minute));
            setDestinationDir(payload.state.config.destinationDir);
            setRetentionKeepArtifacts(payload.state.config.retentionKeepArtifacts);
        } catch (error) {
            const text = error instanceof Error ? error.message : 'Errore caricamento backup automatico.';
            setStatus(null);
            setMessage({ type: 'error', text });
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        void load();
    }, []);

    const timeParts = useMemo(() => {
        const [hourString = '02', minuteString = '00'] = time.split(':');
        return {
            hour: Number.parseInt(hourString, 10) || 2,
            minute: Number.parseInt(minuteString, 10) || 0,
        };
    }, [time]);

    const save = async () => {
        setIsSaving(true);
        setMessage(null);
        try {
            const response = await fetch('/api/system/backup-scheduler', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'save',
                    expectedRevision: status?.state.revision,
                    config: {
                        enabled,
                        hour: timeParts.hour,
                        minute: timeParts.minute,
                        destinationDir,
                        retentionKeepArtifacts,
                        volumeProtectionAcknowledged: volumeAcknowledged,
                    },
                }),
            });
            const payload = await response.json();
            if (response.status === 409) {
                setConflicted(true);
                setMessage({ type: 'error', text: payload.error });
                return;
            }
            if (!response.ok) {
                throw new Error(payload?.error || 'Esito non confermato. Rileggi lo stato prima di ripetere il salvataggio.');
            }
            setStatus(payload);
            setRetentionPreview(null);
            setMessage({ type: 'success', text: enabled ? 'Backup automatico attivato.' : 'Backup automatico disattivato.' });
        } catch (error) {
            setStatus(previous => previous ? { ...previous, installed: null } : null);
            const text = error instanceof Error ? error.message : 'Esito non confermato. Rileggi lo stato prima di ripetere il salvataggio.';
            setMessage({ type: 'error', text });
        } finally {
            setIsSaving(false);
        }
    };

    const runNow = async () => {
        setIsRunning(true);
        setMessage(null);
        try {
            const response = await fetch('/api/system/backup-scheduler', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'run-now' }),
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload?.result?.message || payload?.error || 'Esecuzione backup fallita.');
            setStatus(payload.status);
            setMessage({ type: 'success', text: payload.result?.message || 'Backup completato.' });
        } catch (error) {
            const text = error instanceof Error ? error.message : 'Esecuzione backup fallita.';
            setMessage({ type: 'error', text });
            await load();
        } finally {
            setIsRunning(false);
        }
    };

    const previewRetention = async () => {
        setIsPreviewingRetention(true);
        setMessage(null);
        try {
            const response = await fetch('/api/system/backup-scheduler', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'preview-retention',
                    config: {
                        enabled,
                        hour: timeParts.hour,
                        minute: timeParts.minute,
                        destinationDir,
                        retentionKeepArtifacts,
                    },
                }),
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload?.error || 'Anteprima retention fallita.');
            setRetentionPreview(payload.retention);
            setMessage({ type: 'info', text: payload.retention.deleteCount > 0 ? 'Anteprima retention aggiornata.' : 'Nessun file da rimuovere con la policy corrente.' });
        } catch (error) {
            const text = error instanceof Error ? error.message : 'Anteprima retention fallita.';
            setMessage({ type: 'error', text });
        } finally {
            setIsPreviewingRetention(false);
        }
    };

    const applyRetention = async () => {
        setIsApplyingRetention(true);
        setMessage(null);
        try {
            const response = await fetch('/api/system/backup-scheduler', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'apply-retention',
                    expectedRevision: status?.state.revision,
                    config: {
                        enabled,
                        hour: timeParts.hour,
                        minute: timeParts.minute,
                        destinationDir,
                        retentionKeepArtifacts,
                    },
                }),
            });
            const payload = await response.json();
            if (!response.ok) throw new Error(payload?.error || 'Pulizia retention fallita.');
            setStatus(payload.status);
            setRetentionPreview(null);
            const deletedCount = payload?.retention?.deletedCount ?? 0;
            const deletedBytes = payload?.retention?.deletedBytes ?? 0;
            setMessage({
                type: 'success',
                text: deletedCount > 0
                    ? `Conservazione applicata: ${formatCountLabel(deletedCount, 'rimosso {count} file', 'rimossi {count} file', { template: true })} (${formatBytes(deletedBytes)}).`
                    : 'Conservazione applicata: nessun file rimosso.',
            });
        } catch (error) {
            const text = error instanceof Error ? error.message : 'Pulizia retention fallita.';
            setMessage({ type: 'error', text });
            await load();
        } finally {
            setIsApplyingRetention(false);
        }
    };

    const lastRun = status?.state.run;
    /* scheduling registration is platform-specific; manual run and retention stay available everywhere */
    const schedulingUnsupported = Boolean(status && !status.supported);

    return (
        <div className={composition.scheduler}>
            <div className="flex items-start justify-between gap-4">
                <div>
                    <p>Imposta orario, cartella e numero di copie da conservare.</p>
                    <Disclosure title="Dettagli della pianificazione">
                        <p>Schedulazione cross-platform: LaunchAgent su macOS, Task Scheduler su Windows, systemd-timer o cron su Linux. Il runner headless locale e lo stesso ovunque.</p>
                    </Disclosure>
                </div>
                {status && (
                    <span className={`shrink-0 whitespace-nowrap text-xs font-medium px-2.5 py-1 rounded-full border ${status.installed ? 'graphite-chip-tone-success' : 'graphite-chip-tone-muted'}`}>
                        {status.installed === null ? 'Stato non confermato' : status.installed ? 'Installato' : 'Non installato'}
                    </span>
                )}
            </div>

            {isLoading ? <ViewState state="loading" title="Lettura della pianificazione…" />
                : !status ? <ViewState state="unavailable" title="Pianificazione non disponibile" detail={message?.text}
                    action={{ label: 'Rileggi stato', onClick: () => void load() }} /> : null}
            {status?.observationMessage && <p role="alert" className="text-sm text-[color:var(--lume-signal-warning)]">{status.observationMessage}</p>}
            {!isLoading && schedulingUnsupported && (
                <div className="mf-alert mf-alert-warning px-3 py-2 text-sm">
                    Lo scheduling automatico non e disponibile su questa piattaforma. Puoi comunque eseguire il backup manuale con «Esegui adesso» e usare la pulizia retention.
                </div>
            )}

            <div className={composition.fields} hidden={!status}>
                <label className={styles.backupField}>
                    <span>Attiva backup notturno</span>
                    <input
                        type="checkbox"
                        checked={enabled}
                        disabled={schedulingUnsupported}
                        onChange={(event) => setEnabled(event.target.checked)}
                        className="rounded border-[color:var(--lume-rule-strong)] accent-[color:var(--lume-ink-fresh)] focus:ring-[color:var(--lume-ink-fresh)] disabled:opacity-50"
                    />
                </label>

                <label className={styles.backupField}>
                    Orario
                    <input
                        type="time"
                        value={time}
                        disabled={schedulingUnsupported}
                        onChange={(event) => setTime(event.target.value)}
                        className={INPUT_CLASS}
                    />
                </label>

                <label className={styles.backupField}>
                    Destinazione
                    <input
                        type="text"
                        value={destinationDir}
                        onChange={(event) => { setDestinationDir(event.target.value); setVolumeAcknowledged(false); }}
                        placeholder="Percorso assoluto della cartella backup"
                        className={INPUT_CLASS}
                    />
                </label>

                <label className={styles.backupField}>
                    Mantieni ultimi backup
                    <input
                        type="number"
                        min={1}
                        max={365}
                        value={retentionKeepArtifacts}
                        onChange={(event) => setRetentionKeepArtifacts(Math.max(1, Number.parseInt(event.target.value || '1', 10) || 1))}
                        className={INPUT_CLASS}
                    />
                </label>
            </div>

            <Disclosure title="Quali file vengono rimossi">
                <p>La retention automatica e limitata ai file `mediflow-backup-v1-*.mediflow` e ai `.tmp` orfani nella cartella configurata. Nessun allegato clinico o file arbitrario viene toccato.</p>
            </Disclosure>

            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" checked={volumeAcknowledged} onChange={event => setVolumeAcknowledged(event.target.checked)} />
                <span>{VOLUME_ACKNOWLEDGEMENT}</span>
            </label>
            <p className="text-sm">Scegli una cartella già esistente, locale e non sincronizzata. La destinazione e il volume vengono controllati dal server e a ogni esecuzione.</p>
            <div className={styles.backupActions}>
                {status ? <button type="button" onClick={() => void load(conflicted)} disabled={isLoading || isSaving || isRunning} className={SECONDARY_BUTTON_CLASS}>
                    <RefreshCw className="w-4 h-4" /> Rileggi stato
                </button> : null}
                <button
                    onClick={save}
                    disabled={conflicted || isSaving || isLoading || !status || status.installed === null || schedulingUnsupported}
                    className={primary ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS}
                    data-backup-primary={primary || undefined}
                >
                    {isSaving ? <RefreshCw className="w-4 h-4" /> : <Save className="w-4 h-4" />}
                    Salva schedulazione
                </button>
            </div>
            <div className={styles.backupActionRow}><span>Backup manuale</span>
                <button
                    onClick={runNow}
                    disabled={isRunning}
                    className={SECONDARY_BUTTON_CLASS}
                >
                    {isRunning ? <RefreshCw className="w-4 h-4" /> : <FolderArchive className="w-4 h-4" />}
                    Esegui adesso
                </button>
            </div>
            <div className={styles.backupActionRow}><span>Pulizia degli archivi precedenti</span>
                <button
                    onClick={previewRetention}
                    disabled={isPreviewingRetention}
                    className={SECONDARY_BUTTON_CLASS}
                >
                    {isPreviewingRetention ? <RefreshCw className="w-4 h-4" /> : <RefreshCw className="w-4 h-4" />}
                    Anteprima retention
                </button>
                <button
                    onClick={applyRetention}
                    disabled={isApplyingRetention}
                    className={SECONDARY_BUTTON_CLASS}
                >
                    {isApplyingRetention ? <RefreshCw className="w-4 h-4" /> : <FolderArchive className="w-4 h-4" />}
                    Applica pulizia
                </button>
            </div>

            {lastRun && (
                <Disclosure title="Ultima esecuzione e pulizia">
                    <p><strong>Ultimo run:</strong> {lastRun.lastRunAt ?? 'mai eseguito'}</p>
                    <p><strong>Esito:</strong> {lastRun.lastRunStatus ?? 'n/d'}</p>
                    {lastRun.lastRunMessage && <p><strong>Messaggio:</strong> {lastRun.lastRunMessage}</p>}
                    {lastRun.lastArtifactPath && <p><strong>Artifact:</strong> <code>{lastRun.lastArtifactPath}</code></p>}
                    {lastRun.lastRetentionAt && (
                        <p>
                            <strong>Ultima retention:</strong> {lastRun.lastRetentionAt}
                            {' '}({lastRun.lastRetentionMode ?? 'n/d'}, {formatCountLabel(lastRun.lastRetentionDeletedCount ?? 0, 'rimosso {count} file', 'rimossi {count} file', { template: true })}, {formatBytes(lastRun.lastRetentionDeletedBytes ?? 0)})
                        </p>
                    )}
                    {status?.plistPath && <p><strong>LaunchAgent:</strong> <code>{status.plistPath}</code></p>}
                </Disclosure>
            )}

            {retentionPreview && (
                <div className="mf-section mf-section-tight space-y-2 text-sm" style={{ color: 'var(--lume-ink-muted)' }}>
                    <p><strong>Anteprima retention:</strong> {formatCountLabel(retentionPreview.deleteCount, 'file candidato', 'file candidati')}, {formatBytes(retentionPreview.deleteBytes)} totali.</p>
                    <p><strong>Policy:</strong> mantieni ultimi {retentionPreview.keepArtifacts} artifact nella cartella {retentionPreview.destinationDir}</p>
                    <p>La pulizia riguarda soltanto questa cartella. Le copie in altre cartelle non vengono spostate né eliminate.</p>
                    <p><strong>Inventario:</strong> {retentionPreview.artifactCount} artifact gestiti, {retentionPreview.orphanTempCount} `.tmp` orfani</p>
                    {retentionPreview.items.length > 0 && (
                        <div className="space-y-1">
                            {retentionPreview.items.slice(0, 5).map((item) => (
                                <p key={item.path}>
                                    <code>{item.path}</code> · {item.reason === 'keep-last-n' ? 'eccede keep-last-N' : 'tmp orfano'} · {formatBytes(item.sizeBytes)}
                                </p>
                            ))}
                            {retentionPreview.items.length > 5 && (
                                <p>{formatCountLabel(retentionPreview.items.length - 5, 'Un altro file non mostrato.', 'Altri {count} file non mostrati.', { template: true })}</p>
                            )}
                        </div>
                    )}
                </div>
            )}

            {message && status && (
                <div role={message.type === 'error' ? 'alert' : 'status'} className={`mf-alert px-4 py-3 flex items-center gap-2 text-sm ${
                    message.type === 'success'
                        ? 'mf-alert-success'
                        : message.type === 'error'
                            ? 'mf-alert-critical'
                            : 'mf-alert-info'
                }`}>
                    {message.type === 'success' ? <CheckCircle className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
                    <span>{message.text}</span>
                </div>
            )}
        </div>
    );
}
