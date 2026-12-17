import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { egressIdentifierSpans } from '../../ai-egress-gate';
import { localIdentifierSpans } from '../../redaction-identifier-spans';
import {
    INPUT_KEYS, INPUT_REQUIRED_KEYS, EVIDENCE_KEYS, SECRET_REF_KEYS, IS_PROXY, type ProviderSecretBroker,
    dataRecord, lifecycleRecord, currentAuthorization, brokerFacade, readClock, httpStatusDenial,
    nativePromise, checkedSignal, isSignalAborted, addAbortListener, removeAbortListener,
} from './provider-adapter-guards';
import { snapshotProviderLifecycleV2 } from './provider-lifecycle';
import { authorizeProviderOperationV2, createProviderOperationReceiptV2, type ProviderOperationReceiptV2,
    type ProviderPolicyDenialCode } from './provider-operation-policy';
import { ProviderSecretBrokerV2Error, type ProviderHeaderInjectorV2, type ProviderSecretBrokerV2ErrorCode } from './provider-secret-broker';

export type OfficialApiErrorCodeV2 = ProviderPolicyDenialCode | ProviderSecretBrokerV2ErrorCode
    | 'request_timeout' | 'request_cancelled' | 'response_too_large' | 'auth_rejected'
    | 'rate_limited' | 'provider_unavailable' | 'response_invalid' | 'identifiers_in_clear' | 'redaction_receipt_mismatch';
export type OfficialApiParsedResponse = Readonly<{ id: string; text: string; tokensIn: number; tokensOut: number }>;
export type OfficialApiExecutionV2 = Readonly<{ outputText: string; receipt: ProviderOperationReceiptV2 }>;
export type OfficialApiExecutionInputV2<Transport> = Readonly<{
    lifecycle: unknown; evidence: unknown; secretRef: unknown; broker: ProviderSecretBroker; input: string;
    now: () => unknown; transport: Transport; signal?: AbortSignal;
}>;
export type OfficialApiTransportRequestV2<Target extends string, Headers> = Readonly<{
    target: Target; method: 'POST'; headers: Headers; body: string; signal: AbortSignal; maxResponseBytes: number;
}>;
export type OfficialApiSpecV2<Target extends string, Headers, Failure extends Error> = Readonly<{
    providerId: 'openai' | 'anthropic';
    target: Target;
    error(code: OfficialApiErrorCodeV2): Failure;
    createHeaders(inject: ProviderHeaderInjectorV2): Readonly<{ headers: Headers; clear(): void }>;
    body(model: string, input: string): string;
    parseResponse(body: string, model: string): OfficialApiParsedResponse | null;
}>;

type TransportOutcome = Readonly<{ ok: true; value: unknown }>
    | Readonly<{ ok: false; code: 'provider_unavailable' | 'response_invalid' | 'provider_disabled' }>;

const ENCODER = new TextEncoder();

function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }

function isUnproxiedFunction(value: unknown): value is (...args: readonly unknown[]) => unknown {
    return typeof value === 'function' && !IS_PROXY(value);
}

function isTransportOutcome(value: unknown): value is TransportOutcome {
    if (!value || typeof value !== 'object' || !('ok' in value)) return false;
    if (value.ok === true) return 'value' in value;
    return value.ok === false && 'code' in value
        && (value.code === 'provider_unavailable' || value.code === 'response_invalid' || value.code === 'provider_disabled');
}

/** Testo con identificativi in chiaro: nessun payload clinico identificabile raggiunge un provider cloud. */
export function officialApiInputCarriesIdentifiers(input: string): boolean {
    return egressIdentifierSpans({ text: input }).length > 0 || localIdentifierSpans(input).length > 0;
}

/**
 * Esecutore comune delle API ufficiali cloud: validazione dell'input, autorizzazione di policy, lease del
 * segreto, trasporto bounded e ricevuta. Ogni provider fornisce solo header, corpo e parser della risposta.
 */
