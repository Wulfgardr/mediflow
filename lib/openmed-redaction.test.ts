import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildOpenMedUpstreamCall,
    normalizeOpenMedLabel,
    normalizeOpenMedResponse,
    parseSystemRedactionRequest,
    REDACTION_VERSION,
    resolveOpenMedRedactionConfig,
} from './openmed-redaction';

test('resolveOpenMedRedactionConfig prefers env override and clamps defaults', () => {
    const config = resolveOpenMedRedactionConfig(
        {
            baseUrl: 'http://127.0.0.1:9999',
            defaultLanguage: 'en',
            defaultMethod: 'replace',
            defaultConfidenceThreshold: '2',
        },
        {
            ...process.env,
            OPENMED_BASE_URL: 'http://127.0.0.1:18080',
            OPENMED_REDACTION_CONFIDENCE_THRESHOLD: '0.5',
        },
    );

    assert.equal(config.baseUrl, 'http://127.0.0.1:18080');
    assert.equal(config.defaultLanguage, 'en');
    assert.equal(config.defaultMethod, 'mask');
    assert.equal(config.defaultConfidenceThreshold, 0.5);
});

test('parseSystemRedactionRequest rejects invalid payloads and accepts minimal extract input', () => {
    assert.deepEqual(parseSystemRedactionRequest(null), {
        ok: false,
        error: 'JSON body required.',
    });

    assert.deepEqual(parseSystemRedactionRequest({ action: 'extract', text: '  ' }), {
        ok: false,
        error: 'Text is required.',
    });

    const parsed = parseSystemRedactionRequest({
        action: 'extract',
        text: 'Xdemo Zcase',
        confidenceThreshold: 0.4,
    });

    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.action, 'extract');
    assert.equal(parsed.value.text, 'Xdemo Zcase');
    assert.equal(parsed.value.confidenceThreshold, 0.4);
});

test('parseSystemRedactionRequest preserves leading whitespace for upstream offsets', () => {
    const parsed = parseSystemRedactionRequest({
        action: 'extract',
        text: '  Xdemo Zcase',
    });

    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.text, '  Xdemo Zcase');
});

test('normalizeOpenMedLabel compresses mixed upstream taxonomy to MediFlow types', () => {
    assert.equal(normalizeOpenMedLabel('FIRSTNAME'), 'person_name');
    assert.equal(normalizeOpenMedLabel('national_id'), 'national_id');
    assert.equal(normalizeOpenMedLabel('phone_number'), 'phone');
    assert.equal(normalizeOpenMedLabel('SECONDARYADDRESS'), 'street_address');
    assert.equal(normalizeOpenMedLabel('CITY'), 'city');
    assert.equal(normalizeOpenMedLabel('STATE'), 'state');
    assert.equal(normalizeOpenMedLabel('unexpected_label'), 'other');
});

test('buildOpenMedUpstreamCall and normalizeOpenMedResponse keep a stable redaction.v1 shape', () => {
    const config = resolveOpenMedRedactionConfig({
        baseUrl: 'http://127.0.0.1:18080',
        defaultLanguage: 'it',
        defaultConfidenceThreshold: '0.5',
    });

    const request = {
        action: 'deidentify' as const,
        text: 'Xdemo Zcase, CF CF_TEST_00001020',
    };

    const upstream = buildOpenMedUpstreamCall(request, config);
    assert.equal(upstream.pathname, '/pii/deidentify');
    assert.deepEqual(upstream.payload, {
        text: 'Xdemo Zcase, CF CF_TEST_00001020',
        lang: 'it',
        confidence_threshold: 0.5,
        method: 'mask',
    });

    const response = normalizeOpenMedResponse(request, config, {
        model_name: 'OpenMed/Test',
        deidentified_text: '[FIRSTNAME] [LASTNAME], CF [national_id]',
        pii_entities: [
            { text: 'Xdemo', label: 'FIRSTNAME', start: 0, end: 5, confidence: 0.98 },
            { text: 'CF_TEST_00001020', label: 'national_id', start: 17, end: 33, confidence: 0.93 },
            { text: 'TestCityE', label: 'CITY', confidence: 0.51 },
        ],
    });

    assert.equal(response.version, REDACTION_VERSION);
    assert.equal(response.provider, 'openmed');
    assert.equal(response.action, 'deidentify');
    assert.equal(response.language, 'it');
    assert.equal(response.method, 'mask');
    assert.equal(response.confidenceThreshold, 0.5);
    assert.equal(response.redactedText, '[FIRSTNAME] [LASTNAME], CF [national_id]');
    assert.equal(response.entityCount, 3);
    assert.deepEqual(response.entities.map((entity) => ({
        text: entity.text,
        type: entity.type,
        critical: entity.critical,
    })), [
        { text: 'Xdemo', type: 'person_name', critical: true },
        { text: 'CF_TEST_00001020', type: 'national_id', critical: true },
        { text: 'TestCityE', type: 'city', critical: false },
    ]);
});

