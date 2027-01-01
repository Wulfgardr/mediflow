/** Local preparation only. Handles grant neither patient-context nor egress authority. */
import 'server-only';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { createGlinerRedactionRunner, readGlinerRuntimeObservation, type WarmGlinerPool } from '../gliner-redaction-runner';
import type { RedactionEntityType } from '../redaction-contracts';
import { clinicalExpressionRanges, insideClinicalExpression } from '../redaction-clinical-expressions';
import { egressIdentifierSpans } from '../ai-egress-gate';
import { createRedactionSession, hasPlaceholderSyntax, PLACEHOLDER_PATTERN, RESERVED_PLACEHOLDER_NAMESPACE, type PlaceholderRole, type RedactionSessionInput } from '../ai-redaction-session';
import type { RedactionRuntimeIdentity } from '../redaction-runtime-identity';
import { renderEmissionPlan, type EmissionUnit, type EmissionPlan } from './emission-plan';

export type PreparationRunnerConfiguration = Parameters<typeof createGlinerRedactionRunner>[0] & Readonly<{ pool?: WarmGlinerPool }>;
export type PreparedContent = object;
export type PlaceholderFieldPolicy = Readonly<{ roles: ReadonlySet<PlaceholderRole>; singleValue: boolean }>;
export type PreparedContentRead = Readonly<{
    payloadSha256: string; payloadBytes: number; payload: string;
    content: Readonly<Record<string, unknown>>;
    entityCounts: Readonly<Record<string, number>>;
    redactionIdentity: RedactionRuntimeIdentity | null;
    assertNoClearIdentifiers(text: string): void;
    restoreText(text: string, policy?: PlaceholderFieldPolicy): string;
}>;
type Slot = { unit: EmissionUnit; start: number; end: number; redactedLength: number; sequence: string };
type Batch = { text: string; slots: Slot[] };
const records = new WeakMap<object, { read: PreparedContentRead; close(): Promise<void> }>();
const RESERVED = RESERVED_PLACEHOLDER_NAMESPACE;
const SEPARATOR = '\n\u241e\n';
const fail = (): never => { throw new Error('ai_preparation_invalid'); };
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function pooledRunner(pool: WarmGlinerPool, configuration: PreparationRunnerConfiguration) {
    const cancellation = new AbortController();
    const identities: (RedactionRuntimeIdentity | null)[] = [];
    let running: Promise<unknown> = Promise.resolve();
    return {
        async extract(text: string) {
            const extraction = pool.extract(configuration, text, cancellation.signal);
            running = Promise.allSettled([extraction]);
            const { spans, runtimeIdentity } = await extraction;
            identities.push(runtimeIdentity);
            return spans;
        },
        async close() { cancellation.abort(); await running; },
        identity: () => identities.every(value => isDeepStrictEqual(value, identities.at(0))) ? identities.at(0) ?? null : null,
    };
}
function snapshotKnown(input: RedactionSessionInput['knownIdentifiers']): RedactionSessionInput['knownIdentifiers'] {
    if (input === undefined) return undefined;
    if (!input || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype) return fail();
    const output: { names?: readonly string[]; birthDates?: readonly string[]; identifiers?: readonly string[] } = {};
    for (const key of Reflect.ownKeys(input)) {
        if (key !== 'names' && key !== 'birthDates' && key !== 'identifiers') return fail();
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !('value' in descriptor)) return fail();
        const list: unknown = descriptor.value;
        if (list === undefined) continue;
        if (!Array.isArray(list) || types.isProxy(list) || Object.getPrototypeOf(list) !== Array.prototype || list.length > 64 || Reflect.ownKeys(list).length !== list.length + 1) return fail();
        const values: string[] = [];
        for (let index = 0; index < list.length; index++) {
            const item = Object.getOwnPropertyDescriptor(list, String(index));
            if (!item || !('value' in item) || typeof item.value !== 'string' || item.value.length > 256 || !item.value.isWellFormed() || item.value.match(RESERVED)) return fail();
            values.push(item.value);
        }
        output[key] = Object.freeze(values);
    }
    return Object.freeze(output);
}
function batches(units: readonly EmissionUnit[]): Batch[] {
    const output: Batch[] = [];
    for (const unit of units) {
        if (typeof unit.value !== 'string' || unit.value.length > 12_000 || !unit.value.isWellFormed() || unit.value.match(RESERVED)) return fail();
        if (!unit.value.length) continue;
        let batch = output[output.length - 1];
        if (!batch || batch.text.length + SEPARATOR.length + unit.value.length > 12_000) {
            if (output.length >= 64) return fail();
            batch = { text: '', slots: [] }; output.push(batch);
        }
        if (batch.slots.length) batch.text += SEPARATOR;
        const start = batch.text.length;
        batch.text += unit.value;
        batch.slots.push({ unit, start, end: batch.text.length, redactedLength: unit.value.length, sequence: '' });
    }
    return output;
}
function slotForSpan(batch: Batch, span: { start: number; end: number }): Slot {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start >= span.end) return fail();
    const slot = batch.slots.find(value => span.start >= value.start && span.end <= value.end);
    if (!slot || !batch.text.slice(0, span.start).isWellFormed() || !batch.text.slice(span.start, span.end).isWellFormed() || !batch.text.slice(span.end).isWellFormed()) return fail();
    return slot;
}
function freezeContent(value: Record<string, unknown>): Readonly<Record<string, unknown>> {
    for (const child of Object.values(value)) if (child && typeof child === 'object') freezeContent(child as Record<string, unknown>);
    return Object.freeze(value);
}

