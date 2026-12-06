'use client';
import { useState, useSyncExternalStore } from 'react';
import { createProviderEgressBrowser, type ProviderEgressStatus } from '@/lib/ai-provider-egress/provider-egress-browser';
import { ORIGIN_NOTICES, RESTART_NOTICE, resultMessage } from '@/lib/ai-provider-egress/provider-egress-messages';
import { SETTINGS_CARD_CLASS, SETTINGS_INPUT_CLASS, SETTINGS_LABEL_CLASS, SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from './settings-ui';
import styles from './provider-egress-panel.module.css';

const PROVIDER_NAMES = { openai: 'OpenAI', anthropic: 'Anthropic' } as const;
const DOCUMENTS = [
    ['referto-endocrinologia', 'Referto di endocrinologia'],
    ['dimissione-cardiologia', 'Lettera di dimissione cardiologica'],
    ['consulenza-pneumologia', 'Consulenza pneumologica'],
] as const;
const RESULT_LABELS: Readonly<Record<string, string>> = {
    presentable: 'Presentabile', presentable_with_doubts: 'Con dubbi', discarded: 'Scartata',
};
export function ProviderEgressFunctionCard({ status, busy, onToggle, onReconfirm }: Readonly<{
    status: ProviderEgressStatus | null; busy: boolean; onToggle(provider: 'openai' | 'anthropic', enabled: boolean): void; onReconfirm(): void;
}>) {
    const providers = status?.functions[0]?.providers ?? [];
    const originNotice = status ? ORIGIN_NOTICES[status.origin] : null;
    const pending = status?.pending ?? null;
    return <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-function">
        <h2 id="provider-egress-function">Voci proposte dai documenti</h2>
        {originNotice ? <p role="status" data-testid="provider-egress-origin">{originNotice}</p> : null}
        {pending ? <div data-testid="provider-egress-pending">
            <p>Scelta salvata: {pending.providers.length ? `${pending.providers.map((item) => PROVIDER_NAMES[item]).join(' e ')} acceso` : 'nessun provider acceso'}.</p>
            {pending.controllerDeclaration ? <p>Dichiarazione salvata. Base giuridica: {pending.controllerDeclaration.legalBasis}. Accordo con il fornitore: {pending.controllerDeclaration.processorAgreement}. Ritenzione: {pending.controllerDeclaration.retention}.</p> : null}
            <div className={styles.actions}>
                <button type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={busy} onClick={onReconfirm}>Riconferma</button>
            </div>
        </div> : null}
        {providers.some((item) => item.enabled) ? <p data-testid="provider-egress-restart">{RESTART_NOTICE}</p> : null}
        {status?.functions[0]?.documents === 'synthetic_only' ? <p>Oggi esce solo un documento di prova: i documenti dei pazienti restano sul Mac.</p> : null}
        {status ? <ul className={styles.rows}>
            {providers.map((item) => <li key={item.provider} className={styles.row} data-testid={`provider-egress-${item.provider}`}>
                <span><strong>{PROVIDER_NAMES[item.provider]}</strong> · {item.model ?? 'nessun modello qualificato'} · {item.enabled ? 'acceso' : 'spento'}
                    {item.credentialConfigured ? '' : ' · chiave API assente'}</span>
                <button type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy || !item.model}
                    onClick={() => onToggle(item.provider, !item.enabled)}>{item.enabled ? 'Spegni' : 'Accendi'}</button>
            </li>)}
        </ul> : <p>Lettura in corso.</p>}
    </section>;
}

export function ProviderEgressPanel() {
    const [client] = useState(() => createProviderEgressBrowser());
    const view = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
    const [provider, setProvider] = useState<'openai' | 'anthropic'>('anthropic');
    const [document, setDocument] = useState<string>(DOCUMENTS[0][0]);
    const [declaration, setDeclaration] = useState({ legalBasis: '', processorAgreement: '', retention: '' });
    const declared = view.status?.controllerDeclaration ?? null;
    const result = view.result;
    const message = result ? resultMessage(result) : null;

    return <div className={styles.panel}>
        <ProviderEgressFunctionCard status={view.status} busy={view.busy} onToggle={(item, enabled) => void client.setFunction(item, enabled)}
            onReconfirm={() => void client.reconfirm()} />

        <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-declaration">
            <h2 id="provider-egress-declaration">Dichiarazione del titolare</h2>
            {declared ? <>
                <p>Base giuridica: {declared.legalBasis}. Accordo con il fornitore: {declared.processorAgreement}. Ritenzione: {declared.retention}.</p>
                <div className={styles.actions}>
                    <button type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void client.withdraw()}>Ritira la dichiarazione</button>
                </div>
            </> : <form className={styles.form} onSubmit={(event) => { event.preventDefault(); void client.declare(declaration); }}>
                {([['legalBasis', 'Base giuridica'], ['processorAgreement', 'Accordo con il fornitore'], ['retention', 'Ritenzione presso il fornitore']] as const).map(([key, label]) =>
                    <label key={key} className={SETTINGS_LABEL_CLASS}>{label}
                        <input className={SETTINGS_INPUT_CLASS} value={declaration[key]} required minLength={3} maxLength={240}
                            onChange={(event) => setDeclaration({ ...declaration, [key]: event.target.value })} />
                    </label>)}
                <div className={styles.actions}>
                    <button type="submit" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy || !view.status}>Registra la dichiarazione</button>
                </div>
            </form>}
        </section>

        <section className={SETTINGS_CARD_CLASS} aria-labelledby="provider-egress-trial">
            <h2 id="provider-egress-trial">Prova con un documento sintetico</h2>
            {view.disclosure ? <>
                <p>Testo in uscita verso {PROVIDER_NAMES[view.disclosure.provider]} ({view.disclosure.model}), {view.disclosure.payloadBytes} byte.
                    La conferma vale fino alle {new Date(view.disclosure.expiresAt).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.</p>
                <pre className={styles.preview} data-testid="provider-egress-preview">{view.disclosure.preview}</pre>
                <div className={styles.actions}>
                    <button type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void client.confirm()}>Conferma l’invio</button>
                    <button type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void client.cancel()}>Annulla</button>
                </div>
            </> : <div className={styles.form}>
                <label className={SETTINGS_LABEL_CLASS}>Documento
                    <select className={SETTINGS_INPUT_CLASS} value={document} onChange={(event) => setDocument(event.target.value)}>
                        {DOCUMENTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                </label>
                <label className={SETTINGS_LABEL_CLASS}>Provider
                    <select className={SETTINGS_INPUT_CLASS} value={provider} onChange={(event) => setProvider(event.target.value as 'openai' | 'anthropic')}>
                        <option value="anthropic">Anthropic</option>
                        <option value="openai">OpenAI</option>
                    </select>
                </label>
                <div className={styles.actions}>
                    <button type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void client.prepare(provider, document)}>Mostra il testo in uscita</button>
                </div>
            </div>}
            {result ? <div role="status" data-testid="provider-egress-result">
                {message ? <p>{message}</p> : null}
                {result.counts ? <p>{result.counts.presentable} presentabili, {result.counts.presentableWithDoubts} con dubbi, {result.counts.discarded} scartate.</p> : null}
                {result.entries?.length ? <ul>{result.entries.map((entry, index) => <li key={index}>
                    <strong>{entry.concept}</strong> · {RESULT_LABELS[entry.result] ?? entry.result}{entry.doubts.length ? `: ${entry.doubts.join(' ')}` : ''}
                </li>)}</ul> : null}
            </div> : null}
            {view.error ? <p role="alert">{view.error}</p> : null}
        </section>
    </div>;
}
