/* WUL-674: configuration facts are not execution receipts. */
import { z } from 'zod';
import { canonicalInstalledModel } from './installed-ollama-models';
import { collectAiRolloutModelGuards, type AiRolloutGuardLane } from './ai-rollout-model-guard';
import { OLLAMA_LOCAL_MODEL_REFERENCE_MAX_UTF8_BYTES } from './ai-providers/ollama-locality';

export const FUNCTION_STATUS_SCHEMA = 'mediflow.function-status.v1' as const;
export const FUNCTION_IDS = ['document_text', 'document_ocr', 'patient_insight', 'smart_import', 'document_synthesis', 'icd11'] as const;
export type FunctionId = typeof FUNCTION_IDS[number];
export const FUNCTION_STATE_LABELS = Object.freeze({
    off: 'Spenta', needs_setup: 'Da configurare', blocked: 'Bloccata', unverified: 'Da provare', manual: 'Revisione manuale', observed: 'Risposta osservata', unavailable: 'Stato non disponibile',
});
const rowSchema = z.strictObject({
    id: z.enum(FUNCTION_IDS), state: z.enum(Object.keys(FUNCTION_STATE_LABELS) as (keyof typeof FUNCTION_STATE_LABELS)[]),
    reason: z.string().max(600), provider: z.string().max(80), lastExecutionAt: z.null(),
    model: z.string().refine(value => new TextEncoder().encode(value).byteLength <= OLLAMA_LOCAL_MODEL_REFERENCE_MAX_UTF8_BYTES).nullable(),
}).readonly();
const configuration = z.strictObject({
    schemaVersion: z.literal(FUNCTION_STATUS_SCHEMA), check: z.literal('configuration_only'),
    checkedAt: z.iso.datetime({ precision: 3 }).refine(value => new Date(value).toISOString() === value),
    functions: z.array(rowSchema).length(FUNCTION_IDS.length).refine(rows => new Set(rows.map(row => row.id)).size === FUNCTION_IDS.length).readonly(),
}).readonly();
export type FunctionStatusRow = z.output<typeof rowSchema>;
export type FunctionState = FunctionStatusRow['state'];
export type FunctionStatusSnapshot = z.output<typeof configuration>;
const GENERATIVE_IDS = ['patient_insight', 'smart_import', 'document_synthesis'] as const;
type RolloutBlocks = Readonly<Partial<Record<typeof GENERATIVE_IDS[number], 'hold' | 'rollback-required'>>>;
export type FunctionStatusSources = Readonly<{
    platform: string;
    enabled: Readonly<Record<'patient_insight' | 'smart_import' | 'document_synthesis', boolean>>;
    ollamaLifecycle: string;
    clinicalBinding: Readonly<{ state: 'configured' | 'invalid' | 'unavailable'; model: string | null }>;
    /* per-experience preferences override the historical shared role projection. */
    functionBindings?: Readonly<Partial<Record<'patient_insight' | 'smart_import' | 'document_synthesis',
        Readonly<{ state: 'configured' | 'invalid' | 'unavailable'; model: string | null }>>>>;
    rolloutBlocked?: RolloutBlocks;
    who: 'disabled' | 'credentials_absent' | 'configuration_required' | 'offline' | 'configured' | 'available' | 'unavailable';
}>;

export const FUNCTION_META: Readonly<Record<FunctionId, Readonly<{ title: string; purpose: string; href: string; action: string }>>> = {
    document_text: { title: 'Lettura dei documenti', purpose: 'Estrae il testo dagli allegati supportati.', href: '/?area=incarico', action: 'Apri una cartella' },
    document_ocr: { title: 'Lettura delle scansioni PDF', purpose: 'Riconosce le pagine senza testo con Apple Vision sul Mac supportato.', href: '/?area=incarico', action: 'Apri una cartella' },
    patient_insight: { title: 'Quadro paziente', purpose: 'Prepara una sintesi da rivedere.', href: '/settings/ai/modelli', action: 'Configura il modello' },
    smart_import: { title: 'Importazione assistita', purpose: 'Propone dati dai documenti prima della conferma.', href: '/settings/ai/modelli', action: 'Configura il modello' },
    document_synthesis: { title: 'Sintesi dei documenti', purpose: 'Prepara una sintesi delle fonti selezionate.', href: '/settings/ai/modelli', action: 'Configura il modello' },
    icd11: { title: 'Terminologia WHO', purpose: 'Consulta ICD-11, release 2026-01 MMS in inglese.', href: '/settings/repertori#who-setup', action: 'Apri configurazione WHO' },
};
const modelReference = z.string().transform(name => canonicalInstalledModel(name.trim()));
const blockingReport = z.object({ status: z.enum(['hold', 'rollback-required']), selectedModel: modelReference });

