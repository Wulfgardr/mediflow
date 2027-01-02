'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { ChatGptAccountPanel } from '@/components/settings/chatgpt-account-panel';

import Link from 'next/link';
import { LocalProviderOnboardingPanel } from '@/components/settings/local-provider-onboarding-panel';
import { Bot, Cpu, RefreshCw, Save } from 'lucide-react';
import { useAiSettingsController } from '@/lib/hooks/use-ai-settings-controller';
import { AiSettingsConflict } from '@/components/settings/ai-settings-conflict';
import AiRolloutGuardNotice from '@/components/settings/ai-rollout-guard-notice';
import { ModelSelector, useModelInventory } from '@/components/settings/ai-model-selector';
import styles from '@/components/settings/guided-local-models.module.css';
import composition from './models-composition.module.css';
import { Disclosure } from '@/components/disclosure';
import { ViewState } from '@/components/ui/view-state';
import {
    SETTINGS_INPUT_CLASS, SETTINGS_PRIMARY_BUTTON_CLASS,
    SETTINGS_SECONDARY_BUTTON_CLASS,
} from '@/components/settings/settings-ui';

const recommended = [
    { name: 'qwen3.5:35b-a3b', desc: 'Qwen 3.5 35B A3B · predefinito' },
    { name: 'qwen2.5:32b', desc: 'Qwen 2.5 32B · compatibilità precedente' },
    { name: 'qwen2.5:14b', desc: 'Qwen 2.5 14B · profilo bilanciato' },
    { name: 'qwen2.5:7b', desc: 'Qwen 2.5 7B · profilo leggero' },
];

