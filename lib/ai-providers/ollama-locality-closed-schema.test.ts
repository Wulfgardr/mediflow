import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { ollamaLocalityErrorResponse } from './ollama-locality-response';
import { attestLocalOllamaModel, OllamaLocalityError, ollamaLocalityRule, SUPPORTED_OLLAMA_LOCALITY_VERSIONS } from './ollama-locality.ts';
import { OLLAMA_LICENSE_LAYERS_MAX, type OllamaSchemaEndpoint } from './ollama-response-schema.ts';

type Json = Record<string, unknown>;
type Recorded = Readonly<Record<OllamaSchemaEndpoint, Json>>;
const MODEL = 'qwen3.5:35b-a3b';
const recorded = (version: string, recordedWith: Partial<Record<OllamaSchemaEndpoint, string>> = {}): Recorded => Object.freeze(Object.fromEntries((['tags', 'show', 'ps'] as const).map((endpoint) => [endpoint,
    JSON.parse(readFileSync(new URL(`./fixtures/ollama/${recordedWith[endpoint] ?? version}/${endpoint}.json`, import.meta.url), 'utf8')) as Json])) as Recorded);
const REAL = {
    '0.40.16': recorded('0.40.16'),
    '0.40.18': recorded('0.40.18'),
    '0.40.22': recorded('0.40.22', { ps: '0.40.18' }),
} as const;
const clone = (responses: Recorded): Record<OllamaSchemaEndpoint, Json> => structuredClone(responses) as Record<OllamaSchemaEndpoint, Json>;

function serve(t: TestContext, serverVersion: string, responses: Recorded) {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
        const url = String(input); calls.push(url);
        if (url.endsWith('/api/version')) return Response.json({ version: serverVersion });
        if (url.endsWith('/api/tags')) return Response.json(responses.tags);
        if (url.endsWith('/api/show')) return Response.json(responses.show);
        if (url.endsWith('/api/generate')) return Response.json({ model: MODEL, created_at: '2026-11-26T09:51:17.890189Z', response: '', done: true, done_reason: 'load' });
        if (url.endsWith('/api/ps')) return Response.json(responses.ps);
        throw new Error(`unexpected ${url}`);
    });
    return calls;
}

const deniedFor = (serverVersion: string, endpoint: OllamaSchemaEndpoint, field: string) => (error: unknown) => {
    assert.ok(error instanceof OllamaLocalityError);
    assert.equal(error.code, 'provider_field_unknown');
    assert.equal(error.versionMismatch, undefined);
    assert.deepEqual(error.unknownField, { serverVersion, endpoint, field });
    return true;
};

for (const [version, responses] of Object.entries(REAL)) test(`le risposte reali registrate di Ollama ${version} attestano il modello locale`, async (t) => {
    const calls = serve(t, version, responses);
    const attestation = await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL);
    assert.equal(attestation.serverVersion, version);
    assert.equal(attestation.digest, '26025611beeb3fe9e4850b1fdae686bebba7cdfa7f13ddb04955f19872ee022a');
    assert.equal(calls.length, 5);
    assert.equal(ollamaLocalityRule(version), version === '0.40.22' ? '0.40.20' : '0.40.16');
});

