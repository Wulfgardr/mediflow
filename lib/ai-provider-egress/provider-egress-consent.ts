import { randomUUID } from 'node:crypto';
import type { ProviderEgressFunction, ProviderEgressProvider } from './provider-egress-settings';

export const PROVIDER_EGRESS_CONSENT_MAX_MS = 300_000;
export type ProviderEgressDataClass = 'synthetic_nonclinical' | 'redacted_clinical';
export type ProviderEgressConsentBinding = Readonly<{
    sessionRef: string; functionId: ProviderEgressFunction; provider: ProviderEgressProvider; model: string;
    dataClass: ProviderEgressDataClass; payloadSha256: string; payloadBytes: number;
}>;
export type ProviderEgressDisclosure = ProviderEgressConsentBinding & Readonly<{ consentId: string; revision: string; expiresAt: number }>;
export type ProviderEgressConsentDenial = 'consent_missing' | 'consent_expired' | 'consent_mismatch' | 'consent_used';
export class ProviderEgressConsentError extends Error {
    constructor(public readonly code: ProviderEgressConsentDenial) {
        super(`Provider egress consent rejected: ${code}`); this.name = 'ProviderEgressConsentError';
    }
}
type Record_ = { binding: ProviderEgressConsentBinding; revision: string; deadline: number; granted: boolean; used: boolean };
const MAX_PENDING = 32;
const BINDING_KEYS = ['sessionRef', 'functionId', 'provider', 'model', 'dataClass', 'payloadSha256', 'payloadBytes'] as const;

/** Process-local consents: a consent covers exactly the disclosed bytes, once, before it expires. */
export function createProviderEgressConsentRegistry(clock: () => number = () => performance.now(), wall: () => number = Date.now) {
    const records = new Map<string, Record_>();
    const prune = () => {
        const now = clock();
        for (const [id, record] of records) if (now >= record.deadline) records.delete(id);
    };
    const same = (left: ProviderEgressConsentBinding, right: ProviderEgressConsentBinding) => BINDING_KEYS.every((key) => left[key] === right[key]);
    return Object.freeze({
        disclose(binding: ProviderEgressConsentBinding, durationMs = PROVIDER_EGRESS_CONSENT_MAX_MS): ProviderEgressDisclosure {
            prune();
            if (records.size >= MAX_PENDING) throw new ProviderEgressConsentError('consent_missing');
            const duration = Math.min(PROVIDER_EGRESS_CONSENT_MAX_MS, durationMs);
            if (!Number.isFinite(duration) || duration <= 0 || !/^[a-f0-9]{64}$/u.test(binding.payloadSha256)) throw new ProviderEgressConsentError('consent_missing');
            const consentId = randomUUID(), revision = randomUUID();
            const frozen = Object.freeze(Object.fromEntries(BINDING_KEYS.map((key) => [key, binding[key]]))) as ProviderEgressConsentBinding;
            records.set(consentId, { binding: frozen, revision, deadline: clock() + duration, granted: false, used: false });
            return Object.freeze({ ...frozen, consentId, revision, expiresAt: Math.floor(wall() + duration) });
        },
        grant(consentId: string, revision: string, sessionRef: string): void {
            const record = records.get(consentId);
            if (!record) throw new ProviderEgressConsentError('consent_missing');
            if (record.used) throw new ProviderEgressConsentError('consent_used');
            if (record.revision !== revision || record.binding.sessionRef !== sessionRef) throw new ProviderEgressConsentError('consent_mismatch');
            if (clock() >= record.deadline) { records.delete(consentId); throw new ProviderEgressConsentError('consent_expired'); }
            record.granted = true;
        },
        claim(consentId: string, expected: ProviderEgressConsentBinding): string {
            const record = records.get(consentId);
            if (!record) throw new ProviderEgressConsentError('consent_missing');
            if (record.used) throw new ProviderEgressConsentError('consent_used');
            if (clock() >= record.deadline) { records.delete(consentId); throw new ProviderEgressConsentError('consent_expired'); }
            if (!record.granted) throw new ProviderEgressConsentError('consent_missing');
            if (!same(record.binding, expected)) { records.delete(consentId); throw new ProviderEgressConsentError('consent_mismatch'); }
            record.used = true;
            return `consent.${consentId}`;
        },
        withdraw(consentId: string): void { records.delete(consentId); },
    });
}
export type ProviderEgressConsentRegistry = ReturnType<typeof createProviderEgressConsentRegistry>;
