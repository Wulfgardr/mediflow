import { z } from 'zod';
import { cdaDocumentDateEvidenceSchema, cdaHeaderDateSchema } from './dossier-cda-date';
import { readDossierStepMap, DOSSIER_MAP_MAX_CONTENT_BYTES, DOSSIER_MAP_MAX_PAGES, DOSSIER_MAP_MAX_STEPS,
    readDossierStepBounds, type DossierStepBounds, type DossierStepContent } from './dossier-step-map';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const xmlPath = z.string().max(2048).regex(/^\/ClinicalDocument\[1\](?:\/[a-zA-Z][\w.-]*\[[1-9]\d*\])*$/u);
const label = z.string().max(1024);
const codeSchema = z.strictObject({
    path: xmlPath,
    code: label.min(1),
    codeSystem: label.nullable(),
    displayName: label.nullable(),
    quantity: z.strictObject({ value: label.min(1), unit: label.min(1) }).optional(),
});
const instanceIdentifier = z.strictObject({ root: label.min(1), extension: label.min(1).optional() });
const sectionSchema = z.strictObject({
    path: xmlPath,
    title: label,
    narrative: z.string().max(512 * 1024),
    codes: z.array(codeSchema).max(512),
    codesOmitted: z.literal(true).optional(),
});
const structuredSchema = z.strictObject({
    status: z.literal('structured'),
    sourceSha256: digest,
    attachmentSha256: digest,
    coverage: z.literal('partial').optional(),
    title: label,
    patient: z.strictObject({
        identifiers: z.array(z.strictObject({ root: label, extension: label })).max(32),
        firstName: label,
        lastName: label,
        birthTime: label.nullable(),
    }),
    documentDate: cdaHeaderDateSchema.optional(),
    lifecycle: z.strictObject({
        signature: z.strictObject({ path: z.literal('/ClinicalDocument[1]/legalAuthenticator[1]/signatureCode[1]/@code'), code: z.literal('S') }).optional(),
        id: instanceIdentifier.optional(),
        setId: instanceIdentifier.optional(),
        versionNumber: z.int().min(1).max(999_999_999).optional(),
        relatedDocuments: z.array(z.string().min(1).max(16)).max(8),
    }).optional(),
    sections: z.array(sectionSchema).min(1).max(96),
}).refine((value) => {
    const paths = value.sections.flatMap((section) => [section.path, ...section.codes.map((code) => code.path)]);
    return paths.length - value.sections.length <= 512 && new Set(paths).size === paths.length
        && (value.coverage === 'partial') === value.sections.some((section) => section.codesOmitted)
        && value.sections.every((section) => section.codes.every((code) => code.path.startsWith(`${section.path}/`)));
});
const abstentionSchema = z.strictObject({
    status: z.literal('abstained'),
    reason: z.enum(['ambiguous_attachment', 'ambiguous_identity', 'discordant_identity', 'draft', 'invalid_xml_or_cda',
        'unsupported_attachment', 'unavailable', 'resource_limit']),
});

export const pdfCdaOutcomeSchema = z.union([z.strictObject({ status: z.literal('absent') }), structuredSchema, abstentionSchema]);
export const dossierCdaSchema = z.union([structuredSchema, abstentionSchema]);
export type PdfCdaOutcome = z.infer<typeof pdfCdaOutcomeSchema>;
export type DossierCda = z.infer<typeof dossierCdaSchema>;
export type StructuredCda = z.infer<typeof structuredSchema>;
export type CdaSection = z.infer<typeof sectionSchema>;
export type CdaCode = z.infer<typeof codeSchema>;

export type CdaLifecycleReason = 'not_definitive' | 'document_revision';

export function cdaLifecycleReason(source: StructuredCda): CdaLifecycleReason | undefined {
    const { signature, id, setId, versionNumber, relatedDocuments } = source.lifecycle ?? {};
    if (!signature || !setId || !versionNumber) return 'not_definitive';
    if (versionNumber > 1 || relatedDocuments?.length) return 'document_revision';
    if (id?.root === setId.root && id.extension !== setId.extension) return 'not_definitive';
    return undefined;
}

export function cdaSupersedes(newer: DossierCda | undefined, older: DossierCda | undefined): boolean {
    if (newer?.status !== 'structured' || older?.status !== 'structured') return false;
    const [next, previous] = [newer.lifecycle, older.lifecycle];
    return Boolean(next?.setId && previous?.setId && next.versionNumber && previous.versionNumber
        && next.setId.root === previous.setId.root && next.setId.extension === previous.setId.extension
        && next.versionNumber > previous.versionNumber);
}

export function cdaPassageId(source: StructuredCda, passage: CdaSection | CdaCode): string {
    return `cda2:v1:${source.sourceSha256}:${source.attachmentSha256}:${passage.path}`;
}

export function resolveCdaPassage(source: StructuredCda, id: string): CdaSection | CdaCode | null {
    for (const section of source.sections) {
        if (cdaPassageId(source, section) === id) return section;
        const code = section.codes.find((item) => cdaPassageId(source, item) === id);
        if (code) return code;
    }
    return null;
}