test('normalizeOpenMedResponse preserves padded redacted text and original-space offsets', () => {
    const config = resolveOpenMedRedactionConfig({});
    const request = {
        action: 'deidentify' as const,
        text: '  Xdemo Zcase',
    };

    const upstream = buildOpenMedUpstreamCall(request, config);
    assert.equal(upstream.payload.text, '  Xdemo Zcase');

    const response = normalizeOpenMedResponse(request, config, {
        deidentified_text: '  [FIRSTNAME] [LASTNAME]',
        pii_entities: [
            { text: 'Xdemo', label: 'FIRSTNAME', start: 2, end: 7, confidence: 0.98 },
        ],
    });

    assert.equal(response.redactedText, '  [FIRSTNAME] [LASTNAME]');
    assert.equal(response.entities[0]?.start, 2);
    assert.equal(response.entities[0]?.end, 7);
});

/* The OpenMed endpoint receives patient text: a redirect from whatever answers on the allowed
   local port must never carry that text to another server. */
test('the redaction route never follows an OpenMed redirect, for the health check or for patient text', async (t) => {
    const http = await import('node:http');
    const { once } = await import('node:events');
    const elsewhereHits: string[] = [];
    const elsewhere = http.createServer((request, response) => {
        elsewhereHits.push(`${request.method} ${request.url}`);
        response.setHeader('content-type', 'application/json');
        response.end('{"status":"ok","entities":[]}');
    });
    elsewhere.listen(0, '127.0.0.1');
    await once(elsewhere, 'listening');
    t.after(() => elsewhere.close());
    const elsewherePort = (elsewhere.address() as { port: number }).port;
    const redirecting = http.createServer((request, response) => {
        response.writeHead(307, { location: `http://127.0.0.1:${elsewherePort}${request.url}` });
        response.end();
    });
    let listeningPort: string | null = null;
    for (const port of ['18080', '8888', '8080']) { // allowed by lib/local-target.ts
        try {
            redirecting.listen(Number(port), '127.0.0.1');
            await once(redirecting, 'listening');
            listeningPort = port;
            break;
        } catch { /* port in use on this machine: try the next allowed one */ }
    }
    if (!listeningPort) { t.skip('no allowed OpenMed port is free'); return; }
    t.after(() => redirecting.close());

    const previous = process.env.OPENMED_BASE_URL;
    process.env.OPENMED_BASE_URL = `http://127.0.0.1:${listeningPort}`;
    t.after(() => { if (previous === undefined) delete process.env.OPENMED_BASE_URL; else process.env.OPENMED_BASE_URL = previous; });
    const { getOrCreateLocalApiToken } = await import('./security/local-api-token');
    const route = await import('@/app/api/system/redaction/route');
    const headers = { 'x-mediflow-token': getOrCreateLocalApiToken(), 'content-type': 'application/json' };

    const health = await (await route.GET(new Request('http://127.0.0.1/api/system/redaction', { headers }))).json();
    assert.equal(health.available, false);
    const redaction = await route.POST(new Request('http://127.0.0.1/api/system/redaction', {
        method: 'POST', headers, body: JSON.stringify({ action: 'extract', text: 'Synthetic Patient' }),
    }));
    assert.notEqual(redaction.status, 200);
    assert.deepEqual(elsewhereHits, []);
});
