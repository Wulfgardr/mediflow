import { desktopChannelFor, desktopChannels } from '../packages/aip/src/desktop-chat-channel';

export const AGENT_OPERATIONS = [
    'visita.apri', 'visita.allega', 'visita.trascrizione', 'visita.nota',
    'visita.proponi.terapia', 'visita.proponi.prestazione', 'visita.proponi.diagnosi',
    'visita.proponi.esenzione', 'visita.proponi.osservazione', 'visita.chiudi',
] as const;
const ADDED_OPERATIONS = ['visita.proponi.controllo', 'visita.proponi.allergia'] as const;
export const VISIT_OPERATIONS = [...AGENT_OPERATIONS, ...ADDED_OPERATIONS] as const;
export const MANDATE_OPERATIONS = [...VISIT_OPERATIONS, ...desktopChannels.map(channel => channel.scope)] as const;
export type AgentOperation = typeof MANDATE_OPERATIONS[number];
export const clinicalContentAllowed = (provider: AgentMandateInput['provider'], allowsClinicalEgress: boolean | number) =>
    provider === 'local' || allowsClinicalEgress === true || allowsClinicalEgress === 1;
export const MANDATE_MAX_DURATION_MS = 24 * 60 * 60 * 1000;
export type AgentMandateInput = {
    id: string;
    durationMs: number;
    operations: AgentOperation[];
    provider: 'openai' | 'anthropic' | 'local';
    allowsClinicalEgress: boolean;
    publicKey: string;
    wrappedPrivateKey: string;
};
export type AgentMandate = Omit<AgentMandateInput, 'durationMs'> & {
    actorRef: string;
    archiveGeneration: string;
    createdAt: number;
    expiresAt: number;
    revokedAt: number | null;
};
export function validAgentOperations(value: unknown): value is [AgentOperation, ...AgentOperation[]] {
    return Array.isArray(value) && value.length > 0 && value.length <= MANDATE_OPERATIONS.length
        && new Set(value).size === value.length && value.every(operation => MANDATE_OPERATIONS.includes(operation));
}

export function addableOperations(approved: readonly AgentOperation[]): AgentOperation[] {
    return desktopChannelFor(approved) ? [] : ADDED_OPERATIONS.filter(operation => !approved.includes(operation));
}

export function approvedOperations(requested: readonly AgentOperation[], mandated: readonly AgentOperation[]): AgentOperation[] {
    return [...requested, ...addableOperations(requested).filter(operation => mandated.includes(operation))];
}

export function compatibleMandate(mandate: Pick<AgentMandate, 'provider' | 'allowsClinicalEgress' | 'operations'>, requested: readonly AgentOperation[]) {
    return requested.every(op => mandate.operations.includes(op)) && desktopChannels.every(({ scope, recipient }) =>
        !mandate.operations.includes(scope) || (requested.includes(scope) && mandate.provider === recipient.provider && mandate.allowsClinicalEgress));
}

export function validMandateInput(value: unknown): value is AgentMandateInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const input = value as AgentMandateInput;
    return Object.keys(input).sort().join(',') === 'allowsClinicalEgress,durationMs,id,operations,provider,publicKey,wrappedPrivateKey'
        && typeof input.id === 'string' && /^[a-f0-9-]{36}$/u.test(input.id)
        && Number.isSafeInteger(input.durationMs) && input.durationMs > 0 && input.durationMs <= MANDATE_MAX_DURATION_MS
        && validAgentOperations(input.operations)
        && ['openai', 'anthropic', 'local'].includes(input.provider)
        && typeof input.allowsClinicalEgress === 'boolean' && (input.provider !== 'local' || !input.allowsClinicalEgress)
        && typeof input.publicKey === 'string' && /^B[A-Za-z0-9+/]{86}=$/u.test(input.publicKey)
        && typeof input.wrappedPrivateKey === 'string' && /^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+=*$/u.test(input.wrappedPrivateKey)
        && input.wrappedPrivateKey.length <= 4096;
}