const boundsSchema = z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).refine(readDossierStepBounds);
const MAX_CDA_CITED_STEPS = 32;
export const MAX_CDA_NARRATIVE_CHARS = 2048;
const pageStepSchema = z.strictObject({
    stepId: z.string().min(1).max(512),
    bounds: boundsSchema,
});
export type CdaPdfSteps = {
    schemaVersion?: number;
    sourceSha256: string;
    kind: 'paged';
    coverage?: 'partial';
    pages: readonly { page: number; status: 'located' | 'unlocated' | 'unreadable'; coverage?: 'partial';
        steps: ReadonlyArray<DossierStepContent & { id: string }> }[];
} | { kind: 'unpaginated' | 'unavailable' };

export const cdaFactEvidenceSchema = z.strictObject({
    sectionId: z.string().max(2300),
    page: z.int().min(1).max(DOSSIER_MAP_MAX_PAGES),
    ...pageStepSchema.shape,
    documentDate: cdaDocumentDateEvidenceSchema.optional(),
    additionalSteps: z.array(pageStepSchema.extend({
        narrativeStart: z.int().min(2).max(MAX_CDA_NARRATIVE_CHARS - 1),
    })).min(1).max(MAX_CDA_CITED_STEPS - 1).optional(),
}).refine(({ stepId, additionalSteps }) => {
    return !additionalSteps || (new Set([stepId, ...additionalSteps.map((step) => step.stepId)]).size === additionalSteps.length + 1
        && additionalSteps.every((step, index) => !index || step.narrativeStart > additionalSteps[index - 1].narrativeStart + 1));
});
export type CdaFactEvidence = z.infer<typeof cdaFactEvidenceSchema>;
export type CdaPageReference = Omit<CdaFactEvidence, 'sectionId' | 'documentDate'>;

const normalized = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim();

type LocatedStepContent = { text: string; bounds: DossierStepBounds };
type LocatedStep = LocatedStepContent & { id: string; start: number };
type SearchablePage = {
    page: number;
    steps: LocatedStep[];
    text: string;
    starts: Map<number, number>;
    ends: Map<number, number>;
};
const MAX_INLINE_VERTICAL_DRIFT = 0.25;
const MIN_INLINE_WORD_GAP = 0.1;

function relativeVerticalAdvance(left: DossierStepBounds, right: DossierStepBounds): number {
    return (right.y + right.height / 2 - (left.y + left.height / 2)) / Math.min(left.height, right.height);
}

function relativeHorizontalGap(left: DossierStepBounds, right: DossierStepBounds): number {
    return (right.x - (left.x + left.width)) / Math.min(left.height, right.height);
}

function explicitSpace(left: LocatedStepContent, right: LocatedStepContent): boolean {
    return /\s$/u.test(left.text) || /^\s/u.test(right.text);
}

function spaceBetween(left: LocatedStepContent, right: LocatedStepContent): boolean {
    if (explicitSpace(left, right) || Math.abs(relativeVerticalAdvance(left.bounds, right.bounds)) > MAX_INLINE_VERTICAL_DRIFT) return true;
    const gap = relativeHorizontalGap(left.bounds, right.bounds);
    return right.bounds.x <= left.bounds.x || gap < -0.5 || gap >= MIN_INLINE_WORD_GAP;
}

function searchablePages(map: Extract<CdaPdfSteps, { kind: 'paged' }>, review = false): SearchablePage[] | null {
    if ((!review && map.coverage === 'partial') || (map.schemaVersion !== undefined && map.schemaVersion !== 1)
        || map.pages.length > DOSSIER_MAP_MAX_PAGES) return null;
    const pages: SearchablePage[] = [];
    const ids = new Set<string>();
    const utf8 = new TextEncoder();
    let textBytes = 0;
    for (const [index, page] of map.pages.entries()) {
        if (page.page !== index + 1 || ids.size + page.steps.length > DOSSIER_MAP_MAX_STEPS) return null;
        if (page.status !== 'located' || !page.steps.length || (!review && page.coverage === 'partial')) {
            if (review) continue;
            return null;
        }
        const searchable: SearchablePage = { page: page.page, steps: [], text: '', starts: new Map(), ends: new Map() };
        for (const step of page.steps) {
            if (textBytes + step.text.length > DOSSIER_MAP_MAX_CONTENT_BYTES || !step.id || step.id.length > 512 || ids.has(step.id)
                || !readDossierStepBounds(step.bounds)) return null;
            textBytes += utf8.encode(step.text).length;
            if (textBytes > DOSSIER_MAP_MAX_CONTENT_BYTES) return null;
            const text = normalized(step.text);
            if (!text) return null;
            ids.add(step.id);
            const ordinal = searchable.steps.length;
            const previous = searchable.steps[ordinal - 1];
            const located = { ...step, bounds: step.bounds };
            if (previous && spaceBetween(previous, located)) searchable.text += ' ';
            const start = searchable.text.length;
            searchable.starts.set(start, ordinal);
            searchable.text += text;
            searchable.ends.set(searchable.text.length, ordinal);
            searchable.steps.push({ ...located, start });
        }
        pages.push(searchable);
    }
    return pages;
}

