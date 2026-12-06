import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderEgressConsentRegistry, PROVIDER_EGRESS_CONSENT_MAX_MS } from './provider-egress-consent.ts';

const binding = (sessionRef = 'session_a') => ({ sessionRef, functionId: 'dossier_step_entries' as const, provider: 'anthropic' as const,
    model: 'claude-opus-5-5', dataClass: 'synthetic_nonclinical' as const, payloadSha256: 'a'.repeat(64), payloadBytes: 10 });
function registry() {
    let now = 0;
    const consents = createProviderEgressConsentRegistry(() => now, () => 1_000_000 + now);
    return { consents, at: (value: number) => { now = value; } };
}

test('la conferma vale al massimo cinque minuti anche se chi la apre chiede di più', () => {
    const { consents, at } = registry();
    const disclosure = consents.disclose(binding(), 60 * 60_000);
    assert.equal(disclosure.expiresAt, 1_000_000 + PROVIDER_EGRESS_CONSENT_MAX_MS);
    at(PROVIDER_EGRESS_CONSENT_MAX_MS);
    assert.throws(() => consents.grant(disclosure.consentId, disclosure.revision, 'session_a'), /consent_expired/u);
});

test('si conferma solo dalla sessione e con la revisione dell’anteprima, prima della scadenza; ogni rifiuto ha la sua causa', () => {
    const { consents, at } = registry();
    const disclosure = consents.disclose(binding());
    assert.throws(() => consents.grant(disclosure.consentId, disclosure.revision, 'session_b'), /consent_mismatch/u);
    assert.throws(() => consents.grant(disclosure.consentId, 'revisione-diversa', 'session_a'), /consent_mismatch/u);
    assert.throws(() => consents.claim(disclosure.consentId, binding()), /consent_missing/u);
    assert.throws(() => consents.grant('sconosciuta', disclosure.revision, 'session_a'), /consent_missing/u);
    consents.grant(disclosure.consentId, disclosure.revision, 'session_a');
    assert.equal(consents.claim(disclosure.consentId, binding()), `consent.${disclosure.consentId}`);
    assert.throws(() => consents.grant(disclosure.consentId, disclosure.revision, 'session_a'), /consent_used/u);

    const late = consents.disclose(binding());
    at(PROVIDER_EGRESS_CONSENT_MAX_MS - 1);
    consents.grant(late.consentId, late.revision, 'session_a');
    at(PROVIDER_EGRESS_CONSENT_MAX_MS * 2);
    const expired = consents.disclose(binding());
    at(PROVIDER_EGRESS_CONSENT_MAX_MS * 3);
    assert.throws(() => consents.grant(expired.consentId, expired.revision, 'session_a'), /consent_expired/u);
});

test('al massimo 32 anteprime in attesa', () => {
    const { consents } = registry();
    for (let index = 0; index < 32; index++) consents.disclose(binding());
    assert.throws(() => consents.disclose(binding()), /consent_missing/u);
});
