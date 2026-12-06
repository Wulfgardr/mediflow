import assert from 'node:assert/strict';
import test from 'node:test';

const { officialProviderComposition, officialProviderCredentialAvailable } = await import('./official-provider-dispatch.ts');

const call = (dataClass: 'synthetic_nonclinical' | 'redacted_clinical') => ({ provider: 'anthropic' as const, operation: 'dossier_step_entries' as const,
    dataClass, consentRef: 'consent.sintetico', redactionReceiptSha256: 'a'.repeat(64) });

test('il punto di invio rifiuta da sé una classe dei dati che la riga di qualifica non ammette', () => {
    assert.ok(officialProviderComposition(call('synthetic_nonclinical'), () => undefined));
    assert.equal(officialProviderComposition(call('redacted_clinical'), () => undefined), null);
});

test('la chiave si legge dal broker con le fonti iniettate, non dall’ambiente del processo', () => {
    delete process.env.ANTHROPIC_API_KEY;
    const sources = (env: Record<string, string>) => ({ now: () => Date.now(), readEnv: (name: string) => env[name], fetch: async () => new Response('') });
    assert.equal(officialProviderCredentialAvailable('anthropic', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789' })), true);
    assert.equal(officialProviderCredentialAvailable('anthropic', 'dossier_step_entries', sources({})), false);
    assert.equal(officialProviderCredentialAvailable('anthropic', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: 'corta' })), false);
    assert.equal(officialProviderCredentialAvailable('openai', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789' })), false);
});