export function rolloutBlocksFor(
    artifacts: readonly Readonly<{ lane: AiRolloutGuardLane; report: unknown }>[],
    bindings: FunctionStatusSources['functionBindings'],
): RolloutBlocks {
    const lanes = artifacts.flatMap(({ lane, report }) => {
        const blocking = blockingReport.safeParse(report);
        return blocking.success ? [{ lane, available: true, report: blocking.data }] : [];
    });
    return Object.fromEntries(GENERATIVE_IDS.flatMap(id => collectAiRolloutModelGuards({ lanes }, [
        { roleId: 'clinical', roleLabel: id, model: modelReference.parse(bindings?.[id]?.model ?? '') },
    ]).map(guard => [id, guard.status] as const)));
}

function generativeState(enabled: boolean, lifecycle: string, binding: 'configured' | 'invalid' | 'unavailable', rolloutBlock: RolloutBlocks[keyof RolloutBlocks]): Pick<FunctionStatusRow, 'state' | 'reason'> {
    if (!enabled) return { state: 'off', reason: 'Puoi attivarla in Impostazioni.' };
    if (lifecycle === 'unavailable' || binding === 'unavailable') return { state: 'unavailable', reason: 'Verifica interrotta. Rileggi lo stato prima di cambiare la configurazione.' };
    if (lifecycle === 'missing') return { state: 'needs_setup', reason: 'Configura Ollama su questo Mac.' };
    if (lifecycle !== 'available_unqualified') return { state: 'blocked', reason: 'MediFlow ha bloccato il servizio locale. Controlla i dettagli di Ollama.' };
    if (binding !== 'configured') return { state: 'needs_setup', reason: 'Verifica il collegamento a Ollama e scegli un modello installato.' };
    if (rolloutBlock) return { state: 'blocked', reason: 'Il modello configurato è fermo alle verifiche di qualità. Scegli un altro modello o controlla le verifiche.' };
    return { state: 'unverified', reason: 'Prova il modello sul Mac e confronta il risultato con la fonte.' };
}

export function buildFunctionStatus(sources: FunctionStatusSources, checkedAt: string): FunctionStatusSnapshot {
    if (new Date(checkedAt).toISOString() !== checkedAt) throw new Error('Invalid status timestamp');
    const row = (id: FunctionId, state: FunctionState, reason: string, provider: string, model: string | null = null): FunctionStatusRow =>
        Object.freeze({ id, state, reason, provider, model, lastExecutionAt: null });
    const functions: FunctionStatusRow[] = [
        row('document_text', 'unverified', 'Apri un allegato e scegli «Estrai testo».', 'AnyDoc'),
        row('document_ocr', sources.platform === 'darwin' ? 'unverified' : 'manual', sources.platform === 'darwin'
            ? 'Per i PDF scansionati MediFlow verifica Apple Vision durante la lettura. Controlla a mano le immagini singole.'
            : 'Su questo dispositivo devi leggere le scansioni a mano.', 'Apple Vision'),
    ];
    for (const id of GENERATIVE_IDS) {
        const binding = sources.functionBindings?.[id] ?? sources.clinicalBinding;
        const result = generativeState(sources.enabled[id], sources.ollamaLifecycle, binding.state, sources.rolloutBlocked?.[id]);
        functions.push(row(id, result.state, result.reason, 'Ollama', binding.model));
    }
    const who: Record<FunctionStatusSources['who'], [FunctionState, string]> = {
        disabled: ['off', 'Il servizio WHO è disattivato sul server.'],
        credentials_absent: ['needs_setup', 'Mancano le credenziali WHO sul server.'],
        configuration_required: ['needs_setup', 'Completa il provisioning WHO locale e i riferimenti agli artifact.'],
        offline: ['blocked', 'Il collegamento di rete WHO non è abilitato.'],
        configured: ['unverified', 'Configurazione presente, ma nessuna ricerca riuscita osservata dal servizio.'],
        available: ['observed', 'Il servizio ha osservato una ricerca riuscita in questo processo. Verifica fonte e data sulla singola ricerca.'],
        unavailable: ['blocked', 'L’ultimo tentativo del servizio non è riuscito. Controlla la connessione e riprova.'],
    };
    functions.push(row('icd11', ...who[sources.who], 'WHO ICD API'));
    return Object.freeze({ schemaVersion: FUNCTION_STATUS_SCHEMA, checkedAt, check: 'configuration_only', functions: Object.freeze(functions) });
}

export function parseFunctionStatus(value: unknown): FunctionStatusSnapshot {
    return configuration.parse(value);
}
