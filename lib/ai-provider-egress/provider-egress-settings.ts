import { createHash } from 'node:crypto';

export const PROVIDER_EGRESS_SETTINGS_KEY = 'ai.providerEgress';
export const PROVIDER_EGRESS_SETTINGS_SCHEMA = 'mediflow.provider-egress-settings.v1' as const;
export const PROVIDER_EGRESS_FUNCTIONS = ['dossier_step_entries'] as const;
export const PROVIDER_EGRESS_PROVIDERS = ['openai', 'anthropic'] as const;
export type ProviderEgressFunction = typeof PROVIDER_EGRESS_FUNCTIONS[number];
export type ProviderEgressProvider = typeof PROVIDER_EGRESS_PROVIDERS[number];

export type ControllerDeclaration = Readonly<{
    legalBasis: string;
    processorAgreement: string;
    retention: string;
    declaredAt: string;
}>;
type Stored = Readonly<{
    schema: typeof PROVIDER_EGRESS_SETTINGS_SCHEMA;
    functions: Readonly<Record<ProviderEgressFunction, Readonly<Record<ProviderEgressProvider, boolean>>>>;
    controllerDeclaration: ControllerDeclaration | null;
}>;
export type ProviderEgressSettings = Stored & Readonly<{ revision: string }>;

export class ProviderEgressSettingsError extends Error {
    constructor(public readonly code: 'settings_invalid' | 'revision_conflict') {
        super(`Provider egress settings rejected: ${code}`); this.name = 'ProviderEgressSettingsError';
    }
}
const invalid = (): never => { throw new ProviderEgressSettingsError('settings_invalid'); };
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
        || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) return invalid();
    return value as Record<string, unknown>;
}
function declaredText(value: unknown): string {
    if (typeof value !== 'string' || value.trim() !== value || value.length < 3 || value.length > 240 || /[\x00-\x1f\x7f]/u.test(value)) return invalid();
    return value;
}
function declaration(value: unknown): ControllerDeclaration | null {
    if (value === null) return null;
    const record = exact(value, ['legalBasis', 'processorAgreement', 'retention', 'declaredAt']);
    if (typeof record.declaredAt !== 'string' || !ISO_INSTANT.test(record.declaredAt) || Number.isNaN(Date.parse(record.declaredAt))) return invalid();
    return Object.freeze({ legalBasis: declaredText(record.legalBasis), processorAgreement: declaredText(record.processorAgreement),
        retention: declaredText(record.retention), declaredAt: record.declaredAt });
}
const allOff = () => Object.freeze(Object.fromEntries(PROVIDER_EGRESS_FUNCTIONS.map((id) => [id,
    Object.freeze(Object.fromEntries(PROVIDER_EGRESS_PROVIDERS.map((provider) => [provider, false])))]))) as Stored['functions'];
const revisionOf = (stored: Stored) => `sha256_${createHash('sha256').update(JSON.stringify(stored)).digest('hex')}`;

export function parseProviderEgressSettings(raw: string | undefined): ProviderEgressSettings {
    if (raw === undefined) {
        const stored: Stored = Object.freeze({ schema: PROVIDER_EGRESS_SETTINGS_SCHEMA, functions: allOff(), controllerDeclaration: null });
        return Object.freeze({ ...stored, revision: revisionOf(stored) });
    }
    if (typeof raw !== 'string' || raw.length > 8_192) return invalid();
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return invalid(); }
    const value = exact(parsed, ['schema', 'functions', 'controllerDeclaration']);
    if (value.schema !== PROVIDER_EGRESS_SETTINGS_SCHEMA) return invalid();
    const functions = exact(value.functions, PROVIDER_EGRESS_FUNCTIONS);
    const read = Object.freeze(Object.fromEntries(PROVIDER_EGRESS_FUNCTIONS.map((id) => {
        const providers = exact(functions[id], PROVIDER_EGRESS_PROVIDERS);
        if (PROVIDER_EGRESS_PROVIDERS.some((provider) => typeof providers[provider] !== 'boolean')) return invalid();
        return [id, Object.freeze({ ...providers })];
    }))) as Stored['functions'];
    const stored: Stored = Object.freeze({ schema: PROVIDER_EGRESS_SETTINGS_SCHEMA, functions: read,
        controllerDeclaration: declaration(value.controllerDeclaration) });
    return Object.freeze({ ...stored, revision: revisionOf(stored) });
}

export type ProviderEgressSettingsChange =
    | Readonly<{ kind: 'function'; functionId: ProviderEgressFunction; provider: ProviderEgressProvider; enabled: boolean }>
    | Readonly<{ kind: 'declare'; legalBasis: string; processorAgreement: string; retention: string; declaredAt: string }>
    | Readonly<{ kind: 'withdraw_declaration' }>;

export function applyProviderEgressSettingsChange(before: ProviderEgressSettings, change: ProviderEgressSettingsChange): ProviderEgressSettings {
    const functions = change.kind === 'function'
        ? { ...before.functions, [change.functionId]: { ...before.functions[change.functionId], [change.provider]: change.enabled } }
        : before.functions;
    const controllerDeclaration = change.kind === 'declare'
        ? { legalBasis: change.legalBasis, processorAgreement: change.processorAgreement, retention: change.retention, declaredAt: change.declaredAt }
        : change.kind === 'withdraw_declaration' ? null : before.controllerDeclaration;
    return parseProviderEgressSettings(JSON.stringify({ schema: PROVIDER_EGRESS_SETTINGS_SCHEMA, functions, controllerDeclaration }));
}

export function serializeProviderEgressSettings(settings: ProviderEgressSettings): string {
    return JSON.stringify({ schema: settings.schema, functions: settings.functions, controllerDeclaration: settings.controllerDeclaration });
}

export function isProviderEgressFunction(value: unknown): value is ProviderEgressFunction {
    return typeof value === 'string' && (PROVIDER_EGRESS_FUNCTIONS as readonly string[]).includes(value);
}
export function isProviderEgressProvider(value: unknown): value is ProviderEgressProvider {
    return typeof value === 'string' && (PROVIDER_EGRESS_PROVIDERS as readonly string[]).includes(value);
}
