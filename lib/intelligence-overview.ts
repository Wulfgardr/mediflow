import type { DeterministicCapabilityId } from './ai-providers/fabric/contract';
import type { FunctionModelId, FunctionModelPreferences } from './ai-providers/fabric/function-model-preferences';
import type { FabricStatusSnapshot } from './ai-providers/fabric/status';
import type { AgentMandate } from './agent-mandate-contract';
import type { NetworkOperatingMode } from './api/v1/types';
import { z } from 'zod';
import { isAiLaneEnabledValue } from './ai-lane-kill-switch';
import { validAgentOperations } from './agent-mandate-contract';
import { desktopChannelFor, desktopChannels, type DesktopRecipient } from '../packages/aip/src/desktop-chat-channel';
import { parseOrdinaryBrowserSettings } from './function-models/ordinary-browser';

export type Reading<T> = Readonly<{ kind: 'read'; value: T }> | Readonly<{ kind: 'unread' }>;

export type MandateSummary = Readonly<Pick<AgentMandate, 'provider' | 'operations' | 'allowsClinicalEgress' | 'expiresAt' | 'revokedAt'>>;
export const SWITCHABLE = ['patient_insight', 'document_synthesis', 'smart_import'] as const;
type Switchable = typeof SWITCHABLE[number];
export type ChatGptPermission = Readonly<{ revision: string; enabled: boolean; functions: readonly Switchable[] }>;
export function readChatGptPermission(value: unknown): ChatGptPermission {
    const { revision, enabled, lanes } = parseOrdinaryBrowserSettings(value);
    return { revision, enabled, functions: SWITCHABLE.filter(id => enabled && isAiLaneEnabledValue(lanes[id])) };
}

export type IntelligenceReadings = Readonly<{
    fabric: Reading<FabricStatusSnapshot>;
    mandates: Reading<readonly MandateSummary[]>;
    network: Reading<NetworkOperatingMode>;
    chatgpt: Reading<ChatGptPermission>;
    preferences: Reading<FunctionModelPreferences>;
    now: number;
}>;

export const EGRESS_READINGS = ['fabric', 'mandates', 'network', 'chatgpt'] as const;
export type EgressReading = typeof EGRESS_READINGS[number];

export const EGRESS_READING_LABELS: Readonly<Record<EgressReading, string>> = {
    fabric: 'registro delle funzioni',
    mandates: 'assistenti collegati',
    network: 'iPhone e iPad in rete locale',
    chatgpt: 'ChatGPT',
};

export type EgressPathId = DesktopRecipient['host'] | 'fabric' | 'chatgpt' | 'agents' | 'home_base';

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
    | Readonly<{ kind: 'switch'; functionId: Switchable; enabled: boolean }>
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

const SWITCH_TITLES: Readonly<Record<Switchable, string>> = {
    patient_insight: 'Quadro paziente',
    document_synthesis: 'Sintesi dei documenti',
    smart_import: 'Importazione assistita',
};

