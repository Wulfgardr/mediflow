import type { GenerativeCapabilityId } from '../ai-providers/fabric/contract';

export type ProviderEgressProvider = 'openai' | 'anthropic';
export type ProviderEgressCapability = Extract<GenerativeCapabilityId, 'dossier_step_entries'>;
export type ProviderEgressRoute = Readonly<{ model: string; clinicalMeasure: string | null }>;
export const PROVIDER_EGRESS_ROUTES: Readonly<Record<ProviderEgressCapability, Readonly<Record<ProviderEgressProvider, ProviderEgressRoute>>>> = Object.freeze({
    dossier_step_entries: Object.freeze({
        openai: Object.freeze({ model: 'gpt-6.2-astra', clinicalMeasure: null }),
        anthropic: Object.freeze({ model: 'claude-opus-5-5', clinicalMeasure: null }),
    }),
});
const ROUTED: readonly unknown[] = Object.freeze(Object.keys(PROVIDER_EGRESS_ROUTES));
export const isProviderEgressCapability = (value: unknown): value is ProviderEgressCapability => ROUTED.includes(value);
