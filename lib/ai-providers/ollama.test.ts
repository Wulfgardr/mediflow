import assert from 'node:assert/strict';
import test from 'node:test';
import { DOCUMENT_SYNTHESIS_V2_JSON_SCHEMA } from './document-synthesis-json-schema.ts';
import { normalizeOllamaBaseUrl, resolveOllamaBaseUrl } from './base-url.ts';
import { buildOllamaChatPayload, OllamaProviderAdapter, toOllamaMessages } from './ollama.ts';
import { SMART_IMPORT_JSON_SCHEMA } from './extraction-json-schemas.ts';

test('normalizza URL Ollama e applica l euristica anti-8080', () => {
    assert.equal(normalizeOllamaBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434');
    assert.equal(normalizeOllamaBaseUrl('http://127.0.0.1:11434/v/'), 'http://127.0.0.1:11434');
    assert.equal(
        resolveOllamaBaseUrl('http://127.0.0.1:8080/v1', 'http://127.0.0.1:11434/v1'),
        'http://127.0.0.1:11434',
    );
    assert.equal(
        resolveOllamaBaseUrl('http://127.0.0.1:8080', undefined),
        'http://127.0.0.1:11434',
    );
});

test('mappa i messaggi multimodali Ollama separando testo e immagini', () => {
    assert.deepEqual(toOllamaMessages([{
        role: 'user',
        content: [
            { type: 'text', text: 'Leggi il documento' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc123' } },
            { type: 'text', text: 'e restituisci JSON' },
        ],
    }]), [{
        role: 'user',
        content: 'Leggi il documento\n\ne restituisci JSON',
        images: ['abc123'],
    }]);
});

test('costruisce il payload con think:false solo per task testuali', () => {
    const textualPayload = buildOllamaChatPayload('qwen', [{ role: 'user', content: 'ciao' }], 512, { responseFormat: 'json', numCtx: 8192 }, true);
    const ocrPayload = buildOllamaChatPayload('deepseek-ocr', [{ role: 'user', content: 'leggi' }], undefined, undefined, false);

    assert.equal(textualPayload.think, false);
    assert.equal(textualPayload.stream, false);
    assert.equal(textualPayload.keep_alive, '30m');
    assert.equal(textualPayload.options.temperature, 0.4);
    assert.equal(textualPayload.options.num_predict, 512);
    assert.equal(textualPayload.options.num_ctx, 8192);
    assert.equal(textualPayload.format, 'json');
    assert.equal('format' in ocrPayload, false);
    assert.equal('think' in ocrPayload, false);
    assert.equal('num_ctx' in ocrPayload.options, false);
});

for (const serverVersion of ['0.32.5', '0.40.4', '0.40.5', '0.40.6', '0.40.16', '0.40.18']) test(`attesta ${serverVersion} e invoca la chat sullo stesso loopback canonico`, async (t) => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const localModel = {
        name: 'qwen-local:latest',
        model: 'qwen-local:latest',
        size: 1024,
        digest: 'sha256:synthetic',
    };
    globalThis.fetch = (async (input, init) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.endsWith('/api/version')) return Response.json({ version: serverVersion });
        if (url.endsWith('/api/tags')) return Response.json({ models: [localModel] });
        if (url.endsWith('/api/show')) return Response.json({ details: { format: 'gguf' } });
        if (url.endsWith('/api/generate')) return Response.json({ model: localModel.model });
        if (url.endsWith('/api/ps')) return Response.json({ models: [localModel] });
        if (url.endsWith('/api/chat')) {
            return Response.json({
                model: localModel.model,
                message: { content: 'risposta sintetica' },
            });
        }
        return new Response(null, { status: 404 });
    }) as typeof fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const adapter = new OllamaProviderAdapter({
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen-local',
        chatTimeoutMs: 1000,
    });
    /* inspect the serialized request at the fake transport boundary. */
    const result = await adapter.chat([{ role: 'user', content: 'fixture sintetica' }], undefined, 1400, { responseFormat: 'document_synthesis_v2', numCtx: 16_384 });
    const preload = JSON.parse(String(calls.find(({ url }) => url.endsWith('/api/generate'))?.init?.body));
    assert.deepEqual(preload, { model: localModel.model, keep_alive: '30m', options: { num_ctx: 16_384 } });

    const payload = JSON.parse(String(calls.find(({ url }) => url.endsWith('/api/chat'))?.init?.body));
    assert.deepEqual(payload.format, DOCUMENT_SYNTHESIS_V2_JSON_SCHEMA);
    assert.equal(typeof payload.format, 'object');
    assert.equal(payload.options.num_predict, 1400);
    assert.equal(payload.options.temperature, 0.4);
    assert.equal(payload.format.properties.output.properties.schemaVersion.const, 'mediflow.ai.extract.v1');
    assert.equal(payload.format.properties.output.required.includes('schemaVersion'), true);
    assert.equal(result.content, 'risposta sintetica');
    assert.equal(calls.length, 6);
    assert.equal(calls.every(({ url }) => url.startsWith('http://127.0.0.1:11434/')), true);
    assert.equal(calls.slice(0, 5).some(({ init }) => String(init?.body).includes('messages')), false);
    assert.equal(JSON.parse(String(calls[5]?.init?.body)).model, localModel.model);
    assert.equal(String(calls[5]?.init?.body).includes('fixture sintetica'), true);
    for (const numCtx of [32_768, 42, undefined]) {
        calls.length = 0;
        await adapter.chat([{ role: 'user', content: 'fixture sintetica' }], undefined, 1400, numCtx === undefined ? {} : { numCtx });
        const load = JSON.parse(String(calls[3]?.init?.body));
        assert.deepEqual(load, {
            model: localModel.model, keep_alive: '30m',
            ...(numCtx === 32_768 ? { options: { num_ctx: numCtx } } : {}),
        });
    }
});