/** close is available synchronously, before the first neural await. */
export function createContentPreparation(plan: EmissionPlan, configuration: PreparationRunnerConfiguration,
    buildContent: (text: string, expansion: number) => Readonly<Record<string, unknown>>,
    signal?: AbortSignal, knownIdentifiers?: RedactionSessionInput['knownIdentifiers']): Readonly<{ ready: Promise<PreparedContent>; close(): Promise<void> }> {
    const known = snapshotKnown(knownIdentifiers);
    const units = [...new Set(plan.flatMap(part => typeof part === 'string' ? [] : [part.kind === 'data' ? part : part.unit]))];
    const original = renderEmissionPlan(plan);
    if (original.match(RESERVED) || !original.isWellFormed()) return fail();
    const work = batches(units);
    const pooled = configuration.pool && pooledRunner(configuration.pool, configuration);
    const runner = pooled ?? createGlinerRedactionRunner(configuration);
    const session = createRedactionSession();
    const token = Object.freeze(Object.create(null));
    const sensitiveValues = new Map<string, RedactionEntityType>();
    let closing: Promise<void> | undefined;
    function close(): Promise<void> {
        if (closing) return closing;
        closing = Promise.resolve().then(() => runner.close()).catch(() => { throw new Error('ai_preparation_cleanup_unconfirmed'); });
        records.delete(token);
        work.length = 0;
        sensitiveValues.clear();
        session.close();
        signal?.removeEventListener('abort', abort);
        void closing.catch(() => {});
        return closing;
    }
    const abort = () => { void close(); };
    const guard = () => { if (closing || signal?.aborted) return fail(); };
    signal?.addEventListener('abort', abort, { once: true });
    function assertNoClearIdentifiers(text: string): void {
        guard();
        const residual = text.replace(PLACEHOLDER_PATTERN, ' ');
        if (!residual.trim()) return;
        if (egressIdentifierSpans({ text: residual, knownIdentifiers: known }).length) return fail();
        const folded = residual.toLowerCase();
        let clinical: ReturnType<typeof clinicalExpressionRanges> | undefined;
        for (const [value, type] of sensitiveValues) {
            if (!folded.includes(value)) continue;
            const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, 'giu');
            for (const match of residual.matchAll(pattern)) {
                clinical ??= clinicalExpressionRanges(residual);
                if (!insideClinicalExpression({ type, start: match.index, end: match.index + match[0].length }, clinical)) return fail();
            }
        }
    }
    function restoreText(text: string, policy?: PlaceholderFieldPolicy): string {
        if (typeof text !== 'string') return fail();
        assertNoClearIdentifiers(text);
        const tokens = text.match(PLACEHOLDER_PATTERN);
        if (!tokens || /\[\[\[|\]\]\]/u.test(text) || hasPlaceholderSyntax(text.replace(PLACEHOLDER_PATTERN, ''))) return fail();
        if (policy && tokens.length > 1 && (policy.singleValue || !work.some(batch => batch.slots.some(slot => slot.sequence.includes(tokens.join('')))))) return fail();
        return text.replace(PLACEHOLDER_PATTERN, placeholder => {
            let resolved: ReturnType<typeof session.resolve>;
            try { resolved = session.resolve(placeholder); } catch { return fail(); }
            if (policy && !policy.roles.has(resolved.role)) return fail();
            return resolved.value;
        });
    }
    const ready = (async (): Promise<PreparedContent> => {
        try {
            const replacements = new Map<EmissionUnit, string>();
            const entityCounts: Record<string, number> = {};
            let expansion = 1;
            for (const batch of work) {
                guard();
                const entities = await runner.extract(batch.text, signal);
                guard();
                for (const entity of entities) slotForSpan(batch, entity);
                const prepared = session.prepare({ text: batch.text, entities, knownIdentifiers: known });
                for (const span of prepared.spans) {
                    const slot = slotForSpan(batch, span);
                    slot.sequence += span.replacement;
                    slot.redactedLength += span.replacement.length - (span.end - span.start);
                    const value = batch.text.slice(span.start, span.end).toLowerCase();
                    const prior = sensitiveValues.get(value);
                    sensitiveValues.set(value, [undefined, span.type].includes(prior) ? span.type : 'other');
                    expansion = Math.max(expansion, span.replacement.length / (span.end - span.start));
                }
                for (const [key, count] of Object.entries(prepared.entityCounts)) {
                    entityCounts[key] = (entityCounts[key] ?? 0) + count;
                    if (entityCounts[key] > 4096) return fail();
                }
                let position = 0;
                for (const slot of batch.slots) {
                    replacements.set(slot.unit, prepared.redactedText.slice(position, position + slot.redactedLength));
                    position += slot.redactedLength + SEPARATOR.length;
                }
            }
            guard();
            const payload = JSON.stringify(buildContent(renderEmissionPlan(plan, replacements), expansion));
            const content = freezeContent(JSON.parse(payload, (key, value: unknown) => {
                assertNoClearIdentifiers(key);
                if (typeof value === 'string') assertNoClearIdentifiers(value);
                return value;
            }));
            const metadata = Object.freeze({ payloadSha256: sha256(payload), payloadBytes: Buffer.byteLength(payload, 'utf8'),
                payload, content, entityCounts: Object.freeze(entityCounts), redactionIdentity: pooled ? pooled.identity() : readGlinerRuntimeObservation(runner), assertNoClearIdentifiers, restoreText });
            await runner.close();
            guard();
            records.set(token, { read: metadata, close });
            return token;
        } catch {
            try { await close(); } catch { /* Cleanup remains unconfirmed to close() callers. */ }
            return fail();
        }
    })();
    void ready.catch(() => {});
    return Object.freeze({ ready, close });
}
export function readPreparedContent(token: unknown): PreparedContentRead {
    if (!token || typeof token !== 'object' || types.isProxy(token)) return fail();
    const record = records.get(token);
    if (!record || JSON.stringify(record.read.content) !== record.read.payload || sha256(record.read.payload) !== record.read.payloadSha256) return fail();
    return record.read;
}
export function isPreparedContentCurrent(token: unknown): boolean {
    return !!token && typeof token === 'object' && !types.isProxy(token) && records.has(token);
}
export function closePreparedContent(token: unknown): Promise<void> {
    if (!token || typeof token !== 'object' || types.isProxy(token)) return Promise.reject(new Error('ai_preparation_invalid'));
    const record = records.get(token);
    return record ? record.close() : Promise.resolve();
}
