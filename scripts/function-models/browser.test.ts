import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreferencesClient, parsePreferences, type FunctionModelPreferences, type FunctionModelCommand } from '../../lib/function-models/browser';
export const rev = (digit = 'a') => `sha256_${digit.repeat(64)}`;
export const optionId = (digit = 'a') => `model_option_${digit.repeat(32)}`;
type SyntheticPreferences = Extract<FunctionModelPreferences, { schemaVersion: 'mediflow.function-preferences.v1' }>;
export function dto(): SyntheticPreferences { return { schemaVersion: 'mediflow.function-preferences.v1', revision: rev(), catalogRevision: rev('b'), check: 'configuration_only', apply: 'denied', presets: ['host_defaults', 'all_off'], functions: ['patient_insight','smart_import','document_synthesis','treatment_reasoning'].map(id => ({ id, enabled: true, defaultModelOptionId: optionId(), defaultSource: 'host_configuration', bindingState: 'current', options: [{ modelOptionId: optionId(), label: 'synthetic-local:small', provider: 'ollama', state: 'available_unqualified' }, { modelOptionId: optionId('b'), label: 'synthetic-local:large', provider: 'ollama', state: 'available_unqualified' }] })) } as SyntheticPreferences; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(fn => { resolve = fn; }); return { promise, resolve }; }
test('strict DTO excludes remote options and execution claims', () => {
    assert.equal(parsePreferences(dto()).functions.length, 4);
    const remote = dto(); (remote.functions[0].options[0] as { provider: string }).provider = 'chatgpt'; assert.throws(() => parsePreferences(remote));
    assert.throws(() => parsePreferences({ ...dto(), check: 'live' })); assert.throws(() => parsePreferences({ ...dto(), functions: [] }));
});
function preferencesFixture() {
    let current = dto(); let conflict = false; let rereadConflict = false; const calls: { path: string; command?: FunctionModelCommand }[] = [];
    const client = createPreferencesClient((async (input, init) => {
        const path = String(input); const command: FunctionModelCommand | undefined = init?.body ? JSON.parse(String(init.body)) : undefined; calls.push({ path, command });
        if (command && conflict) return new Response('', { status: 409 });
        const proposed = { ...current, revision: rev('c') };
        if (path.endsWith('/preview')) return Response.json({ schemaVersion: 'mediflow.function-preferences-preview.v1', command, proposed, writesPerformed: 0 });
        if (command) { current = proposed; return Response.json(current); }
        return Response.json(rereadConflict && calls.some(c => c.command && !c.path.endsWith('/preview')) ? { ...current, revision: rev('d') } : current);
    }) as typeof fetch);
    return { client, calls, conflict: () => { conflict = true; }, rereadConflict: () => { rereadConflict = true; } };
}
test('preset preview does not apply; explicit apply uses identical UUID/CAS and rereads before success', async () => {
    const f = preferencesFixture(); await f.client.read(); await f.client.preview({ action: 'preset', presetId: 'all_off' });
    assert.equal(f.calls.length, 2); assert.equal(f.client.getSnapshot().saved, false); assert.ok(f.client.getSnapshot().proposed);
    await f.client.apply(); assert.equal(f.calls.length, 4); assert.deepEqual(f.calls[1].command, f.calls[2].command); assert.equal(f.calls[3].command, undefined); assert.equal(f.client.getSnapshot().saved, true);
});
test('set preview cancellation never writes', async () => { const f = preferencesFixture(); await f.client.read(); await f.client.preview({ action: 'set', functionId: 'smart_import', enabled: false, defaultModelOptionId: null }); f.client.cancel(); await f.client.apply(); assert.equal(f.calls.length, 2); assert.equal(f.client.getSnapshot().proposed, null); });
test('CAS409 clears proposal and requires read and a new decision', async () => {
    const f = preferencesFixture(); await f.client.read(); await f.client.preview({ action: 'preset', presetId: 'host_defaults' }); f.conflict(); await f.client.apply();
    assert.equal(f.client.getSnapshot().saved, false); assert.equal(f.client.getSnapshot().proposed, null); assert.equal(f.client.getSnapshot().dto, null); assert.match(f.client.getSnapshot().error!, /decidi di nuovo/);
    const count = f.calls.length; await f.client.apply(); assert.equal(f.calls.length, count);
});
test('reread disagreement cannot show green; lock suppresses a late settings body', async () => {
    const f = preferencesFixture(); await f.client.read(); await f.client.preview({ action: 'preset', presetId: 'all_off' }); f.rereadConflict(); await f.client.apply(); assert.equal(f.client.getSnapshot().saved, false);
    const late = deferred<unknown>(); const response = Response.json({}); response.json = () => late.promise; const client = createPreferencesClient(async () => response);
    const pending = client.read(); await Promise.resolve(); await Promise.resolve(); client.reset(); late.resolve(dto()); await pending; assert.equal(client.getSnapshot().dto, null);
});
test('preferences timeout aborts transport and cannot publish late success', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let signal: AbortSignal | null = null;
    const client = createPreferencesClient((async (_input, init) => { signal = init!.signal as AbortSignal; return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); }) as typeof fetch);
    const pending = client.read(); t.mock.timers.tick(15000); await pending;
    assert.equal((signal as AbortSignal | null)?.aborted, true); assert.equal(client.getSnapshot().saved, false); assert.equal(client.getSnapshot().dto, null); assert.ok(client.getSnapshot().error);
});
test('una preferenza di modello accetta solo la coppia ordinata di azioni e quattro funzioni valide senza coercizioni', () => {
    const value = dto();
    for (const presets of [['host_defaults,all_off'], [['host_defaults'], 'all_off'], ['all_off', 'host_defaults']]) {
        assert.throws(() => parsePreferences({ ...value, presets }), /invalid/);
    }
    const [first, ...others] = value.functions;
    assert.ok(first?.options[0] && others[0]);
    for (const row of [{ ...first, id: ['patient_insight'] }, { ...first, options: [...first.options, first.options[0]] },
        { ...first, id: others[0].id }, { ...first, enabled: 1 }, { ...first, model: 'extra' }]) {
        assert.throws(() => parsePreferences({ ...value, functions: [row, ...others] }), /invalid/);
    }
    let getter = false;
    const entry = Object.defineProperty({ ...first.options[0] }, 'provider', { enumerable: true, get() { getter = true; return 'ollama'; } });
    assert.throws(() => parsePreferences({ ...value, functions: [{ ...first, options: [entry] }, ...others] }), /invalid/);
    assert.equal(getter, false);
});
