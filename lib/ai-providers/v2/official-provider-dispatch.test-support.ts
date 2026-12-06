import * as asyncHooks from 'node:async_hooks';
import * as nodeCrypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as nodeUtil from 'node:util';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import ts from 'typescript';
import type { AnthropicMessagesExecutionInputV2, AnthropicMessagesTransportV2, AnthropicMessagesV2Error as AnthropicError } from './anthropic-messages-adapter.ts';
import type { OfficialProviderExecution } from './official-provider-dispatch.ts';
import type { OpenAIResponsesExecutionInputV2, OpenAIResponsesTransportV2, OpenAIResponsesV2Error as OpenAIError } from './openai-responses-adapter.ts';
import * as guards from './provider-adapter-guards.ts';
import * as profiles from './provider-instance-profile.ts';
import * as lifecycle from './provider-lifecycle.ts';
import * as policy from './provider-operation-policy.ts';
import * as qualified from './provider-qualified-models.ts';
import type { createProviderSecretBrokerV2, ProviderSecretBrokerV2Error as BrokerError } from './provider-secret-broker.ts';

const COPIED = new Set(['official-provider-dispatch', 'openai-responses-adapter', 'anthropic-messages-adapter',
    'openai-responses-official-transport', 'anthropic-messages-official-transport', 'provider-secret-broker']);
const SHARED: Readonly<Record<string, unknown>> = {
    'server-only': {}, 'node:async_hooks': asyncHooks, 'node:crypto': nodeCrypto, 'node:util': nodeUtil,
    './provider-adapter-guards': guards, './provider-instance-profile': profiles, './provider-lifecycle': lifecycle,
    './provider-operation-policy': policy, './provider-qualified-models': qualified,
};
const SEAM = '\nexports.createOfficialProviderSecretBroker = createOfficialProviderSecretBroker;'
    + '\nexports.createOfficialProviderTransport = createOfficialProviderTransport;'
    + '\nexports.executeOfficialProviderAdapter = executeOfficialProviderAdapter;\n';
const loaded = new Map<string, { exports: Record<string, unknown> }>();

function load(name: string): Record<string, unknown> {
    const cached = loaded.get(name);
    if (cached) return cached.exports;
    const copy = { exports: {} as Record<string, unknown> };
    loaded.set(name, copy);
    const file = new URL(`./${name}.ts`, import.meta.url);
    const source = readFileSync(file, 'utf8') + (name === 'official-provider-dispatch' ? SEAM : '');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const run = runInThisContext(`(function (module, exports, require) {${compiled}\n})`, { filename: fileURLToPath(file) }) as
        (module: unknown, exports: unknown, require: (key: string) => unknown) => void;
    run(copy, copy.exports, (key) => {
        const local = key.replace(/^\.\//u, '').replace(/\.ts$/u, '');
        if (key.startsWith('./') && COPIED.has(local)) return load(local);
        if (Object.hasOwn(SHARED, key)) return SHARED[key];
        throw new Error(`Import non previsto nella copia di prova del punto di invio: ${key}`);
    });
    return copy.exports;
}

type TransportFactory = {
    (provider: 'openai', factory: unknown): OpenAIResponsesTransportV2;
    (provider: 'anthropic', factory: unknown): AnthropicMessagesTransportV2;
};
type AdapterRun = {
    (provider: 'openai', input: OpenAIResponsesExecutionInputV2): Promise<OfficialProviderExecution>;
    (provider: 'anthropic', input: AnthropicMessagesExecutionInputV2): Promise<OfficialProviderExecution>;
};

const dispatch = load('official-provider-dispatch');

/** A private copy of the dispatch point with its adapters, transports and broker, holding its own title.
 * The product's adapters refuse this copy's title; only tests import it, and the owner test proves it. */
export const officialProviderSeam = Object.freeze({
    createOfficialProviderSecretBroker: dispatch.createOfficialProviderSecretBroker as (sources: unknown) => ReturnType<typeof createProviderSecretBrokerV2>,
    createOfficialProviderTransport: dispatch.createOfficialProviderTransport as TransportFactory,
    executeOfficialProviderAdapter: dispatch.executeOfficialProviderAdapter as AdapterRun,
    OpenAIResponsesV2Error: load('openai-responses-adapter').OpenAIResponsesV2Error as typeof OpenAIError,
    AnthropicMessagesV2Error: load('anthropic-messages-adapter').AnthropicMessagesV2Error as typeof AnthropicError,
    ProviderSecretBrokerV2Error: load('provider-secret-broker').ProviderSecretBrokerV2Error as typeof BrokerError,
});
