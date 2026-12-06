import type { DeterministicCapabilityId } from './ai-providers/fabric/contract';
import type { FunctionModelId, FunctionModelPreferences } from './ai-providers/fabric/function-model-preferences';
import type { FabricStatusSnapshot } from './ai-providers/fabric/status';
import type { AgentMandate } from './agent-mandate-contract';
import type { NetworkOperatingMode } from './api/v1/types';
import type { AccountState } from './chatgpt-account/account-contract';

export type Reading<T> = Readonly<{ kind: 'read'; value: T }> | Readonly<{ kind: 'unread' }>;

export type MandateSummary = Readonly<Pick<AgentMandate, 'provider' | 'allowsClinicalEgress' | 'expiresAt' | 'revokedAt'>>;

export type ProviderEgressSummary = Readonly<{ enabledProviders: number; patientEgressEnabled: boolean }>;

export function parseProviderEgressSummary(value: unknown): ProviderEgressSummary {
    const status = value as { controllerDeclaration?: unknown; functions?: { documents?: unknown; providers?: { enabled?: unknown; patientDocuments?: unknown }[] }[] } | null;
    if (!status || typeof status !== 'object' || !Array.isArray(status.functions)
        || status.functions.some((entry) => !entry || !Array.isArray(entry.providers))) throw new Error('provider_egress_unread');
    const enabled = status.functions.flatMap((entry) => (entry.providers ?? []).filter((item) => item.enabled === true)
        .map((item) => ({ ...item, patientDocuments: entry.documents !== 'synthetic_only' && item.patientDocuments === true })));
    const declared = status.controllerDeclaration !== null && status.controllerDeclaration !== undefined;
    return { enabledProviders: enabled.length, patientEgressEnabled: declared && enabled.some((item) => item.patientDocuments) };
}

export type IntelligenceReadings = Readonly<{
    fabric: Reading<FabricStatusSnapshot>;
    mandates: Reading<readonly MandateSummary[]>;
    network: Reading<NetworkOperatingMode>;
    chatgpt: Reading<AccountState>;
    providers: Reading<ProviderEgressSummary>;
    preferences: Reading<FunctionModelPreferences>;
    now: number;
}>;

export const EGRESS_READINGS = ['fabric', 'mandates', 'network', 'chatgpt', 'providers'] as const;
export type EgressReading = typeof EGRESS_READINGS[number];

export const EGRESS_READING_LABELS: Readonly<Record<EgressReading, string>> = {
    fabric: 'registro delle funzioni',
    mandates: 'assistenti collegati',
    network: 'iPhone e iPad in rete locale',
    chatgpt: 'ChatGPT',
    providers: 'OpenAI e Anthropic',
};

export type EgressPathId = 'fabric' | 'chatgpt' | 'providers' | 'agents' | 'home_base';

export type EgressPath = Readonly<{
    id: EgressPathId;
    label: string;
    when: string;
    href: string;
    action: string;
    expiresAt: number | null;
}>;

export type EgressAnswer =
    | Readonly<{ kind: 'no'; paths: readonly [] }>
    | Readonly<{ kind: 'yes'; paths: readonly EgressPath[] }>
    | Readonly<{ kind: 'unread'; unread: readonly EgressReading[]; paths: readonly EgressPath[] }>;

export type Executor = 'fixed_rules' | 'on_mac' | 'external' | 'unavailable';

export type LeavesMac = Readonly<{ kind: 'no' | 'conditional' | 'unread' | 'not_applicable'; label: string }>;

export type RowStatus =
    | Readonly<{ kind: 'switch'; functionId: Exclude<FunctionModelId, 'treatment_reasoning'>; enabled: boolean }>
    | Readonly<{ kind: 'unread' }>
    | Readonly<{ kind: 'unavailable' }>
    | Readonly<{ kind: 'reading' }>
    | Readonly<{ kind: 'mandates'; active: number; latestExpiry: number | null }>;

export type OverviewRowId = 'patient_insight' | 'document_synthesis' | 'smart_import' | 'treatment_reasoning' | 'document_reading' | 'agents';

export type OverviewRow = Readonly<{
    id: OverviewRowId;
    title: string;
    executor: Executor;
    who: string;
    whoDetail: string | null;
    leaves: LeavesMac;
    status: RowStatus;
}>;

