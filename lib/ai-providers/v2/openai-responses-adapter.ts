import { IS_PROXY, dataRecord } from './provider-adapter-guards';
import {
    createOfficialApiExecutorV2, type OfficialApiErrorCodeV2, type OfficialApiExecutionInputV2,
    type OfficialApiExecutionV2, type OfficialApiParsedResponse, type OfficialApiTransportRequestV2,
} from './official-api-execution';
import type { ProviderHeaderInjectorV2 } from './provider-secret-broker';
export const OPENAI_RESPONSES_V2_TARGET = 'openai.responses.v1.official_api' as const;
const RESPONSE_KEYS = ['id', 'object', 'created_at', 'status', 'background', 'completed_at', 'conversation', 'error',
    'incomplete_details', 'instructions', 'max_output_tokens', 'max_tool_calls', 'metadata', 'model', 'output',
    'parallel_tool_calls', 'previous_response_id', 'prompt', 'prompt_cache_key', 'prompt_cache_options', 'reasoning',
    'safety_identifier', 'service_tier', 'store', 'temperature', 'text', 'tool_choice', 'tools', 'top_p', 'truncation',
    'usage', 'user'] as const;
const MESSAGE_KEYS = ['id', 'type', 'status', 'role', 'content'] as const;
const REASONING_KEYS = ['id', 'summary', 'type', 'content', 'encrypted_content', 'status'] as const;
const OUTPUT_ITEM_KEYS = ['id', 'type', 'status', 'role', 'content', 'summary', 'encrypted_content'] as const;
const CONTENT_KEYS = ['type', 'text', 'annotations', 'logprobs'] as const;
const USAGE_KEYS = ['input_tokens', 'input_tokens_details', 'output_tokens', 'output_tokens_details', 'total_tokens'] as const;
const HEADERS_DELETE = Headers.prototype.delete;
export type OpenAIResponsesV2ErrorCode = OfficialApiErrorCodeV2;
export class OpenAIResponsesV2Error extends Error {
    constructor(public readonly code: OpenAIResponsesV2ErrorCode) {
        super(`OpenAI Responses v2 rejected: ${code}`); this.name = 'OpenAIResponsesV2Error';
    }
}
export type OpenAIResponsesTransportRequestV2 = OfficialApiTransportRequestV2<typeof OPENAI_RESPONSES_V2_TARGET, Headers>;
export type OpenAIResponsesTransportV2 = (request: OpenAIResponsesTransportRequestV2) => Promise<unknown>;
export type OpenAIResponsesExecutionV2 = OfficialApiExecutionV2;
export type OpenAIResponsesExecutionInputV2 = OfficialApiExecutionInputV2<OpenAIResponsesTransportV2>;
function read(source: Record<string, unknown>, keys: readonly string[]): unknown[] | null {
    try { return keys.map((key) => source[key]); } catch { return null; }
}
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function createHeaders(inject: ProviderHeaderInjectorV2): Readonly<{ headers: Headers; clear(): void }> {
    if (typeof inject !== 'function' || IS_PROXY(inject)) throw new Error('header');
    const values = new Map<string, string>([
        ['content-type', 'application/json'], ['user-agent', 'MediFlow/0.8.5 provider-v2'],
    ]);
    let active = true;
    const sink = Object.freeze({ set(name: string, value: string) {
        if (!active || name.toLowerCase() !== 'authorization' || values.has('authorization')) throw new Error('header');
        values.set('authorization', value);
    } });
    try { inject(sink); }
    catch (error) { active = false; values.clear(); throw error; }
    if (!/^Bearer [\x21-\x7e]{16,4096}$/u.test(values.get('authorization') ?? '')) {
        active = false; values.clear(); throw new Error('header');
    }
    let headers: Headers;
    try { headers = new Headers(Array.from(values)); }
    catch (error) { active = false; values.clear(); throw error; }
    return Object.freeze({ headers, clear() {
        if (!active) return;
        active = false; values.clear();
        for (const name of ['authorization', 'content-type', 'user-agent']) {
            try { Reflect.apply(HEADERS_DELETE, headers, [name]); } catch { continue; }
        }
    } });
}
function parseResponse(body: string, model: string): OfficialApiParsedResponse | null {
    let value: unknown;
    try { value = JSON.parse(body); } catch { return null; }
    const source = dataRecord(value, RESPONSE_KEYS, ['id', 'object', 'status', 'model', 'output', 'usage']);
    if (!source) return null;
    const values = read(source, ['id', 'object', 'status', 'model', 'output', 'usage']); if (!values) return null;
    const [id, object, status, responseModel, output, usageValue] = values;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id)
        || object !== 'response' || status !== 'completed' || responseModel !== model
        || !Array.isArray(output) || output.length === 0) return null;
    let message: Record<string, unknown> | null = null;
    for (const item of output) {
        const candidate = dataRecord(item, OUTPUT_ITEM_KEYS, ['type']); if (!candidate) return null;
        if (candidate.type === 'reasoning') {
            const reasoning = dataRecord(item, REASONING_KEYS, ['id', 'summary', 'type']);
            if (!reasoning || typeof reasoning.id !== 'string' || !Array.isArray(reasoning.summary)
                || (reasoning.status !== undefined && reasoning.status !== 'completed')) return null;
        } else {
            if (candidate.type !== 'message' || message) return null;
            message = dataRecord(item, MESSAGE_KEYS, MESSAGE_KEYS); if (!message) return null;
        }
    }
    if (!message) return null;
    const messageValues = read(message, MESSAGE_KEYS); if (!messageValues) return null;
    const [, type, messageStatus, role, content] = messageValues;
    if (type !== 'message' || messageStatus !== 'completed' || role !== 'assistant'
        || !Array.isArray(content) || content.length !== 1) return null;
    const part = dataRecord(content[0], CONTENT_KEYS, ['type', 'text', 'annotations']); if (!part) return null;
    const partValues = read(part, ['type', 'text', 'annotations']); if (!partValues) return null;
    const [partType, text, annotations] = partValues;
    const usage = dataRecord(usageValue, USAGE_KEYS, USAGE_KEYS); if (!usage) return null;
    const usageValues = read(usage, ['input_tokens', 'output_tokens', 'total_tokens']); if (!usageValues) return null;
    const [tokensIn, tokensOut, totalTokens] = usageValues;
    if (partType !== 'output_text' || typeof text !== 'string' || text.length === 0 || !Array.isArray(annotations)
        || !nonnegative(tokensIn) || !nonnegative(tokensOut) || !nonnegative(totalTokens)
        || totalTokens !== tokensIn + tokensOut) return null;
    return { id, text, tokensIn, tokensOut };
}

export const executeOpenAIResponsesV2: (inputValue: OpenAIResponsesExecutionInputV2) => Promise<OpenAIResponsesExecutionV2> = createOfficialApiExecutorV2({
    providerId: 'openai', target: OPENAI_RESPONSES_V2_TARGET,
    error: (code) => new OpenAIResponsesV2Error(code),
    createHeaders, parseResponse,
    body: (model, input) => JSON.stringify({ model, input, store: false, background: false }),
});
