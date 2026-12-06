import assert from 'node:assert/strict';
import test from 'node:test';
import { executeAnthropicMessagesV2 } from './anthropic-messages-adapter.ts';
import { createAnthropicMessagesOfficialHttpsTransport } from './anthropic-messages-official-transport.ts';
import { officialProviderComposition } from './official-provider-dispatch.ts';
import { executeOpenAIResponsesV2 } from './openai-responses-adapter.ts';
import { createOpenAIResponsesOfficialHttpsTransport } from './openai-responses-official-transport.ts';
import { createProviderSecretBrokerV2 } from './provider-secret-broker.ts';

const ENV: Record<string, string> = { OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789',
    ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789', MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped',
    MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
const PROVIDERS = ['openai', 'anthropic'] as const;
const LOOKALIKES: unknown[] = [undefined, null, {}, Object.freeze(Object.create(null)), { kind: 'official_provider_title' }];

function composition(provider: typeof PROVIDERS[number]) {
    const value = officialProviderComposition({ provider, operation: 'document_synthesis', dataClass: 'synthetic_nonclinical',
        consentRef: 'consent.synthetic', redactionReceiptSha256: 'a'.repeat(64) }, (name) => ENV[name]);
    assert.ok(value);
    return value;
}

test('senza il titolo del punto di invio il broker non concede la chiave e non la legge', () => {
    let reads = 0;
    const sources = { now: () => 1_000, readEnv: (name: string) => { reads += 1; return ENV[name]; } };
    const call = createProviderSecretBrokerV2 as unknown as (...args: unknown[]) => { issue(value: unknown): unknown };
    assert.throws(() => call(sources).issue({ providerId: 'openai', operation: 'document_synthesis', generation: 1,
        secretRef: { scheme: 'env', name: 'OPENAI_API_KEY' } }));
    for (const title of LOOKALIKES) {
        assert.throws(() => call(title, sources).issue({ providerId: 'openai', operation: 'document_synthesis', generation: 1,
            secretRef: { scheme: 'env', name: 'OPENAI_API_KEY' } }));
    }
    assert.equal(reads, 0);
});

test('senza il titolo i trasporti ufficiali non si costruiscono e non toccano la rete', () => {
    let fetches = 0;
    const fetch = async () => { fetches += 1; return new Response('{}'); };
    const openai = createOpenAIResponsesOfficialHttpsTransport as unknown as (...args: unknown[]) => unknown;
    const anthropic = createAnthropicMessagesOfficialHttpsTransport as unknown as (...args: unknown[]) => unknown;
    const openaiFactory = Object.freeze({ instanceBinding: composition('openai').instanceBinding, fetch });
    const anthropicFactory = Object.freeze({ instanceBinding: composition('anthropic').instanceBinding, workspaceAuthority: composition('anthropic').workspaceAuthority, fetch });
    assert.throws(() => openai(openaiFactory));
    assert.throws(() => anthropic(anthropicFactory));
    for (const title of LOOKALIKES) {
        assert.throws(() => openai(title, openaiFactory));
        assert.throws(() => anthropic(title, anthropicFactory));
    }
    assert.equal(fetches, 0);
});

test('senza il titolo gli adattatori non chiedono la chiave e non chiamano il trasporto, con qualunque nome li si importi', async () => {
    for (const provider of PROVIDERS) {
        const built = composition(provider);
        let issued = 0; let transported = 0;
        const broker = Object.freeze({
            issue: () => { issued += 1; return Object.freeze({}); },
            snapshot: () => ({}), revoke: () => true,
            consume: async (_lease: unknown, _claim: unknown, run: (inject: (sink: { set(name: string, value: string): void }) => void) => unknown) =>
                run((sink) => sink.set(provider === 'openai' ? 'Authorization' : 'x-api-key', provider === 'openai' ? `Bearer ${ENV.OPENAI_API_KEY}` : ENV.ANTHROPIC_API_KEY)),
        });
        const input = { lifecycle: built.lifecycle, evidence: built.evidence, secretRef: built.secretRef, broker, input: 'Testo sintetico.',
            now: () => 1_000, transport: async () => { transported += 1; return { status: 500, body: '' }; } };
        const execute = (provider === 'openai' ? executeOpenAIResponsesV2 : executeAnthropicMessagesV2) as unknown as (...args: unknown[]) => Promise<unknown>;
        await assert.rejects(execute(input));
        for (const title of LOOKALIKES) await assert.rejects(execute(title, input));
        assert.deepEqual([provider, issued, transported], [provider, 0, 0]);
    }
});
