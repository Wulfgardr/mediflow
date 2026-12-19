import { IS_PROXY, dataRecord } from './provider-adapter-guards';
import {
    createOfficialApiExecutorV2, type OfficialApiErrorCodeV2, type OfficialApiExecutionInputV2,
    type OfficialApiExecutionV2, type OfficialApiParsedResponse, type OfficialApiTransportRequestV2,
} from './official-api-execution';
import type { ProviderHeaderInjectorV2 } from './provider-secret-broker';
export const ANTHROPIC_MESSAGES_V2_TARGET = 'anthropic.messages.v1.official_api' as const;
export const ANTHROPIC_MESSAGES_V2_VERSION = '2023-06-01' as const;
export const ANTHROPIC_MESSAGES_V2_MAX_TOKENS = 1_024 as const;

const RESPONSE_KEYS = ['id', 'type', 'role', 'model', 'content', 'stop_reason', 'stop_sequence', 'usage'] as const;
const CONTENT_KEYS = ['type', 'text'] as const;
const USAGE_KEYS = ['input_tokens', 'output_tokens'] as const;
export type AnthropicMessagesV2ErrorCode = OfficialApiErrorCodeV2;
export class AnthropicMessagesV2Error extends Error {
    constructor(public readonly code: AnthropicMessagesV2ErrorCode) {
        super(`Anthropic Messages v2 rejected: ${code}`); this.name = 'AnthropicMessagesV2Error';
    }
}
export type AnthropicMessagesHeadersV2 = Readonly<{ get(name: string): string | null }>;
export type AnthropicMessagesTransportRequestV2 = OfficialApiTransportRequestV2<typeof ANTHROPIC_MESSAGES_V2_TARGET, AnthropicMessagesHeadersV2>;
export type AnthropicMessagesTransportV2 = (request: AnthropicMessagesTransportRequestV2) => Promise<unknown>;
export type AnthropicMessagesExecutionV2 = OfficialApiExecutionV2;
export type AnthropicMessagesExecutionInputV2 = OfficialApiExecutionInputV2<AnthropicMessagesTransportV2>;

function parseResponse(body: string, model: string): OfficialApiParsedResponse | null {
    let value: unknown;
    try { value = JSON.parse(body); } catch { return null; }
    const response = dataRecord(value, RESPONSE_KEYS); if (!response) return null;
    const { id, type, role, model: responseModel, content, stop_reason: stopReason,
        stop_sequence: stopSequence, usage: usageValue } = response;
    if (typeof id !== 'string' || !/^msg_[a-zA-Z0-9._:-]{1,123}$/.test(id) || type !== 'message'
        || role !== 'assistant' || responseModel !== model || stopReason !== 'end_turn' || stopSequence !== null
        || !Array.isArray(content) || content.length !== 1) return null;
    const part = dataRecord(content[0], CONTENT_KEYS); const usage = dataRecord(usageValue, USAGE_KEYS);
    if (!part || part.type !== 'text' || typeof part.text !== 'string' || part.text.length === 0 || !usage
        || !Number.isSafeInteger(usage.input_tokens) || (usage.input_tokens as number) < 0
        || !Number.isSafeInteger(usage.output_tokens) || (usage.output_tokens as number) < 0) return null;
    return Object.freeze({ id, text: part.text, tokensIn: usage.input_tokens as number, tokensOut: usage.output_tokens as number });
}

function createHeaders(inject: ProviderHeaderInjectorV2): Readonly<{ headers: AnthropicMessagesHeadersV2; clear(): void }> {
    if (typeof inject !== 'function' || IS_PROXY(inject)) throw new Error('header');
    const values = new Map<string, string>([
        ['content-type', 'application/json'], ['anthropic-version', ANTHROPIC_MESSAGES_V2_VERSION],
        ['user-agent', 'MediFlow/0.8.5 provider-v2'],
    ]);
    let active = true;
    const sink = Object.freeze({ set(name: string, value: string) {
        if (!active || name.toLowerCase() !== 'x-api-key' || values.has('x-api-key')) throw new Error('header');
        values.set('x-api-key', value);
    } });
    inject(sink);
    const headers = Object.freeze({ get(name: string) { return active ? values.get(name.toLowerCase()) ?? null : null; } });
    return Object.freeze({ headers, clear() { active = false; values.clear(); } });
}

export const executeAnthropicMessagesV2: (inputValue: AnthropicMessagesExecutionInputV2) => Promise<AnthropicMessagesExecutionV2> = createOfficialApiExecutorV2({
    providerId: 'anthropic', target: ANTHROPIC_MESSAGES_V2_TARGET,
    error: (code) => new AnthropicMessagesV2Error(code),
    createHeaders, parseResponse,
    body: (model, input) => JSON.stringify({ model, max_tokens: ANTHROPIC_MESSAGES_V2_MAX_TOKENS,
        messages: [{ role: 'user', content: input }] }),
});
