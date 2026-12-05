export interface DossierStepBounds {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface DossierStepContent {
    readonly text: string;
    readonly bounds: DossierStepBounds | null;
}

export interface DossierStep extends DossierStepContent {
    readonly id: string;
}

export interface DossierUnpaginatedStep extends DossierStep {
    readonly start: number;
    readonly end: number;
}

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

const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function readDossierStepBounds(value: unknown): value is DossierStepBounds {
    if (!record(value)) return false;
    const { x, y, width, height } = value;
    return typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number'
        && x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1;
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

export function readDossierStepMap(value: unknown, sourceSha256?: string): DossierStepMap | undefined {
    if (!record(value) || value.schemaVersion !== 1 || typeof value.sourceSha256 !== 'string'
        || !SHA256.test(value.sourceSha256)
        || (sourceSha256 !== undefined && value.sourceSha256 !== sourceSha256)) return undefined;
    const digest = value.sourceSha256;
    const identity = { schemaVersion: 1 as const, sourceSha256: digest };
    if (value.kind === 'unavailable' && (value.reason === 'resource_limit' || value.reason === 'unreadable')) {
        return { ...identity, kind: value.kind, reason: value.reason };
    }

    let totalSteps = 0;
    let textBytes = 0;
    const encoder = new TextEncoder();
    const readSteps = (raw: unknown, page: number | null): DossierStep[] | undefined => {
        if (!Array.isArray(raw) || (totalSteps += raw.length) > DOSSIER_MAP_MAX_STEPS) return undefined;
        const steps: DossierStep[] = [];
        let variant: string | null | undefined;
        for (const [index, item] of raw.entries()) {
            if (!record(item) || typeof item.id !== 'string' || typeof item.text !== 'string'
                || item.text.length > DOSSIER_MAP_MAX_CONTENT_BYTES
                || (textBytes += encoder.encode(item.text).byteLength) > DOSSIER_MAP_MAX_CONTENT_BYTES || !item.text.trim()
                || (item.bounds !== null && (!readDossierStepBounds(item.bounds) || page === null))) return undefined;
            const id = dossierStepId(digest, page, index + 1);
            const ocrPrefix = `${id}:ocr:`;
            const stepVariant = item.id === id ? null : item.id.startsWith(ocrPrefix) ? item.id.slice(ocrPrefix.length) : '';
            if (stepVariant !== null && (page === null || !SHA256.test(stepVariant))) return undefined;
            if (variant !== undefined && stepVariant !== variant) return undefined;
            variant = stepVariant;
            const { bounds } = item;
            steps.push({ id: item.id, text: item.text,
                bounds: bounds && { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } });
        }
        return steps;
    };
    if (value.kind === 'unpaginated') {
        const steps = readSteps(value.steps, null);
        if (!steps?.length) return undefined;
        const positioned: DossierUnpaginatedStep[] = [];
        let previousEnd = 0;
        for (const [index, raw] of (value.steps as unknown[]).entries()) {
            const step = steps[index];
            if (!record(raw) || typeof raw.start !== 'number' || typeof raw.end !== 'number'
                || !Number.isSafeInteger(raw.start) || !Number.isSafeInteger(raw.end)
                || raw.start < previousEnd || raw.end !== raw.start + step.text.length
                || raw.end > DOSSIER_MAP_MAX_CONTENT_BYTES) return undefined;
            positioned.push({ ...step, start: raw.start, end: raw.end });
            previousEnd = raw.end;
        }
        return { ...identity, kind: value.kind, steps: positioned };
    }
    if (value.kind !== 'paged' || !Array.isArray(value.pages)
        || (value.coverage !== undefined && value.coverage !== 'partial')
        || value.pages.length < 1 || value.pages.length > DOSSIER_MAP_MAX_PAGES) return undefined;
    const pages: DossierStepPage[] = [];
    for (const [index, item] of value.pages.entries()) {
        const page = index + 1;
        if (!record(item) || item.page !== page || (item.coverage !== undefined && item.coverage !== 'partial')) return undefined;
        const steps = readSteps(item.steps, page);
        if (!steps) return undefined;
        const status = dossierStepPageStatus(steps);
        if (item.status !== status) return undefined;
        pages.push({ page, status, steps, ...(item.coverage === 'partial' ? { coverage: item.coverage } : {}) });
    }
    const map = dossierPagedMap(digest, pages);
    if (value.coverage === 'partial' && map.coverage !== 'partial') return undefined;
    return map;
}