export type IntelligenceCounts = Readonly<{
    fixedRules: number | null;
    onMac: number;
    external: number | null;
}>;

export type IntelligenceOverview = Readonly<{
    egress: EgressAnswer;
    providerTrial: boolean;
    counts: IntelligenceCounts;
    rows: readonly OverviewRow[];
    fixedRules: readonly string[] | null;
}>;

export const FIXED_RULE_LABELS: Readonly<Record<DeterministicCapabilityId, string>> = {
    icd_lookup: 'Ricerca diagnosi ICD-11',
    aifa_drug_search: 'Ricerca farmaci AIFA',
    service_prescription_matching: 'Abbinamento delle prestazioni',
    evidence_absorption: 'Organizzazione delle evidenze',
    patient_open_loops: 'Attività cliniche in sospeso',
    fhir_export: 'Esportazione FHIR',
    document_classification: 'Classificazione dei documenti',
    document_identity_resolution: 'Riconoscimento dell’identità nel documento',
    pii_redaction_layer1: 'Riduzione dei dati identificativi',
    fse_document_validation: 'Controllo dei documenti FSE',
    observation_range_classification: 'Classificazione dei valori osservati',
};

const SWITCH_TITLES: Readonly<Record<Exclude<FunctionModelId, 'treatment_reasoning'>, string>> = {
    patient_insight: 'Quadro paziente',
    document_synthesis: 'Sintesi dei documenti',
    smart_import: 'Importazione assistita',
};

const UNREAD: LeavesMac = { kind: 'unread', label: 'Non letto' };
const NO: LeavesMac = { kind: 'no', label: 'No' };

function read<T>(reading: Reading<T>): T | null {
    return reading.kind === 'read' ? reading.value : null;
}

export function activeMandates(mandates: readonly MandateSummary[], now: number): readonly MandateSummary[] {
    return mandates.filter(mandate => mandate.revokedAt === null && mandate.expiresAt > now);
}

function latestExpiry(mandates: readonly MandateSummary[]): number | null {
    return mandates.length ? Math.max(...mandates.map(mandate => mandate.expiresAt)) : null;
}

function fabricDeclaresEgress(fabric: FabricStatusSnapshot): boolean {
    return fabric.egressGateOpen || fabric.capabilities.some(capability => capability.egressProfile.egress !== 'none');
}

function capabilityLeavesMac(fabric: FabricStatusSnapshot | null, id: FunctionModelId): LeavesMac {
    if (!fabric) return UNREAD;
    const capability = fabric.capabilities.find(entry => entry.id === id);
    if (!capability) return UNREAD;
    return capability.egressProfile.egress === 'none' ? NO : { kind: 'conditional', label: 'Solo con il tuo consenso' };
}

function egressPaths(readings: IntelligenceReadings): EgressPath[] {
    const paths: EgressPath[] = [];
    const fabric = read(readings.fabric);
    if (fabric && fabricDeclaresEgress(fabric)) paths.push({
        id: 'fabric', label: 'Registro delle funzioni', when: 'Una funzione dichiara un’uscita verso un servizio esterno.',
        href: '#dettagli-tecnici', action: 'Vedi i dettagli', expiresAt: null,
    });
    if (read(readings.chatgpt) === 'connected') paths.push({
        id: 'chatgpt', label: 'Sintesi dei documenti con ChatGPT', when: 'Solo dopo che confermi il singolo invio.',
        href: '/settings/ai/chatgpt', action: 'Gestisci', expiresAt: null,
    });
    if (read(readings.providers)?.patientEgressEnabled) paths.push({
        id: 'providers', label: 'Voci proposte dai documenti con OpenAI o Anthropic', when: 'Solo dopo che vedi il testo in uscita e confermi il singolo invio.',
        href: '/settings/ai/provider-esterni', action: 'Gestisci', expiresAt: null,
    });
    const mandates = read(readings.mandates);
    if (mandates) {
        const sending = activeMandates(mandates, readings.now).filter(mandate => mandate.allowsClinicalEgress);
        if (sending.length) paths.push({
            id: 'agents', label: sending.length === 1 ? 'Un assistente collegato' : `${sending.length} assistenti collegati`,
            when: 'L’autorizzazione attiva consente l’invio di documenti e trascrizioni.',
            href: '/settings/agenti', action: 'Revoca', expiresAt: latestExpiry(sending),
        });
    }
    if (read(readings.network) === 'network-home-base') paths.push({
        id: 'home_base', label: 'iPhone e iPad in rete locale', when: 'I dispositivi collegati leggono l’archivio di questo Mac.',
        href: '/settings', action: 'Gestisci', expiresAt: null,
    });
    return paths;
}