type Injection = Readonly<{ endpoint: OllamaSchemaEndpoint; field: string; inject(responses: Record<OllamaSchemaEndpoint, Json>): void }>;
const first = (value: unknown) => (value as Json[])[0];
const INJECTIONS: readonly Injection[] = [
    { endpoint: 'tags', field: '""', inject: (r) => { r.tags[''] = 'remote'; } },
    { endpoint: 'tags', field: 'models[].name:non_scalar', inject: (r) => { first(r.tags.models).name = { routing: 'remote' }; } },
    { endpoint: 'tags', field: 'routing', inject: (r) => { r.tags.routing = 'remote'; } },
    { endpoint: 'tags', field: 'models[].routing', inject: (r) => { first(r.tags.models).routing = 'remote'; } },
    { endpoint: 'tags', field: 'models[].details.routing', inject: (r) => { (first(r.tags.models).details as Json).routing = 'remote'; } },
    { endpoint: 'tags', field: 'models[].capabilities[]=cloud', inject: (r) => { (first(r.tags.models).capabilities as string[]).push('cloud'); } },
    { endpoint: 'tags', field: 'models[].details:non_object', inject: (r) => { first(r.tags.models).details = 'remote'; } },
    { endpoint: 'show', field: 'routing', inject: (r) => { r.show.routing = 'remote'; } },
    { endpoint: 'show', field: 'details.routing', inject: (r) => { (r.show.details as Json).routing = 'remote'; } },
    { endpoint: 'show', field: 'thinking.routing', inject: (r) => { (r.show.thinking as Json).routing = 'remote'; } },
    { endpoint: 'show', field: 'capabilities[]=cloud', inject: (r) => { (r.show.capabilities as string[]).push('cloud'); } },
    { endpoint: 'show', field: 'messages[].routing', inject: (r) => { r.show.messages = [{ role: 'system', content: 'synthetic', routing: 'remote' }]; } },
    { endpoint: 'show', field: 'thinking.values[]:non_scalar', inject: (r) => { (r.show.thinking as Json).values = [{ routing: 'remote' }]; } },
    { endpoint: 'show', field: 'capabilities[]:non_string', inject: (r) => { r.show.capabilities = [{ toString: 'remote' }]; } },
    { endpoint: 'show', field: 'messages[].tool_calls[].routing', inject: (r) => { r.show.messages = [{ tool_calls: [{ routing: 'remote' }] }]; } },
    { endpoint: 'show', field: 'messages[].tool_calls[].function.routing', inject: (r) => { r.show.messages = [{ tool_calls: [{ function: { routing: 'remote' } }] }]; } },
    { endpoint: 'show', field: 'tensors[].routing', inject: (r) => { r.show.tensors = [{ name: 'synthetic', type: 'F16', shape: [1], routing: 'remote' }]; } },
    { endpoint: 'show', field: 'manifests[].routing', inject: (r) => { r.show.manifests = [{ digest: 'sha256:synthetic', runner: 'mlx', routing: 'remote' }]; } },
    { endpoint: 'show', field: 'messages:non_array', inject: (r) => { r.show.messages = { role: 'system' }; } },
    { endpoint: 'ps', field: 'routing', inject: (r) => { r.ps.routing = 'remote'; } },
    { endpoint: 'ps', field: 'models[].routing', inject: (r) => { first(r.ps.models).routing = 'remote'; } },
    { endpoint: 'ps', field: 'models[].details.routing', inject: (r) => { (first(r.ps.models).details as Json).routing = 'remote'; } },
];

for (const [version, responses] of Object.entries(REAL)) for (const injection of INJECTIONS) test(`${version} nega il campo sconosciuto ${injection.field} in /api/${injection.endpoint}`, async (t) => {
    const altered = clone(responses); injection.inject(altered);
    const calls = serve(t, version, altered);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), deniedFor(version, injection.endpoint, injection.field));
    assert.equal(calls.length, { tags: 2, show: 3, ps: 5 }[injection.endpoint]);
    assert.equal(calls.some((url) => url.endsWith('/api/generate')), injection.endpoint === 'ps');
});

test('i metadati del modello e i testi del Modelfile restano aperti: non decidono l’instradamento', async (t) => {
    const altered = clone(REAL['0.40.18']);
    (altered.show.model_info as Json)['synthetic.remote_host'] = 'remote.invalid';
    altered.show.modelfile = `${String(altered.show.modelfile)}\n# remote_host remote.invalid`;
    serve(t, '0.40.18', altered);
    assert.equal((await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL)).serverVersion, '0.40.18');
});

test('i marker remoti noti restano negati come modello non locale anche con lo schema chiuso', async (t) => {
    const altered = clone(REAL['0.40.18']); altered.show.remote_host = 'remote.invalid';
    serve(t, '0.40.18', altered);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL),
        (error) => error instanceof OllamaLocalityError && error.code === 'model_not_local');
});

for (const selection of ['matching', 'different', 'missing', 'ambiguous'] as const) test(`show manifests must identify the catalog digest: ${selection}`, async (t) => {
    const responses = clone(REAL['0.40.18']);
    const digest = first(responses.tags.models).digest;
    const selected = { digest: `sha256:${digest}`, selected: true };
    const other = { digest: `sha256:${'0'.repeat(64)}`, selected: false };
    responses.show.manifests = [
        { ...selected, selected: selection === 'matching' || selection === 'ambiguous' },
        { ...other, selected: selection === 'different' || selection === 'ambiguous' },
    ];
    const calls = serve(t, '0.40.18', responses);
    const attest = attestLocalOllamaModel('http://127.0.0.1:11434', MODEL);
    if (selection === 'matching') assert.equal((await attest).digest, digest);
    else {
        await assert.rejects(attest, (error) => error instanceof OllamaLocalityError && error.code === 'model_not_local');
        assert.equal(calls.length, 3);
    }
});

