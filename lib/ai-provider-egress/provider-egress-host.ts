import 'server-only';
import { appendProviderEgressAudit } from '../ai-egress-audit';
import { readRedactionInstallation, readRedactionReadiness } from '../ai-preparation/redaction-readiness';
import type { PreparationRunnerConfiguration } from '../ai-preparation/preparation-core';
import { createProviderEgressBoundary, type ProviderEgressBoundary } from './provider-egress-boundary';
import { createProviderEgressConsentRegistry, type ProviderEgressConsentRegistry } from './provider-egress-consent';
import { readProviderEgressSettings } from './provider-egress-settings-store';

type HostEgress = Readonly<{ boundary: ProviderEgressBoundary; consents: ProviderEgressConsentRegistry }>;
let host: HostEgress | undefined;

export function providerEgressHost(): HostEgress {
    if (host) return host;
    const consents = createProviderEgressConsentRegistry();
    const boundary = createProviderEgressBoundary({
        readSettings: readProviderEgressSettings,
        readReadiness: (observed) => readRedactionReadiness(observed),
        appendAudit: (record) => appendProviderEgressAudit(record),
        consents,
        sources: Object.freeze({ now: () => Date.now(), readEnv: (name: string) => process.env[name],
            fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init) }),
    });
    host = Object.freeze({ boundary, consents });
    return host;
}

export function providerEgressRedactionConfiguration(): PreparationRunnerConfiguration {
    return readRedactionInstallation().configuration;
}

export function providerCredentialConfigured(provider: 'openai' | 'anthropic'): boolean {
    const value = process.env[provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'];
    return typeof value === 'string' && value.length > 0;
}
