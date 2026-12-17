'use client';
import { tooltipProps } from '@/lib/ui/tooltip';
import { TREATMENT_REASONING_UNAVAILABLE_LABEL, TREATMENT_REASONING_UNAVAILABLE_REASON } from '@/lib/ai-function-availability';
/* presets are proposals; only a second explicit gesture persists settings. */
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { notifyDbChange } from '@/lib/live-query';
import { useSecurity } from '@/components/security-provider';
import { createPreferencesClient, names, providerName, type FunctionModelPreferences, type FunctionPreferenceAction } from '@/lib/function-models/browser';
import { parseAccountBrowserStatus } from '@/lib/chatgpt-account/account-browser';
import type { AccountStatus } from '@/lib/chatgpt-account/account-contract';
import { SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';
import styles from './model-picker.module.css';
import { ChoiceField } from '@/components/choice-field';
import { Disclosure } from '@/components/disclosure';
type FunctionRow = FunctionModelPreferences['functions'][number];
function Description({ row }: { row: FunctionRow }) {
    if (row.id === 'treatment_reasoning') return <p>{names[row.id]}: {TREATMENT_REASONING_UNAVAILABLE_LABEL}. Interruttore salvato: {row.enabled ? 'attivo' : 'spento'}. {row.defaultSource === 'saved_preference' ? 'Preferenza salvata' : 'Configurazione del computer'} · {row.options.find(o => o.modelOptionId === row.defaultModelOptionId)?.label ?? 'Modello salvato non presente nel catalogo'}. Questa configurazione non viene usata in questa versione.</p>;
    const model = row.options.find(o => o.modelOptionId === row.defaultModelOptionId);
    return <p>{names[row.id]}: {row.enabled ? 'attivo' : 'spento'} · {model ? `${model.label} · ${providerName(model.provider)}` : 'modello locale non disponibile'}{row.defaultSource === 'host_configuration' ? ' · modello del computer' : ' · preferenza salvata'}</p>;
}
function PreferenceCard({ row, disabled, account, activationSupported, preview }: { row: FunctionRow; disabled: boolean; account: AccountStatus | null; activationSupported: boolean; preview: (action: FunctionPreferenceAction) => void }) {
    const [channel, setChannel] = useState<'local' | 'chatgpt_subscription'>('local');
    const remote = channel === 'chatgpt_subscription';
    const [enabled, setEnabled] = useState(row.enabled);
    const initialModel = row.defaultSource === 'host_configuration' ? null : row.defaultModelOptionId;
    const [model, setModel] = useState<string | null>(initialModel);
    // a disabled function may still save an explicit local default.
    const localModelChanged = model !== initialModel;
    const selected = model === null && row.defaultSource !== 'host_configuration' ? undefined : row.options.find(o => o.modelOptionId === (model ?? row.defaultModelOptionId));
    const configuredDefault = row.options.find(o => o.modelOptionId === row.defaultModelOptionId);
    const computerDefault = row.defaultSource === 'host_configuration' ? configuredDefault : undefined;
    const configurationState = !row.enabled ? 'off' : row.bindingState === 'current' && configuredDefault?.state === 'available_unqualified' ? 'configured' : 'unavailable';
    const warning = model === null && row.defaultSource !== 'host_configuration' ? 'Il modello del computer sarà indicato nell’anteprima.' : row.bindingState === 'stale' ? 'Scelta salvata scaduta: serve una nuova decisione.' : row.bindingState === 'unsupported' ? 'Predefinito non disponibile.' : selected?.state === 'available_unqualified' ? '' : 'Modello sul Mac non disponibile';
    if (row.id === 'treatment_reasoning') return <article className={styles.card}><h3>{names[row.id]}</h3><Description row={row} /><p>{TREATMENT_REASONING_UNAVAILABLE_REASON}</p></article>;
    return <article className={styles.card}>
        <div className={styles.row}><h3>{names[row.id]}</h3><span className={styles.preferenceStatus} data-state={configurationState}>{{ off: 'Disattivata', configured: 'Configurazione locale presente', unavailable: 'Configurazione locale non disponibile' }[configurationState]}</span></div>
        {activationSupported && <ChoiceField {...tooltipProps("Scegli il canale di elaborazione")} label="Canale per questa modifica" aria-label={`Canale per questa modifica · ${names[row.id]}`} value={channel} disabled={disabled} disabledReason="Attendi il completamento della modifica in corso."
                onChange={e => setChannel(e.target.value === 'chatgpt_subscription' ? 'chatgpt_subscription' : 'local')}>
                <option value="local">Sul Mac · modello predefinito</option>
                <option value="chatgpt_subscription">Chat esterna · OpenAI · abbonamento ChatGPT</option>
        </ChoiceField>}
        {remote && <p className={styles.hint}>Questa modifica riguarda solo l’interruttore condiviso della funzione; non seleziona né ammette un modello locale. La preferenza locale resta invariata. Per ogni proposta scegli OpenAI nella funzione: restano necessari opt-in dell’home-base, contesto corrente, consenso, accesso dedicato e catalogo del tentativo.</p>}
        {!remote && warning && <p className={styles.hint}>{warning}</p>}
        {!remote && <ChoiceField {...tooltipProps("Scegli il modello locale da proporre")} label="Modello locale predefinito" aria-label={`Modello predefinito · ${names[row.id]}`} value={model ?? ''} disabled={disabled} disabledReason="Attendi il completamento della modifica in corso." onChange={e => setModel(e.target.value || null)}>
                <option value="">{computerDefault ? `${computerDefault.label} · ${providerName(computerDefault.provider)} · predefinito` : 'Predefinito del computer'}</option>
                {row.defaultSource === 'saved_preference' && !row.options.some(o => o.modelOptionId === model) && model && <option value={model} disabled>Preferenza non più disponibile</option>}
                {row.options.map(o => <option key={o.modelOptionId} value={o.modelOptionId} disabled={enabled && o.state === 'unavailable'}>{o.label} · {providerName(o.provider)}{o.state === 'unavailable' ? ' · non disponibile' : ''}</option>)}
        </ChoiceField>}
        {!remote && !selected && model !== null && <p>Nessun modello selezionabile</p>}
        <div className={styles.actions}><button {...tooltipProps("Cambia lo stato della funzione nella bozza")} type="button" role="switch" aria-checked={enabled} aria-label={`${names[row.id]} nella proposta`} className={`${SETTINGS_SECONDARY_BUTTON_CLASS} ${styles.switch}`} disabled={disabled} onClick={() => setEnabled(!enabled)}>{enabled ? 'Spegni' : 'Attiva'}</button>
            <button {...tooltipProps("Controlla le modifiche prima di salvarle")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={disabled} onClick={() => preview(activationSupported && (remote || (!enabled && !localModelChanged))
                ? { action: 'set_activation', functionId: row.id, enabled }
                : { action: 'set', functionId: row.id, enabled, defaultModelOptionId: model })}>Anteprima modifica</button></div>
        <Disclosure title="Stato e dettagli" label={`Stato e dettagli · ${names[row.id]}`}><Description row={row} /><p className={styles.hint}>OpenAI · ChatGPT {{ connected: 'collegato', awaiting_login: 'accesso in corso', verifying: 'accesso in corso', starting: 'avvio accesso', disconnected: 'non collegato', error: 'errore nel collegamento' }[String(account?.state)] ?? 'stato non disponibile'}. Collegare l’account non autorizza invii e non attiva la funzione.</p></Disclosure>
    </article>;
}
export function FunctionPreferencesContent({ active, onRead, onProposalChange, session }: { active: boolean; session?: unknown; onRead?: (dto: FunctionModelPreferences) => void; onProposalChange?: (present: boolean) => void }) {
    const [client] = useState(() => createPreferencesClient());
    const view = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
    const proposalRef = useRef<HTMLDivElement>(null);
    const headingRef = useRef<HTMLHeadingElement>(null);
    const errorRef = useRef<HTMLParagraphElement>(null);
    const hadProposal = useRef(false);
    const [account, setAccount] = useState<AccountStatus | null>(null);
    const hasProposal = active && !!view.proposed;
    useLayoutEffect(() => {
        onProposalChange?.(hasProposal);
        return () => onProposalChange?.(false);
    }, [hasProposal, onProposalChange]);
    useEffect(() => {
        if (view.busy) return;
        if (view.error) errorRef.current?.focus();
        else if (view.proposed) proposalRef.current?.focus();
        else if (hadProposal.current) headingRef.current?.focus();
        hadProposal.current = !!view.proposed;
    }, [view.proposed, view.busy, view.error]);
    useLayoutEffect(() => { client.reset(); if (active) void client.read(); return client.reset; }, [client, active, session]);
    useEffect(() => { if (view.saved) notifyDbChange('settings'); }, [view.saved]);
    const notifyRead = useEffectEvent((dto: FunctionModelPreferences) => onRead?.(dto));
    const deliveredRead = useRef<string | null>(null);
    useEffect(() => {
        if (!view.dto) { deliveredRead.current = null; return; }
        const revision = `${view.dto.revision}:${view.dto.catalogRevision}`;
        if (deliveredRead.current !== revision) { deliveredRead.current = revision; notifyRead(view.dto); }
    }, [view.dto]);
    useEffect(() => {
        if (!active) return;
        let alive = true; let timer: ReturnType<typeof setTimeout>; let controller: AbortController;
        const read = async () => { controller = new AbortController();
            try { const response = await fetch('/api/settings/ai/chatgpt/status', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
                const status = response.ok ? parseAccountBrowserStatus(await response.json()) : null; if (alive) setAccount(status);
            } catch { if (alive) setAccount(null); } finally { if (alive) timer = setTimeout(read, 5000); }
        }; void read(); return () => { alive = false; clearTimeout(timer); controller?.abort(); };
    }, [active, session]);
    useEffect(() => { const hide = () => client.reset(); window.addEventListener('pagehide', hide); return () => window.removeEventListener('pagehide', hide); }, [client]);
    return <section className={`${styles.panel} ${styles.preferences}`} aria-label="Modelli e preferenze per esperienza" data-testid="function-preferences">
        <div className={styles.card}>
            <h3 ref={headingRef} tabIndex={-1}>Preferenze per esperienza</h3><p>Scegli i modelli e conferma le modifiche nell’anteprima.</p>
            <p className={styles.hint}>Ripristina predefiniti usa i modelli del computer senza cambiare gli interruttori. Spegni tutte conserva i modelli. I preset hardware restano separati.</p>
            <p className={styles.hint}>Queste azioni valgono per le tre funzioni disponibili: il Ragionamento terapeutico resta come è salvato.</p>
            <div className={styles.actions}>
                {view.dto?.presets.map(preset => <button key={preset} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy || !!view.proposed || !active} {...tooltipProps("Seleziona la configurazione da usare")} onClick={() => void client.preview({ action: 'preset', presetId: preset })}>{preset === 'host_defaults' ? 'Ripristina predefiniti' : 'Spegni tutte'}</button>)}
                <button {...tooltipProps("Aggiorna le preferenze salvate")} type="button" className="mf-button-text" disabled={!active || view.busy} onClick={() => void client.read()}>Rileggi impostazioni</button>
            </div>
            {!active && <p>Sblocca MediFlow per gestire le preferenze.</p>}
            {view.busy && <p role="status">Verifica impostazioni…</p>}
            {view.error && <p ref={errorRef} tabIndex={-1} role="alert" className={styles.error}>{view.error}</p>}
            {active && view.saved && <p role="status">Impostazioni salvate e rilette. Nessuna modifica clinica.</p>}
        </div>
        {active && view.proposed && <div ref={proposalRef} tabIndex={-1} className={styles.card} role="region" aria-label="Anteprima impostazioni">
            <h3>Anteprima · non ancora applicata</h3><p className={styles.hint}>Interruttori condivisi e preferenze locali. L’attivazione non autorizza invii OpenAI né ammette provider locali.</p>
            {view.proposed.functions.map(row => <Description key={row.id} row={row} />)}
            <div className={styles.actions}><button {...tooltipProps("Salva le modifiche in anteprima")} type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void client.apply()}>Applica alle impostazioni</button><button {...tooltipProps("Mantieni le impostazioni precedenti")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={client.cancel}>Annulla proposta</button></div>
        </div>}
        {active && view.dto && <div className={styles.grid}>{view.dto.functions.map(row => <PreferenceCard key={`${view.dto!.revision}:${view.dto!.catalogRevision}:${row.id}`} row={row} account={account} activationSupported={view.dto!.schemaVersion === 'mediflow.function-preferences.v2'} disabled={view.busy || !!view.proposed} preview={action => void client.preview(action)} />)}</div>}
    </section>;
}
export function FunctionPreferencesPanel({ onRead, onProposalChange }: { onRead?: (dto: FunctionModelPreferences) => void; onProposalChange?: (present: boolean) => void }) {
    const { isAuthenticated, isLocked, authRecoveryState, user } = useSecurity();
    return <FunctionPreferencesContent session={user} active={isAuthenticated && !isLocked && authRecoveryState === 'ready'} onRead={onRead} onProposalChange={onProposalChange} />;
}
