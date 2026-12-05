import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const xmlPath = z.string().max(2048).regex(/^\/ClinicalDocument\[1\](?:\/[a-zA-Z][\w.-]*\[[1-9]\d*\])*$/u);
const label = z.string().max(1024);
const codeSchema = z.strictObject({
    path: xmlPath,
    code: label.min(1),
    codeSystem: label.nullable(),
    displayName: label.nullable(),
});
const sectionSchema = z.strictObject({
    path: xmlPath,
    title: label,
    narrative: z.string().max(512 * 1024),
    codes: z.array(codeSchema).max(512),
});
const structuredSchema = z.strictObject({
    status: z.literal('structured'),
    sourceSha256: digest,
    attachmentSha256: digest,
    title: label,
    patient: z.strictObject({
        identifiers: z.array(z.strictObject({ root: label, extension: label })).max(32),
        firstName: label,
        lastName: label,
        birthTime: label.nullable(),
    }),
    sections: z.array(sectionSchema).min(1).max(96),
}).refine((value) => {
    const paths = value.sections.flatMap((section) => [section.path, ...section.codes.map((code) => code.path)]);
    return paths.length <= 96 + 512 && new Set(paths).size === paths.length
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

type Bounds = { x: number; y: number; width: number; height: number };
export type CdaPdfSteps = {
    sourceSha256: string;
    kind: 'paged';
    pages: readonly { page: number; status: 'located' | 'unlocated' | 'unreadable';
        steps: readonly { id: string; text: string; bounds: Bounds | null }[] }[];
} | { kind: 'unpaginated' | 'unavailable' };

export type CdaPageReference = { page: number; stepId: string; bounds: Bounds };

const normalized = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim();

export function linkCdaPagePassages(source: StructuredCda, map: CdaPdfSteps | undefined): ReadonlyMap<string, CdaPageReference> {
    const linked = new Map<string, CdaPageReference>();
    if (map?.kind !== 'paged' || map.sourceSha256 !== source.sourceSha256
        || map.pages.some(({ status }) => status !== 'located')) return linked;
    const steps = map.pages.flatMap(({ page, steps }) => steps.map((step) => ({ ...step, page, text: normalized(step.text) })));
    for (const section of source.sections) {
        const narrative = normalized(section.narrative);
        const matches = steps.filter((step) => step.text === narrative);
        if (!narrative || matches.length !== 1 || source.sections.filter((item) => normalized(item.narrative) === narrative).length !== 1) continue;
        const [{ page, id: stepId, bounds }] = matches;
        if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
            || bounds.width <= 0 || bounds.height <= 0) continue;
        const reference = { page, stepId, bounds };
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
