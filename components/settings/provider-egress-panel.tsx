'use client';
import { tooltipProps } from '@/lib/ui/tooltip';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ProviderEgressProvider, ProviderEgressStatus, SyntheticTrialDocument } from '@/lib/ai-provider-egress/provider-egress';
import { SETTINGS_CARD_CLASS, SETTINGS_INPUT_CLASS, SETTINGS_LABEL_CLASS, SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from './settings-ui';
import styles from './provider-egress-panel.module.css';

const PROVIDERS: readonly Readonly<{ id: ProviderEgressProvider; name: string }>[] = [{ id: 'anthropic', name: 'Anthropic' }, { id: 'openai', name: 'OpenAI' }];
const DOCUMENTS: readonly Readonly<{ id: SyntheticTrialDocument; name: string }>[] = [
    { id: 'referto-endocrinologia', name: 'Referto di endocrinologia' },
    { id: 'dimissione-cardiologia', name: 'Lettera di dimissione cardiologica' },
    { id: 'consulenza-pneumologia', name: 'Consulenza pneumologica' },
];
const DECLARATION_FIELDS: readonly (readonly ['legalBasis' | 'processorAgreement' | 'retention', string])[] = [
    ['legalBasis', 'Base giuridica'], ['processorAgreement', 'Accordo con il fornitore'], ['retention', 'Ritenzione presso il fornitore']];
const MESSAGES: Readonly<Record<string, string>> = {
    provider_disabled: 'Il provider è spento: accendilo qui sopra.',
    identifiers_in_clear: 'Nel testo è rimasto un dato identificativo in chiaro: l’invio è fermo.',
    redaction_unproven: 'L’oscuramento dei dati non è confermato: l’invio è fermo.',
    redaction_not_promoted: 'L’oscuramento non ha ancora una validazione in corso di validità: l’invio è fermo.',
    capability_unsupported: 'Questa funzione non può usare un provider esterno.',
    raw_media_forbidden: 'Audio, immagini, PDF e altri file non possono uscire: si invia solo testo oscurato.',
    declaration_missing: 'Per i documenti dei pazienti serve la dichiarazione del titolare.',
    model_unmeasured: 'Il modello non è ancora misurato sui documenti dei pazienti.',
    egress_changed: 'Il testo è cambiato dopo l’anteprima: mostralo di nuovo.',
    credential_missing: 'Sul server manca la chiave API di questo provider.',
    provider_failed: 'Il provider non ha risposto.',
    response_invalid: 'La risposta del provider non è leggibile.',
};
const OUTCOMES: Readonly<Record<string, string>> = { presentable: 'presentabile', presentable_with_doubts: 'con dubbi', discarded: 'scartata' };

function read(value: unknown, ...path: string[]): unknown {
    return path.reduce<unknown>((current, key) => current && typeof current === 'object' ? Reflect.get(current, key) : undefined, value);
}
const text = (value: unknown, ...path: string[]) => {
    const found = read(value, ...path);
    return typeof found === 'string' || typeof found === 'number' ? String(found) : '';
};

export function ProviderEgressPanel({ status }: Readonly<{ status: ProviderEgressStatus | null }>) {
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    const [declaration, setDeclaration] = useState({ legalBasis: '', processorAgreement: '', retention: '' });
    const [provider, setProvider] = useState<ProviderEgressProvider>('anthropic');
    const [document, setDocument] = useState<SyntheticTrialDocument>('referto-endocrinologia');
    const [reply, setReply] = useState<unknown>(null);
    const [error, setError] = useState<string | null>(null);

    async function call(method: 'PUT' | 'POST', body: Record<string, unknown>): Promise<unknown> {
        setBusy(true); setError(null);
        try {
            const response = await fetch('/api/settings/ai/provider-egress', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const value: unknown = await response.json().catch(() => null);
            if (!response.ok) { setError(text(value, 'error') || 'Operazione non riuscita.'); return null; }
            if (method === 'PUT') router.refresh();
            return value;
        } catch { setError('MediFlow non risponde.'); return null; }
        finally { setBusy(false); }
    }
    const trial = (confirm?: string) => void call('POST', { document, provider, ...(confirm ? { confirm } : {}) }).then(setReply);
    const kind = text(reply, 'kind');
    const entries = read(reply, 'entries');

    if (!status) return <p role="alert">Impostazioni non lette: ricarica la pagina.</p>;
    return <div className={styles.panel}>
        <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-providers">
            <h2 id="provider-egress-providers">Voci proposte dai documenti</h2>
            <p>Dopo ogni avvio di MediFlow i provider ripartono spenti e senza dichiarazione.</p>
            <ul className={styles.rows}>{status.providers.map((item) => <li key={item.provider} className={styles.row} data-testid={`provider-egress-${item.provider}`}>
                <span><strong>{PROVIDERS.find((entry) => entry.id === item.provider)?.name}</strong> · {item.model} · {item.enabled ? 'acceso' : 'spento'}</span>
                <button {...tooltipProps("Cambia il permesso per il servizio esterno")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy}
                    onClick={() => void call('PUT', { kind: 'provider', provider: item.provider, enabled: !item.enabled })}>{item.enabled ? 'Spegni' : 'Accendi'}</button>
            </li>)}</ul>
        </section>

        <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-declaration">
            <h2 id="provider-egress-declaration">Dichiarazione del titolare</h2>
            {status.declaration ? <>
                <p>Base giuridica: {status.declaration.legalBasis}. Accordo con il fornitore: {status.declaration.processorAgreement}. Ritenzione: {status.declaration.retention}.</p>
                <div className={styles.actions}>
                    <button {...tooltipProps("Rimuovi la dichiarazione registrata")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => void call('PUT', { kind: 'withdraw' })}>Ritira la dichiarazione</button>
                </div>
            </> : <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void call('PUT', { kind: 'declare', ...declaration }); }}>
                {DECLARATION_FIELDS.map(([key, label]) => <label key={key} className={SETTINGS_LABEL_CLASS}>{label}
                    <input className={SETTINGS_INPUT_CLASS} value={declaration[key]} required minLength={3} maxLength={240}
                        onChange={(event) => setDeclaration({ ...declaration, [key]: event.target.value })} />
                </label>)}
                <div className={styles.actions}>
                    <button {...tooltipProps("Conferma la dichiarazione per il servizio")} type="submit" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy}>Registra la dichiarazione</button>
                </div>
            </form>}
        </section>

        <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-trial">
            <h2 id="provider-egress-trial">Prova con un documento sintetico</h2>
            {kind === 'preview' ? <>
                <p>Testo in uscita verso {text(reply, 'model')}, {text(reply, 'bytes')} byte.</p>
                <pre className={styles.preview} data-testid="provider-egress-preview">{text(reply, 'text')}</pre>
                <div className={styles.actions}>
                    <button {...tooltipProps("Autorizza l’invio indicato")} type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={busy} onClick={() => trial(text(reply, 'sha256'))}>Conferma l’invio</button>
                    <button {...tooltipProps("Chiudi senza autorizzare")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => setReply(null)}>Annulla</button>
                </div>
            </> : <div className={styles.form}>
                <label className={SETTINGS_LABEL_CLASS}>Documento
                    <select {...tooltipProps("Scegli il documento della prova")} className={SETTINGS_INPUT_CLASS} value={document}
                        onChange={(event) => setDocument(DOCUMENTS.find((item) => item.id === event.target.value)?.id ?? document)}>
                        {DOCUMENTS.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                </label>
                <label className={SETTINGS_LABEL_CLASS}>Provider
                    <select {...tooltipProps("Scegli il servizio esterno")} className={SETTINGS_INPUT_CLASS} value={provider}
                        onChange={(event) => setProvider(PROVIDERS.find((item) => item.id === event.target.value)?.id ?? provider)}>
                        {PROVIDERS.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                </label>
                <div className={styles.actions}>
                    <button {...tooltipProps("Controlla i dati prima dell’invio")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => trial()}>Mostra il testo in uscita</button>
                </div>
            </div>}
            {kind === 'denied' || kind === 'failed' ? <p role="status">{MESSAGES[text(reply, 'reason') || text(reply, 'code')] ?? 'Invio non riuscito.'}</p> : null}
            {kind === 'verified' ? <div role="status" data-testid="provider-egress-result">
                <p>{text(reply, 'counts', 'presentable')} presentabili, {text(reply, 'counts', 'presentableWithDoubts')} con dubbi, {text(reply, 'counts', 'discarded')} scartate.</p>
                {Array.isArray(entries) ? <ul>{entries.map((entry, index) => <li key={index}>
                    <strong>{text(entry, 'concept')}</strong> · {OUTCOMES[text(entry, 'outcome')] ?? text(entry, 'outcome')}
                </li>)}</ul> : null}
            </div> : null}
            {error ? <p role="alert">{error}</p> : null}
        </section>
    </div>;
}