export function deriveEgressAnswer(readings: IntelligenceReadings): EgressAnswer {
    const paths = egressPaths(readings);
    const unread = EGRESS_READINGS.filter(name => readings[name].kind !== 'read');
    if (unread.length) return { kind: 'unread', unread, paths };
    if (paths.length) return { kind: 'yes', paths };
    return { kind: 'no', paths: [] };
}

function switchStatus(preferences: FunctionModelPreferences | null, id: Exclude<FunctionModelId, 'treatment_reasoning'>): RowStatus {
    const row = preferences?.functions.find(entry => entry.id === id);
    return row ? { kind: 'switch', functionId: id, enabled: row.enabled } : { kind: 'unread' };
}

function localModelLabel(preferences: FunctionModelPreferences | null, id: FunctionModelId): string | null {
    const row = preferences?.functions.find(entry => entry.id === id);
    if (!row) return null;
    return row.options.find(option => option.modelOptionId === row.defaultModelOptionId)?.label ?? null;
}

function synthesisLeavesMac(fabric: FabricStatusSnapshot | null, chatgpt: Reading<AccountState>): LeavesMac {
    const local = capabilityLeavesMac(fabric, 'document_synthesis');
    if (local.kind !== 'no') return local;
    if (chatgpt.kind !== 'read') return UNREAD;
    return chatgpt.value === 'connected' ? { kind: 'conditional', label: 'Solo se confermi l’invio' } : NO;
}

function agentsRow(readings: IntelligenceReadings): OverviewRow {
    const base = { id: 'agents', title: 'Assistenti collegati', executor: 'external', who: 'Servizio esterno', whoDetail: 'con autorizzazione a tempo' } as const;
    const mandates = read(readings.mandates);
    if (!mandates) return { ...base, leaves: UNREAD, status: { kind: 'unread' } };
    const active = activeMandates(mandates, readings.now);
    const status: RowStatus = { kind: 'mandates', active: active.length, latestExpiry: latestExpiry(active) };
    if (!active.length) return { ...base, leaves: { kind: 'no', label: 'No, nessuna autorizzazione attiva' }, status };
    if (active.some(mandate => mandate.allowsClinicalEgress)) return { ...base, leaves: { kind: 'conditional', label: 'Sì, l’autorizzazione lo consente' }, status };
    return { ...base, leaves: { kind: 'no', label: 'No, l’autorizzazione non consente invii' }, status };
}

export function deriveIntelligenceOverview(readings: IntelligenceReadings): IntelligenceOverview {
    const fabric = read(readings.fabric);
    const preferences = read(readings.preferences);
    const chatgpt = read(readings.chatgpt);
    const generative = (id: Exclude<FunctionModelId, 'treatment_reasoning'>, leaves: LeavesMac, whoDetail: string | null): OverviewRow => ({
        id, title: SWITCH_TITLES[id], executor: 'on_mac', who: 'Modello sul Mac', whoDetail, leaves, status: switchStatus(preferences, id),
    });
    const synthesisDetail = chatgpt === 'connected' ? 'oppure ChatGPT, se lo scegli' : localModelLabel(preferences, 'document_synthesis');
    const rows: OverviewRow[] = [
        generative('patient_insight', capabilityLeavesMac(fabric, 'patient_insight'), localModelLabel(preferences, 'patient_insight')),
        generative('document_synthesis', synthesisLeavesMac(fabric, readings.chatgpt), synthesisDetail),
        generative('smart_import', capabilityLeavesMac(fabric, 'smart_import'), localModelLabel(preferences, 'smart_import')),
        {
            id: 'treatment_reasoning', title: 'Ragionamento terapeutico', executor: 'unavailable', who: 'Non disponibile in questa versione',
            whoDetail: null, leaves: { kind: 'not_applicable', label: '' }, status: { kind: 'unavailable' },
        },
        {
            id: 'document_reading', title: 'Lettura degli allegati', executor: 'on_mac', who: 'Lettura sul Mac',
            whoDetail: 'testo e scansioni', leaves: NO, status: { kind: 'reading' },
        },
        agentsRow(readings),
    ];
    const deterministic = fabric?.capabilities.filter(capability => capability.class === 'deterministic') ?? null;
    const mandates = read(readings.mandates);
    const providers = read(readings.providers);
    const external = chatgpt === null || mandates === null || providers === null ? null
        : (chatgpt === 'connected' ? 1 : 0) + (activeMandates(mandates, readings.now).some(mandate => mandate.provider !== 'local') ? 1 : 0)
            + providers.enabledProviders;
    return {
        egress: deriveEgressAnswer(readings),
        providerTrial: providers !== null && providers.enabledProviders > 0 && !providers.patientEgressEnabled,
        counts: {
            fixedRules: deterministic?.length ?? null,
            onMac: rows.filter(row => row.executor === 'on_mac').length,
            external,
        },
        rows,
        fixedRules: deterministic?.map(capability => FIXED_RULE_LABELS[capability.id as DeterministicCapabilityId] ?? capability.id) ?? null,
    };
}

