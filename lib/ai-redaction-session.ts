import { createHash, randomBytes, randomInt } from 'node:crypto';
import { types } from 'node:util';
import { egressIdentifierSpans, type EvaluateEgressInput } from './ai-egress-gate';
import type { RedactionEntityType } from './redaction-contracts';
import { clinicalExpressionRanges, insideClinicalExpression } from './redaction-clinical-expressions';
import { localIdentifierSpans } from './redaction-identifier-spans';
import { withoutKinship } from './redaction-kinship';
import { ANCHOR_SPREAD_DAYS, birthDateDays, clinicalDateDay, dayFromOffset, followsBirthCue, formatDay, inClinicalWindow, nameWords, offsetFromAnchor, registryNameWords, writtenDateDay } from './redaction-date-offsets';

export type RedactionSessionEntity = Readonly<{ type: RedactionEntityType; start: number; end: number; text: string; confidence: number }>;

export interface RedactionSessionInput {
    readonly text: string;
    readonly entities: readonly RedactionSessionEntity[];
    readonly knownIdentifiers?: EvaluateEgressInput['knownIdentifiers'];
}

export interface PreparedRedaction {
    readonly redactedText: string;
    readonly spans: readonly PreparedSpan[];
    /** Counts of merged occurrences, not unique values or runner detections. */
    readonly entityCounts: Readonly<Partial<Record<RedactionEntityType, number>>>;
    readonly rehydrate: (output: string) => string;
}

const ROLE_BY_TYPE = {
    person: 'PER', date: 'DAT', phone: 'TEL', address: 'IND', tax_id: 'CF',
    email: 'EML', organization: 'ORG', identifier: 'ID', other: 'ALT',
} as const satisfies Record<RedactionEntityType, string>;
type NamedRole = (typeof ROLE_BY_TYPE)[RedactionEntityType] | 'PAZ' | 'NAS';
export type PlaceholderRole = NamedRole | 'GG';
export const PLACEHOLDER_PATTERN = /\[\[MF_(?:(PAZ|PER|DAT|NAS|TEL|IND|CF|EML|ORG|ID|ALT)([1-9][0-9]{0,3})|GG(\+0|[+-][1-9][0-9]{0,4}))_([a-z2-7]{8})\]\]/gu;
const DATE_OFFSET_PLACEHOLDER = /^\[\[MF_GG(\+0|[+-][1-9][0-9]{0,4})_([a-z2-7]{8})\]\]$/u;
export const RESERVED_PLACEHOLDER_NAMESPACE = /\[\[\s*MF|MF_(?:PAZ|PER|DAT|NAS|TEL|IND|CF|EML|ORG|ID|ALT)\s*[0-9]|MF_GG\s*[+-]/iu;
export function hasPlaceholderSyntax(text: string): boolean {
    const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
    return RESERVED_PLACEHOLDER_NAMESPACE.test(normalized) || /\[\[|\]\]|(?:PAZ|PER|DAT|NAS|TEL|IND|CF|EML|ORG|ID|ALT|GG)[+-]?\d+_[a-z2-7]{8}\b/iu.test(normalized);
}

export type ResolvedPlaceholder = Readonly<{ role: PlaceholderRole; value: string }>;
type Span = { start: number; end: number; type: RedactionEntityType };
type PreparedSpan = Readonly<{ start: number; end: number; type: RedactionEntityType; replacement: string }>;
const NONCE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const liveNonces = new Set<string>();

function nonceText(bytes: Uint8Array): string {
    let bits = 0;
    for (const byte of bytes.subarray(0, 5)) bits = bits * 256 + byte;
    let text = '';
    for (let index = 7; index >= 0; index -= 1) text += NONCE_ALPHABET[Math.floor(bits / 32 ** index) % 32];
    return text;
}

function allocateLiveNonce(): string {
    const seed = randomBytes(16);
    for (let attempt = 0; ; attempt += 1) {
        const nonce = nonceText(createHash('sha256').update(seed).update(String(attempt)).digest());
        if (!liveNonces.has(nonce)) {
            liveNonces.add(nonce);
            return nonce;
        }
    }
}

const splitsSurrogate = (text: string, offset: number) => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(Math.max(0, offset - 1), offset + 1));

function dataObject(value: unknown, array = false): object {
    if (!value || typeof value !== 'object' || types.isProxy(value)
        || Array.isArray(value) !== array) throw new Error('Invalid redaction data object');
    if (Reflect.ownKeys(value).some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))) throw new Error('Invalid redaction accessor');
    return value;
}