export function createOfficialApiExecutorV2<Target extends string, Headers, Failure extends Error>(
    spec: OfficialApiSpecV2<Target, Headers, Failure>,
): (input: OfficialApiExecutionInputV2<(request: OfficialApiTransportRequestV2<Target, Headers>) => Promise<unknown>>) => Promise<OfficialApiExecutionV2> {
    type Transport = (request: OfficialApiTransportRequestV2<Target, Headers>) => Promise<unknown>;
    const context = new AsyncLocalStorage<true>();
    const fail = (code: OfficialApiErrorCodeV2): Failure => spec.error(code);
    const keepFailure = (_cause: unknown, code: OfficialApiErrorCodeV2): Failure => fail(code);
    const unavailable = (_cause: unknown): TransportOutcome => ({ ok: false, code: 'provider_unavailable' });
    const clock = (now: () => unknown, minimum = 0) => readClock(now, minimum, () => fail('response_invalid'));
    const isAborted = (signal: AbortSignal) => isSignalAborted(signal, () => fail('input_invalid'));

    async function execute(inputValue: OfficialApiExecutionInputV2<Transport>): Promise<OfficialApiExecutionV2> {
        const inputRecord = dataRecord(inputValue, INPUT_KEYS, INPUT_REQUIRED_KEYS);
        if (!inputRecord) throw fail('input_invalid');
        const rawLifecycle = inputRecord.lifecycle; const rawEvidence = inputRecord.evidence;
        const lifecycleValue = lifecycleRecord(rawLifecycle);
        const evidenceValue = dataRecord(rawEvidence, EVIDENCE_KEYS);
        const secretRef = dataRecord(inputRecord.secretRef, SECRET_REF_KEYS);
        if (!lifecycleValue || !evidenceValue || !secretRef) throw fail('input_invalid');
        const broker = brokerFacade(inputRecord.broker); if (!broker) throw fail('input_invalid');
        const input = inputRecord.input; const now = inputRecord.now; const transport = inputRecord.transport;
        const signal = checkedSignal(inputRecord.signal); if (signal === null) throw fail('input_invalid');
        let lifecycle;
        try { lifecycle = snapshotProviderLifecycleV2(lifecycleValue); }
        catch (error) { throw keepFailure(error, 'input_invalid'); }
        const binding = lifecycle.binding;
        if (!binding || binding.providerId !== spec.providerId) throw fail('provider_disabled');
        if (typeof input !== 'string' || !isUnproxiedFunction(transport) || !isUnproxiedFunction(now)) throw fail('input_invalid');
        if (ENCODER.encode(input).byteLength > binding.maxInputBytes) throw fail('input_invalid');
        if (officialApiInputCarriesIdentifiers(input)) throw fail('identifiers_in_clear');
        if (signal && isAborted(signal)) throw fail('request_cancelled');
        const startedAt = clock(now);
        if (!currentAuthorization(rawLifecycle, rawEvidence, lifecycle, evidenceValue)) throw fail('provider_disabled');
        const claim = Object.freeze({ providerId: spec.providerId, operation: binding.operation, generation: lifecycle.generation });
        const authorization = authorizeProviderOperationV2({ lifecycle, evidence: evidenceValue }, () => (
            broker.issue({ ...claim, secretRef })
        ));
        if (authorization.status === 'denied') throw fail(authorization.code);
        const revokeAndFail = (code: OfficialApiErrorCodeV2): Failure => {
            try { broker.revoke(authorization.secretLease); } catch (error) { return keepFailure(error, code); }
            return fail(code);
        };
        if (!currentAuthorization(rawLifecycle, rawEvidence, lifecycle, evidenceValue)) throw revokeAndFail('provider_disabled');
        if (binding.dataClass === 'redacted_clinical' && evidenceValue.redactionReceiptSha256 !== sha256(input)) {
            throw revokeAndFail('redaction_receipt_mismatch');
        }
        if (signal && isAborted(signal)) throw revokeAndFail('request_cancelled');
        const body = spec.body(binding.model, input);
        const controller = new AbortController(); let abortCode: 'request_timeout' | 'request_cancelled' | null = null;
        const cancel = () => { if (!abortCode) { abortCode = 'request_cancelled'; controller.abort(); } };
        if (signal) addAbortListener(signal, cancel);
        const timer = setTimeout(() => { if (!abortCode) { abortCode = 'request_timeout'; controller.abort(); } }, binding.timeoutMs);
        let transportOutcome: TransportOutcome;
        try {
            const consumption = broker.consume(authorization.secretLease, claim, async (inject) => {
                const headerBag = spec.createHeaders(inject);
                try {
                    if (!currentAuthorization(rawLifecycle, rawEvidence, lifecycle, evidenceValue)) {
                        return { ok: false as const, code: 'provider_disabled' as const };
                    }
                    const request = Object.freeze({ target: spec.target, method: 'POST' as const,
                        headers: headerBag.headers, body, signal: controller.signal, maxResponseBytes: binding.maxOutputBytes });
                    if (isAborted(controller.signal)) return { ok: false as const, code: 'provider_unavailable' as const };
                    let pending: unknown;
                    try { pending = Reflect.apply(transport, undefined, [request]); }
                    catch (error) { return unavailable(error); }
                    const pendingPromise = nativePromise(pending);
                    if (!pendingPromise) return { ok: false as const, code: 'response_invalid' as const };
                    let abortListener: () => void = () => undefined;
                    const aborted = new Promise<never>((_resolve, reject) => {
                        abortListener = () => reject(new Error('aborted'));
                        addAbortListener(controller.signal, abortListener);
                    });
                    if (isAborted(controller.signal)) abortListener();
                    try {
                        return { ok: true as const, value: await Promise.race([pendingPromise, aborted]) };
                    } catch (error) { return unavailable(error); }
                    finally { removeAbortListener(controller.signal, abortListener); }
                } finally { headerBag.clear(); }
            });
            const consumptionPromise = nativePromise(consumption); if (!consumptionPromise) throw new Error('broker');
            const settled = await consumptionPromise;
            if (!isTransportOutcome(settled)) throw new Error('broker');
            transportOutcome = settled;
        } catch (error) {
            if (error instanceof ProviderSecretBrokerV2Error) throw fail(error.code);
            throw fail('secret_unavailable');
        } finally {
            clearTimeout(timer); if (signal) removeAbortListener(signal, cancel);
        }
        if (abortCode) throw fail(abortCode);
        if (!transportOutcome.ok) throw fail(transportOutcome.code);
        const envelope = dataRecord(transportOutcome.value, ['status', 'body']);
        const status = envelope?.status;
        if (!envelope || typeof status !== 'number' || !Number.isSafeInteger(status) || status < 100
            || status > 599 || typeof envelope.body !== 'string') throw fail('response_invalid');
        if (ENCODER.encode(envelope.body).byteLength > binding.maxOutputBytes) throw fail('response_too_large');
        const statusCode = httpStatusDenial(status); if (statusCode) throw fail(statusCode);
        const parsed = spec.parseResponse(envelope.body, binding.model); if (!parsed) throw fail('response_invalid');
        const completedAtMs = clock(now, startedAt);
        if (!currentAuthorization(rawLifecycle, rawEvidence, lifecycle, evidenceValue)) throw fail('provider_disabled');
        if (signal && isAborted(signal)) throw fail('request_cancelled');
        const validation = Object.freeze({ schemaVersion: 'mediflow.ai.provider-response-validation.v2', validated: true,
            payloadSha256: sha256(body), outputSha256: sha256(parsed.text), vendorRequestId: parsed.id,
            latencyMs: completedAtMs - startedAt, tokensIn: parsed.tokensIn, tokensOut: parsed.tokensOut,
            completedAt: new Date(completedAtMs).toISOString() });
        const receipt = createProviderOperationReceiptV2(authorization, validation);
        if (!receipt) throw fail('response_invalid');
        return Object.freeze({ outputText: parsed.text, receipt });
    }

    return (inputValue) => {
        if (context.getStore()) return Promise.reject(fail('input_invalid'));
        return context.run(true, () => execute(inputValue));
    };
}
