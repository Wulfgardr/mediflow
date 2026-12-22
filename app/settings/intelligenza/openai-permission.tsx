'use client';

import { useId, useState } from 'react';
import { tooltipProps } from '@/lib/ui/tooltip';
import { announcePermissionChange, writeOrdinaryPermission, type PermissionOutcome } from '@/lib/function-models/ordinary-permission';
import type { ChatGptPermission, Reading } from '@/lib/intelligence-overview';
import styles from './page.module.css';

const NOTICES: Readonly<Record<PermissionOutcome, string | null>> = {
    saved: null,
    stale: 'Le impostazioni erano cambiate nel frattempo e la scelta non è stata salvata. Controlla lo stato e riprova.',
    unconfirmed: 'Il Mac non ha confermato la modifica. Controlla lo stato e riprova.',
};

export function OpenAiPermission({ reading, pending, onSettled }: { reading: Reading<ChatGptPermission>; pending: boolean; onSettled: () => void }) {
    const id = useId();
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<PermissionOutcome>('saved');
    const [held, setHeld] = useState(reading);
    if (reading.kind === 'read' && held !== reading) setHeld(reading);
    const shown = pending ? held : reading;
    const permission = shown.kind === 'read' ? shown.value : null;
    const change = async () => {
        if (busy || !permission) return;
        setBusy(true);
        await writeOrdinaryPermission(!permission.enabled, permission.revision).then(setOutcome, () => setOutcome('unconfirmed'));
        setBusy(false);
        setHeld({ kind: 'unread' });
        onSettled();
        announcePermissionChange();
    };
    return <div className={styles.permission} id="invii-openai" data-testid="openai-permission">
        <span>
            <strong id={`${id}-label`}>Consenti a queste tre funzioni di inviare dati a OpenAI</strong>
            <small id={`${id}-hint`}>Autorizzi comunque ogni invio nell’app. Se lo spegni, MediFlow interrompe gli invii in corso ma non può richiamare i dati già arrivati a OpenAI. Le chat e gli agenti collegati hanno permessi propri.</small>
        </span>
        <span className={styles.statusCell}>
            <span role="status">{busy ? 'Salvataggio…' : permission ? permission.enabled ? 'Consentiti' : 'Non consentiti' : pending ? 'Lettura…' : 'Non letto'}</span>
            <button {...tooltipProps("Consenti o revoca gli invii a OpenAI")} type="button" className={styles.switch}
                {...(permission ? { role: 'switch', 'aria-checked': permission.enabled } : {})}
                aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`}
                aria-disabled={busy || !permission} onClick={() => void change()} />
        </span>
        {NOTICES[outcome] ? <p role="alert" className={styles.error}>{NOTICES[outcome]}</p> : null}
    </div>;
}