const dataValue = (data: object, key: string): unknown => Object.getOwnPropertyDescriptor(data, key)?.value;

function arraySnapshot(value: unknown, maximum: number): unknown[] {
    const data = dataObject(value, true);
    const length = Number(dataValue(data, 'length'));
    if (length > maximum) throw new Error('Invalid redaction array');
    return Array.from({ length }, (_, index) => {
        if (!Object.hasOwn(data, index)) throw new Error('Invalid sparse redaction array');
        return dataValue(data, String(index));
    });
}

function knownStrings(known: object, key: string): string[] | undefined {
    const value = dataValue(known, key);
    return value === undefined ? undefined : arraySnapshot(value, 64).map(entry => {
        if (typeof entry !== 'string' || entry.length > 256) throw new Error('Invalid known identifier');
        return entry;
    });
}

const isEntityType = (value: unknown): value is RedactionEntityType => typeof value === 'string' && Object.hasOwn(ROLE_BY_TYPE, value);
const isOffset = (value: unknown, minimum: number, text: string): value is number => typeof value === 'number' && Number.isInteger(value)
    && value >= minimum && value <= text.length && !splitsSurrogate(text, value);

function snapshot(value: RedactionSessionInput): Pick<RedactionSessionInput, 'text' | 'knownIdentifiers'> & { detections: Span[] } {
    const data = dataObject(value);
    const entities = arraySnapshot(dataValue(data, 'entities'), 512).map(entity => dataObject(entity));
    const declared = dataValue(data, 'knownIdentifiers');
    const known = declared === undefined ? {} : dataObject(declared);
    const knownIdentifiers = { names: knownStrings(known, 'names'), birthDates: knownStrings(known, 'birthDates'), identifiers: knownStrings(known, 'identifiers') };
    const text = dataValue(data, 'text');
    if (typeof text !== 'string' || text.length > 12000 || RESERVED_PLACEHOLDER_NAMESPACE.test(text)) throw new Error('Invalid redaction input');
    const detections = entities.map(entity => {
        const [type, start, end, confidence] = ['type', 'start', 'end', 'confidence'].map(key => dataValue(entity, key));
        if (!isEntityType(type) || !isOffset(start, 0, text) || !isOffset(end, start + 1, text) || text.slice(start, end) !== dataValue(entity, 'text')
            || typeof confidence !== 'number' || !(confidence >= 0 && confidence <= 1)) throw new Error('Invalid redaction entity');
        return { start, end, type };
    });
    return { text, knownIdentifiers, detections };
}

const layerOneTypes: Readonly<Record<string, RedactionEntityType>> = {
    codice_fiscale: 'tax_id', codice_fiscale_candidate: 'tax_id', birth_date: 'date',
    known_name: 'person', phone: 'phone', email: 'email',
    address: 'address', organization: 'organization', document_name: 'identifier',
};

function mergeSpans(text: string, spans: Span[]): Span[] {
    spans.sort((a, b) => a.start - b.start || a.end - b.end);
    const exact: Span[] = [];
    for (const span of spans) {
        const previous = exact.at(-1);
        if (previous?.start !== span.start || previous.end !== span.end) exact.push({ ...span });
        else if (previous.type !== span.type) previous.type = [previous.type, span.type].every(type => ['tax_id', 'identifier'].includes(type)) ? 'tax_id' : 'other';
    }
    const merged: Span[] = [];
    for (const span of exact) {
        const previous = merged.at(-1);
        const adjacentAddress = previous?.type === 'address' && span.type === 'address' && /^[\s,]{1,3}$/u.test(text.slice(previous.end, span.start));
        if (previous && (span.start < previous.end || adjacentAddress)) {
            previous.end = Math.max(previous.end, span.end);
            if (previous.type !== span.type) previous.type = 'other';
        } else merged.push(span);
    }
    return merged;
}

