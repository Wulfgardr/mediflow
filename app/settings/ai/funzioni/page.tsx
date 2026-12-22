'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { INSIGHT_LIMITS } from '@/lib/insight-parameters-contract';

import { FunctionPreferencesPanel } from '@/components/function-models/function-preferences-panel';
import { useState } from 'react';
import Link from 'next/link';
import { SettingsSectionLink } from '@/components/settings/settings-section-link';

import { Save } from 'lucide-react';
import { Disclosure } from '@/components/disclosure';
import { ChoiceField } from '@/components/choice-field';
import styles from './functions-composition.module.css';
import {
    AI_INSIGHT_MODE_OPTIONS,
} from '@/lib/ai-insight-settings';
import { useAiSettingsController } from '@/lib/hooks/use-ai-settings-controller';
import { AiSettingsConflict } from '@/components/settings/ai-settings-conflict';
import {
    SETTINGS_INPUT_CLASS,
    SETTINGS_PRIMARY_BUTTON_CLASS,
    SETTINGS_SECONDARY_BUTTON_CLASS,
    SettingsSectionIntro,
} from '@/components/settings/settings-ui';

const MANUAL_INSIGHT_FIELDS = [
    ['maxDocuments', 'Documenti da leggere al massimo'],
    ['maxDocumentSummaryChars', 'Caratteri letti per documento'],
    ['maxDocumentContextChars', 'Caratteri letti in tutto'],
    ['outputMaxTokens', 'Lunghezza massima della sintesi (token)'],
] as const;