for (const version of ['0.40.17', '0.40.19', '0.40.25', '0.40.180', '0.40.16000', '0.41.0', '0.42.7', '1.0.0', '1.40.18', '2.7.3']) test(`la versione ${version} con lo schema noto passa, con un campo nuovo no`, async (t) => {
    serve(t, version, REAL['0.40.18']);
    assert.equal((await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL)).serverVersion, version);
    t.mock.restoreAll();
    const altered = clone(REAL['0.40.18']); altered.show.cloud_route = 'remote';
    serve(t, version, altered);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), deniedFor(version, 'show', 'cloud_route'));
});

for (const version of ['0.40.15', '0.40.7', '0.39.99', '0.40.18-rc0', '0.40.18+build', '0.40.016', '0.40.18\n', '0.40.', '01.0.0', '1.00.0', '2.4.01', '0.32.05', '0.32.5-rc0', '0.32.5+build', '1.0.0\u0000', '0.32.5\n', '1.0.0\n', '1.0.0-beta', '1.0.0+build']) test(`la versione fuori intervallo ${version} resta negata prima delle risposte`, async (t) => {
    const calls = serve(t, version, REAL['0.40.18']);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), (error) => {
        assert.ok(error instanceof OllamaLocalityError);
        assert.equal(error.code, 'provider_version_unsupported');
        assert.deepEqual(error.versionMismatch, { serverVersion: version, supportedVersions: SUPPORTED_OLLAMA_LOCALITY_VERSIONS });
        assert.equal(error.unknownField, undefined);
        return true;
    });
    assert.equal(calls.length, 1);
});

for (const version of ['0.32.5', '0.33.3', '0.34.2', '0.40.4', '0.40.5', '0.40.6']) test(`la versione osservata ${version} resta ammessa come prima, senza schema chiuso`, async (t) => {
    const altered = clone(REAL['0.40.16']); altered.show.routing = 'synthetic';
    serve(t, version, altered);
    assert.equal(ollamaLocalityRule(version), 'observed_version');
    assert.equal((await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL)).serverVersion, version);
});

test('la risposta condivisa distingue il campo sconosciuto dalla versione non ammessa', async () => {
    const unknownField = { serverVersion: '0.40.25', endpoint: 'show', field: 'cloud_route' } as const;
    const response = ollamaLocalityErrorResponse(new OllamaLocalityError('provider_field_unknown', undefined, unknownField))!;
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'Ollama local-only policy blocked the request', code: 'provider_field_unknown', unknownField });
});

test('il nome del campo riportato è ripulito e limitato', async (t) => {
    const altered = clone(REAL['0.40.18']); altered.show[`<img src=x>${'a'.repeat(200)}`] = 1;
    serve(t, '0.40.18', altered);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), (error) => {
        assert.ok(error instanceof OllamaLocalityError && error.unknownField);
        assert.equal(error.unknownField.field, `?img?src?x?${'a'.repeat(37)}`);
        return true;
    });
});

test('la show registrata di Ollama 0.40.22 porta i livelli di licenza coerenti con license', () => {
    const show = REAL['0.40.22'].show;
    const layers = show.licenses;
    assert.ok(Array.isArray(layers) && layers.length > 0);
    assert.equal(layers.join('\n'), show.license);
    assert.equal(Object.hasOwn(REAL['0.40.18'].show, 'licenses'), false);
});

for (const version of ['0.40.20', '0.40.21', '0.40.22', '0.40.23', '0.41.0', '1.0.0']) test(`${version} ammette licenses e serving_context_length validi in /api/show`, async (t) => {
    assert.equal(ollamaLocalityRule(version), '0.40.20');
    const responses = clone(REAL['0.40.22']); responses.show.serving_context_length = 32768;
    serve(t, version, responses);
    assert.equal((await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL)).serverVersion, version);
});

for (const version of ['0.40.16', '0.40.17', '0.40.18', '0.40.19']) for (const field of ['licenses', 'serving_context_length'] as const) test(`${version} nega ${field}, che il suo formato non prevede`, async (t) => {
    assert.equal(ollamaLocalityRule(version), '0.40.16');
    const responses = clone(REAL['0.40.22']);
    if (field === 'licenses') delete responses.show.serving_context_length; else { delete responses.show.licenses; responses.show.serving_context_length = 32768; }
    const calls = serve(t, version, responses);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), deniedFor(version, 'show', field));
    assert.equal(calls.some((url) => url.endsWith('/api/generate')), false);
});

for (const [version, rule] of [['0.32.5', 'observed_version'], ['0.40.6', 'observed_version'], ['0.40.15', null], ['0.40.18-rc0', null], ['0.40.22+build', null], ['0.40.160', '0.40.20'], ['0.41.19', '0.40.20'], ['1.40.17', '0.40.20']] as const) test(`${version} non ha il formato di show della 0.40.16`, () => {
    assert.equal(ollamaLocalityRule(version), rule);
});

