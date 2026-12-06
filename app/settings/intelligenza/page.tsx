'use client';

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
import { notifyDbChange } from '@/lib/live-query';
import { useHashArrival } from '@/lib/hooks/effects/use-hash-arrival';
import { useHashTarget } from '@/lib/hooks/use-hash-target';
import { LocalVoiceModelInstallView } from '@/components/local-voice-model-install';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { localVoiceModelView } from '@/lib/local-voice/model-install-view';
import { DICTATION_ANCHOR } from '@/lib/settings-navigation';
import { formatMandateExpiry } from '@/lib/mandate-expiry';
import styles from './page.module.css';

const TECHNICAL_DETAILS_ID = 'dettagli-tecnici';

const SETTING_PLACES = [
    { href: '/settings/ai/modelli', title: 'Modelli sul Mac', description: 'Collegamento a Ollama e scelta dei modelli' },
    { href: '/settings/ai/chatgpt', title: 'ChatGPT (servizio esterno)', description: 'Collegamento dell’account e prova con dati dimostrativi' },
    { href: '/settings/ai/provider-esterni', title: 'OpenAI e Anthropic (servizi esterni)', description: 'Voci proposte dai documenti, con anteprima e conferma di ogni invio' },
    { href: '/settings/agenti', title: 'Assistenti collegati', description: 'Autorizzazioni a tempo per gli assistenti esterni' },
    { href: '/settings/ai/funzioni', title: 'Regolazioni delle funzioni', description: 'Modello per funzione, lettura degli allegati, lunghezza delle sintesi' },
] as const;

