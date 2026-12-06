import 'server-only';
import { appendProviderEgressAudit } from '../ai-egress-audit';
import { readRedactionInstallation } from '../ai-preparation/redaction-readiness';
import { admitSyntheticBenchRecognizer } from '../ai-preparation/synthetic-bench-recognizer';
import type { PreparationRecognizer } from '../ai-preparation/preparation-core';
import {
    runDossierStepEntriesWithProvider, type PreparedProviderStepEntries, type ProviderStepEntriesOutcome,
} from '../ai-providers/fabric/dossier-step-entries-provider-operation';
import { createProviderEgressBoundary, type ProviderEgressBoundary } from './provider-egress-boundary';
import {
    createProviderEgressConsentRegistry, ProviderEgressConsentError,
    type ProviderEgressConsentBinding, type ProviderEgressConsentRegistry, type ProviderEgressDisclosure,
} from './provider-egress-consent';
import { provenSessionRef, type ProviderEgressSessionProof } from './provider-egress-http';
import { providerEgressReadiness } from './provider-egress-readiness';
import type { ProviderEgressProvider } from './provider-egress-settings';
import { readProviderEgressSettings } from './provider-egress-settings-store';

let egress: Readonly<{ boundary: ProviderEgressBoundary; consents: ProviderEgressConsentRegistry }> | undefined;

function hostEgress() {
    if (egress) return egress;
    const consents = createProviderEgressConsentRegistry();
    const boundary = createProviderEgressBoundary({
        readSettings: readProviderEgressSettings,
        readReadiness: providerEgressReadiness,
        appendAudit: (record) => appendProviderEgressAudit(record),
        consents,
        sources: Object.freeze({ now: () => Date.now(), readEnv: (name: string) => process.env[name],
            fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init) }),
    });
    egress = Object.freeze({ boundary, consents });
    return egress;
}

function sessionOf(proof: unknown): string {
    const sessionRef = provenSessionRef(proof);
    if (!sessionRef) throw new ProviderEgressConsentError('consent_missing');
    return sessionRef;
}

export function discloseProviderEgress(proof: ProviderEgressSessionProof, terms: Omit<ProviderEgressConsentBinding, 'sessionRef'>): ProviderEgressDisclosure {
    const sessionRef = sessionOf(proof);
    return hostEgress().consents.disclose({ ...terms, sessionRef });
}

export async function sendConfirmedProviderEgress(proof: ProviderEgressSessionProof, request: Readonly<{
    consentId: string; revision: string; prepared: PreparedProviderStepEntries; provider: ProviderEgressProvider; signal?: AbortSignal;
}>): Promise<ProviderStepEntriesOutcome> {
    const sessionRef = sessionOf(proof);
    const { boundary, consents } = hostEgress();
    consents.grant(request.consentId, request.revision, sessionRef);
    return runDossierStepEntriesWithProvider(request.prepared, { boundary, provider: request.provider, consentId: request.consentId,
        sessionRef, signal: request.signal });
}

export function withdrawProviderEgress(consentId: string): void {
    hostEgress().consents.withdraw(consentId);
}

export function providerEgressRedactionConfiguration(): PreparationRecognizer {
    return admitSyntheticBenchRecognizer() ?? readRedactionInstallation().configuration;
}

export function providerCredentialConfigured(provider: 'openai' | 'anthropic'): boolean {
    const value = process.env[provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'];
    return typeof value === 'string' && value.length > 0;
}
