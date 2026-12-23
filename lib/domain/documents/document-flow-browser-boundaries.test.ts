/* real browser adapters, wholly synthetic HTTP fixtures. Not live-route/host qualification. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { requestAnyDocLocalExtractionPreview } from './anydoc-local-extraction-client.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const attachmentId = 'synthetic-file/uno';
function extraction() {
    const markdown = 'Documento interamente inventato per il test: la sfera è blu.';
    return {
        schemaVersion: 'mediflow.anydoc_local_extraction.v1',
        provenance: { attachmentId, sourceSha256: sha('synthetic source'), byteLength: 16 },
        receipt: { receiptId: sha('synthetic receipt'), parser: 'anydoc-local', outcome: 'extracted', sourceSha256: sha('synthetic source'),
            sourceByteLength: 16, markdownSha256: sha(markdown), markdownByteLength: Buffer.byteLength(markdown) },
        review: 'required', writes: 0, apply: 'none', status: 'extracted', markdown, candidateUse: 'review_only',
    };
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('explicit extraction uses the real attachment route, no body, no cache and validates the UTF-8 digest', async () => {
    const value = extraction(); let calls = 0; const controller = new AbortController();
    const request: typeof fetch = async (input, init) => {
        calls += 1;
        assert.equal(input, '/api/attachments/synthetic-file%2Funo/local-extraction');
        assert.equal(init?.method, 'POST'); assert.equal(init?.cache, 'no-store');
        assert.equal(init?.body, undefined); assert.equal(init?.signal, controller.signal);
        return response(value);
    };
    const result = await requestAnyDocLocalExtractionPreview(attachmentId, request, controller.signal);
    assert.equal(result?.status, 'available'); assert.equal(result?.markdown, value.markdown);
    assert.equal(calls, 1);
});

for (const violation of ['digest', 'source', 'write', 'apply', 'review', 'extra-key', 'non-canonical'] as const) {
    test(`extraction refuses ${violation} without manufacturing a usable preview`, async () => {
        const value: Record<string, unknown> = extraction();
        if (violation === 'digest') value.markdown = 'different synthetic text';
        if (violation === 'source') (value.provenance as { attachmentId: string }).attachmentId = 'other-synthetic-source';
        if (violation === 'write') value.writes = 1;
        if (violation === 'apply') value.apply = 'automatic';
        if (violation === 'review') value.review = 'optional';
        if (violation === 'extra-key') value.extra = true;
        const request: typeof fetch = async () => violation === 'non-canonical'
            ? new Response(JSON.stringify(value, null, 2)) : response(value);
        assert.equal(await requestAnyDocLocalExtractionPreview(attachmentId, request), null);
    });
}

test('extraction cancellation discards even an otherwise valid late response', async () => {
    const controller = new AbortController();
    const request: typeof fetch = async () => { controller.abort(); return response(extraction()); };
    assert.equal(await requestAnyDocLocalExtractionPreview(attachmentId, request, controller.signal), null);
});

test('extraction unavailable response and abort before start never retry', async () => {
    let calls = 0;
    const request: typeof fetch = async () => { calls += 1; return response({ code: 'unsupported_local_extraction' }, 409); };
    assert.equal(await requestAnyDocLocalExtractionPreview(attachmentId, request), null);
    const controller = new AbortController(); controller.abort();
    assert.equal(await requestAnyDocLocalExtractionPreview(attachmentId, request, controller.signal), null);
    assert.equal(calls, 1);
});
