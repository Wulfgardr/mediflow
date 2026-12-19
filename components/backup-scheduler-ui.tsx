'use client';

import { VOLUME_ACKNOWLEDGEMENT } from '@/scripts/backup-destination-policy-text';
import { formatBytes, formatCountLabel } from '@/lib/format-count';
import type { BackupRetentionPreview, BackupSchedulerStatus } from '@/lib/backup-scheduler';
import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle, FolderArchive, RefreshCw, Save, Trash2 } from 'lucide-react';
import styles from '@/components/settings/settings-lume.module.css';
import { Disclosure } from './disclosure';
import { ViewState } from './ui/view-state';
import composition from './settings/backup-composition.module.css';

type Action = 'save' | 'run' | 'preview' | 'apply';
type Message = { type: 'success' | 'error' | 'info'; text: string };

const RUN_OUTCOME = { success: 'Riuscito', error: 'Non riuscito', none: 'Mai eseguito' };
const UNCONFIRMED = 'Esito non confermato. Rileggi lo stato prima di ripetere il salvataggio.';
const PRIMARY_BUTTON_CLASS = 'ui-btn-primary lume-press px-5 py-2.5 disabled:cursor-not-allowed disabled:opacity-50';
const SECONDARY_BUTTON_CLASS = 'mf-btn-secondary lume-press px-4 py-2.5 disabled:cursor-not-allowed disabled:opacity-50';

const toTimeValue = (hour: number, minute: number) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
const formatDate = (value: string) => new Date(value).toLocaleString('it-IT');

