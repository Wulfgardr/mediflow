import { isSealedAttachmentFileData } from '../attachment-payload';
import { z } from 'zod';
import { types } from 'node:util';
import {
    optionalTextSchema,
    requiredTextSchema,
} from './common';
import {
    DOCUMENT_OCR_QUEUE_REASONS,
    DOCUMENT_OCR_QUEUE_STATES,
} from '../domain/documents/document-ocr-queue';

const ocrQueueStateSchema = z.enum(DOCUMENT_OCR_QUEUE_STATES).optional();
const ocrQueueReasonSchema = z.enum(DOCUMENT_OCR_QUEUE_REASONS).optional();

export const attachmentCollectionSchema = z.array(z.object({
    id: requiredTextSchema,
    currentness: z.object({
        sourceRef: z.string().regex(/^[0-9a-f]{64}$/u),
        revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        freshnessEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    }).strict(),
}).strict()).max(10_000).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);

const reportWaitsSchema = z.array(z.strictObject({ id: requiredTextSchema, version: z.int().positive() })).optional();

export const attachmentCreateSchema = z.object({
    expectedCollection: attachmentCollectionSchema.optional(),
    id: requiredTextSchema.optional(),
    patientId: requiredTextSchema,
    name: requiredTextSchema,
    type: requiredTextSchema,
    size: z.number().finite().nonnegative(),
    path: z.string().optional(),
    data: optionalTextSchema,
    summarySnapshot: optionalTextSchema,
    parseEvidenceArtifactSnapshot: optionalTextSchema,
    ocrQueueState: ocrQueueStateSchema,
    ocrQueueReason: ocrQueueReasonSchema,
    closes: reportWaitsSchema,
}).strict();

export const attachmentExpectedSchema = z.custom<AttachmentExpectedCurrentness>((value) => parseAttachmentExpectedCurrentness(value) !== null);

const attachmentRowPreconditionSchema = z.object({
    patientId: requiredTextSchema,
    expected: attachmentExpectedSchema,
});

/** Delete changes the collection membership: it accepts the same reviewed-collection precondition as create. */
export const attachmentDeleteSchema = attachmentRowPreconditionSchema.extend({
    expectedCollection: attachmentCollectionSchema.optional(),
    reopens: reportWaitsSchema,
});

export const attachmentUpdateSchema = attachmentRowPreconditionSchema.extend({
    summarySnapshot: optionalTextSchema,
    parseEvidenceArtifactSnapshot: optionalTextSchema,
    ocrQueueState: ocrQueueStateSchema,
});

/* capture the parser's mutable intrinsics before request-side poisoning. */
const OBJECT_PROTOTYPE = Object.prototype;
const objectCreate = Object.create;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectFreeze = Object.freeze;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const regexpTest = Function.call.bind(RegExp.prototype.test) as (expression: RegExp, value: string) => boolean;
const isProxy = types.isProxy;
const SEALED_ATTACHMENT = /^ENC:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/u;
const SOURCE_REF = /^[0-9a-f]{64}$/u;
const ROOT_KEYS = ['expected', 'replacement'] as const;
const EXPECTED_KEYS = ['sourceRef', 'revision', 'freshnessEpoch'] as const;

export type AttachmentExpectedCurrentness = Readonly<{ sourceRef: string; revision: number; freshnessEpoch: number }>;

export type AttachmentContentCurrentnessPutPayload = Readonly<{
    expected: Readonly<{ sourceRef: string; revision: number; freshnessEpoch: number }>;
    replacement: string;
}>;

function exactOwnDataFields(value: unknown, keys: readonly string[]): Record<string, PropertyDescriptor> | null {
    try {
        if (!value || typeof value !== 'object' || arrayIsArray(value) || isProxy(value)
            || objectGetPrototypeOf(value) !== OBJECT_PROTOTYPE
            || objectGetOwnPropertyDescriptor(OBJECT_PROTOTYPE, 'then') !== undefined
            || reflectOwnKeys(value).length !== keys.length) return null;
        const fields = objectCreate(null) as Record<string, PropertyDescriptor>;
        for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index]!;
            const descriptor = objectGetOwnPropertyDescriptor(value, key);
            if (!descriptor || !objectHasOwn(descriptor, 'value') || !objectHasOwn(descriptor, 'enumerable') || descriptor.enumerable !== true) return null;
            fields[key] = descriptor;
        }
        return fields;
    } catch {
        return null;
    }
}

/** Strict, descriptor-first data-only schema for the public attachment CAS route. */
export function parseAttachmentContentCurrentnessPut(value: unknown): AttachmentContentCurrentnessPutPayload | null {
    const root = exactOwnDataFields(value, ROOT_KEYS);
    if (!root) return null;
    const expected = parseAttachmentExpectedCurrentness(root.expected!.value);
    const replacement = root.replacement!.value;
    if (!expected || typeof replacement !== 'string' || replacement.length === 0 || (!regexpTest(SEALED_ATTACHMENT, replacement) && !isSealedAttachmentFileData(replacement))) return null;
    return objectFreeze({ expected, replacement });
}

export function parseAttachmentExpectedCurrentness(value: unknown): AttachmentExpectedCurrentness | null {
    const expected = exactOwnDataFields(value, EXPECTED_KEYS);
    if (!expected) return null;
    const sourceRef = expected.sourceRef!.value;
    const revision = expected.revision!.value;
    const freshnessEpoch = expected.freshnessEpoch!.value;
    if (typeof sourceRef !== 'string' || !regexpTest(SOURCE_REF, sourceRef)
        || typeof revision !== 'number' || !numberIsSafeInteger(revision) || revision < 1
        || typeof freshnessEpoch !== 'number' || !numberIsSafeInteger(freshnessEpoch) || freshnessEpoch < 1) return null;
    return objectFreeze({ sourceRef, revision, freshnessEpoch });
}

export const attachmentOcrReplaySchema = z.object({
    ocrText: z.string(),
    documentSha256: requiredTextSchema,
});

export type AttachmentCreatePayload = z.infer<typeof attachmentCreateSchema>;
