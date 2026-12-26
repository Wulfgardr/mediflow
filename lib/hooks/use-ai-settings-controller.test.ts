/* synthetic persistence regression for the ordinary clinical-functions save. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import * as owner from '../security/web-auth-lifecycle-owner-adapter';
import { createLocalProviderOnboardingService } from '../ai-providers/fabric/local-provider-onboarding-service';
import { createLocalProviderBindingReader, HOST_LOCAL_PROVIDER_SETTING_KEYS } from '../ai-providers/local-provider-binding-reader';
import { harness } from './ai-settings-controller.test-support.ts';

test('il salvataggio ordinario persiste il provider Ollama esplicito richiesto dall onboarding', async t => {
    const settings = new Map<string, string>();
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
        const url = String(input);
        if (url === '/api/settings/ai/configuration' && options?.method === 'PUT') {
            const { values } = JSON.parse(String(options.body));
            for (const [key, value] of Object.entries(values)) settings.set(key, String(value));
            return Response.json({ success: true, values });
        }
        assert.ok(url.startsWith('/api/settings/') && (options?.method ?? 'GET') === 'GET', `Unexpected request: ${url}`);
        const key = decodeURIComponent(url.slice('/api/settings/'.length));
        if (key === 'aiModelDefaultVersion') return Response.json({ key, value: 'qwen35-default-v1' });
        return settings.has(key) ? Response.json({ key, value: settings.get(key) }) : Response.json({}, { status: 404 });
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-ai-settings-save-'));
    const database = new Database(path.join(root, 'medical.db'));
    database.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const control = owner.bootstrapControl()!;
    const attempt = owner.begin('login', { controlId: control.controlId, ifMatch: control.etag, idempotencyKey: `settings-${path.basename(root)}` })!;
    // use the run-specific synthetic identity, as in the canonical onboarding fixture.
    const issued = owner.issue(attempt, { id: 'synthetic-operator', username: path.basename(root), role: 'user' })!;
    const active = owner.resolve(issued.sessionId, control.controlId);
    assert.equal(active.status, 'active');
    if (active.status !== 'active') throw new Error('synthetic owner unavailable');
    const service = createLocalProviderOnboardingService({
        appDataDir: root,
        authenticate: async () => active.projection,
        immediate: operation => database.transaction(operation).immediate(),
        readSettings: () => Object.fromEntries(settings),
    });

    try {
        const missing = await service.inspect();
        assert.equal(missing.state, 'configuration_missing');
        assert.equal(missing.canActivate, false);

        const controller = harness(new EventTarget());
        t.after(controller.close);
        controller.render();
        await new Promise<void>(resolve => setImmediate(resolve));
        const ready = controller.render();
        assert.equal(ready.aiSettingsLoadState, 'ready');
        assert.equal(settings.size, 0);
        await ready.saveAiConfig();
        assert.equal(controller.toasts.at(-1)?.tone, 'success');

        assert.partialDeepStrictEqual(Object.fromEntries(settings), {
            aiProvider: 'ollama',
            aiModel_clinical: 'qwen3.5:35b-a3b',
            aiModel_reasoning: 'qwen3.5:35b-a3b',
            aiModel: 'qwen3.5:35b-a3b',
            aiUrl: 'http://127.0.0.1:11434/v1',
            ollamaUrl: 'http://127.0.0.1:11434/v1',
        });
        const configured = await service.inspect();
        assert.equal(configured.state, 'missing');
        assert.equal(configured.canActivate, true);
        assert.equal(configured.inference, 'not_run');
        assert.equal(configured.qualification, 'not_assessed');

        const binding = await createLocalProviderBindingReader({
            readSettings: async () => Object.fromEntries(HOST_LOCAL_PROVIDER_SETTING_KEYS.flatMap(key => {
                const value = settings.get(key);
                return value === undefined ? [] : [[key, value]];
            })),
        }).readClinical();
        assert.equal(binding.status, 'available', JSON.stringify(binding));
        if (binding.status === 'available') {
            assert.equal(binding.resolution.receipt.provider, 'ollama');
            assert.equal(binding.resolution.receipt.model, 'qwen3.5:35b-a3b');
        }
    } finally {
        owner.retireForUser(active.projection);
        database.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
