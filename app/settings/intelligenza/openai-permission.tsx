'use client';

import { useId, useState } from 'react';
import { tooltipProps } from '@/lib/ui/tooltip';
import { writeOrdinaryPermission, type PermissionOutcome } from '@/lib/function-models/ordinary-permission';
import type { ChatGptPermission, Reading } from '@/lib/intelligence-overview';
import styles from './page.module.css';

const NOTICES: Readonly<Record<PermissionOutcome, string | null>> = {
    saved: null,
    stale: 'Le impostazioni erano cambiate nel frattempo e la scelta non è stata salvata. Controlla lo stato e riprova.',
    unconfirmed: 'Il Mac non ha confermato la modifica. Controlla lo stato e riprova.',
};

export function OpenAiPermission({ reading, loading, onSettled }: { reading: Reading<ChatGptPermission>; loading: boolean; onSettled: () => void }) {
    const id = useId();
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<PermissionOutcome>('saved');
    const permission = reading.kind === 'read' ? reading.value : null;
    const change = async () => {
        if (!permission) return;
        setBusy(true);
        await writeOrdinaryPermission(!permission.enabled, permission.revision).then(setOutcome, () => setOutcome('unconfirmed'));
        setBusy(false);
        onSettled();
    };
    return <div className={styles.permission} data-testid="openai-permission">
        <span>
            <strong id={`${id}-label`}>Consenti gli invii a OpenAI da questo Mac</strong>
            <small id={`${id}-hint`}>Autorizzi comunque ogni invio nell’app per iPhone e iPad. Se lo spegni, gli invii in corso si interrompono.</small>
        </span>
        <span className={styles.statusCell}>
            <span role="status">{busy ? 'Salvataggio…' : permission ? permission.enabled ? 'Consentiti' : 'Non consentiti' : loading ? 'Lettura…' : 'Non letto'}</span>
            <button {...tooltipProps("Consenti o revoca gli invii a OpenAI")} type="button" role="switch" className={styles.switch}
                aria-checked={permission?.enabled ?? false} aria-labelledby={`${id}-label`} aria-describedby={`${id}-hint`}
                disabled={busy || !permission} onClick={() => void change()} />
        </span>
        {NOTICES[outcome] ? <p role="alert" className={styles.error}>{NOTICES[outcome]}</p> : null}
    </div>;
}
