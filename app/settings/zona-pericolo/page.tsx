'use client';

// WUL-297 Zona pericolo: isolated surface with explicit typed confirmation.

import { tooltipProps } from '@/lib/ui/tooltip';
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import surface from '@/components/record-surface.module.css';
import styles from '@/components/settings/maintenance-pages.module.css';
import { ViewState } from '@/components/ui/view-state';
import { SETTINGS_INPUT_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';

const RESET_CONFIRM_KEYWORD = 'RESET';

type ResetReceipt = {
    id: string;
    outcome: 'in_progress' | 'completed' | 'aborted' | 'undetermined';
    startedAt: string | null;
    finishedAt: string | null;
    reconciled: boolean;
    previousArchive: { retained: boolean; sha256: string | null; discardedAt: string | null };
};

function receiptDetail(receipt: ResetReceipt): string {
    const when = receipt.finishedAt ?? receipt.startedAt;
    const date = when ? new Date(when).toLocaleString('it-IT') : 'data non registrata';
    const parts = [`Ricevuta ${receipt.id.slice(0, 8)}, ${date}.`];
    if (receipt.reconciled) parts.push('Esito stabilito al riavvio dopo un’interruzione.');
    if (receipt.previousArchive.retained) parts.push(`Copia dell’archivio precedente conservata (SHA-256 ${receipt.previousArchive.sha256?.slice(0, 12) ?? 'non registrato'}).`);
    else if (receipt.previousArchive.discardedAt) parts.push('Copia dell’archivio precedente eliminata su conferma.');
    return parts.join(' ');
}

function ReceiptState({ receipt, onDiscard, discarding, needsVerification }: { receipt: ResetReceipt; onDiscard: (receipt: ResetReceipt) => void; discarding: boolean; needsVerification: boolean }) {
    const detail = receiptDetail(receipt);
    const discard = receipt.previousArchive.retained && (receipt.outcome === 'completed' || receipt.outcome === 'aborted')
        ? { label: discarding ? 'Eliminazione in corso...' : 'Elimina la copia precedente', onClick: () => onDiscard(receipt) } : undefined;
    const verification = discard && needsVerification && <div role="alert" className="mt-2">
        <p>La copia è conservata. Prima di eliminarla, verifica che la credenziale attuale apra tutte le note e gli allegati.</p>
        <p>Apri il terminale nella cartella di MediFlow sul computer dell’archivio ed esegui <code>node scripts/run-strip-types.mjs scripts/verify-reset-previous.ts {receipt.id}</code>. Se la verifica riesce, ripeti l’eliminazione entro dieci minuti.</p>
    </div>;
    if (receipt.outcome === 'completed') return <div role="status" data-reset-outcome="completed" className="py-4">
        <p className="type-strong">Ripristino completato</p>
        <p className="mt-2 type-meta text-muted">{detail}</p>
        {verification}
        {discard && <button {...tooltipProps("Elimina la copia conservata dell’archivio precedente")} type="button" className="mf-button-text" onClick={discard.onClick} disabled={discarding}>{discard.label}</button>}
    </div>;
    if (receipt.outcome === 'aborted') return <div data-reset-outcome="aborted"><ViewState state="unavailable" title="Ripristino annullato, archivio precedente intatto" detail={detail} action={discarding ? undefined : discard} />{verification}</div>;
    if (receipt.outcome === 'in_progress') return <div data-reset-outcome="in_progress"><ViewState state="loading" title="Ripristino in corso" detail={detail} /></div>;
    return <div data-reset-outcome="undetermined"><ViewState state="error" title="Impossibile verificare l’esito del ripristino. Non cancellare la cartella dati e riprova o chiedi assistenza." detail={detail} /></div>;
}

export default function SettingsDangerZonePage() {
    const [confirmText, setConfirmText] = useState('');
    const [isResetting, setIsResetting] = useState(false);
    const [resetOutcome, setResetOutcome] = useState<'sessions_unconfirmed' | 'unknown' | null>(null);
    const { showToast } = useToast();
    const confirm = useConfirm();
    const confirmed = confirmText.trim().toUpperCase() === RESET_CONFIRM_KEYWORD;
    const [receipts, setReceipts] = useState<ResetReceipt[] | null>(null);
    const [verificationId, setVerificationId] = useState<string | null>(null);
    const [discarding, setDiscarding] = useState<string | null>(null);

    const loadReceipts = useCallback(async () => {
        try {
            const res = await fetch('/api/auth/reset', { cache: 'no-store' });
            const body = res.ok ? await res.json() as { receipts?: ResetReceipt[] } : null;
            setReceipts(Array.isArray(body?.receipts) ? body.receipts : []);
        } catch { setReceipts([]); }
    }, []);
    useEffect(() => { void loadReceipts(); }, [loadReceipts]);

    const discardPrevious = async (receipt: ResetReceipt) => {
        if (discarding) return;
        const { confirmed: proceed } = await confirm({
            title: 'Eliminare la copia dell’archivio precedente?',
            message: 'Con la copia eliminerai gli account e le chiavi che conservava prima del ripristino.',
            confirmLabel: 'Elimina la copia',
            tone: 'danger',
        });
        if (!proceed) return;
        setDiscarding(receipt.id);
        try {
            const res = await fetch('/api/auth/reset/previous', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: receipt.id }) });
            if (!res.ok) {
                const refusal = res.status === 409 ? await res.json().catch(() => null) : null;
                if (refusal?.code === 'RESET_READABILITY_REQUIRED') setVerificationId(receipt.id);
                else showToast({ tone: 'error', title: 'Copia non eliminata' });
            }
        } catch { showToast({ tone: 'error', title: 'Copia non eliminata' }); }
        finally { setDiscarding(null); await loadReceipts(); }
    };
    const shownReceipts = (receipts ?? []).filter((receipt, index) => index === 0 || receipt.previousArchive.retained || receipt.outcome === 'undetermined' || receipt.outcome === 'in_progress');

    const resetOnboarding = async () => {
        if (!confirmed || isResetting || resetOutcome) return;
        const { confirmed: proceed } = await confirm({
            title: 'Ripristinare la configurazione iniziale?',
            message: 'Gli account saranno eliminati e sarà necessaria una nuova configurazione iniziale. Note e allegati scritti finora restano nell’archivio ma non si potranno leggere con la nuova configurazione: si recuperano solo finché conservi la copia dell’archivio precedente.',
            confirmLabel: 'Ripristina configurazione',
            tone: 'danger',
        });
        if (!proceed) return;
        setIsResetting(true);
        try {
            const res = await fetch('/api/auth/reset', { method: 'POST' });
            if (res.ok) {
                window.location.href = '/';
            } else {
                const outcome = await res.json().catch(() => null) as { code?: string } | null;
                if (res.status === 500 && outcome?.code === 'RESET_AUTHORITY_COMMIT_FAILED') setResetOutcome('sessions_unconfirmed');
                else if (res.status >= 500) setResetOutcome('unknown');
                else showToast({ tone: 'error', title: 'Errore durante il reset' });
            }
        } catch (e) {
            console.error(e);
            setResetOutcome('unknown');
        } finally {
            setIsResetting(false);
            void loadReceipts();
        }
    };

    return (
        <section className={styles.page} data-testid="settings-danger-zone-section">
            <header className={styles.intro}><h2>Zona pericolo</h2></header>
            <section className={styles.section} aria-labelledby="danger-reset-title">
                <div className={surface.islandHeader}>
                    <h3 id="danger-reset-title">Ripristina configurazione iniziale</h3>
                    <span className={surface.pillCritical} aria-hidden="true"><AlertTriangle size={14} /></span>
                </div>
                <p>Elimina gli account e richiede una nuova configurazione iniziale. Note e allegati scritti finora restano nell’archivio ma non si potranno leggere con la nuova configurazione: si recuperano solo finché conservi la copia dell’archivio precedente, che resta finché non ne confermi l’eliminazione.</p>
                <label className={styles.fieldLabel}><span>Scrivi <strong>{RESET_CONFIRM_KEYWORD}</strong> per abilitare il reset.</span>
                    <input type="text" value={confirmText} onChange={e => setConfirmText(e.target.value)} placeholder="Digita qui la parola richiesta"
                        autoComplete="off" spellCheck={false} data-testid="danger-zone-confirm-input" className={SETTINGS_INPUT_CLASS} readOnly={isResetting} />
                </label>
                {shownReceipts.map(receipt => <ReceiptState key={receipt.id} receipt={receipt} onDiscard={discardPrevious} discarding={discarding === receipt.id} needsVerification={verificationId === receipt.id} />)}
                {resetOutcome && <div>
                    <ViewState state="error" title={resetOutcome === 'sessions_unconfirmed' ? 'Reset eseguito, ma la chiusura delle sessioni non è stata confermata.' : 'Esito del reset non confermato. Verifica l’accesso prima di procedere.'} />
                    <Link {...tooltipProps("Gestisci il blocco e il PIN")} href="/settings/accesso" className={SETTINGS_SECONDARY_BUTTON_CLASS}>Accesso</Link>
                </div>}
                <div className={styles.actions}><button {...tooltipProps("Elimina gli account e richiede una nuova configurazione iniziale")} onClick={resetOnboarding} disabled={!confirmed || isResetting || resetOutcome !== null} data-testid="danger-zone-reset-button" className="mf-button-destructive">{isResetting ? 'Reset in corso...' : 'Ripristina configurazione'}</button></div>
            </section>
        </section>
    );
}