test('non espone il pull modelli nella lane local-only', () => {
    const adapter = new OllamaProviderAdapter({
        baseUrl: 'http://127.0.0.1:11434',
        model: 'qwen-local',
        chatTimeoutMs: 1000,
    });

    assert.equal(adapter.capabilities.pull, false);
    assert.equal('pullModel' in adapter, false);
});

test('distingue il timeout dall annullamento utente', async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    })) as typeof fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const timeoutAdapter = new OllamaProviderAdapter({
        baseUrl: 'http://127.0.0.1:11434',
        model: 'qwen',
        chatTimeoutMs: 1,
    });
    await assert.rejects(
        () => timeoutAdapter.chat([{ role: 'user', content: 'ciao' }]),
        /Timeout del provider AI dopo 0s\. Verifica che il modello sia caricato e riprova\./,
    );

    const controller = new AbortController();
    const userAbortAdapter = new OllamaProviderAdapter({
        baseUrl: 'http://127.0.0.1:11434',
        model: 'qwen',
        chatTimeoutMs: 1000,
    });
    const request = userAbortAdapter.chat([{ role: 'user', content: 'ciao' }], controller.signal);
    controller.abort(new Error('annullamento utente'));
    await assert.rejects(request, /annullamento utente/);
});

test('only the internal DS name selects a static schema independent of message content', () => {
    const first = buildOllamaChatPayload('qwen', [{ role: 'user', content: 'synthetic one' }], 1400, { responseFormat: 'document_synthesis_v2' });
    const second = buildOllamaChatPayload('qwen', [{ role: 'user', content: 'synthetic two' }], 1400, { responseFormat: 'document_synthesis_v2' });
    assert.strictEqual(first.format, DOCUMENT_SYNTHESIS_V2_JSON_SCHEMA);
    assert.strictEqual(first.format, second.format);
    const arbitrary = { type: 'object', properties: { injected: { type: 'string' } } };
    const invalid = buildOllamaChatPayload('qwen', [], 1400, { responseFormat: arbitrary as unknown as 'json' });
    assert.equal('format' in invalid, false);
    assert.equal(buildOllamaChatPayload('qwen', [], 1400, { responseFormat: 'json' }).format, 'json');
});

test('source ids only narrow the smart import schema to an enum of those ids', () => {
    const ids = ['source.local.1', 'source.local.2'];
    const narrowed = buildOllamaChatPayload('qwen', [], 2048, { responseFormat: 'smart_import', sourceIds: ids }).format as typeof SMART_IMPORT_JSON_SCHEMA;
    const diagnosis = (narrowed.properties.data as typeof SMART_IMPORT_JSON_SCHEMA).properties.diagnoses as { items: { properties: Record<string, unknown> } };
    assert.deepEqual(diagnosis.items.properties.sourceId, { type: 'string', enum: ids });
    // La forma resta quella statica: cambia solo il vincolo su sourceId.
    assert.equal(JSON.stringify(narrowed).replaceAll(JSON.stringify({ type: 'string', enum: ids }), JSON.stringify({ type: 'string', minLength: 1, maxLength: 80 })), JSON.stringify(SMART_IMPORT_JSON_SCHEMA));
    // Senza id validi, o per un altro formato, nulla cambia.
    for (const sourceIds of [[], ['x'.repeat(81)], Array.from({ length: 33 }, (_, index) => `s${index}`)]) {
        assert.strictEqual(buildOllamaChatPayload('qwen', [], 2048, { responseFormat: 'smart_import', sourceIds }).format, SMART_IMPORT_JSON_SCHEMA);
    }
    assert.strictEqual(buildOllamaChatPayload('qwen', [], 2048, { responseFormat: 'smart_import' }).format, SMART_IMPORT_JSON_SCHEMA);
    assert.strictEqual(buildOllamaChatPayload('qwen', [], 1400, { responseFormat: 'document_synthesis_v2', sourceIds: ids }).format, DOCUMENT_SYNTHESIS_V2_JSON_SCHEMA);
    assert.equal(buildOllamaChatPayload('qwen', [], 1400, { responseFormat: 'json', sourceIds: ids }).format, 'json');
});
