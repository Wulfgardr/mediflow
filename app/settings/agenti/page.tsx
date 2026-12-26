'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { useState } from 'react';
import Link from 'next/link';
import type { AgentRegistration } from '@/lib/agent-registration-store';
import type { AgentPairingRequest } from '@/lib/agent-pairing-store';
import type { AgentLocalKitStatus } from '@/lib/agent-local-kit-store';
import { VISIT_OPERATIONS, clinicalContentAllowed, compatibleMandate, MANDATE_MAX_DURATION_MS, type AgentMandate, type AgentMandateInput, type AgentOperation } from '@/lib/agent-mandate-contract';
import { desktopChannels, desktopChannelFor, desktopOperations, type DesktopRecipient } from '@/packages/aip/src/desktop-chat-channel';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { generateMandateKeys } from '@/lib/agent-mandate-client';
import { useAgentSettingsLoad } from '@/lib/hooks/effects/use-agent-settings-load';
import { formatMandateExpiry } from '@/lib/mandate-expiry';
import { useConfirmationPin } from '@/components/use-confirmation-pin';
import surface from '@/components/record-surface.module.css';
import { SETTINGS_CARD_CLASS, SETTINGS_INPUT_CLASS, SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';

const CONTEXT_UNAVAILABLE_MESSAGE = 'Impossibile accedere ai contesti del kit.';

const ERROR_MESSAGES: Record<string, string> = {
    LOCAL_KIT_PATH_INVALID: 'Cartella del kit non valida, inesistente o sincronizzata.',
    LOCAL_KIT_CONNECTED: 'Scollega Codex prima di cambiare la cartella del kit.',
    LOCAL_KIT_WRITE_FAILED: 'Impossibile scrivere le credenziali nella cartella del kit.',
    LOCAL_KIT_INACTIVE: 'Collega e attiva prima Codex · Ambulatorio.',
    LOCAL_KIT_CLEANUP_PENDING: 'Completa la pulizia del kit e riprova.',
    LOCAL_KIT_CONTEXT_UNAVAILABLE: CONTEXT_UNAVAILABLE_MESSAGE,
    MANDATE_AGENTS_CHANGED: 'Le app collegate sono cambiate. Premi «Aggiorna» e riprova.',
};

async function readFailureMessage(response: Response): Promise<string> {
    try {
        const body = await response.json() as { code?: unknown; failed?: unknown };
        if (body?.code === 'LOCAL_KIT_CONTEXT_CLEAR_INCOMPLETE' && typeof body.failed === 'number') {
            return body.failed === 1 ? 'Impossibile rimuovere 1 contesto.' : `Impossibile rimuovere ${body.failed} contesti.`;
        }
        if (typeof body?.code === 'string' && body.code in ERROR_MESSAGES) {
            return ERROR_MESSAGES[body.code];
        }
    } catch {
    }
    return 'Operazione non riuscita. Riprova.';
}

async function send(path: string, method: string, body?: object, headers?: Record<string, string>): Promise<void> {
    const response = await fetch(`/api/agent-mandates${path}`, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await readFailureMessage(response));
}

const SECTIONS = ['page', 'kit', 'mandate', 'pairings', 'clients', 'mandates'] as const;
type Section = typeof SECTIONS[number];
type ActionKey = `${Section}:${string}`;
type Outcome = Readonly<{ section: Section; tone: 'success' | 'error'; text: string }>;

function sectionOf(key: ActionKey): Section {
    return SECTIONS.find(section => key.startsWith(`${section}:`)) ?? 'page';
}

function ActionOutcome({ outcome, section }: { outcome: Outcome | null; section: Section }) {
    if (outcome?.section !== section) return null;
    return outcome.tone === 'error' ? <p role="alert">{outcome.text}</p> : <p role="status">{outcome.text}</p>;
}

const operationLabels: Record<AgentOperation, string> = {
    'visita.apri': 'Aprire una visita', 'visita.allega': 'Allegare PDF', 'visita.trascrizione': 'Depositare trascrizioni',
    'visita.nota': 'Depositare note', 'visita.proponi.terapia': 'Proporre terapie', 'visita.proponi.prestazione': 'Proporre prestazioni',
    'visita.proponi.diagnosi': 'Proporre diagnosi', 'visita.proponi.esenzione': 'Proporre esenzioni',
    'visita.proponi.osservazione': 'Proporre osservazioni', 'visita.chiudi': 'Chiudere una visita', 'visita.proponi.allergia': 'Proporre allergie', 'visita.proponi.controllo': 'Proporre controlli',
    'chat.claude': 'Chat con Claude Desktop', 'chat.codex': 'Chat con Codex in ChatGPT',
};

const providerNames: Record<AgentMandateInput['provider'], string> = { openai: 'OpenAI', anthropic: 'Anthropic', local: 'Locale' };

type PinEntry = ReturnType<typeof useConfirmationPin>;

function PinField({ label, entry, error, errorId, onEdit }: { label: string; entry: PinEntry; error: string | null; errorId: string; onEdit?: () => void }) {
    return <>
        <label className="block">{label}<input className={SETTINGS_INPUT_CLASS} type="password" inputMode="text" autoComplete="off" required
            aria-invalid={Boolean(error)} aria-describedby={error ? errorId : undefined} value={entry.pin} onChange={event => { entry.setPin(event.target.value); onEdit?.(); }} /></label>
        {entry.legacyControl}
        {error && <p id={errorId} role="alert">{error}</p>}
    </>;
}

function NewPermissions({ agent, busy, action, onAuthorize }: { agent: AgentRegistration; busy: boolean; action: string; onAuthorize: (pin: string, headers: Record<string, string>) => void }) {
    const entry = useConfirmationPin('numeric');
    if (!agent.addable.length) return null;
    return <details className="w-full border-t border-[var(--lume-record-island-rule)] pt-3">
        <summary className="min-h-11 cursor-pointer content-center font-semibold">Nuovi permessi: {agent.addable.map(operation => operationLabels[operation].toLowerCase()).join(', ')}</summary>
        <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); entry.setPin(''); onAuthorize(entry.pin, entry.headers); }}>
            <PinField label={`PIN per ${agent.name}`} entry={entry} error={entry.error} errorId={`nuovi-permessi-${agent.id}`} />
            <p>Valgono dalla prossima visita. L’accesso si rinnova per 24 ore.</p>
            <button {...tooltipProps("Autorizza i nuovi permessi con il PIN")} type="submit" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy || !entry.valid}>{action}</button>
        </form>
    </details>;
}