function adjacentSteps(steps: readonly LocatedStep[]): boolean {
    let lineStart = steps[0].bounds.x;
    const ocrSource = steps[0].id.split(':ocr:', 2)[1];
    for (let index = 1; index < steps.length; index += 1) {
        const previous = steps[index - 1];
        const next = steps[index];
        if (next.id.split(':ocr:', 2)[1] !== ocrSource) return false;
        const verticalAdvance = relativeVerticalAdvance(previous.bounds, next.bounds);
        if (Math.abs(verticalAdvance) <= MAX_INLINE_VERTICAL_DRIFT) {
            const gap = relativeHorizontalGap(previous.bounds, next.bounds);
            if (gap < (explicitSpace(previous, next) ? -0.02 : MIN_INLINE_WORD_GAP) || gap > 0.75) return false;
        } else {
            const height = Math.min(previous.bounds.height, next.bounds.height);
            if (verticalAdvance < 0.75 || verticalAdvance > 2.5 || Math.abs(next.bounds.x - lineStart) > height * 0.5) return false;
            lineStart = next.bounds.x;
        }
    }
    return true;
}

function uniquePageReference(pages: readonly SearchablePage[], narrative: string): CdaPageReference | undefined {
    const literal = narrative.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const exact = new RegExp(`(?<![\\p{L}\\p{N}])(?=(${literal})(?![\\p{L}\\p{N}]))`, 'gu');
    let reference: CdaPageReference | undefined;
    for (const { page, text, steps, starts, ends } of pages) {
        for (const match of text.matchAll(exact)) {
            if (reference) return undefined;
            const start = starts.get(match.index);
            const end = ends.get(match.index + narrative.length);
            if (start === undefined || end === undefined || end - start >= MAX_CDA_CITED_STEPS) return undefined;
            const witnesses = steps.slice(start, end + 1);
            if (!adjacentSteps(witnesses)) return undefined;
            const [{ id: stepId, bounds }, ...rest] = witnesses;
            reference = {
                page, stepId, bounds,
                ...(rest.length ? { additionalSteps: rest.map((step) => ({
                    stepId: step.id, bounds: step.bounds, narrativeStart: step.start - match.index,
                })) } : {}),
            };
        }
    }
    return reference;
}

export function linkCdaPagePassages(source: DossierCda | undefined, map: CdaPdfSteps | undefined): ReadonlyMap<string, CdaPageReference> {
    const linked = new Map<string, CdaPageReference>();
    if (source?.status !== 'structured' || source.coverage === 'partial' || source.sections.some((section) => section.codesOmitted)
        || map?.kind !== 'paged'
        || map.sourceSha256 !== source.sourceSha256) return linked;
    return linkSearchableCdaPassages(source, searchablePages(map));
}

export function linkCdaReviewPassages(source: StructuredCda, value: unknown): ReadonlyMap<string, CdaPageReference> {
    const map = readDossierStepMap(value, source.sourceSha256);
    return linkSearchableCdaPassages(source, map?.kind === 'paged' ? searchablePages(map, true) : null);
}

function linkSearchableCdaPassages(source: StructuredCda, pages: readonly SearchablePage[] | null) {
    const linked = new Map<string, CdaPageReference>();
    if (!pages) return linked;
    const sections = new Map<string, CdaSection | null>();
    for (const section of source.sections) {
        if (section.narrative.length > MAX_CDA_NARRATIVE_CHARS) continue;
        const narrative = normalized(section.narrative);
        if (narrative) sections.set(narrative, sections.has(narrative) ? null : section);
    }
    for (const [narrative, section] of sections) {
        if (!section) continue;
        const reference = uniquePageReference(pages, narrative);
        if (!reference) continue;
        linked.set(cdaPassageId(source, section), reference);
        const printedCodes = new Set(narrative.match(/[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu) ?? []);
        for (const code of section.codes) {
            if (printedCodes.has(code.code)
                && section.codes.filter((item) => item.code === code.code).length === 1) {
                linked.set(cdaPassageId(source, code), reference);
            }
        }
    }
    return linked;
}

const DRAFT = /(?:^|[^\p{L}\p{N}])(?:bozza|draft|preliminar[ey])(?:$|[^\p{L}\p{N}])/iu;

export function cdaForDossier(cda: DossierCda | undefined, sourceSha256: string, fileName: string, text: string | null): DossierCda | undefined {
    if (cda?.status !== 'structured') return cda;
    if (cda.sourceSha256 !== sourceSha256) return { status: 'abstained', reason: 'unavailable' };
    const headings = text?.slice(0, 1024).split(/\r?\n/u).filter((line) => line.trim()).slice(0, 3) ?? [];
    return DRAFT.test(fileName) || headings.some((line) => DRAFT.test(line)) ? { status: 'abstained', reason: 'draft' } : cda;
}
