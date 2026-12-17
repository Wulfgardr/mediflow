'use client';
import { tooltipProps } from '@/lib/ui/tooltip';
import { TREATMENT_REASONING_UNAVAILABLE_LABEL, TREATMENT_REASONING_UNAVAILABLE_REASON } from '@/lib/ai-function-availability';
import { executionQuotaMessage } from '@/lib/chatgpt-execution/quota-view';
import { Disclosure } from '@/components/disclosure';
import { ChoiceField } from '@/components/choice-field';
import { isAiLaneEnabledValue } from '@/lib/ai-lane-kill-switch';
import type { OrdinaryBrowserView } from '@/lib/function-models/ordinary-browser';
import { useEffect, useId, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { useSecurity } from '@/components/security-provider';
import { createModelPreviewClient } from '@/lib/function-models/preview-client';
import { providerName, type FunctionModelId } from '@/lib/function-models/browser';
import { SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';
import styles from './model-picker.module.css';
export function useFunctionModelPicker(functionId: FunctionModelId, context: unknown, selection?: unknown, enabled = true) {
    const security = useSecurity();
    const active = functionId !== 'treatment_reasoning' && enabled && security.isAuthenticated && !security.isLocked && security.authRecoveryState === 'ready';
    const [client] = useState(() => createModelPreviewClient(functionId));
    const view = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
    useLayoutEffect(() => { client.reset(active); return () => client.reset(false); }, [client, active, context, selection, security.user]);
    useEffect(() => { const hide = () => client.reset(false); const show = () => client.reset(active);
        window.addEventListener('pagehide', hide); window.addEventListener('pageshow', show);
        return () => { window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show); }; }, [client, active]);
    const row = view.dto?.functions.find(f => f.id === functionId);
    const selected = !view.remote ? row?.options.find(o => o.modelOptionId === (view.choice?.modelOptionId ?? row.defaultModelOptionId)) : undefined;
    const canGenerate = active && !view.blocked && !view.loading && !view.consumed && (view.remote ? !view.remote.loading && !view.remote.completed && view.remote.settings?.enabled === true && isAiLaneEnabledValue(view.remote.settings.lanes[functionId]) : (!row || (row.enabled && (view.choice !== null || row.bindingState === 'current') && selected?.state === 'available_unqualified')));
    const needsReprepare = !!view.remote && !view.remote.state && (view.consumed || view.remote.completed || !!view.remote.error);
    const canReprepare = active && needsReprepare && !view.loading && !view.remote?.loading;
    return { client, view, active, functionId, canGenerate, selected, needsReprepare, canReprepare };
}
export function FunctionModelPicker({ picker }: { picker: ReturnType<typeof useFunctionModelPicker> }) {
    const { client, view, active, functionId } = picker;
    const [editing, setEditing] = useState(false);
    const fieldId = useId();
    const f = view.dto?.functions.find(f => f.id === functionId);
    const defaultModel = f?.options.find(o => o.modelOptionId === f.defaultModelOptionId);
    const { selected } = picker;
    const shouldRead = !view.remote && !f && !view.loading && !view.error;
    const remoteChoice = view.remote?.catalog?.choices.find(o => o.optionId === view.remote?.choice);
    const blockingStatus = view.remote ? (!active ? 'Sblocca MediFlow.' : !view.remote.settings?.enabled ? 'Consenti OpenAI esplicitamente prima di preparare il contesto.' : null) : !active ? 'Sblocca MediFlow per scegliere il modello.' : f && !f.enabled ? 'Funzione spenta nelle impostazioni.'
        : view.loading ? 'Lettura modelli in corso…' : f?.options.length === 0 ? 'Nessun modello configurato.' : f && f.bindingState !== 'current' && !view.choice ? 'Predefinito non attuale: scegli un modello disponibile.'
        : f && selected?.state !== 'available_unqualified' ? 'Modello locale non disponibile.' : null;
    const confirmDefault = !view.remote && (view.blocked || view.consumed) && !!f?.enabled && f.bindingState === 'current' && defaultModel?.state === 'available_unqualified';
    const needsRefresh = !view.remote && (!!view.error || (active && !!blockingStatus) || (view.blocked && !confirmDefault));
    const recoveryStatus = blockingStatus ?? (needsRefresh && !view.error ? 'Rileggi i modelli prima di preparare la proposta.' : null);
    if (functionId === 'treatment_reasoning') return <div className={styles.picker}><p>{TREATMENT_REASONING_UNAVAILABLE_LABEL}</p><p>{TREATMENT_REASONING_UNAVAILABLE_REASON}</p></div>;
    if (f && !f.enabled && !view.remote) return <div className={styles.picker} data-testid={`model-picker-${functionId}`}>
        <p role="status">Funzione spenta nelle impostazioni. <a {...tooltipProps("Attiva o configura la funzione")} href="/settings/intelligenza#chi-fa-cosa">Apri le funzioni cliniche</a></p>
    </div>;
    return <div className={styles.picker} data-testid={`model-picker-${functionId}`}>
        <div className={styles.summary}>
            <span>Modello: {view.remote ? 'OpenAI · abbonamento ChatGPT' : view.choice ? selected?.label ?? 'scelta non attuale' : 'predefinito'}</span>
            <span aria-hidden="true">·</span>
            <button {...tooltipProps("Scegli dove elaborare questa proposta")} type="button" className="mf-button-text" aria-expanded={editing} aria-controls={`${fieldId}-editor`}
                disabled={!active || view.loading} aria-describedby={blockingStatus ? `${fieldId}-status` : undefined}
                onClick={() => { setEditing(!editing); if (!editing && shouldRead) void client.read(); }}>Cambia</button>
        </div>
        <div id={`${fieldId}-editor`} hidden={!editing}>
        <div className={styles.pickerRow}>
            <ChoiceField {...tooltipProps("Scegli il Mac o ChatGPT per questa proposta")} label="Modello per questa proposta" value={view.remote ? 'chatgpt_subscription' : view.choice?.modelOptionId ?? ''}
                disabled={!active || view.loading || (!!f && !f.enabled)}
                aria-invalid={view.error ? true : undefined}
                aria-describedby={[blockingStatus && `${fieldId}-status`, view.error && `${fieldId}-error`].filter(Boolean).join(' ') || undefined}
                onFocus={() => { if (shouldRead) void client.read(); }}
                onChange={e => e.target.value === 'chatgpt_subscription' ? client.chooseRemote() : client.choose(e.target.value)}>
                <option value="">{view.loading ? 'Lettura modelli…' : defaultModel ? `Predefinito · ${defaultModel.label}${defaultModel.state === 'unavailable' ? ' · non disponibile' : ''}` : f ? 'Predefinito non disponibile' : 'Modello predefinito · scegli'}</option>
                <option value="chatgpt_subscription">Chat esterna · OpenAI · abbonamento ChatGPT</option>
                {f?.options.map(o => <option key={o.modelOptionId} value={o.modelOptionId} disabled={o.state !== 'available_unqualified'}>{o.label}{o.modelOptionId !== view.choice?.modelOptionId ? ` · ${providerName(o.provider)}` : ''}{o.state === 'unavailable' ? ' · non disponibile' : ''}</option>)}
            </ChoiceField>
            {view.remote ? <span className={styles.pickerProvider}>OpenAI · abbonamento ChatGPT<small>Solo questa proposta</small></span>
                : selected && <span className={styles.pickerProvider}>{providerName(selected.provider)}<small>{view.choice ? 'Solo questa proposta' : 'Predefinito'}</small></span>}
        </div>
        </div>
        {(recoveryStatus || view.error || confirmDefault) && <div className={styles.pickerRow}>
            {recoveryStatus && <p id={`${fieldId}-status`} role="status" className={styles.hint}>{recoveryStatus}</p>}
            {view.error && <p id={`${fieldId}-error`} role="alert" className={styles.error}>{view.error}</p>}
            {confirmDefault && !view.error && <p id={`${fieldId}-recovery`} role="status" className={styles.hint}>
                {view.consumed ? 'Proposta già preparata.' : 'Conferma nuovamente il modello prima di preparare la proposta.'}
            </p>}
            {needsRefresh && <button {...tooltipProps("Aggiorna i modelli disponibili")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={!active || view.loading}
                aria-describedby={`${fieldId}-${view.error ? 'error' : 'status'}`} onClick={() => void client.read()}>Rileggi modelli</button>}
            {confirmDefault && <button {...tooltipProps("Ripristina la scelta salvata")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={!active || view.loading}
                aria-describedby={`${fieldId}-${view.error ? 'error' : 'recovery'}`} onClick={() => client.choose('')}>Riusa predefinito</button>}
        </div>}
            <Disclosure label="Dettagli modello" className={styles.pickerDetails} title="Dettagli">
            <div className={styles.pickerDetailBody}>
                {view.remote ? <p>{remoteChoice ? `${remoteChoice.model} · ${remoteChoice.effort} · OpenAI · abbonamento ChatGPT` : 'OpenAI · abbonamento ChatGPT. Modello e ragionamento devono essere scelti dal catalogo corrente dopo l’accesso.'}</p>
                    : selected && <p>{`${selected.label} · ${providerName(selected.provider)}`}</p>}
                {view.remote && <p>Scelta per questa proposta. Accesso, consenso e disponibilità vengono verificati per ogni preparazione.</p>}
                {!view.remote && !needsRefresh && <button {...tooltipProps("Aggiorna i modelli sul Mac")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={!active || view.loading} onClick={() => void client.read()}>Rileggi modelli</button>}
            </div>
            </Disclosure>
        {view.remote && <OrdinaryFunctionControls client={client} view={view.remote} needsReprepare={picker.needsReprepare} canReprepare={picker.canReprepare} />}

    </div>;
}

/** The same picker owns the interaction; proposals return to the original card. */
function OrdinaryFunctionControls({ client, view, needsReprepare = false, canReprepare = false }: { client: ReturnType<typeof createModelPreviewClient>; view: OrdinaryBrowserView; needsReprepare?: boolean; canReprepare?: boolean }) {
    const phase = view.state?.phase;
    return <fieldset aria-label="OpenAI per questa proposta" style={{ border: 0, padding: 0 }}>
        {view.loading && <p role="status">Verifica in corso…</p>}
        {view.state?.quota && <p role="status">{executionQuotaMessage(view.state.quota)}</p>}
        {!view.state && !view.completed && !needsReprepare && <>
            <p>MediFlow seleziona il testo necessario e oscura i dati identificativi sul Mac. OpenAI riceve il testo solo con il tuo consenso e può conservarlo secondo le condizioni di ChatGPT.</p>
            {view.settings && <label><input {...tooltipProps("Modifica il consenso per questa funzione")} type="checkbox" disabled={view.loading} checked={view.settings.enabled} onChange={e => void client.remote.policy(e.target.checked)} /> Abilita OpenAI su questo Mac</label>}
            <button {...tooltipProps("Aggiorna lo stato di OpenAI")} type="button" disabled={view.loading} onClick={() => void client.remote.read()}>Rileggi configurazione OpenAI</button>
            {view.settings?.enabled && <p>Prepara la proposta per decidere se inviare il testo. L’accesso e l’invio richiedono la tua conferma.</p>}
        </>}
        {phase === 'needs_consent' && view.disclosure && <>
            <p>Il testo è pronto. Dopo il consenso, accedi a ChatGPT e scegli il modello. Solo «Genera proposta» invia il testo a OpenAI. Il risultato resta da rivedere.</p>
            <Disclosure title="Dettagli">
                <p>Testo preparato con dati oscurati · {view.disclosure.payloadBytes} byte</p>
                <p>Impronta del contesto</p><code style={{ overflowWrap: 'anywhere' }}>{view.disclosure.payloadSha256}</code>
            </Disclosure>
            <button {...tooltipProps("Autorizza l’invio dei dati mostrati a OpenAI")} type="button" disabled={view.loading} onClick={() => void client.remote.action('consent')}>Consenti l’invio di questo testo a OpenAI</button>
        </>}
        {phase === 'consented' && <button {...tooltipProps("Collega il tuo account ChatGPT")} type="button" disabled={view.loading} onClick={() => void client.remote.action('login/start')}>Avvia l’accesso a ChatGPT</button>}
        {phase === 'awaiting_login' && view.challenge && <>
            <p>Completa l’accesso sulla pagina ufficiale con il codice <strong>{view.challenge.userCode}</strong>.</p>
            <a {...tooltipProps("Continua sul sito di OpenAI")} href={view.challenge.verificationUrl} target="_blank" rel="noopener noreferrer">Apri accesso ufficiale</a>
            <button {...tooltipProps("Controlla se l’accesso è riuscito")} type="button" disabled={view.loading} onClick={() => void client.remote.action('login/complete')}>Ho completato l’accesso, verifica</button>
        </>}
        {phase === 'connected' && <button {...tooltipProps("Aggiorna i modelli del tuo account")} type="button" disabled={view.loading} onClick={() => void client.remote.action('models')}>Leggi i modelli disponibili</button>}
        {phase === 'ready' && view.catalog && <>
            <ChoiceField {...tooltipProps("Scegli il modello e il livello di ragionamento")} label="Modello e ragionamento correnti" disabled={view.loading} disabledReason="Verifica in corso…" value={view.choice} onChange={e => client.remote.choose(e.target.value)}>
                <option value="">Scegli modello e ragionamento</option>
                {view.catalog.choices.map(choice => <option key={choice.optionId} value={choice.optionId}>{choice.model} · {choice.effort}</option>)}
            </ChoiceField>
            <button {...tooltipProps("Genera la proposta con i dati autorizzati")} type="button" disabled={view.loading || !view.choice} onClick={() => void client.remote.action('generate')}>Genera proposta</button>
            <button {...tooltipProps("Conserva queste preferenze per la funzione")} type="button" disabled={view.loading || !view.choice} onClick={() => void client.remote.action('preference')}>Salva modello e ragionamento preferiti</button>
            <p>MediFlow ricorda solo il modello e il livello di ragionamento. Ogni nuova proposta richiede il tuo consenso e l’accesso.</p>
        </>}
        {(view.state || view.loading) && <button {...tooltipProps("Interrompi la preparazione corrente")} type="button" onClick={() => client.cancel()}>Annulla e chiudi preparazione</button>}
        {needsReprepare && <div>
            <p>Con «Nuova preparazione» MediFlow verifica che la richiesta precedente sia chiusa e rilegge le impostazioni. Nessun testo viene inviato.</p>
            <button {...tooltipProps("Riparti con una nuova anteprima")} type="button" disabled={!canReprepare} onClick={() => void client.reprepareRemote()}>Nuova preparazione</button>
        </div>}
        {view.error && <p role="alert">{view.error}</p>}
        {view.error && view.errorReason === 'public_ca_mismatch' && <Disclosure title="Dettagli">
            <p>Autorità di certificazione non corrispondenti. Verifica gli asset dell’installazione MediFlow.</p>
            <code>public_ca_mismatch</code>
        </Disclosure>}
    </fieldset>;
}
