import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createDocumentSynthesisPreviewHttpHandler,
} from './document-synthesis-production-http.ts';
import { serializeDocumentSynthesisPreviewWire } from './document-synthesis-preview-wire.ts';

function request(body: unknown, events: string[]): Request {
    return { json: async () => { events.push('body'); return body; } } as Request;
}

test('authenticates before observing the preview request and fails closed on unserializable output', async () => {
    const events: string[] = [];
    const operation = Object.freeze({
        preview: async () => { events.push('preview'); return { status: 'available' as const, code: null, publication: {} }; },
    });
    const acquireOperation = async () => { events.push('auth'); return operation; };
    const preview = await createDocumentSynthesisPreviewHttpHandler({ acquireOperation, serialize: () => serializeDocumentSynthesisPreviewWire(null) })(request({ previewHandle: `dsp_${'2'.repeat(32)}` }, events));
    assert.equal(preview.status, 503);
    assert.deepEqual(events, ['auth', 'body', 'preview']);
});

test('denies before body observation when authentication is unavailable', async () => {
    let reads = 0;
    const handler = createDocumentSynthesisPreviewHttpHandler({ acquireOperation: async () => null });
    const response = await handler({ json: async () => { reads += 1; return { previewHandle: `dsp_${'2'.repeat(32)}` }; } } as Request);
    assert.equal(response.status, 401);
    assert.equal(reads, 0);
});

test('a model answer rejected twice keeps its own code instead of operation_unavailable', async () => {
    for (const [code, status, wire] of [['model_response_invalid', 502, 'model_response_invalid'], ['provider_timeout', 503, 'operation_unavailable']] as const) {
        const handler = createDocumentSynthesisPreviewHttpHandler({ acquireOperation: async () => Object.freeze({
            preview: async () => ({ status: 'denied' as const, code, publication: null }),
        }) });
        const response = await handler(request({ previewHandle: `dsp_${'2'.repeat(32)}` }, []));
        assert.equal(response.status, status, code);
        assert.deepEqual(await response.json(), { error: 'Document Synthesis non disponibile.', code: wire });
    }
});