export default function SettingsAiFunctionsPage() {
    const [hasPreferencesPreview, setHasPreferencesPreview] = useState(false);
    const {
        hardwareProfile,
        aiInsightSettings,
        setAiInsightSettings,
        isSavingAi,
        aiSettingsLoadState,
        aiSettingsConflict, aiSettingsReadback, rereadAiConfig,
        syncFunctionPreferences,
        documentRouterControlFlowMode,
        setDocumentRouterControlFlowMode,
        insightRuntimePreview,
        updateManualInsightConfig,
        saveAiConfig,
    } = useAiSettingsController();

    return (
        <section className={styles.page} data-testid="settings-ai-functions-section">
            <SettingsSectionIntro
                title="Funzioni cliniche"
                description="Preferenze dei modelli per ChatGPT e verifiche locali."
            />
            <aside className={styles.notice} aria-label="Intelligenza e riservatezza" data-testid="functions-overview-link">
                <p>Per accendere o spegnere le funzioni e sapere se qualche dato esce dal Mac, usa Intelligenza e riservatezza.</p>
                <SettingsSectionLink href="/settings/intelligenza" className="underline">Apri Intelligenza e riservatezza</SettingsSectionLink>
            </aside>
            <p className={styles.distinction}>Le preferenze richiedono anteprima e conferma; i parametri avanzati si salvano separatamente.</p>

            {/* per-proposal access stays separate from local model preferences. */}
            <aside className={styles.notice} aria-label="ChatGPT e modelli delle funzioni">
                <p>Le preferenze locali restano sul computer. Per usare OpenAI, scegli il canale nella funzione e prepara una proposta: servono consenso sul contesto redatto, accesso dedicato e verifica dei modelli disponibili per quel tentativo.</p>
                <Link {...tooltipProps("Verifica il collegamento dell’account OpenAI")} href="/settings/ai/chatgpt" className="underline">Gestisci OpenAI · ChatGPT</Link>
            </aside>
            {aiSettingsLoadState !== 'ready' && <p role="status">
                {aiSettingsLoadState === 'loading' ? 'Caricamento delle impostazioni…'
                    : 'Impossibile leggere le impostazioni. Ricarica questa pagina prima di modificarle.'}
            </p>}
            <AiSettingsConflict conflict={aiSettingsConflict} readback={aiSettingsReadback} busy={isSavingAi} onReread={rereadAiConfig} />
            <fieldset disabled={aiSettingsLoadState !== 'ready'} aria-busy={aiSettingsLoadState === 'loading'}
                aria-label="Impostazioni delle funzioni locali" data-testid="ai-settings-controls"
                className={styles.controls}>
            <div className={styles.preferences}>
                <FunctionPreferencesPanel onRead={syncFunctionPreferences} onProposalChange={setHasPreferencesPreview} />
            </div>

            <section className={styles.advanced} aria-labelledby="functions-advanced-title">
                <h3 id="functions-advanced-title">Parametri avanzati</h3>
                <Disclosure title="Lettura e instradamento dei documenti" headingLevel={4}>
                    <div className={styles.advancedBody}>
                        <div
                            className={styles.advancedRow}
                            data-testid="ocr-unavailable-card"
                        >
                            <div className="flex items-start justify-between gap-3">
                                <div>
                                    <p className="text-sm font-semibold" style={{ color: 'var(--lume-ink)' }}>Lettura locale degli allegati</p>
                                    <p className="mt-1 text-xs leading-5" style={{ color: 'var(--lume-ink-muted)' }}>
                                        AnyDoc estrae il testo; sui PDF supportati il percorso locale puo usare Apple Vision per le pagine scansionate. Le immagini singole restano da rivedere manualmente. Questo percorso e separato dal registro OCR di Fabric.
                                    </p>
                                </div>
                                <span className={styles.reviewState}>
                                    Revisione richiesta
                                </span>
                            </div>
                        </div>

                        <div
                            className={styles.advancedRow}
                            data-testid="document-router-control-flow-card"
                        >
                            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                                <div className="min-w-0">
                                    <p className="text-sm font-semibold" style={{ color: 'var(--lume-ink)' }}>Instradamento documentale deterministico</p>
                                    <p className="mt-1 text-xs leading-5" style={{ color: 'var(--lume-ink-muted)' }}>
                                        Decide quando le classi a estrazione certa possono usare la sintesi deterministica invece del modello.
                                    </p>
                                </div>
                                    <ChoiceField {...tooltipProps("Scegli come leggere i documenti")} label="Modalita"
                                        aria-label="Modalita instradamento documentale deterministico"
                                        value={documentRouterControlFlowMode}
                                        onChange={(event) => setDocumentRouterControlFlowMode(event.target.value as typeof documentRouterControlFlowMode)}
                                    >
                                        <option value="off">Spento</option>
                                        <option value="shadow">Osservazione</option>
                                        <option value="active">Attivo</option>
                                    </ChoiceField>
                            </div>
                            <p className={styles.hint}>
                                {documentRouterControlFlowMode === 'off'
                                    ? 'Spento: il modello analizza tutti i documenti.'
                                    : documentRouterControlFlowMode === 'shadow'
                                        ? 'Osservazione: il router registra cosa salterebbe senza cambiare la sintesi.'
                                        : 'Attivo: le classi a estrazione certa saltano il modello e usano la sintesi deterministica.'}
                            </p>
                        </div>

                    </div>
                </Disclosure>

                <Disclosure title="Regola contesto e lunghezza delle sintesi" headingLevel={4}>
                    <div className={styles.advancedBody}>
                    <fieldset className={styles.modes}>
                        <legend className="type-strong">Quanto leggere per ogni sintesi</legend>
                        {AI_INSIGHT_MODE_OPTIONS.map((option) => <label key={option.value} className={styles.mode}>
                            <input {...tooltipProps("Scegli la modalità di sintesi")} type="radio" name="ai-insight-mode" value={option.value}
                                checked={aiInsightSettings.mode === option.value}
                                onChange={() => setAiInsightSettings((prev) => ({ ...prev, mode: option.value }))} />
                            <span><span className="type-strong">{option.title}</span><span className="type-meta">{option.description}</span></span>
                        </label>)}
                    </fieldset>

                    <dl className={styles.facts}>
                        <div><dt>Profilo hardware</dt><dd>{hardwareProfile === 'low' ? 'Leggero' : hardwareProfile === 'medium' ? 'Bilanciato' : 'Avanzato'}</dd></div>
                        <div><dt>Budget IA</dt><dd>{insightRuntimePreview}</dd></div>
                    </dl>

                    {aiInsightSettings.mode === 'manual' && (
                        <Disclosure title="Parametri avanzati">
                            <div className={styles.fields}>
                                {MANUAL_INSIGHT_FIELDS.map(([key, label]) => <label key={key} className={styles.field}>
                                    <span className="mf-field-label">{label}</span>
                                    <input type="number" min={INSIGHT_LIMITS[key][0]} max={INSIGHT_LIMITS[key][1]}
                                        value={aiInsightSettings.manualConfig[key]}
                                        onChange={(e) => updateManualInsightConfig(key, Number.parseInt(e.target.value, 10))}
                                        className={SETTINGS_INPUT_CLASS} />
                                </label>)}
                            </div>
                        </Disclosure>
                    )}
                    </div>
                </Disclosure>

                {/* Save (shared with Modelli e Hardware: persists the whole AI configuration) */}
                <div className={styles.save}>
                    <div className="flex flex-wrap items-center gap-3">
                        <button {...tooltipProps("Salva i parametri delle sintesi")}
                onClick={saveAiConfig}
                disabled={isSavingAi || aiSettingsConflict === 'conflict'}
                className={hasPreferencesPreview ? SETTINGS_SECONDARY_BUTTON_CLASS : SETTINGS_PRIMARY_BUTTON_CLASS}
                        >
                <Save className="w-4 h-4" />
                {isSavingAi ? 'Salvataggio…' : 'Salva parametri avanzati'}
                        </button>
                        <p className="text-xs" style={{ color: 'var(--lume-ink-muted)' }}>
                Salva i parametri avanzati. Le preferenze per esperienza si applicano dal pannello in alto.
                        </p>
                    </div>
                </div>

            </section>
            </fieldset>
        </section>
    );
}