const LICENSE = String(REAL['0.40.22'].show.license);
const INVALID_SHOW_VALUES: readonly Readonly<{ name: string; field: 'licenses' | 'serving_context_length'; alter(show: Json): void }>[] = [
    { name: 'licenses non lista', field: 'licenses', alter: (show) => { show.licenses = LICENSE; } },
    { name: 'licenses nulla', field: 'licenses', alter: (show) => { show.licenses = null; } },
    { name: 'licenses vuota', field: 'licenses', alter: (show) => { show.licenses = []; } },
    { name: 'licenses con un numero', field: 'licenses', alter: (show) => { show.licenses = [1]; show.license = '1'; } },
    { name: 'licenses con un oggetto', field: 'licenses', alter: (show) => { show.licenses = [{ routing: 'remote' }]; } },
    { name: 'licenses diversa da license', field: 'licenses', alter: (show) => { show.licenses = ['MIT License']; } },
    { name: 'licenses con un livello in più', field: 'licenses', alter: (show) => { show.licenses = [LICENSE, 'remote']; } },
    { name: 'licenses senza license', field: 'licenses', alter: (show) => { delete show.license; } },
    { name: 'licenses vuota senza license', field: 'licenses', alter: (show) => {
        show.licenses = ['']; delete show.license;
    } },
    { name: 'licenses oltre il limite di livelli', field: 'licenses', alter: (show) => {
        const layers = Array.from({ length: OLLAMA_LICENSE_LAYERS_MAX + 1 }, () => 'MIT');
        show.licenses = layers; show.license = layers.join('\n');
    } },
    { name: 'serving_context_length testo', field: 'serving_context_length', alter: (show) => { show.serving_context_length = '32768'; } },
    { name: 'serving_context_length nullo', field: 'serving_context_length', alter: (show) => { show.serving_context_length = null; } },
    { name: 'serving_context_length zero', field: 'serving_context_length', alter: (show) => { show.serving_context_length = 0; } },
    { name: 'serving_context_length sotto 4', field: 'serving_context_length', alter: (show) => { show.serving_context_length = 3; } },
    { name: 'serving_context_length negativo', field: 'serving_context_length', alter: (show) => { show.serving_context_length = -32768; } },
    { name: 'serving_context_length decimale', field: 'serving_context_length', alter: (show) => { show.serving_context_length = 32768.5; } },
    { name: 'serving_context_length oltre il massimo del modello', field: 'serving_context_length', alter: (show) => { show.serving_context_length = 262145; } },
    { name: 'serving_context_length non intero sicuro', field: 'serving_context_length', alter: (show) => { show.serving_context_length = 2 ** 53; } },
    { name: 'serving_context_length oggetto', field: 'serving_context_length', alter: (show) => { show.serving_context_length = { routing: 'remote' }; } },
    { name: 'serving_context_length senza massimo del modello', field: 'serving_context_length', alter: (show) => {
        show.serving_context_length = 32768; delete Object(show.model_info)['qwen3_5_moe.context_length'];
    } },
    { name: 'serving_context_length con architettura in una lista', field: 'serving_context_length', alter: (show) => {
        show.serving_context_length = 32768; Object(show.model_info)['general.architecture'] = ['qwen3_5_moe'];
    } },
    { name: 'serving_context_length senza architettura', field: 'serving_context_length', alter: (show) => {
        show.serving_context_length = 32768; delete Object(show.model_info)['general.architecture'];
    } },
];

for (const version of ['0.40.20', '0.40.22', '1.0.0']) for (const invalid of INVALID_SHOW_VALUES) test(`${version} nega ${invalid.name} prima del precaricamento`, async (t) => {
    const responses = clone(REAL['0.40.22']); invalid.alter(responses.show);
    const calls = serve(t, version, responses);
    await assert.rejects(attestLocalOllamaModel('http://127.0.0.1:11434', MODEL), deniedFor(version, 'show', `${invalid.field}:invalid`));
    assert.equal(calls.length, 3);
});

test('serving_context_length uguale al massimo del modello e il minimo di 4 sono ammessi', async (t) => {
    for (const value of [4, 262144]) {
        const responses = clone(REAL['0.40.22']); responses.show.serving_context_length = value;
        serve(t, '0.40.22', responses);
        assert.equal((await attestLocalOllamaModel('http://127.0.0.1:11434', MODEL)).serverVersion, '0.40.22');
        t.mock.restoreAll();
    }
});