export default function SettingsAiModelsPage() {
    const { hardwareProfile, aiConfig, setAiConfig, isSavingAi, aiSettingsLoadState, aiTestStatus, aiHealth,
        applyHardwareProfile, saveAiConfig, savedConfigurationRevision, hasUnsavedModelChanges, testAiConnection,
        aiSettingsConflict, aiSettingsReadback, rereadAiConfig } = useAiSettingsController();
    const inventory = useModelInventory(aiConfig.provider, aiSettingsLoadState === 'ready' ? aiConfig.url : '');

    return (
        <section className={`${styles.surface} ${composition.page}`} data-testid="settings-ai-models-section">
            <div className={composition.intro}>
                <h2 className={composition.title}>Modelli e hardware</h2>
                <p>Le funzioni cliniche richiedono un’abilitazione separata e la revisione delle proposte. <a {...tooltipProps("Apri l’installazione sul Mac")} className="underline" href="#local-provider-admission">Vai al caricamento del modello locale</a></p>
            </div>

            {aiSettingsLoadState !== 'ready' && <ViewState
                state={aiSettingsLoadState === 'loading' ? 'loading' : 'unavailable'}
                title={aiSettingsLoadState === 'loading' ? 'Caricamento delle impostazioni…' : 'Impossibile leggere le impostazioni.'}
                detail={aiSettingsLoadState === 'loading' ? undefined : 'Ricarica questa pagina prima di modificarle.'}
            />}
            <AiSettingsConflict conflict={aiSettingsConflict} readback={aiSettingsReadback} busy={isSavingAi} onReread={rereadAiConfig} />
            <fieldset disabled={aiSettingsLoadState !== 'ready'} aria-busy={aiSettingsLoadState === 'loading'}
                aria-label="Impostazioni dei modelli locali" data-testid="ai-settings-controls"
                className={`min-w-0 border-0 p-0 ${styles.surface}`}>

            <div className={`${composition.section} ${styles.stack}`}>
                <h3 className={composition.title}>1. Verifica la connessione</h3>
                <p>Collega i modelli che lavorano sul tuo computer.</p>
                <label htmlFor="ollama-url">Indirizzo di Ollama sul computer</label>
                <input id="ollama-url" type="text" value={aiConfig.url}
                    onChange={event => setAiConfig(previous => ({ ...previous, url: event.target.value }))}
                    placeholder="http://127.0.0.1:11434/v1" aria-label="URL provider Ollama"
                    aria-describedby="ollama-connection-help" className={SETTINGS_INPUT_CLASS} />
                <p id="ollama-connection-help" className={styles.hint}>Ollama deve essere già installato e avviato. Il test legge l’elenco dei modelli: non genera testo e non abilita funzioni.</p>
                <div className={styles.actions}>
                    <button {...tooltipProps("Prova la configurazione prima di salvarla")} type="button" onClick={testAiConnection} disabled={aiTestStatus === 'testing' || !aiConfig.url}
                        className={SETTINGS_SECONDARY_BUTTON_CLASS}>
                        <RefreshCw aria-hidden="true" className="h-4 w-4" />
                        {aiTestStatus === 'testing' ? 'Verifica in corso…' : 'Verifica connessione'}
                    </button>
                </div>
                <div role="status" className={styles.notice}>
                    {aiTestStatus === 'testing' ? 'Lettura dei modelli da Ollama…'
                        : aiHealth ? aiHealth.message : 'Connessione non ancora verificata per questa configurazione.'}
                </div>
            </div>

            <div className={`${composition.section} ${styles.stack}`}>
                <h3 className={composition.title}>2. Scegli i modelli</h3>
                <p className={styles.hint}>L’elenco viene letto da Ollama all’apertura e quando lo aggiorni. La scelta modifica la configurazione da salvare.</p>
                <ModelSelector selectorId="clinical" label="Sintesi e organizzazione"
                    description="Per sintesi, insight e organizzazione del testo dopo l’estrazione locale."
                    icon={<Bot aria-hidden="true" className="h-5 w-5" />} value={aiConfig.model_clinical}
                    onChange={value => setAiConfig(previous => ({ ...previous, model_clinical: value }))}
                    recommended={[...recommended, { name: 'hf.co/unsloth/medgemma-1.5-4b-it-GGUF', desc: 'MedGemma 4B · alternativa da valutare, non predefinita' }]}
                    inventory={inventory} />
                <ModelSelector selectorId="reasoning" label="Ragionamento testuale"
                    description="Per riassunti narrativi e supporto testuale generale."
                    icon={<Cpu aria-hidden="true" className="h-5 w-5" />} value={aiConfig.model_reasoning}
                    onChange={value => setAiConfig(previous => ({ ...previous, model_reasoning: value }))}
                    recommended={[...recommended, { name: 'deepseek-r1:14b', desc: 'DeepSeek R1 14B · ragionamento testuale' }]}
                    inventory={inventory} />
                <AiRolloutGuardNotice selections={[
                    { roleId: 'clinical', roleLabel: 'Sintesi e organizzazione', model: aiConfig.model_clinical },
                    { roleId: 'reasoning', roleLabel: 'Ragionamento testuale', model: aiConfig.model_reasoning },
                ]} />
            </div>

            <Disclosure title="Configurazioni consigliate" headingLevel={3} className={composition.details}>
                <p>Parti dalla memoria del computer, poi scegli i modelli per le tue attività.</p>
                <p className={styles.hint}>La configurazione consigliata aggiorna la bozza. Verifica i modelli installati e salva per applicarla.</p>
                <div className={styles.presets}>
                    {([
                        ['low', 'Leggero · meno di 16 GB', 'Qwen 2.5 7B'],
                        ['medium', 'Bilanciato · 16–32 GB', 'Qwen 2.5 14B'],
                        ['high', 'Avanzato · oltre 32 GB', 'Qwen 3.5 35B A3B'],
                    ] as const).map(([profile, label, model]) => (
                        <button key={profile} type="button" {...tooltipProps("Copia la scelta nella bozza senza salvarla")} className={styles.preset}
                            aria-pressed={hardwareProfile === profile} onClick={() => applyHardwareProfile(profile)}>
                            <span className="block font-semibold">{label}</span>
                            <span className={styles.hint}>{model}</span>
                            <span className={styles.presetAction}>Applica alla bozza</span>
                        </button>
                    ))}
                </div>
                <Disclosure title="Cosa cambia con una configurazione consigliata">
                <dl className={styles.roles}>
                    <div>
                        <dt className="font-semibold">Sintesi e organizzazione</dt>
                        <dd className={styles.hint}>Modello di testo generale per riassumere e organizzare le informazioni estratte dai documenti.</dd>
                    </div>
                    <div>
                        <dt className="font-semibold">Ragionamento testuale</dt>
                        <dd className={styles.hint}>Modello per elaborare e confrontare informazioni testuali. Puoi sceglierne uno diverso nel passo 2.</dd>
                    </div>
                </dl>
                <p className={styles.hint}>La configurazione consigliata sceglie lo stesso modello per i due ruoli, senza scaricarlo o salvarlo. La memoria è un’indicazione orientativa: compatibilità e qualità vanno verificate. OCR ha una configurazione separata. La revisione terapeutica non è disponibile in questa versione; la configurazione salvata non viene usata.</p>
                </Disclosure>
            </Disclosure>

            <div className={`${composition.section} ${styles.stack}`}>
                <h3 className={composition.title}>3. Salva e verifica le funzioni</h3>
                <div className={styles.actions}>
                    <button {...tooltipProps("Salva la configurazione del modello")} type="button" onClick={saveAiConfig} disabled={isSavingAi || aiSettingsConflict === 'conflict'} className={SETTINGS_PRIMARY_BUTTON_CLASS}>
                        <Save aria-hidden="true" className="h-4 w-4" />
                        {isSavingAi ? 'Salvataggio...' : 'Salva configurazione'}
                    </button>
                    <Link {...tooltipProps("Scegli le funzioni da attivare")} href="/settings/ai/funzioni">Abilita le funzioni cliniche</Link>
                </div>
                <p className={styles.hint}>I risultati restano proposte da rivedere prima dell’uso. Salvare il modello non equivale ad ammettere il provider o a verificare una funzione clinica.</p>
                <Disclosure title="Funzioni e verifiche">
                    <div className={styles.actions}>
                        <Link {...tooltipProps("Controlla quali funzioni sono disponibili")} href="/settings/intelligenza">Verifica lo stato delle funzioni</Link>
                        <Link {...tooltipProps("Apri i risultati delle verifiche")} href="/settings/ai/governance">Consulta le verifiche dei modelli</Link>
                    </div>
                </Disclosure>
            </div>

            </fieldset>
            <div data-models-auxiliary="local">
                <LocalProviderOnboardingPanel configurationRevision={savedConfigurationRevision} hasUnsavedChanges={hasUnsavedModelChanges} />
            </div>
            <Disclosure title="Account OpenAI · ChatGPT" headingLevel={3} className={composition.details}>
                <div data-models-auxiliary="account"><ChatGptAccountPanel /></div>
            </Disclosure>
        </section>
    );
}