function roleOf(span: Span, raw: string, registryWords: ReadonlySet<string>): NamedRole {
    const words = nameWords(raw);
    return span.type === 'person' && words.length > 0 && words.every(word => registryWords.has(word)) ? 'PAZ' : ROLE_BY_TYPE[span.type];
}

function withoutNeuralDatesAroundClinicalDates(text: string, neural: Span[], local: Span[]): Span[] {
    const dates = local.filter(span => clinicalDateDay(text.slice(span.start, span.end)) !== null);
    return neural.filter(span => {
        if (span.type !== 'date') return true;
        const inside = dates.filter(date => date.start < span.end && span.start < date.end);
        if (!inside.length || inside.some(date => date.start < span.start || date.end > span.end)) return true;
        let residual = '', cursor = span.start;
        for (const date of inside.sort((a, b) => a.start - b.start)) { residual += text.slice(cursor, date.start); cursor = date.end; }
        return /[0-9]/u.test(residual + text.slice(cursor, span.end));
    });
}

export function createRedactionSession(): Readonly<{
    prepare: (input: RedactionSessionInput, origin?: 'neural' | 'declared') => PreparedRedaction;
    resolve: (placeholder: string) => ResolvedPlaceholder;
    close: () => void;
}> {
    const nonce = allocateLiveNonce();
    const tokensByValue = new Map<string, string>();
    const valuesByToken = new Map<string, ResolvedPlaceholder>();
    const roleCounts = new Map<NamedRole, number>();
    const rawByOffset = new Map<number, string>();
    let timeline: Readonly<{ reference: number; anchor: number }> | undefined;
    const preparations = new Set<Map<string, string>>();
    let closed = false;
    const assertOpen = () => { if (closed) throw new Error('Redaction session closed'); };
    const lookup = (placeholder: string): ResolvedPlaceholder | undefined => {
        const [, written, owner] = DATE_OFFSET_PLACEHOLDER.exec(placeholder) ?? [];
        const offset = Number(written);
        const day = owner === nonce && timeline ? dayFromOffset(timeline.anchor, offset) : null;
        return day === null ? valuesByToken.get(placeholder) : Object.freeze({ role: 'GG', value: rawByOffset.get(offset) ?? formatDay(day) });
    };
    const resolve = (placeholder: string): ResolvedPlaceholder => {
        assertOpen();
        const resolved = typeof placeholder === 'string' ? lookup(placeholder) : undefined;
        if (!resolved) throw new Error('Unknown redaction placeholder');
        return resolved;
    };
    return Object.freeze({
        prepare(rawInput: RedactionSessionInput, origin: 'neural' | 'declared' = 'neural'): PreparedRedaction {
            assertOpen();
            if (preparations.size >= 64) throw new Error('Redaction preparation budget exceeded');
            const input = snapshot(rawInput);
            const { text } = input;
            const detections = input.detections.flatMap(span => {
                const named = span.type !== 'person' || origin === 'declared' ? span : withoutKinship(text, span);
                return named ? [{ ...named, type: span.type }] : [];
            });
            const registryWords = registryNameWords(input.knownIdentifiers?.names);
            const clinical = origin === 'neural' && detections.length ? clinicalExpressionRanges(text) : [];
            const neural = detections.filter(span => !insideClinicalExpression(span, clinical)
                || nameWords(text.slice(span.start, span.end)).some(word => registryWords.has(word)));
            const spans: Span[] = egressIdentifierSpans(input).map(({ start, end, entity }) => ({ start, end, type: layerOneTypes[entity] ?? 'identifier' }));
            spans.push(...localIdentifierSpans(text));
            for (const match of text.matchAll(/\b(?:luogo|indirizzo|residenza|domicilio)\s*:\s*([^\r\n;]+?)(?=\.(?:\s|$)|;|\r?\n|$)/giu)) {
                const [whole, value = ''] = match;
                const start = match.index + whole.lastIndexOf(value);
                spans.push({ start, end: start + value.length, type: 'address' });
            }
            const birthDays = birthDateDays(input.knownIdentifiers?.birthDates);
            const merged = mergeSpans(text, [...withoutNeuralDatesAroundClinicalDates(text, neural, spans), ...spans]).map(span => {
                const raw = text.slice(span.start, span.end);
                const day = clinicalDateDay(raw), written = day ?? writtenDateDay(raw);
                return { ...span, raw, day, birth: written !== null && (birthDays.has(written) || followsBirthCue(text.slice(0, span.start))) };
            });
            const clinicalDays = merged.flatMap(({ day, birth }) => day !== null && !birth ? [day] : []);
            if (!timeline && clinicalDays.length) {
                const reference = Math.max(...clinicalDays);
                timeline = { reference, anchor: reference + randomInt(-ANCHOR_SPREAD_DAYS, ANCHOR_SPREAD_DAYS + 1) };
            }
            const newValues = new Set(merged.map(({ raw }) => raw).filter(raw => !tokensByValue.has(raw)));
            if (tokensByValue.size + newValues.size > 4096) throw new Error('Redaction value budget exceeded');
            const values = new Map<string, string>();
            const entityCounts: Partial<Record<RedactionEntityType, number>> = {};
            const metadata: PreparedSpan[] = [];
            let redactedText = '', cursor = 0;
            for (const span of merged) {
                const { start, end, type, raw, day, birth } = span;
                let token = tokensByValue.get(raw);
                if (token && birth && DATE_OFFSET_PLACEHOLDER.test(token)) throw new Error('Redaction birth date already offset');
                if (!token && day !== null && !birth && timeline && inClinicalWindow(day, timeline.reference)) {
                    const offset = offsetFromAnchor(day, timeline.anchor);
                    if (offset !== null && (rawByOffset.get(offset) ?? raw) === raw) {
                        token = `[[MF_GG${offset < 0 ? '-' : '+'}${Math.abs(offset)}_${nonce}]]`;
                        rawByOffset.set(offset, raw);
                    }
                }
                if (!token) {
                    const role: NamedRole = birth ? 'NAS' : day !== null ? 'DAT' : roleOf(span, raw, registryWords);
                    const ordinal = (roleCounts.get(role) ?? 0) + 1;
                    roleCounts.set(role, ordinal);
                    token = `[[MF_${role}${ordinal}_${nonce}]]`;
                    valuesByToken.set(token, Object.freeze({ role, value: raw }));
                }
                tokensByValue.set(raw, token);
                values.set(token, raw);
                entityCounts[type] = (entityCounts[type] ?? 0) + 1;
                metadata.push(Object.freeze({ start, end, type, replacement: token }));
                redactedText += text.slice(cursor, start) + token;
                cursor = end;
            }
            redactedText += text.slice(cursor);
            preparations.add(values);
            return Object.freeze({
                redactedText,
                spans: Object.freeze(metadata),
                entityCounts: Object.freeze(entityCounts),
                rehydrate(output: string): string {
                    assertOpen();
                    if (typeof output !== 'string') throw new Error('Invalid redaction output');
                    return output.replace(PLACEHOLDER_PATTERN, token => values.get(token)
                        ?? (DATE_OFFSET_PLACEHOLDER.test(token) ? lookup(token)?.value : undefined) ?? token);
                },
            });
        },
        resolve,
        close(): void {
            if (!closed) liveNonces.delete(nonce);
            closed = true;
            tokensByValue.clear();
            valuesByToken.clear();
            rawByOffset.clear();
            timeline = undefined;
            for (const values of preparations) values.clear();
            preparations.clear();
        },
    });
}