function ActionButton({ busy, busyLabel, icon, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { busy: boolean; busyLabel: string; icon: ReactNode }) {
    return <button type="button" className={SECONDARY_BUTTON_CLASS} {...props}>
        {busy ? <RefreshCw className="w-4 h-4 animate-spin" /> : icon}
        {busy ? busyLabel : children}
    </button>;
}

async function post(body: object) {
    const response = await fetch('/api/system/backup-scheduler', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { response, payload: await response.json() };
}

export default function BackupSchedulerUI({ primary = true }: { primary?: boolean }) {
    const [status, setStatus] = useState<BackupSchedulerStatus | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [pending, setPending] = useState<Action | null>(null);
    const [message, setMessage] = useState<Message & { action?: Action } | null>(null);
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
            if (!response.ok) throw new Error(payload?.error || 'Lettura del backup automatico non riuscita.');
            setStatus(payload);
            setConflicted(false);
            if (preserveDraft) return;
            setVolumeAcknowledged(false);
            setEnabled(Boolean(payload.state.config.enabled));
            setTime(toTimeValue(payload.state.config.hour, payload.state.config.minute));
            setDestinationDir(payload.state.config.destinationDir);
            setRetentionKeepArtifacts(payload.state.config.retentionKeepArtifacts);
        } catch (error) {
            setStatus(null);
            setMessage({ type: 'error', text: error instanceof Error ? error.message : 'Lettura del backup automatico non riuscita.' });
        } finally {
            setIsLoading(false);
        }
    };

    useEffect(() => {
        void load();
    }, []);

    const [hourString = '02', minuteString = '00'] = time.split(':');
    const config = { enabled, hour: Number.parseInt(hourString, 10) || 2, minute: Number.parseInt(minuteString, 10) || 0, destinationDir, retentionKeepArtifacts };

    const act = async (action: Action, fallback: string, task: () => Promise<Message>, onError?: () => unknown) => {
        setPending(action);
        setMessage(null);
        try {
            setMessage({ ...await task(), action });
        } catch (error) {
            setMessage({ type: 'error', text: error instanceof Error ? error.message : fallback, action });
            await onError?.();
        } finally {
            setPending(null);
        }
    };

    const save = () => act('save', UNCONFIRMED, async () => {
        const { response, payload } = await post({ action: 'save', expectedRevision: status?.state.revision, config: { ...config, volumeProtectionAcknowledged: volumeAcknowledged } });
        if (response.status === 409) {
            setConflicted(true);
            return { type: 'error', text: payload.error };
        }
        if (!response.ok) throw new Error(payload?.error || UNCONFIRMED);
        setStatus(payload);
        setRetentionPreview(null);
        const saved = payload.state.config;
        return { type: 'success', text: `Pianificazione salvata · ${saved.enabled ? `backup notturno attivo alle ${toTimeValue(saved.hour, saved.minute)}` : 'backup automatico disattivato'}.` };
    }, () => setStatus(previous => previous ? { ...previous, installed: null } : null));

    const runNow = () => act('run', 'Backup non riuscito.', async () => {
        const { response, payload } = await post({ action: 'run-now' });
        if (!response.ok) throw new Error(payload?.result?.message || payload?.error || 'Backup non riuscito.');
        setStatus(payload.status);
        return { type: 'success', text: payload.result?.message || 'Backup completato.' };
    }, () => load(true));

    const previewRetention = () => act('preview', 'Controllo delle copie vecchie non riuscito.', async () => {
        const { response, payload } = await post({ action: 'preview-retention', config });
        if (!response.ok) throw new Error(payload?.error || 'Controllo delle copie vecchie non riuscito.');
        setRetentionPreview(payload.retention);
        return payload.retention.deleteCount > 0
            ? { type: 'info', text: `Da eliminare: ${formatCountLabel(payload.retention.deleteCount, 'file', 'file')} (${formatBytes(payload.retention.deleteBytes)}).` }
            : { type: 'success', text: 'Nessuna copia vecchia da eliminare.' };
    });

    const applyRetention = () => act('apply', 'Pulizia non riuscita.', async () => {
        const { response, payload } = await post({ action: 'apply-retention', expectedRevision: status?.state.revision, config });
        if (!response.ok) throw new Error(payload?.error || 'Pulizia non riuscita.');
        setStatus(payload.status);
        setRetentionPreview(null);
        const deletedCount = payload?.retention?.deletedCount ?? 0;
        return { type: 'success', text: deletedCount > 0
            ? `Copie vecchie eliminate: ${formatCountLabel(deletedCount, 'file', 'file')} (${formatBytes(payload?.retention?.deletedBytes ?? 0)}).`
            : 'Nessuna copia vecchia da eliminare.' };
    }, () => load(true));

    const outcome = (...actions: Action[]) => message?.action && actions.includes(message.action) && (
        <div role={message.type === 'error' ? 'alert' : 'status'} data-testid={`backup-scheduler-outcome-${actions[0]}`} className={`mf-alert px-4 py-3 flex items-center gap-2 text-sm ${
            message.type === 'success' ? 'mf-alert-success' : message.type === 'error' ? 'mf-alert-critical' : 'mf-alert-info'}`}>
            {message.type === 'success' ? <CheckCircle className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            <span>{message.text}</span>
        </div>
    );

    const lastRun = status?.state.run;
    const schedulingUnsupported = Boolean(status && !status.supported);

    return (
        <div className={composition.scheduler}>
            <div className="flex items-start justify-between gap-4">
                <p>Le copie restano nella cartella finché non scegli «Elimina copie vecchie».</p>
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
                    Backup automatico non disponibile su questo sistema. Puoi comunque fare un backup con «Esegui adesso» ed eliminare le copie vecchie.
                </div>
            )}

            {lastRun && (
                <section className="space-y-1 text-sm" aria-labelledby="backup-last-run-title" data-testid="backup-last-run">
                    <h3 id="backup-last-run-title" className="font-semibold">Ultimo backup</h3>
                    <p>{lastRun.lastRunAt && `${formatDate(lastRun.lastRunAt)} · `}{RUN_OUTCOME[lastRun.lastRunStatus ?? 'none']}</p>
                    {lastRun.lastArtifactPath && <p>
                        {lastRun.lastArtifactPath.split(/[\\/]/).pop()} · {typeof status?.lastArtifactSizeBytes === 'number' ? formatBytes(status.lastArtifactSizeBytes) : 'File non trovato nella cartella'}
                    </p>}
                    {lastRun.lastRunMessage && <p>{lastRun.lastRunMessage}</p>}
                    {lastRun.lastRunAt && <Disclosure title="Dettagli tecnici">
                        {lastRun.lastArtifactPath && <p>Percorso: <code>{lastRun.lastArtifactPath}</code></p>}
                        {lastRun.lastRetentionAt && <p>
                            Ultima pulizia: {formatDate(lastRun.lastRetentionAt)} ({lastRun.lastRetentionMode === 'auto' ? 'automatica' : 'manuale'}, {formatCountLabel(lastRun.lastRetentionDeletedCount ?? 0, 'file eliminato', 'file eliminati')}, {formatBytes(lastRun.lastRetentionDeletedBytes ?? 0)})
                        </p>}
                        {status?.plistPath && <p>LaunchAgent: <code>{status.plistPath}</code></p>}
                    </Disclosure>}
                </section>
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
                        className={styles.settingInput}
                    />
                </label>

                <label className={styles.backupField}>
                    Destinazione
                    <input
                        type="text"
                        value={destinationDir}
                        onChange={(event) => { setDestinationDir(event.target.value); setVolumeAcknowledged(false); }}
                        placeholder="Percorso assoluto della cartella backup"
                        className={styles.settingInput}
                    />
                </label>

                <label className={styles.backupField}>
                    Copie da tenere dopo la pulizia manuale
                    <input
                        type="number"
                        min={1}
                        max={365}
                        value={retentionKeepArtifacts}
                        onChange={(event) => setRetentionKeepArtifacts(Math.max(1, Number.parseInt(event.target.value || '1', 10) || 1))}
                        className={styles.settingInput}
                    />
                </label>
            </div>

            <Disclosure title="Quali file vengono eliminati">
                <p>La pulizia elimina solo le copie <code>mediflow-backup-v1-*.mediflow</code> e i file temporanei <code>.tmp</code> rimasti nella cartella scelta. Nessun altro file viene toccato.</p>
            </Disclosure>

            <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" checked={volumeAcknowledged} onChange={event => setVolumeAcknowledged(event.target.checked)} />
                <span>{VOLUME_ACKNOWLEDGEMENT}</span>
            </label>
            <p className="text-sm">Scegli una cartella già esistente, su questo computer e non sincronizzata: viene controllata al salvataggio e a ogni backup.</p>
            <div className={styles.backupActions}>
                {status ? <button type="button" onClick={() => void load(conflicted)} disabled={isLoading || pending !== null} className={SECONDARY_BUTTON_CLASS}>
                    <RefreshCw className="w-4 h-4" /> Rileggi stato
                </button> : null}
                <ActionButton
                    onClick={save}
                    busy={pending === 'save'}
                    busyLabel="Salvataggio…"
                    icon={<Save className="w-4 h-4" />}
                    disabled={conflicted || pending !== null || isLoading || !status || status.installed === null || schedulingUnsupported}
                    className={primary ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS}
                    data-backup-primary={primary || undefined}
                >
                    Salva pianificazione
                </ActionButton>
            </div>
            {outcome('save')}
            <div className={styles.backupActionRow}><span>Backup manuale</span>
                <ActionButton onClick={runNow} busy={pending === 'run'} busyLabel="Backup in corso…" icon={<FolderArchive className="w-4 h-4" />} disabled={pending !== null}>
                    Esegui adesso
                </ActionButton>
            </div>
            {outcome('run')}
            <div className={styles.backupActionRow}><span>Copie vecchie</span>
                <ActionButton onClick={previewRetention} busy={pending === 'preview'} busyLabel="Controllo…" icon={<RefreshCw className="w-4 h-4" />} disabled={pending !== null}>
                    Controlla copie vecchie
                </ActionButton>
                <ActionButton onClick={applyRetention} busy={pending === 'apply'} busyLabel="Pulizia…" icon={<Trash2 className="w-4 h-4" />} disabled={pending !== null}>
                    Elimina copie vecchie
                </ActionButton>
            </div>
            {outcome('preview', 'apply')}

            {retentionPreview && (
                <div className="mf-section mf-section-tight space-y-2 text-sm" style={{ color: 'var(--lume-ink-muted)' }}>
                    <p>Restano le ultime {retentionPreview.keepArtifacts} copie in <code>{retentionPreview.destinationDir}</code>; le altre cartelle non vengono toccate.</p>
                    <p>Nella cartella: {formatCountLabel(retentionPreview.artifactCount, 'copia di backup', 'copie di backup')}, {formatCountLabel(retentionPreview.orphanTempCount, 'file temporaneo', 'file temporanei')}.</p>
                    {retentionPreview.items.slice(0, 5).map((item) => (
                        <p key={item.path}>
                            <code>{item.path}</code> · {item.reason === 'keep-last-n' ? 'oltre il limite impostato' : 'file temporaneo'} · {formatBytes(item.sizeBytes)}
                        </p>
                    ))}
                    {retentionPreview.items.length > 5 && (
                        <p>{formatCountLabel(retentionPreview.items.length - 5, 'Un altro file non mostrato.', 'Altri {count} file non mostrati.', { template: true })}</p>
                    )}
                </div>
            )}
        </div>
    );
}
