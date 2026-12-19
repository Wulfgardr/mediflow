import { z } from 'zod';

export type DossierStepBounds = Readonly<z.output<typeof boundsSchema>>;
export type DossierStep = Readonly<z.output<typeof stepSchema>>;
export type DossierStepContent = Omit<DossierStep, 'id'>;
export type DossierUnpaginatedStep = DossierStep & Readonly<{ start: number; end: number }>;

export type DossierStepPage = Readonly<{
    page: number;
    status: 'located' | 'unlocated' | 'unreadable';
    coverage?: 'partial';
    steps: readonly DossierStep[];
}>;

type MapIdentity = Readonly<{ schemaVersion: 1; sourceSha256: string }>;

export type DossierStepMap = MapIdentity & (
    | Readonly<{ kind: 'paged'; pages: readonly DossierStepPage[]; coverage?: 'partial' }>
    | Readonly<{ kind: 'unpaginated'; steps: readonly DossierUnpaginatedStep[] }>
    | Readonly<{ kind: 'unavailable'; reason: 'resource_limit' | 'unreadable' }>
);

export const DOSSIER_MAP_MAX_PAGES = 500;
export const DOSSIER_MAP_MAX_STEPS = 4_000;
export const DOSSIER_MAP_MAX_CONTENT_BYTES = 512 * 1024;

const boundsSchema = z.object({ x: z.number().nonnegative(), y: z.number().nonnegative(), width: z.number().positive(), height: z.number().positive() })
    .refine(({ x, y, width, height }) => x + width <= 1 && y + height <= 1);

export function readDossierStepBounds(value: unknown): value is DossierStepBounds {
    return boundsSchema.safeParse(value).success;
}

const SHA256 = /^[a-f0-9]{64}$/u;
type PagedMap = Extract<DossierStepMap, { kind: 'paged' }>;

export function dossierStepId(sourceSha256: string, page: number | null, ordinal: number, ocrSha256?: string): string {
    const id = `v1:${sourceSha256}:${page ?? 0}:${ordinal}`;
    return ocrSha256 ? `${id}:ocr:${ocrSha256}` : id;
}

export function dossierStepPageStatus(steps: readonly DossierStepContent[]): DossierStepPage['status'] {
    if (!steps.length) return 'unreadable';
    return steps.every(({ bounds }) => bounds !== null) ? 'located' : 'unlocated';
}

export function dossierPagedMap(sourceSha256: string, pages: readonly DossierStepPage[]): PagedMap {
    const coverage = pages.some((page) => page.coverage === 'partial' || page.status === 'unreadable') ? 'partial' : undefined;
    return { schemaVersion: 1, sourceSha256, kind: 'paged', pages, ...(coverage ? { coverage } : {}) };
}

const digestSchema = z.string().regex(SHA256);
const coverage = z.literal('partial').optional();
const base = { schemaVersion: z.literal(1), sourceSha256: digestSchema };
const stepsSchema = z.custom<unknown[]>(Array.isArray).refine(steps => steps.length <= DOSSIER_MAP_MAX_STEPS);
const pagesSchema = z.custom<unknown[]>(Array.isArray).refine(pages => pages.length > 0 && pages.length <= DOSSIER_MAP_MAX_PAGES);
const mapSchema = z.discriminatedUnion('kind', [
    z.object({ ...base, kind: z.literal('unavailable'), reason: z.enum(['resource_limit', 'unreadable']) }),
    z.object({ ...base, kind: z.literal('unpaginated'), steps: stepsSchema }),
    z.object({ ...base, kind: z.literal('paged'), coverage, pages: pagesSchema }),
]);
const pageSchema = z.object({ page: z.int(), coverage, status: z.enum(['located', 'unlocated', 'unreadable']), steps: stepsSchema });
const stepSchema = z.object({ id: z.string(), text: z.string().max(DOSSIER_MAP_MAX_CONTENT_BYTES), bounds: boundsSchema.nullable() });
const positionedSchema = stepSchema.extend({ start: z.int().nonnegative(), end: z.int().max(DOSSIER_MAP_MAX_CONTENT_BYTES), bounds: z.null() });

export function readDossierStepMap(value: unknown, sourceSha256?: string): DossierStepMap | undefined {
    const parsed = mapSchema.safeParse(value).data;
    if (!parsed || (sourceSha256 !== undefined && parsed.sourceSha256 !== sourceSha256)) return undefined;
    if (parsed.kind === 'unavailable') return parsed;
    const digest = parsed.sourceSha256;
    const encoder = new TextEncoder();
    let textBytes = 0;
    function validText(text: string) {
        textBytes += encoder.encode(text).byteLength;
        return textBytes <= DOSSIER_MAP_MAX_CONTENT_BYTES && Boolean(text.trim());
    }
    if (parsed.kind === 'unpaginated') {
        if (!parsed.steps.length) return undefined;
        const steps: DossierUnpaginatedStep[] = [];
        let previousEnd = 0;
        for (const raw of parsed.steps) {
            const step = positionedSchema.safeParse(raw).data;
            if (!step || step.id !== dossierStepId(digest, null, steps.length + 1) || !validText(step.text)
                || step.start < previousEnd || step.end !== step.start + step.text.length) return undefined;
            steps.push(step);
            previousEnd = step.end;
        }
        return { ...parsed, steps };
    }
    let totalSteps = 0;
    const pages: DossierStepPage[] = [];
    for (const raw of parsed.pages) {
        const item = pageSchema.safeParse(raw).data;
        if (!item || item.page !== pages.length + 1 || (totalSteps += item.steps.length) > DOSSIER_MAP_MAX_STEPS) return undefined;
        const steps: DossierStep[] = [];
        let variant = '';
        for (const input of item.steps) {
            const step = stepSchema.safeParse(input).data;
            if (!step || !validText(step.text)) return undefined;
            const id = dossierStepId(digest, item.page, steps.length + 1);
            if (!steps.length) variant = step.id.match(/:ocr:[a-f0-9]{64}$/u)?.[0] ?? '';
            if (step.id !== id + variant) return undefined;
            steps.push(step);
        }
        if (item.status !== dossierStepPageStatus(steps)) return undefined;
        pages.push({ page: item.page, status: item.status, steps, ...(item.coverage ? { coverage: item.coverage } : {}) });
    }
    const map = dossierPagedMap(digest, pages);
    if (parsed.coverage && !map.coverage) return undefined;
    return map;
}