const UNREAD: LeavesMac = { kind: 'unread', label: 'Non letto' };
const NO: LeavesMac = { kind: 'no', label: 'Resta sul Mac' };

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
    const remote = read(readings.chatgpt)?.functions;
    if (remote?.length) paths.push({
        id: 'chatgpt', label: 'OpenAI con l’abbonamento ChatGPT',
        when: remote.map(id => SWITCH_TITLES[id]).join(', ') + '. Le avvii dall’app per iPhone e iPad, scegli ChatGPT e autorizzi ogni invio.',
        href: '/settings/ai/chatgpt', action: 'Vedi l’account', expiresAt: null,
    });
    const sending = activeMandates(read(readings.mandates) ?? [], readings.now).filter(grant => grant.allowsClinicalEgress);
    for (const app of desktopChannels) {
        const permissions = sending.filter(grant => grant.operations.includes(app.scope));
        if (permissions.length) paths.push({
            id: app.recipient.host, label: app.label, when: 'Solo i dati che confermi nell’anteprima della singola richiesta. Audio e PDF restano sul Mac.',
            href: '/settings/agenti#mandati', action: 'Vedi i mandati', expiresAt: latestExpiry(permissions),
        });
    }
    const agents = sending.filter(grant => !desktopChannelFor(grant.operations));
    if (agents.length) paths.push({
        id: 'agents', label: 'Agenti per le visite', when: 'Il mandato consente il passaggio dei dati per le sole operazioni autorizzate.',
        href: '/settings/agenti', action: 'Gestisci gli agenti', expiresAt: latestExpiry(agents),
    });
    if (read(readings.network) === 'network-home-base') paths.push({
        id: 'home_base', label: 'iPhone e iPad in rete locale', when: 'I dispositivi collegati leggono l’archivio di questo Mac.',
        href: '/settings', action: 'Gestisci la rete', expiresAt: null,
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

function switchStatus(preferences: FunctionModelPreferences | null, id: Switchable): RowStatus {
    const row = preferences?.functions.find(entry => entry.id === id);
    return row ? { kind: 'switch', functionId: id, enabled: row.enabled } : { kind: 'unread' };
}

function localModelLabel(preferences: FunctionModelPreferences | null, id: FunctionModelId): string | null {
    const row = preferences?.functions.find(entry => entry.id === id);
    if (!row) return null;
    return row.options.find(option => option.modelOptionId === row.defaultModelOptionId)?.label ?? null;
}

function agentsRow(readings: IntelligenceReadings): OverviewRow {
    const base = { id: 'agents', title: 'Assistenti collegati', executor: 'external', who: 'Chat e agenti', whoDetail: 'con mandato a tempo' } as const;
    const mandates = read(readings.mandates);
    if (!mandates) return { ...base, leaves: UNREAD, status: { kind: 'unread' } };
    const active = activeMandates(mandates, readings.now);
    const status: RowStatus = { kind: 'mandates', active: active.length, latestExpiry: latestExpiry(active) };
    if (!active.length) return { ...base, leaves: { kind: 'no', label: 'No, nessuna autorizzazione attiva' }, status };
    if (active.some(mandate => mandate.allowsClinicalEgress)) return { ...base, leaves: { kind: 'conditional', label: 'Secondo il mandato' }, status };
    return { ...base, leaves: { kind: 'no', label: 'No, l’autorizzazione non consente invii' }, status };
}

export function deriveIntelligenceOverview(readings: IntelligenceReadings): IntelligenceOverview {
    const fabric = read(readings.fabric);
    const preferences = read(readings.preferences);
    const chatgpt = read(readings.chatgpt)?.functions;
    const generative = (id: Switchable): OverviewRow => {
        const local = capabilityLeavesMac(fabric, id);
        const remote = chatgpt?.includes(id);
        return {
            id, title: SWITCH_TITLES[id], executor: 'on_mac', who: 'Modello sul Mac',
            whoDetail: remote ? 'oppure ChatGPT, se lo scegli' : localModelLabel(preferences, id),
            leaves: remote ? { kind: 'conditional', label: 'Solo se confermi l’invio' } : chatgpt ? local : UNREAD,
            status: switchStatus(preferences, id),
        };
    };
    const rows: OverviewRow[] = [
        ...SWITCHABLE.map(generative),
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
    const egress = deriveEgressAnswer(readings);
    return {
        egress,
        counts: {
            fixedRules: deterministic?.length ?? null,
            onMac: rows.filter(row => row.executor === 'on_mac').length,
            external: egress.kind === 'unread' ? null : egress.paths.filter(path => path.id !== 'home_base').length,
        },
        rows,
        fixedRules: deterministic?.map(capability => FIXED_RULE_LABELS[capability.id as DeterministicCapabilityId] ?? capability.id) ?? null,
    };
}

const grants = z.array(z.strictObject({
    provider: z.enum(['local', 'openai', 'anthropic']), operations: z.custom<AgentMandate['operations']>(validAgentOperations),
    allowsClinicalEgress: z.boolean(), expiresAt: z.int().positive(), revokedAt: z.null(),
}));
const network = z.object({ session: z.object({ operatingMode: z.enum(['local-only', 'network-home-base']) }) });

export async function readSendingAuthorizations(read: (url: string) => Promise<unknown>): Promise<readonly MandateSummary[]> {
    return grants.parse(await read('/api/agent-mandates/registrations?view=permissions'));
}

export function parseNetworkOperatingMode(value: unknown): NetworkOperatingMode {
    return network.parse(value).session.operatingMode;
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