function formatTime(value: number): string {
    return new Date(value).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

function RereadButton({ onReread, label = 'Rileggi' }: { onReread: () => void; label?: string }) {
    return <button type="button" className="mf-button-text" onClick={onReread}>{label}</button>;
}

function EgressAnswerView({ answer, providerTrial, now, onReread }: { answer: EgressAnswer; providerTrial: boolean; now: number; onReread: () => void }) {
    const trial = providerTrial ? <p data-testid="provider-egress-trial">OpenAI o Anthropic sono accesi: oggi può uscire solo un documento di prova.</p> : null;
    const paths = answer.paths.length ? <ul>{answer.paths.map(path => <li key={path.id}>
        <strong>{path.label}</strong>: {path.when}{path.expiresAt !== null ? ` Attivo ${formatMandateExpiry(path.expiresAt, now)}.` : ''}{' '}
        {path.href.startsWith('#') ? <a href={path.href}>{path.action}</a> : <SettingsSectionLink href={path.href}>{path.action}</SettingsSectionLink>}
    </li>)}</ul> : null;
    if (answer.kind === 'unread') return <>
        <p className={styles.answer} data-answer="unread"><span className={styles.mark} aria-hidden="true">?</span> Non letto.</p>
        <p>Lettura non riuscita: {answer.unread.map(name => EGRESS_READING_LABELS[name]).join(', ')}. Senza questa lettura la pagina non può dire che nessun dato esce. <RereadButton onReread={onReread} /></p>
        {paths}
        {trial}
    </>;
    if (answer.kind === 'yes') return <>
        <p className={styles.answer} data-answer="yes"><span className={styles.mark} aria-hidden="true">▲</span> Sì, {answer.paths.length === 1 ? 'in un caso' : `in ${answer.paths.length} casi`} che hai autorizzato.</p>
        {paths}
        {trial}
    </>;
    return <>
        <p className={styles.answer} data-answer="no"><span className={styles.mark} aria-hidden="true">✓</span> No. Nessun dato dei pazienti esce da questo Mac.</p>
        <ul><li>Uscirebbe solo se attivi: ChatGPT con conferma del singolo invio · un assistente collegato con invio autorizzato · iPhone e iPad in rete locale.</li></ul>
        {trial}
    </>;
}

function CountsView({ counts }: { counts: IntelligenceCounts }) {
    const item = (count: number | null, text: string, unreadLabel: string) => count === null ? <>{unreadLabel}: <strong>non letto</strong></> : <><strong>{count}</strong> {text}</>;
    const summary = counts.external === null || counts.fixedRules === null ? 'Lettura incompleta.'
        : counts.external === 0 ? 'Tutto resta sul Mac.' : 'Quasi tutto resta sul Mac.';
    return <>
        <p className={styles.answer}>{summary}</p>
        <ul className={styles.counts}>
            <li><span className={styles.shape} data-shape="rules" aria-hidden="true" />{item(counts.fixedRules, 'regole fisse, danno sempre lo stesso risultato', 'Regole fisse')}</li>
            <li><span className={styles.shape} data-shape="mac" aria-hidden="true" /><strong>{counts.onMac}</strong> sul Mac, con il modello locale o la lettura dei documenti</li>
            <li><span className={styles.shape} data-shape="external" aria-hidden="true" />{item(counts.external, 'servizi esterni in uso, solo su tua richiesta', 'Servizi esterni in uso')}</li>
        </ul>
    </>;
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
        <button type="button" role="switch" aria-checked={shown} aria-label={row.title} className={styles.switch}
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
    const active = isAuthenticated && !isLocked && authRecoveryState === 'ready';
    const [client] = useState(() => createPreferencesClient());
    const view = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
    const [revision, setRevision] = useState(0);
    const readings = useIntelligenceReadings(active, revision);
    usePreferencesRead(client, active, revision);
    const detailsTargeted = useHashTarget(TECHNICAL_DETAILS_ID);
    const voiceModel = useLocalVoiceModelInstall();
    const dictationView = localVoiceModelView(voiceModel.state);
    useHashArrival(DICTATION_ANCHOR, { ready: dictationView !== null });
    const reread = () => setRevision(value => value + 1);

    const preferences: Reading<FunctionModelPreferences> = view.dto ? { kind: 'read', value: view.dto } : { kind: 'unread' };
    const ready = readings.kind === 'ready' ? readings : null;
    const now = ready?.readAt ?? 0;
    const overview = ready ? deriveIntelligenceOverview({
        fabric: ready.fabric.kind === 'read' ? { kind: 'read', value: ready.fabric.value.status } : { kind: 'unread' },
        mandates: ready.mandates, network: ready.network, chatgpt: ready.chatgpt, providers: ready.providers, preferences, now,
    }) : null;
    const pending = active ? pendingSwitches(view.dto, view.proposed) : new Map();
    const changes = pending.size;
    const activationSupported = view.dto?.schemaVersion === 'mediflow.function-preferences.v2';

    const control: SwitchControl = {
        pending, now,
        disabled: !active || view.busy || !activationSupported || !!view.proposed,
        applying: view.busy,
        preferencesLoading: active && view.busy && !view.dto,
        onReread: reread,
        onToggle: (functionId, enabled) => {
            if (view.proposed) { client.cancel(); return; }
            void client.preview({ action: 'set_activation', functionId, enabled });
        },
    };
    const apply = async () => {
        await client.apply();
        if (client.getSnapshot().saved) notifyDbChange('settings');
    };

    return (
        <section className={lume.page} data-testid="settings-intelligence-section">
            <p className={styles.readLine} data-testid="intelligence-read-line">
                {ready ? <>Letto dalla configurazione alle <time dateTime={new Date(ready.readAt).toISOString()}>{formatTime(ready.readAt)}</time>. Dice cosa è permesso; non prova che una funzione sia pronta.</>
                    : <span role="status">Lettura della configurazione…</span>}{' '}
                <RereadButton onReread={reread} />
            </p>

            <div className={styles.answers}>
                <section className={`${lume.island} ${styles.answerCard}`} aria-labelledby="intelligence-egress-question" data-testid="intelligence-egress-answer">
                    <h2 id="intelligence-egress-question" className={lume.islandTitle}>Esce qualche dato dal Mac?</h2>
                    {overview ? <EgressAnswerView answer={overview.egress} providerTrial={overview.providerTrial} now={now} onReread={reread} /> : <p role="status">Lettura…</p>}
                    <p className={styles.note}>Backup ed esportazioni restano gesti espliciti: vanno solo nella cartella che scegli tu.</p>
                </section>
                <section className={`${lume.island} ${styles.answerCard}`} aria-labelledby="intelligence-who-question" data-testid="intelligence-who-answer">
                    <h2 id="intelligence-who-question" className={lume.islandTitle}>Chi fa cosa?</h2>
                    {overview ? <CountsView counts={overview.counts} /> : <p role="status">Lettura…</p>}
                </section>
            </div>

            <section className={lume.island} aria-labelledby="intelligence-table-title" id="chi-fa-cosa">
                <h2 id="intelligence-table-title" className={lume.islandTitle}>Funzioni</h2>
                {overview ? <WhoDoesWhatTable rows={overview.rows} control={control} /> : null}
                {!active ? <p>Sblocca MediFlow per accendere o spegnere le funzioni.</p> : null}
                {view.error ? <p role="alert" className={styles.error}>{view.error}</p> : null}
                {active && view.saved ? <p role="status">Impostazioni salvate e rilette. Nessuna modifica clinica.</p> : null}
                <details className={styles.disclosure} data-testid="intelligence-fixed-rules">
                    <summary>{overview?.fixedRules ? `${overview.fixedRules.length} funzioni con regole fisse, sempre sul Mac` : 'Funzioni con regole fisse'}</summary>
                    {overview?.fixedRules
                        ? <p>{overview.fixedRules.join(' · ')}. Non hanno interruttore: non usano modelli e non inviano dati.</p>
                        : <p>Non letto. <RereadButton onReread={reread} /></p>}
                </details>
            </section>

            {active && view.proposed ? <div className={styles.confirmBar} role="region" aria-label="Modifiche da confermare" data-testid="intelligence-confirm-bar">
                <span>{changes === 1 ? '1 modifica da confermare' : `${changes} modifiche da confermare`}</span>
                <button type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={view.busy} onClick={client.cancel}>Annulla</button>
                <button type="button" className={SETTINGS_PRIMARY_BUTTON_CLASS} disabled={view.busy} onClick={() => void apply()}>Applica</button>
            </div> : null}

            {dictationView ? <section id={DICTATION_ANCHOR} className={`${lume.island} ${styles.anchored}`}
                aria-labelledby="intelligence-dictation-title" data-settings-section="local-voice">
                <h2 id="intelligence-dictation-title" className={lume.islandTitle}>Dettatura</h2>
                <LocalVoiceModelInstallView {...voiceModel} />
            </section> : null}

            <section className={lume.island} aria-labelledby="intelligence-places-title">
                <h2 id="intelligence-places-title" className={lume.islandTitle}>Dove si regola</h2>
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
                {readings.kind === 'loading' ? <FabricLoadingState /> : null}
                {ready?.fabric.kind === 'unread' ? <FabricErrorState unauthorized={ready.fabric.unauthorized} /> : null}
                <details id={TECHNICAL_DETAILS_ID} className={styles.disclosure} open={detailsTargeted || undefined}>
                    <summary>Dettagli tecnici: fornitori, sedi di esecuzione, uscite e registro</summary>
                    <div className={styles.technicalBody}>
                        <FunctionStatusPanel />
                        {ready?.fabric.kind === 'read' ? <>
                            <FabricProviderSection snapshot={ready.fabric.value.status} />
                            <FabricVenueSection snapshot={ready.fabric.value.observability} />
                            <FabricEgressSection snapshot={ready.fabric.value.status} />
                            <FabricCapabilityRegistry snapshot={ready.fabric.value.status} />
                        </> : null}
                    </div>
                </details>
            </section>
        </section>
    );
}
