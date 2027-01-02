'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { useSecurity } from '@/components/security-provider';
import { FabricCapabilityRegistry } from '@/components/settings/fabric-capability-registry';
import { FabricEgressSection } from '@/components/settings/fabric-egress-section';
import { FabricErrorState, FabricLoadingState } from '@/components/settings/fabric-load-state';
import { FabricProviderSection } from '@/components/settings/fabric-provider-section';
import { FabricVenueSection } from '@/components/settings/fabric-venue-section';
import { FunctionStatusPanel } from '@/components/settings/function-status-panel';
import { SettingsSectionLink } from '@/components/settings/settings-section-link';
import { SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';
import lume from '@/components/settings/settings-lume.module.css';
import { createPreferencesClient } from '@/lib/function-models/browser';
import { useIntelligenceReadings, usePreferencesRead } from '@/lib/hooks/effects/use-intelligence-readings';
import {
    EGRESS_READING_LABELS,
    deriveIntelligenceOverview,
    pendingSwitches,
    type EgressAnswer,
    type IntelligenceCounts,
    type OverviewRow,
    type Reading,
} from '@/lib/intelligence-overview';
import type { FunctionModelPreferences } from '@/lib/ai-providers/fabric/function-model-preferences';
import { venueReasonLabel } from '@/lib/fabric-settings-view';
import { notifyDbChange } from '@/lib/live-query';
import { useHashArrival } from '@/lib/hooks/effects/use-hash-arrival';
import { useHashTarget } from '@/lib/hooks/use-hash-target';
import { LocalVoiceModelInstallView } from '@/components/local-voice-model-install';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { DICTATION_ANCHOR } from '@/lib/settings-navigation';
import { formatMandateExpiry } from '@/lib/mandate-expiry';
import { OpenAiPermission } from './openai-permission';
import styles from './page.module.css';

const TECHNICAL_DETAILS_ID = 'dettagli-tecnici';

const SETTING_PLACES = [
    { href: '/settings/agenti#mandato-nuovo', title: 'Codex in ChatGPT e Claude Desktop', description: 'Abbina l’app. Per ogni richiesta, scegli la scheda e controlla l’anteprima in MediFlow.' },
    { href: '/settings/agenti#codex-ambulatorio', title: 'Agente per le visite', description: 'Collega il kit Ambulatorio o un altro agente. Rivedi le proposte in «Da decidere».' },
    { href: '/settings/ai/modelli', title: 'Modelli sul Mac', description: 'Controlla il collegamento a Ollama e scegli un modello locale.' },
    { href: '/settings/ai/funzioni', title: 'Modello per funzione', description: 'Scegli il modello di ogni funzione.' },
    { href: '/settings/ai/chatgpt', title: 'Account ChatGPT', description: 'Verifica l’accesso e prova OpenAI con dati dimostrativi. Ogni invio richiede un consenso separato.' },
    { href: '/settings/ai/provider-esterni', title: 'Prove con OpenAI e Anthropic', description: 'Usa un documento di prova, senza dati dei pazienti.' },
] as const;

function formatTime(value: number): string {
    return new Date(value).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

function RereadButton({ onReread, label = 'Rileggi' }: { onReread: () => void; label?: string }) {
    return <button {...tooltipProps("Aggiorna lo stato delle funzioni")} type="button" className="mf-button-text" onClick={onReread}>{label}</button>;
}

function EgressAnswerView({ answer, now, onReread }: { answer: EgressAnswer; now: number; onReread: () => void }) {
    const paths = answer.paths.length ? <ul>{answer.paths.map(path => <li key={path.id}>
        <strong>{path.label}</strong> · {path.when}{path.expiresAt !== null ? ` Autorizzazione ${formatMandateExpiry(path.expiresAt, now)}.` : ''}{' '}
        {path.href.startsWith('#') ? <a {...tooltipProps("Apri le impostazioni della funzione")} href={path.href}>{path.action}</a> : <SettingsSectionLink href={path.href}>{path.action}</SettingsSectionLink>}
    </li>)}</ul> : null;
    if (answer.kind === 'unread') return <>
        <p className={styles.answer} data-answer="unread"><span className={styles.mark} aria-hidden="true">?</span> Verifica incompleta.</p>
        <p>Non ho potuto verificare {answer.unread.map(name => EGRESS_READING_LABELS[name]).join(', ')}. <RereadButton onReread={onReread} /></p>
        {paths}
    </>;
    if (answer.kind === 'yes') return <>
        <p className={styles.answer} data-answer="yes"><span className={styles.mark} aria-hidden="true">▲</span> Invii abilitati</p>
        {paths}
    </>;
    return <>
        <p className={styles.answer} data-answer="no"><span className={styles.mark} aria-hidden="true">✓</span> Nessun invio abilitato dalle impostazioni lette.</p>
    </>;
}

function CountsView({ counts }: { counts: IntelligenceCounts }) {
    const item = (count: number | null, text: string, unreadLabel: string) => count === null ? <>{unreadLabel}: <strong>non letto</strong></> : <><strong>{count}</strong> {text}</>;
    return <ul className={styles.counts}>
        <li><span className={styles.shape} data-shape="rules" aria-hidden="true" />{item(counts.fixedRules, 'regole fisse sul Mac', 'Regole fisse')}</li>
        <li><span className={styles.shape} data-shape="mac" aria-hidden="true" /><strong>{counts.onMac}</strong> funzioni con elaborazione locale</li>
        <li><span className={styles.shape} data-shape="external" aria-hidden="true" />{item(counts.external, counts.external === 1 ? 'canale esterno autorizzato' : 'canali esterni autorizzati', 'Canali esterni')}</li>
    </ul>;
}

type SwitchControl = Readonly<{
    pending: ReadonlyMap<string, boolean>;
    disabled: boolean;
    applying: boolean;
    onToggle: (functionId: 'patient_insight' | 'document_synthesis' | 'smart_import', enabled: boolean) => void;
    onReread: () => void;
    now: number;
    preferencesLoading: boolean;
}>;

function StatusCell({ row, control }: { row: OverviewRow; control: SwitchControl }): ReactNode {
    const status = row.status;
    if (status.kind === 'unavailable') return null;
    if (status.kind === 'unread') return control.preferencesLoading && row.id !== 'agents'
        ? <span role="status">Lettura…</span>
        : <span className={styles.statusCell}><span>Non letto</span><RereadButton onReread={control.onReread} /></span>;
    if (status.kind === 'reading') return <span className={styles.statusCell}><span>Sul Mac</span>
        <SettingsSectionLink href="/settings/ai/funzioni" className="mf-button-text">Regola</SettingsSectionLink></span>;
    if (status.kind === 'mandates') return <span className={styles.statusCell}>
        {status.active > 0 && status.latestExpiry !== null
            ? <span>{status.active === 1 ? '1 autorizzazione attiva' : `${status.active} autorizzazioni attive`} {formatMandateExpiry(status.latestExpiry, control.now)}</span> : null}
        <SettingsSectionLink href="/settings/agenti" className="mf-button-text">Gestisci</SettingsSectionLink></span>;
    const pending = control.pending.get(status.functionId);
    const shown = pending ?? status.enabled;
    return <span className={styles.statusCell}>
        {pending === undefined ? <span>{status.enabled ? 'Attiva' : 'Spenta'}</span>
            : <span className={styles.pendingLabel}>{pending ? 'Da attivare' : 'Da spegnere'}</span>}
        <button {...tooltipProps("Prepara la modifica da confermare")} type="button" role="switch" aria-checked={shown} aria-label={row.title} className={styles.switch}
            disabled={pending === undefined ? control.disabled : control.applying}
            onClick={() => control.onToggle(status.functionId, !shown)} />
    </span>;
}

function WhoDoesWhatTable({ rows, control }: { rows: readonly OverviewRow[]; control: SwitchControl }) {
    return <table className={styles.table} data-testid="intelligence-who-table">
        <thead><tr><th scope="col">Funzione</th><th scope="col">Chi la fa</th><th scope="col">Esce dal Mac?</th><th scope="col" className={styles.statusColumn}>Stato</th></tr></thead>
        <tbody>
            {rows.map(row => <tr key={row.id} data-testid={`intelligence-row-${row.id}`} data-pending={row.status.kind === 'switch' && control.pending.has(row.status.functionId) ? 'true' : undefined}>
                <th scope="row">{row.title}</th>
                {row.executor === 'unavailable'
                    ? <td colSpan={2}><small>{row.who}</small></td>
                    : <>
                        <td><span className={styles.who}><span className={styles.shape} data-shape={row.executor === 'external' ? 'external' : 'mac'} aria-hidden="true" />
                            <span>{row.who}{row.whoDetail ? <small>{row.whoDetail}</small> : null}</span></span></td>
                        <td data-leaves={row.leaves.kind}>{row.leaves.label}</td>
                    </>}
                <td className={styles.statusColumn}><StatusCell row={row} control={control} /></td>
            </tr>)}
        </tbody>
    </table>;
}

export default function SettingsIntelligencePage() {
    const { isAuthenticated, isLocked, authRecoveryState } = useSecurity();
    if (!isAuthenticated || isLocked || authRecoveryState !== 'ready') return null;
    return <IntelligenceSettings />;
}

function IntelligenceSettings() {
    const [client] = useState(() => createPreferencesClient());
    const view = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
    const [revision, setRevision] = useState(0);
    const readings = useIntelligenceReadings(revision);
    usePreferencesRead(client);
    const detailsTargeted = useHashTarget(TECHNICAL_DETAILS_ID);
    const voiceModel = useLocalVoiceModelInstall();
    useHashArrival(DICTATION_ANCHOR, { ready: voiceModel.state !== null });
    const rereadStatus = () => setRevision(value => value + 1);
    const reread = () => {
        rereadStatus();
        if (!voiceModel.busy) voiceModel.refresh();
        const { busy, proposed } = client.getSnapshot();
        if (!busy && !proposed) void client.read();
    };

    const preferences: Reading<FunctionModelPreferences> = view.dto ? { kind: 'read', value: view.dto } : { kind: 'unread' };
    const [detailsOpen, setDetailsOpen] = useState(false);
    const local = readings.fabric.kind === 'read'
        ? readings.fabric.value.observability.observations.find(row => row.venue === 'local_process') : null;
    const now = readings.readAt;
    const overview = deriveIntelligenceOverview({
        fabric: readings.fabric.kind === 'read' ? { kind: 'read', value: readings.fabric.value.status } : { kind: 'unread' },
        mandates: readings.mandates, network: readings.network, chatgpt: readings.chatgpt, preferences, now,
    });
    const pending = pendingSwitches(view.dto, view.proposed);
    const changes = pending.size;
    const activationSupported = view.dto?.schemaVersion === 'mediflow.function-preferences.v2';

    const control: SwitchControl = {
        pending, now,
        disabled: view.busy || !activationSupported || !!view.proposed,
        applying: view.busy,
        preferencesLoading: view.busy && !view.dto,
        onReread: reread,
        onToggle: (functionId, enabled) => {
            if (view.proposed) { client.cancel(); return; }
            void client.preview({ action: 'set_activation', functionId, enabled });
        },
    };
    const apply = async () => {
        await client.apply();
        if (client.getSnapshot().saved) { rereadStatus(); notifyDbChange('settings'); }
    };

    return (
        <section className={lume.page} data-testid="settings-intelligence-section">
            <p className={styles.readLine} data-testid="intelligence-read-line">
                {!readings.loading ? <>Letto alle <time dateTime={new Date(readings.readAt).toISOString()}>{formatTime(readings.readAt)}</time>.</>
                    : <span role="status">Lettura della configurazione…</span>}{' '}
                <RereadButton onReread={reread} />
            </p>

            <div className={styles.answers}>
                <section className={`${lume.island} ${styles.answerCard}`} aria-labelledby="intelligence-egress-question" data-testid="intelligence-egress-answer">
                    <h2 id="intelligence-egress-question" className={lume.islandTitle}>Quando possono uscire dati dal Mac?</h2>
                    {!readings.loading ? <EgressAnswerView answer={overview.egress} now={now} onReread={rereadStatus} /> : <p role="status">Lettura…</p>}
                    <p className={styles.note}>Qui vedi i permessi attuali. La pagina non mostra la cronologia degli invii.</p>
                </section>
                <section className={`${lume.island} ${styles.answerCard}`} aria-labelledby="intelligence-who-question" data-testid="intelligence-who-answer">
                    <h2 id="intelligence-who-question" className={lume.islandTitle}>Funzioni e canali</h2>
                    {!readings.loading ? <CountsView counts={overview.counts} /> : <p role="status">Lettura…</p>}
                    {local?.state === 'offline' || local?.state === 'degraded' ? <p role="status">{venueReasonLabel(local.reason)} <SettingsSectionLink href="/settings/ai/modelli">{local.state === 'degraded' ? 'Configura i modelli locali' : 'Controlla il servizio locale'}</SettingsSectionLink></p> : null}
                    {local?.state === 'available' ? <p>Ollama risponde su questo Mac.</p> : null}
                </section>
                <nav className={`${lume.island} ${styles.shortcuts}`} aria-label="Configura i canali">
                    <a {...tooltipProps("Verifica la disponibilità della voce sul Mac")} href={`#${DICTATION_ANCHOR}`}>Registra o trascrivi una visita</a>
                    <SettingsSectionLink href="/settings/agenti#mandato-nuovo">Collega ChatGPT o Claude Desktop</SettingsSectionLink>
                    <SettingsSectionLink href="/settings/agenti#codex-ambulatorio">Configura l’agente per le visite</SettingsSectionLink>
                    <a {...tooltipProps("Confronta i canali disponibili")} href="#canali">Tutte le impostazioni dei modelli</a>
                </nav>
            </div>

            <section className={lume.island} aria-labelledby="intelligence-table-title" id="chi-fa-cosa">
                <h2 id="intelligence-table-title" className={lume.islandTitle}>Funzioni</h2>
                <p className={styles.note}>Quadro paziente, Sintesi dei documenti e Importazione assistita si usano nell’app per iPhone e iPad. Se spegni l’interruttore si fermano sia con il modello sul Mac sia con ChatGPT.</p>
                <WhoDoesWhatTable rows={overview.rows} control={control} />
                {view.error ? <p role="alert" className={styles.error}>{view.error}</p> : null}
                {view.saved ? <p role="status">Impostazioni salvate.</p> : null}
                <OpenAiPermission reading={readings.chatgpt} pending={readings.chatgptPending} onSettled={rereadStatus} />
                <details className={styles.disclosure} data-testid="intelligence-fixed-rules">
                    <summary>{overview.fixedRules ? `${overview.fixedRules.length} funzioni con regole fisse, sempre sul Mac` : 'Funzioni con regole fisse'}</summary>
                    {overview.fixedRules
                        ? <p>{overview.fixedRules.join(' · ')}. Queste funzioni non usano modelli e non inviano dati.</p>
                        : <p>Non letto. <RereadButton onReread={reread} /></p>}
                </details>
            </section>

            {view.proposed ? <div className={styles.confirmBar} role="region" aria-label="Modifiche da confermare" data-testid="intelligence-confirm-bar">
                <span>{changes === 1 ? '1 modifica da confermare' : `${changes} modifiche da confermare`}</span>
                <button {...tooltipProps("Abbandona la modifica proposta")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={client.cancel}>Annulla</button>
                <button {...tooltipProps("Salva la modifica mostrata")} type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void apply()}>{view.busy ? 'Salvataggio…' : 'Applica'}</button>
            </div> : null}

            {voiceModel.state ? <section id={DICTATION_ANCHOR} className={`${lume.island} ${styles.anchored}`}
                aria-labelledby="intelligence-dictation-title" data-settings-section="local-voice">
                <h2 id="intelligence-dictation-title" className={lume.islandTitle}>Dettatura</h2>
                {voiceModel.state.reason === 'launcher' ? <p>Per installare il modello, apri MediFlow sul Mac che ospita l’archivio.</p>
                    : <LocalVoiceModelInstallView {...voiceModel} />}
                <p>Per un paziente già in scheda scegli «Registra la visita». Se hai già l’audio, scegli «Trascrivi un file». MediFlow lo elabora sul Mac.</p>
                <div className={styles.voiceActions}>
                    <SettingsSectionLink className="mf-button-text" href="/patients/new#registrazione">Registra o trascrivi una prima visita</SettingsSectionLink>
                    <SettingsSectionLink className="mf-button-text" href="/?area=incarico#ricerca-pazienti">Cerca un paziente</SettingsSectionLink>
                </div>
            </section> : null}

            <section className={lume.island} id="canali" aria-labelledby="intelligence-places-title">
                <h2 id="intelligence-places-title" className={lume.islandTitle}>Dove lavorare</h2>
                <ul className={styles.places}>
                    {SETTING_PLACES.map(place => <li key={place.href}>
                        <SettingsSectionLink href={place.href} className={styles.placeLink}>
                            <span><strong>{place.title}</strong><small>{place.description}</small></span>
                            <span aria-hidden="true">→</span>
                        </SettingsSectionLink>
                    </li>)}
                </ul>
            </section>

            <section className={lume.island} data-testid="intelligence-technical-details" aria-label="Dettagli tecnici">
                {readings.fabricPending ? <FabricLoadingState /> : null}
                {!readings.fabricPending && readings.fabric.kind === 'unread' ? <FabricErrorState unauthorized={readings.fabric.unauthorized} onReread={rereadStatus} /> : null}
                <details id={TECHNICAL_DETAILS_ID} className={styles.disclosure} open={detailsTargeted || undefined} onToggle={event => setDetailsOpen(event.currentTarget.open)}>
                    <summary>Dettagli tecnici: fornitori, sedi di esecuzione, uscite e registro</summary>
                    <div className={styles.technicalBody}>
                        {detailsOpen ? <FunctionStatusPanel key={revision} /> : null}
                        {readings.fabric.kind === 'read' ? <>
                            <FabricProviderSection snapshot={readings.fabric.value.status} />
                            <FabricVenueSection snapshot={readings.fabric.value.observability} />
                            <FabricEgressSection snapshot={readings.fabric.value.status} />
                            <FabricCapabilityRegistry snapshot={readings.fabric.value.status} />
                        </> : null}
                    </div>
                </details>
            </section>
        </section>
    );
}