const MANDATE_PROVIDERS: readonly MandateSummary['provider'][] = ['openai', 'anthropic', 'local'];

function parseMandateSummary(entry: unknown): MandateSummary {
    if (!entry || typeof entry !== 'object') throw new Error('invalid_mandates');
    const { provider, allowsClinicalEgress, expiresAt, revokedAt } = entry as Record<string, unknown>;
    if (!MANDATE_PROVIDERS.includes(provider as MandateSummary['provider']) || typeof allowsClinicalEgress !== 'boolean'
        || !Number.isSafeInteger(expiresAt) || !(revokedAt === null || Number.isSafeInteger(revokedAt))) throw new Error('invalid_mandates');
    return { provider: provider as MandateSummary['provider'], allowsClinicalEgress, expiresAt: expiresAt as number, revokedAt: revokedAt as number | null };
}

function parseMandateSummaries(value: unknown): readonly MandateSummary[] {
    if (!Array.isArray(value)) throw new Error('invalid_mandates');
    return value.map(parseMandateSummary);
}

function parseRegisteredAgentMandates(value: unknown): readonly MandateSummary[] {
    if (!Array.isArray(value)) throw new Error('invalid_registrations');
    return value.flatMap(entry => {
        if (!entry || typeof entry !== 'object') throw new Error('invalid_registrations');
        const { revokedAt, currentMandate } = entry as Record<string, unknown>;
        if (!(revokedAt === null || Number.isSafeInteger(revokedAt)) || currentMandate === undefined) throw new Error('invalid_registrations');
        return revokedAt === null && currentMandate !== null ? [parseMandateSummary(currentMandate)] : [];
    });
}

export async function readSendingAuthorizations(read: (url: string) => Promise<unknown>): Promise<readonly MandateSummary[]> {
    const [oneOff, registered] = await Promise.all([read('/api/agent-mandates'), read('/api/agent-mandates/registrations')]);
    return [...parseMandateSummaries(oneOff), ...parseRegisteredAgentMandates(registered)];
}

export function parseNetworkOperatingMode(value: unknown): NetworkOperatingMode {
    const session = value && typeof value === 'object' ? (value as { session?: unknown }).session : null;
    const mode = session && typeof session === 'object' ? (session as { operatingMode?: unknown }).operatingMode : null;
    if (mode !== 'local-only' && mode !== 'network-home-base') throw new Error('invalid_network_overview');
    return mode;
}

export function pendingSwitches(current: FunctionModelPreferences | null, proposed: FunctionModelPreferences | null): ReadonlyMap<FunctionModelId, boolean> {
    const pending = new Map<FunctionModelId, boolean>();
    if (!current || !proposed) return pending;
    for (const row of proposed.functions) {
        const before = current.functions.find(entry => entry.id === row.id);
        if (before && before.enabled !== row.enabled && row.id !== 'treatment_reasoning') pending.set(row.id, row.enabled);
    }
    return pending;
}