const channels = [{ label: 'Agente per le visite', recipient: null }, ...desktopChannels];

export default function AgentSettingsPage() {
    const confirm = useConfirm();
    const [mandates, setMandates] = useState<AgentMandate[]>([]);
    const [pairings, setPairings] = useState<AgentPairingRequest[]>([]);
    const [selectedMandates, setSelectedMandates] = useState<Record<string, string>>({});
    const [registrations, setRegistrations] = useState<AgentRegistration[]>([]);
    const [renewing, setRenewing] = useState<string | null>(null);
    const approvalPinEntry = useConfirmationPin('numeric');
    const { pin: approvalPin, setPin: setApprovalPin } = approvalPinEntry;
    const [readAt, setReadAt] = useState(0);
    const pinEntry = useConfirmationPin('numeric');
    const { pin, setPin } = pinEntry;
    const [hours, setHours] = useState('24');
    const [provider, setProvider] = useState<AgentMandateInput['provider']>('openai');
    const [egress, setEgress] = useState(false);
    const [pending, setPending] = useState<ActionKey | null>(null);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const busy = pending !== null;
    const label = (key: ActionKey, idle: string, waiting: string) => pending === key ? waiting : idle;
    const [operations, setOperations] = useState<AgentMandateInput['operations']>([...VISIT_OPERATIONS]);
    const desktop = desktopChannelFor(operations);
    const consentMissing = !clinicalContentAllowed(provider, egress);
    const port = desktop && typeof location !== 'undefined' && location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname) ? location.port || '80' : null;
    const choose = (channel: DesktopRecipient | null) => {
        const target = desktopChannels.find(item => item.recipient === channel);
        setProvider(channel?.provider ?? 'openai');
        setOperations(target ? [...desktopOperations(target)] : [...VISIT_OPERATIONS]);
        setEgress(false);
        setPin('');
        setPinSubmitError(null);
        setOutcome(null);
    };
    const [pinSubmitError, setPinSubmitError] = useState<string | null>(null);
    const [localKit, setLocalKit] = useState<AgentLocalKitStatus | null>(null);
    const [localKitContextCount, setLocalKitContextCount] = useState<number | null>(null);
    const [kitPathDraft, setKitPathDraft] = useState<string | null>(null);
    const [localKitConfirming, setLocalKitConfirming] = useState(false);
    const localKitPinEntry = useConfirmationPin('numeric');
    const { pin: localKitPin, setPin: setLocalKitPin } = localKitPinEntry;
    const [localKitPinSubmitError, setLocalKitPinSubmitError] = useState<string | null>(null);
    const pinError = pinEntry.valid ? null : pinEntry.error ?? pinSubmitError;
    const approvalPinError = approvalPinEntry.valid ? null : approvalPinEntry.error;
    const localKitPinError = localKitPinEntry.valid ? null : localKitPinEntry.error ?? localKitPinSubmitError;
    async function run(key: ActionKey, action: () => Promise<string | void>, clearPins = true) {
        const section = sectionOf(key);
        setPending(key); setOutcome(null); setPinSubmitError(null); setLocalKitPinSubmitError(null);
        try {
            const done = await action();
            if (done) setOutcome({ section, tone: 'success', text: done });
        } catch (failure) {
            setOutcome({ section, tone: 'error', text: failure instanceof Error && failure.message && failure.message !== 'denied' ? failure.message : 'Operazione non riuscita. Riprova.' });
        }
        finally {
            setPending(null);
            if (clearPins) { setPin(''); setApprovalPin(''); setLocalKitPin(''); }
        }
    }
    const reread = async () => { await refresh(); return 'Stato aggiornato.'; };
    async function refresh() {
        const [response, requests, clients, kitResponse, contextResponse] = await Promise.all([
            '/api/agent-mandates',
            '/api/agent-mandates/pairings',
            '/api/agent-mandates/registrations',
            '/api/agent-mandates/local-kit',
            '/api/agent-mandates/local-kit/context',
        ].map(url => fetch(url, { cache: 'no-store' })));
        if (![response, requests, clients, kitResponse].every(result => result.ok)) throw new Error('denied');
        const [list, pendingRequests, apps, kit, context] = await Promise.all([
            response.json(), requests.json(), clients.json(), kitResponse.json(), contextResponse.ok ? contextResponse.json() : null,
        ]);
        setMandates(list); setPairings(pendingRequests); setRegistrations(apps); setLocalKit(kit);
        setLocalKitContextCount(typeof context?.count === 'number' ? context.count : null);
        setReadAt(Date.now());
    }
    async function revokeAgent(id: string, name: string, localKitButton = false): Promise<string | void> {
        const endpoint = '/api/agent-mandates/registrations';
        const preview = await fetch(endpoint + '?pendingVisits=' + encodeURIComponent(id), { cache: 'no-store' });
        if (!preview.ok) throw new Error('Conteggio delle visite non disponibile. Riprova.');
        const { pendingVisits } = await preview.json() as { pendingVisits: number };
        if (!Number.isSafeInteger(pendingVisits) || pendingVisits < 0) throw new Error('Conteggio delle visite non disponibile. Riprova.');
        const visits = pendingVisits === 0 ? 'Nessuna visita da decidere.'
            : pendingVisits === 1 ? '1 visita in attesa. Potrai ancora applicarla.'
            : `Puoi ancora applicare le ${pendingVisits} visite in attesa.`;
        const answer = await confirm({
            title: localKitButton ? 'Scollegare Codex · Ambulatorio?' : `Revocare l’accesso di ${name}?`,
            message: id === localKit?.agentRef ? `${visits} I contesti verranno rimossi dal kit.` : visits,
            confirmLabel: localKitButton ? 'Scollega' : 'Conferma revoca',
            tone: 'danger',
        });
        if (!answer.confirmed) return;
        const response = await fetch(endpoint, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, pendingVisits }) });
        if (response.status === 409) throw new Error('Il numero di visite in attesa è cambiato. Controlla il conteggio e riprova.');
        if (!response.ok) throw new Error('denied');
        setLocalKitConfirming(false);
        await refresh();
        return localKitButton ? 'Codex scollegato.' : 'Accesso revocato.';
    }
    const renewAgent = (key: ActionKey, id: string | null) => run(key, async () => {
        await send('/registrations', 'PATCH', { id });
        await refresh();
        return 'Mandato rinnovato.';
    });
    async function revokeMandate(mandate: AgentMandate) {
        const stopped = registrations.filter(agent => agent.revokedAt === null && agent.templateRef === mandate.id);
        const message = providerNames[mandate.provider] + (stopped.length ? `. Ferma anche: ${stopped.map(agent => agent.name).join(', ')}.` : '')
            + (stopped.some(agent => agent.id === localKit?.agentRef) ? ' I contesti verranno rimossi dal kit.' : '');
        if (!(await confirm({ title: 'Revocare il mandato?', message, confirmLabel: 'Conferma revoca', tone: 'danger' })).confirmed) return;
        await run(`mandates:${mandate.id}`, async () => {
            await send('', 'DELETE', { id: mandate.id, agents: stopped.map(agent => agent.id) });
            await refresh();
            return 'Mandato revocato.';
        });
    }
    const newPermissions = (agent: AgentRegistration) => {
        const key: ActionKey = `${agent.id === localKit?.agentRef ? 'kit' : 'clients'}:permissions:${agent.id}`;
        return <NewPermissions key={key} agent={agent} busy={busy} action={label(key, 'Autorizza', 'Autorizzazione…')} onAuthorize={(entered, headers) => void run(key, async () => {
            await send('/registrations', 'POST', { id: agent.id, operations: agent.addable, pin: entered }, headers);
            await refresh();
            return 'Permessi aggiunti.';
        })} />;
    };
    useAgentSettingsLoad(() => refresh().catch(() => { setOutcome({ section: 'page', tone: 'error', text: 'Operazione non riuscita. Riprova.' }); }));
    const localKitConnected = Boolean(localKit?.connected);
    const localKitCleanupPending = Boolean(localKit?.cleanupPending);
    const localKitActive = Boolean(localKit?.connected && localKit.active && localKit.expiresAt && localKit.expiresAt > readAt);
    const contextUnavailable = localKitContextCount === null && !localKitCleanupPending && (localKitConnected || localKit?.kitPathConfigured);
    const showLocalKitConfirmation = localKitConfirming && localKit !== null && !localKitConnected && !localKitCleanupPending;
    const localKitStatusText = localKit === null
        ? 'Lettura stato in corso'
        : localKitCleanupPending
        ? 'Accesso revocato. Pulizia del kit incompleta.'
        : !localKitConnected
        ? 'Non collegato'
        : localKitActive && localKit.expiresAt
            ? `Collegato · attivo ${formatMandateExpiry(localKit.expiresAt, readAt)}`
            : 'Collegato · mandato da rinnovare';
    const kitPathValue = kitPathDraft ?? localKit?.kitPath ?? '';
    const hideKitOutcome = contextUnavailable && outcome?.text === CONTEXT_UNAVAILABLE_MESSAGE;
    return <section aria-labelledby="agenti-title" className="grid min-w-0 gap-[10px]">
        <header className="flex flex-wrap items-center justify-between gap-2 px-1.5">
            <h2 id="agenti-title" className="[font:var(--type-record-island)]">Agenti</h2>
            <div className="flex flex-wrap items-center gap-2">
                <Link {...tooltipProps("Rivedi le proposte in attesa")} href="/da-decidere" className="mf-button-text">Da decidere</Link>
                <button {...tooltipProps("Rileggi richieste, collegamenti e mandati")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => { void run('page:refresh', reread, false); }}>{label('page:refresh', 'Aggiorna', 'Aggiornamento…')}</button>
            </div>
        </header>
        <ActionOutcome outcome={outcome} section="page" />
        <nav aria-label="In questa pagina" className="flex flex-wrap gap-x-4 gap-y-2 px-1.5">
            <span>In questa pagina</span>
            <a {...tooltipProps("Gestisci Codex per l’ambulatorio")} href="#codex-ambulatorio" className="font-semibold">Codex · Ambulatorio</a>
            <a {...tooltipProps("Scegli app, funzioni e durata")} href="#mandato-nuovo" className="font-semibold">Nuovo mandato</a>
            <a {...tooltipProps("Controlla i codici delle richieste")} href="#abbinamenti" className="font-semibold">Richieste di abbinamento</a>
            {registrations.length > 0 ? <a {...tooltipProps("Controlla quali app sono collegate")} href="#client" className="font-semibold">App collegate</a> : null}
            <a {...tooltipProps("Verifica durata e revoche")} href="#mandati" className="font-semibold">Mandati</a>
        </nav>
        <section id="codex-ambulatorio" aria-labelledby="codex-ambulatorio-title" className={`${SETTINGS_CARD_CLASS} space-y-4`}>
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <h3 id="codex-ambulatorio-title" className="[font:var(--type-record-island)]">Codex · Ambulatorio</h3>
                        {localKitConnected ? localKitActive ? <span className={surface.pillSuccess}>Attivo</span> : <span className={surface.pillWarning}>Da rinnovare</span> : null}
                    </div>
                    <p>{localKitStatusText}</p>
                    {localKitConnected ? (
                        <p className="[font:var(--type-meta)] text-[var(--lume-ink-muted)]">
                            Registrazione permanente · mandato di 24 ore con rinnovo automatico allo sblocco
                            {localKit?.lastRenewalAt ? ` · ultimo rinnovo ${new Date(localKit.lastRenewalAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}` : ''}
                        </p>
                    ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {localKit === null ? (
                        <button {...tooltipProps("Verifica il collegamento con Codex")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => { void run('kit:read', reread, false); }}>
                            {label('kit:read', 'Leggi lo stato', 'Lettura…')}
                        </button>
                    ) : localKitCleanupPending ? (
                        <button {...tooltipProps("Riprova a rimuovere i contesti dal kit")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => void run('kit:disconnect', async () => {
                            if (!localKit.agentRef) return;
                            await send('/registrations', 'DELETE', { id: localKit.agentRef });
                            await refresh();
                            return 'Pulizia completata.';
                        })}>
                            {label('kit:disconnect', 'Riprova pulizia', 'Pulizia…')}
                        </button>
                    ) : localKitConnected ? (
                        <>
                            {!localKitActive ? (
                                <button {...tooltipProps("Estendi l’accesso di Codex")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy}
                                    onClick={() => void renewAgent('kit:renew', localKit.agentRef)}>
                                    {label('kit:renew', 'Rinnova ora', 'Rinnovo…')}
                                </button>
                            ) : null}
                            <button {...tooltipProps("Revoca l’accesso e rimuovi i contesti")} type="button" className="mf-button-text" disabled={busy}
                                onClick={() => void run('kit:disconnect', async () => localKit.agentRef ? revokeAgent(localKit.agentRef, 'Codex · Ambulatorio', true) : undefined)}>
                                {label('kit:disconnect', 'Scollega', 'Scollegamento…')}
                            </button>
                        </>
                    ) : (
                        <button {...tooltipProps("Prepara il collegamento con Codex")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => {
                            setLocalKitConfirming(current => !current);
                            setLocalKitPin('');
                            setLocalKitPinSubmitError(null);
                        }}>
                            Collega
                        </button>
                    )}
                </div>
            </div>
            {showLocalKitConfirmation && (
                <form className="space-y-4 border-t border-[var(--lume-record-island-rule)] pt-4" onSubmit={event => {
                    event.preventDefault();
                    const problem = localKitPinEntry.submissionError;
                    if (problem) { setLocalKitPinSubmitError(problem); return; }
                    void run('kit:connect', async () => {
                        const keys = await generateMandateKeys();
                        await send('/local-kit', 'POST', {
                            pin: localKitPin,
                            mandate: {
                                id: crypto.randomUUID(),
                                durationMs: MANDATE_MAX_DURATION_MS,
                                operations: VISIT_OPERATIONS,
                                provider: 'openai',
                                allowsClinicalEgress: true,
                                ...keys,
                            },
                            ...(kitPathValue.trim() ? { kitPath: kitPathValue.trim() } : {}),
                        }, localKitPinEntry.headers);
                        setLocalKitConfirming(false);
                        await refresh();
                        return 'Codex collegato.';
                    });
                }}>
                    <p>OpenAI (Codex) con passaggio di documenti e trascrizioni. Registrazione permanente con mandato di 24 ore rinnovato a ogni sblocco.</p>
                    <ul className="list-disc pl-5 text-sm">
                        {VISIT_OPERATIONS.map(operation => <li key={operation}>{operationLabels[operation]}</li>)}
                    </ul>
                    <PinField label="PIN per collegare Codex" entry={localKitPinEntry} error={localKitPinError} errorId="local-kit-pin-error" onEdit={() => setLocalKitPinSubmitError(null)} />
                    <div className="flex flex-wrap items-center justify-end gap-2">
                        <button {...tooltipProps("Chiudi senza collegare Codex")} type="button" className="mf-button-text" disabled={busy} onClick={() => setLocalKitConfirming(false)}>Annulla</button>
                        <button {...tooltipProps("Autorizza il collegamento con il PIN")} type="submit" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={busy || !localKitPinEntry.valid}>{label('kit:connect', 'Consenti', 'Autorizzazione…')}</button>
                    </div>
                </form>
            )}
            {registrations.filter(agent => agent.id === localKit?.agentRef).map(newPermissions)}
            {!localKitCleanupPending && (contextUnavailable || (localKitContextCount ?? 0) > 0) ? (
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--lume-record-island-rule)] py-2">
                    <p className="[font:var(--type-meta)]">
                        {contextUnavailable ? CONTEXT_UNAVAILABLE_MESSAGE : `Contesti paziente pronti per Codex: ${localKitContextCount}`}
                    </p>
                    <button {...tooltipProps("Rimuovi i contesti dal kit")} type="button" className="mf-button-text" disabled={busy} onClick={() => {
                        void run('kit:context', async () => {
                            const response = await fetch('/api/agent-mandates/local-kit/context', {
                                method: 'DELETE',
                                headers: { 'Content-Type': 'application/json' },
                            });
                            const failure = response.ok ? null : await readFailureMessage(response);
                            await refresh().catch(error => {
                                if (!failure) throw error;
                                setLocalKitContextCount(null);
                            });
                            if (failure) throw new Error(failure);
                            return 'Contesti rimossi.';
                        }, false);
                    }}>
                        {label('kit:context', 'Svuota contesti', 'Svuotamento…')}
                    </button>
                </div>
            ) : null}
            {hideKitOutcome ? null : <ActionOutcome outcome={outcome} section="kit" />}
            <details className="space-y-3 border-t border-[var(--lume-record-island-rule)] pt-3">
                <summary className="cursor-pointer font-semibold">Cartella del kit</summary>
                <form className="mt-3 space-y-3" onSubmit={event => {
                    event.preventDefault();
                    const sent = kitPathValue;
                    void run('kit:path', async () => {
                        await send('/local-kit', 'PUT', { kitPath: sent.trim() });
                        await refresh();
                        setKitPathDraft(current => current === sent ? null : current);
                        return 'Percorso salvato.';
                    });
                }}>
                    <label className="block">
                        Percorso cartella del kit
                        <input
                            className={SETTINGS_INPUT_CLASS}
                            type="text"
                            value={kitPathValue}
                            placeholder={localKit?.kitPath ?? '/Users/<utente>/Antigravity/mf-ambulatorio-kit'}
                            onChange={event => setKitPathDraft(event.target.value)}
                        />
                    </label>
                    {localKitConnected ? <p>Scollega Codex per cambiare cartella.</p> : null}
                    <button {...tooltipProps("Usa questa cartella per il kit")} type="submit" className="mf-button-text" disabled={busy || !kitPathValue.trim() || localKitConnected || localKitCleanupPending}>{label('kit:path', 'Salva percorso', 'Salvataggio…')}</button>
                </form>
            </details>
        </section>
        <form id="mandato-nuovo" aria-labelledby="mandato-nuovo-title" className={`${SETTINGS_CARD_CLASS} space-y-4`} onSubmit={event => {
            event.preventDefault();
            if (consentMissing) return;
            const pinProblem = pinEntry.submissionError;
            if (pinProblem) { setPinSubmitError(pinProblem); return; }
            void run('mandate:create', async () => {
                const keys = await generateMandateKeys();
                await send('', 'POST', { pin, mandate: { id: crypto.randomUUID(), durationMs: Number(hours) * 3600000,
                    operations, provider, allowsClinicalEgress: egress, ...keys } }, pinEntry.headers);
                await refresh();
                setEgress(false);
                return desktop ? `Mandato creato per ${desktop.label}. Per collegare l’app, apri «Collega ${desktop.label}.command» nel pacchetto.` : 'Mandato creato.';
            });
        }}>
            <h3 id="mandato-nuovo-title" className="[font:var(--type-record-island)]">Nuovo mandato</h3>
            <fieldset disabled={busy} className="space-y-2">
                <legend>Quale assistente usi?</legend>
                <div className="flex flex-wrap gap-2">
                    {channels.map(({ label, recipient }) => {
                        const selected = (desktop?.recipient ?? null) === recipient;
                        return <button key={label} {...tooltipProps("Scegli l’app a cui dare accesso")} type="button" aria-pressed={selected} className={SETTINGS_SECONDARY_BUTTON_CLASS}
                            onClick={() => { if (!selected) choose(recipient); }}>{label}</button>;
                    })}
                </div>
            </fieldset>
            {desktop && <div role="status" className="space-y-2">
                <p>La chat esterna riceve solo i dati che autorizzi nell’anteprima. Audio e PDF restano sul Mac. Le proposte arrivano in «Da decidere».</p>
                <ol className="list-decimal space-y-1 pl-5">
                    <li>Se non hai il pacchetto, sul Mac apri <strong>Prepara le chat.command</strong> accanto a MediFlow.command.</li>
                    <li>{desktop.recipient.host === 'claude_desktop' ? 'In Claude Desktop installa il file .mcpb del pacchetto MediFlow.' : 'Nel pacchetto MediFlow apri «Installa in ChatGPT.command» e conferma con 1.'}</li>
                    <li>Scegli la durata, autorizza gli invii e crea il mandato con il PIN.</li>
                    <li>{port ? <>Con l’estensione installata, apri <strong>Collega {desktop.label}.command</strong> nel pacchetto e inserisci la porta <strong>{port}</strong>.</>
                        : 'Per abbinare la chat apri MediFlow sul Mac che ospita l’archivio.'}</li>
                    <li>In <a {...tooltipProps("Controlla le richieste prima di approvarle")} href="#abbinamenti" className="underline">Richieste di abbinamento</a> aggiorna l’elenco. Approva solo se app e codice coincidono.</li>
                </ol>
                <p>Dalla scheda scegli «Collega questa chat» e controlla ogni anteprima. Quello che scrivi o detti nella chat arriva direttamente al fornitore.</p>
            </div>}
            <label className="block">Durata in ore<input className={SETTINGS_INPUT_CLASS} type="number" min="1" max="24" required value={hours} onChange={event => setHours(event.target.value)} /></label>
            {desktop ? <label className="flex gap-2"><input {...tooltipProps("Consenti gli invii indicati per il mandato")} type="checkbox" required checked={egress} onChange={event => setEgress(event.target.checked)} />
                Autorizzo gli invii che confermerò a {providerNames[provider]} tramite {desktop.label}</label> : <>
            <label className="block">Fornitore<select {...tooltipProps("Scegli dove elaborare i dati")} className={SETTINGS_INPUT_CLASS} value={provider} onChange={event => { setProvider(event.target.value as typeof provider); setEgress(false); }}>
                <option value="openai">OpenAI (Codex) · esterno</option><option value="anthropic">Anthropic · esterno</option><option value="local">Locale · sul Mac</option>
            </select></label>
            {provider !== 'local' && <label className="flex gap-2"><input {...tooltipProps("Consenti il passaggio dei dati al servizio scelto")} type="checkbox" required checked={egress} onChange={event => setEgress(event.target.checked)} />Autorizzo il passaggio di documenti e trascrizioni al fornitore scelto</label>}
            <fieldset><legend>Operazioni consentite</legend>{VISIT_OPERATIONS.map(operation => <label className="flex gap-2" key={operation}>
                <input {...tooltipProps("Includi questa funzione nel mandato")} type="checkbox" checked={operations.includes(operation)} onChange={event => setOperations(current => event.target.checked ? [...current, operation] : current.filter(value => value !== operation))} />{operationLabels[operation]}
            </label>)}</fieldset>
            </>}
            <p>Rivedi le proposte in «Da decidere» prima di inserirle in scheda.</p>
            <PinField label="PIN di conferma" entry={pinEntry} error={pinError} errorId="agent-mandate-pin-error" onEdit={() => setPinSubmitError(null)} />
            <ActionOutcome outcome={outcome} section="mandate" />
            <div className="flex justify-end">
                <button {...tooltipProps("Autorizza le funzioni selezionate per la durata indicata")} className={showLocalKitConfirmation ? SETTINGS_SECONDARY_BUTTON_CLASS : SETTINGS_PRIMARY_BUTTON_CLASS}
                    disabled={busy || !operations.length || !pinEntry.valid || consentMissing}>{label('mandate:create', 'Crea mandato', 'Creazione…')}</button>
            </div>
        </form>
        <section id="abbinamenti" className={`${SETTINGS_CARD_CLASS} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="[font:var(--type-record-island)]">Richieste di abbinamento</h3>
                <button {...tooltipProps("Cerca nuove richieste di collegamento")} type="button" className="mf-button-text" disabled={busy} onClick={() => { void run('pairings:refresh', reread, false); }}>
                    {label('pairings:refresh', 'Aggiorna richieste', 'Aggiornamento…')}
                </button>
            </div>
            {pairings.length > 0 ? <p>Confronta il codice con quello mostrato dall’agente prima di approvare.</p>
                : readAt > 0 && <p className="type-meta">Nessuna richiesta di abbinamento.</p>}
            <ActionOutcome outcome={outcome} section="pairings" />
            <ul>{pairings.map(pairing => {
                const compatible = mandates.filter(mandate => mandate.revokedAt === null && mandate.expiresAt > readAt
                    && compatibleMandate(mandate, pairing.operations) && clinicalContentAllowed(mandate.provider, mandate.allowsClinicalEgress));
                const app = desktopChannelFor(pairing.operations);
                const chosen = compatible.find(mandate => mandate.id === selectedMandates[pairing.id]) ?? compatible[0];
                const selected = chosen?.id ?? '';
                const renewOnUnlock = renewing === pairing.id;
                const approveKey: ActionKey = `pairings:${pairing.id}`;
                return <li className="space-y-3 border-t border-[var(--lume-record-island-rule)] py-4" key={pairing.id}>
                    <h3 className="type-section-heading">{pairing.name} <strong>{pairing.code}</strong></h3>
                    <p>{pairing.operations.map(operation => operationLabels[operation]).join(', ')}</p>
                    {!compatible.length && app ? <a {...tooltipProps("Imposta il mandato per questa app")} className="mf-button-text" href="#mandato-nuovo"
                        onClick={() => choose(app.recipient)}>Prepara il mandato per {app.label}</a> : null}
                    <label className="block">Mandato per {pairing.name}<select {...tooltipProps("Configura le funzioni richieste dall’app")} className={SETTINGS_INPUT_CLASS} value={selected}
                        onChange={event => setSelectedMandates(current => ({ ...current, [pairing.id]: event.target.value }))}>
                        {!compatible.length && <option value="">Crea un mandato con queste operazioni</option>}
                        {compatible.map(mandate => <option key={mandate.id} value={mandate.id}>{providerNames[mandate.provider]} · {formatMandateExpiry(mandate.expiresAt, readAt)}</option>)}
                    </select></label>
                    {chosen && !app && chosen.provider !== 'local' && <p>{pairing.name} potrà inviare documenti e trascrizioni a {providerNames[chosen.provider]}.</p>}
                    <label className="flex gap-2">
                        <input {...tooltipProps("Scegli se rinnovare l’accesso")} type="checkbox" checked={renewOnUnlock} onChange={event => {
                            setRenewing(event.target.checked ? pairing.id : null); setApprovalPin('');
                        }} />Rinnova allo sblocco
                    </label>
                    {renewOnUnlock && <>
                        <p>Dal prossimo sblocco il client riceve un mandato di 24 ore con queste operazioni. Il blocco per inattività non lo ferma; «Blocca» lo revoca.</p>
                        <PinField label={`PIN per ${pairing.name}`} entry={approvalPinEntry} error={approvalPinError} errorId="approval-pin-error" />
                    </>}
                    <button {...tooltipProps("Conferma dopo aver confrontato i codici")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy || !selected || (renewOnUnlock && !approvalPinEntry.valid)} onClick={() => {
                        void run(approveKey, async () => {
                            await send('/pairings', 'POST', { requestId: pairing.id, code: pairing.code, mandateRef: selected, ...(renewOnUnlock ? { renewOnUnlock, pin: approvalPin } : {}) }, approvalPinEntry.headers);
                            await refresh();
                            return `${pairing.name} abbinato.`;
                        });
                    }}>{label(approveKey, `Approva ${pairing.code}`, 'Autorizzazione…')}</button>
                </li>;
            })}</ul>
        </section>
        {registrations.length > 0 && <section id="client" className={`${SETTINGS_CARD_CLASS} space-y-3`}><h3 className="[font:var(--type-record-island)]">App collegate</h3>
            <ActionOutcome outcome={outcome} section="clients" />
            <ul>{registrations.map(registration => {
                const connected = registration.revokedAt === null, expired = (registration.expiresAt ?? 0) <= readAt;
                const isKit = registration.id === localKit?.agentRef;
                const renewKey: ActionKey = `clients:renew:${registration.id}`;
                return <li key={registration.id} className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--lume-record-island-rule)] py-2">
                <div>
                    <p>{registration.name}</p>
                    <p>{!connected ? 'Revocato' : !registration.consented ? 'Manca il consenso all’invio dei dati. Revoca l’app e ricollegala.' : registration.lastRenewalAt === null ? 'In attesa del primo sblocco' : expired ? 'Mandato da rinnovare'
                        : `Ultimo rinnovo · ${new Date(registration.lastRenewalAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}`}</p>
                </div>
                {connected && registration.consented && expired && !isKit && <button {...tooltipProps("Estendi l’accesso dell’app per 24 ore")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy}
                    aria-label={`Rinnova ora ${registration.name}`} onClick={() => void renewAgent(renewKey, registration.id)}>{label(renewKey, 'Rinnova ora', 'Rinnovo…')}</button>}
                {connected && <button {...tooltipProps("Revoca l’accesso dell’app")} type="button" className="mf-button-text" disabled={busy}
                    aria-label={`Revoca ${registration.name}`} onClick={() => void run(`clients:${registration.id}`, () => revokeAgent(registration.id, registration.name))}>{label(`clients:${registration.id}`, 'Revoca', 'Revoca…')}</button>}
                {isKit ? null : newPermissions(registration)}
                </li>;
            })}</ul>
        </section>}
        <section id="mandati" className={`${SETTINGS_CARD_CLASS} space-y-3`}><h3 className="[font:var(--type-record-island)]">Mandati</h3>
            {readAt > 0 && mandates.length === 0 && <p className="type-meta">Nessun mandato registrato.</p>}
            <ActionOutcome outcome={outcome} section="mandates" />
            <ul>{mandates.map(mandate => <li key={mandate.id} className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--lume-record-island-rule)] py-2">
                <span>{desktopChannelFor(mandate.operations)?.label ?? providerNames[mandate.provider]} · {mandate.revokedAt !== null ? 'Revocato' : mandate.expiresAt <= readAt ? 'Scaduto' : 'Attivo · ' + formatMandateExpiry(mandate.expiresAt, readAt)}</span>
                {mandate.revokedAt === null && <button {...tooltipProps("Interrompi le autorizzazioni di questo mandato")} type="button" className="mf-button-text" disabled={busy} onClick={() => void revokeMandate(mandate)}>{label(`mandates:${mandate.id}`, 'Revoca', 'Revoca…')}</button>}
            </li>)}</ul>
        </section>
    </section>;
}
