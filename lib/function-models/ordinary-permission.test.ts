import assert from 'node:assert/strict';
import test from 'node:test';
import { FUNCTION_MODEL_IDS } from '../ai-function-availability';
import { announcePermissionChange, onPermissionChange, writeOrdinaryPermission } from './ordinary-permission';

const revision = `sha256_${'a'.repeat(64)}`;
const settings = (enabled: boolean) => ({ schema: 'mediflow.chatgpt-ordinary-settings.v1', revision, enabled, retention: 'chatgpt_service_terms_apply', lanes: {},
    preferences: Object.fromEntries(FUNCTION_MODEL_IDS.map(id => [id, { use: 'local', model: null, effort: null }])) });

test('consentire e revocare scrivono solo il permesso con la revisione letta', async () => {
    for (const enabled of [true, false]) {
        const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
        const outcome = await writeOrdinaryPermission(enabled, revision, async (url, init) => {
            calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
            return Response.json(settings(enabled));
        });
        assert.equal(outcome, 'saved');
        assert.deepEqual(calls, [{ url: '/api/settings/ai/chatgpt/ordinary/policy', method: 'POST',
            body: { expectedRevision: revision, enabled, retention: 'chatgpt_service_terms_apply' } }]);
    }
});

test('una scelta avvisa chi ascolta finché ascolta', async () => {
    const heard: string[] = [];
    let wake = () => {};
    const first = new Promise<void>(resolve => { wake = resolve; });
    const stopLate = onPermissionChange(() => { heard.push('late'); wake(); });
    const stopEarly = onPermissionChange(() => { heard.push('early'); });
    stopEarly();
    announcePermissionChange();
    await first;
    stopLate();
    assert.deepEqual(heard, ['late']);
});

test('una modifica non confermata dal Mac non risulta mai salvata', async () => {
    const outcome = (respond: () => Promise<Response>) => writeOrdinaryPermission(false, revision, respond);
    assert.equal(await outcome(async () => Response.json({ code: 'consent_stale' }, { status: 503 })), 'stale');
    assert.equal(await outcome(async () => Response.json({ code: 'session_expired' }, { status: 401 })), 'unconfirmed');
    assert.equal(await outcome(async () => Response.json(settings(true))), 'unconfirmed');
    await assert.rejects(outcome(async () => Response.json({ enabled: false })));
    await assert.rejects(outcome(async () => new Response('non è JSON')));
    await assert.rejects(outcome(async () => { throw new TypeError('rete'); }), /rete/u);
});
