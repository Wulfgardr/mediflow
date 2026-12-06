import 'server-only';
import { createHash } from 'node:crypto';

import { continueAnyDocImageOrScanWithLocalOcr, type LocalOcrPage } from './anydoc-apple-vision-ocr-composition';
import { extractAnyDocLocalBytes } from './anydoc-local-extraction-runner';
import { extractPdfCda } from './pdf-cda-extraction';
import { runAnyDocPdfTextMapChild } from './anydoc-pdf-child-process-owner';
import { ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES } from './attachment-extraction-projection-protocol';
import { readAttachmentExtractionProjectionBytes } from './attachment-extraction-projection-transport';
import { qualifiedDossierOrigin } from './dossier-origin-host';
import { independentDossierPdfPages, readDossierPdfPartition } from './dossier-pdf-separation';
import { classifyDossierSource, type DossierHostExtraction } from './dossier-import';
import { readDossierPrescriptionProfiles } from './dossier-prescription';
import { DOSSIER_MAP_MAX_CONTENT_BYTES, DOSSIER_MAP_MAX_STEPS, dossierPagedMap, dossierStepId, dossierStepPageStatus,
    type DossierStepContent, type DossierStepMap, type DossierStepPage } from './dossier-step-map';

let active = false;

export type DossierExtractionHostOutcome = { status: 'busy' } | { status: 'unreadable' } | { status: 'separation_unavailable' } | { status: 'separated'; originals: string[] } | DossierHostExtraction;

function unpaginatedMap(sourceSha256: string, markdown: string): DossierStepMap {
    const identity = { schemaVersion: 1 as const, sourceSha256 };
    if (Buffer.byteLength(markdown, 'utf8') > DOSSIER_MAP_MAX_CONTENT_BYTES) {
        return { ...identity, kind: 'unavailable', reason: 'resource_limit' };
    }
    const steps = [];
    for (const match of markdown.matchAll(/[^\r\n]+/gu)) {
        const text = match[0];
        if (!text.trim()) continue;
        if (steps.length === DOSSIER_MAP_MAX_STEPS) return { ...identity, kind: 'unavailable', reason: 'resource_limit' };
        const start = match.index;
        steps.push({ id: dossierStepId(sourceSha256, null, steps.length + 1), text, bounds: null, start, end: start + text.length });
    }
    return steps.length ? { ...identity, kind: 'unpaginated', steps } : { ...identity, kind: 'unavailable', reason: 'unreadable' };
}

type NativePage = Readonly<{ complete: boolean; steps: readonly DossierStepContent[] }>;

function mapPages(sourceSha256: string, pageCount: number, ocrPages: ReadonlyMap<number, LocalOcrPage>,
    nativePages: readonly NativePage[]): DossierStepMap {
    const sources = Array.from({ length: pageCount }, (_, index) => {
        const ocr = ocrPages.get(index + 1);
        const native = nativePages[index];
        const content = ocr ? ocr.lines ?? [{ text: ocr.text, bounds: null }] : native?.steps ?? [];
        return { content, ocr, complete: ocr !== undefined || native?.complete === true };
    });
    const total = sources.reduce((sum, { content }) => ({
        steps: sum.steps + content.length,
        bytes: sum.bytes + content.reduce((bytes, { text }) => bytes + Buffer.byteLength(text, 'utf8'), 0),
    }), { steps: 0, bytes: 0 });
    const redistribute = total.steps > DOSSIER_MAP_MAX_STEPS || total.bytes > DOSSIER_MAP_MAX_CONTENT_BYTES;
    let remainingSteps = DOSSIER_MAP_MAX_STEPS;
    let remainingBytes = DOSSIER_MAP_MAX_CONTENT_BYTES;
    const pages = sources.map(({ content, ocr, complete }, index): DossierStepPage => {
        const page = index + 1;
        const pagesLeft = redistribute ? pageCount - index : 1;
        const stepBudget = Math.floor(remainingSteps / pagesLeft);
        const byteBudget = Math.floor(remainingBytes / pagesLeft);
        const variant = ocr && createHash('sha256').update(ocr.lines ? JSON.stringify(ocr.lines) : ocr.text).digest('hex');
        const steps = [];
        let usedBytes = 0;
        for (const step of content) {
            const bytes = Buffer.byteLength(step.text, 'utf8');
            if (steps.length === stepBudget || usedBytes + bytes > byteBudget) break;
            usedBytes += bytes;
            steps.push({ ...step, id: dossierStepId(sourceSha256, page, steps.length + 1, variant) });
        }
        remainingSteps -= steps.length;
        remainingBytes -= usedBytes;
        const coverage = !complete || steps.length < content.length ? 'partial' : undefined;
        return { page, status: dossierStepPageStatus(steps), steps, ...(coverage ? { coverage } : {}) };
    });
    return dossierPagedMap(sourceSha256, pages);
}

async function pagedMap(sourceSha256: string, bytes: Uint8Array, ocrPages: ReadonlyMap<number, LocalOcrPage>,
    ocrDocumentPageCount: number | undefined): Promise<DossierStepMap> {
    const result = await runAnyDocPdfTextMapChild(bytes);
    if (result.status === 'text_mapped' && (ocrDocumentPageCount === undefined || result.pages.length === ocrDocumentPageCount))
        return mapPages(sourceSha256, result.pages.length, ocrPages, result.pages);
    if (ocrDocumentPageCount !== undefined)
        return mapPages(sourceSha256, ocrDocumentPageCount, ocrPages, []);
    return { schemaVersion: 1, sourceSha256, kind: 'unavailable',
        reason: result.status === 'failed' && (result.reason === 'resource_limit' || result.reason === 'timeout')
            ? 'resource_limit' : 'unreadable' };
}

export async function extractDossierSourceBytes(input: Uint8Array, signal?: AbortSignal): Promise<DossierHostExtraction> {
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (input.byteLength > ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES) return { status: 'failed', detail: 'resource_limit' };
    const bytes = new Uint8Array(input);
    try { return await extractBoundDossierSource(bytes, signal); }
    finally { bytes.fill(0); }
}

function localPrescriptionProfiles(): DossierHostExtraction['prescriptionProfiles'] {
    const input = process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES;
    if (input === undefined) return undefined;
    if (Buffer.byteLength(input, 'utf8') > 64 * 1024) return 'invalid';
    try { return readDossierPrescriptionProfiles(JSON.parse(input)) ?? 'invalid'; }
    catch { return 'invalid'; }
}

async function extractBoundDossierSource(bytes: Uint8Array, signal?: AbortSignal): Promise<DossierHostExtraction> {
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    const originEvidence = qualifiedDossierOrigin(sourceSha256);
    if (originEvidence?.lifecycle === 'draft') return { status: 'failed', detail: 'unavailable', originEvidence };
    const id = `dossier-${sourceSha256.slice(0, 32)}`;
    const { kind } = classifyDossierSource({ name: '', size: bytes.byteLength, head: bytes.subarray(0, 16) });
    const pdf = kind === 'pdf';
    const unavailableMap = { schemaVersion: 1 as const, sourceSha256, kind: 'unavailable' as const, reason: 'unreadable' as const };
    const cdaResult = pdf ? await extractPdfCda(bytes) : { status: 'absent' } as const;
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    const prescriptionProfiles = pdf && cdaResult.status === 'absent' ? localPrescriptionProfiles() : undefined;
    const provenance = { ...(cdaResult.status === 'absent' ? {} : { cda: cdaResult }),
        ...(prescriptionProfiles ? { prescriptionProfiles } : {}), ...(originEvidence ? { originEvidence } : {}) };
    let result = await extractAnyDocLocalBytes(id, bytes);
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (result.status === 'denied') return { status: 'failed', detail: 'unavailable', ...provenance,
        ...(pdf || kind === 'image' ? { stepMap: unavailableMap } : {}) };
    const imageOrScan = result.status === 'review_required' && result.detail === 'image_or_scan';
    let ocrPages: ReadonlyMap<number, LocalOcrPage> = new Map();
    if (imageOrScan || (!pdf && result.status === 'review_required' && result.detail === 'unsupported_format')) {
        result = await continueAnyDocImageOrScanWithLocalOcr(id, bytes, result, {
            kind: pdf ? 'pdf' : 'image', onOcrPages: (pages) => { ocrPages = pages; },
        });
        if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    }
    if (result.status === 'denied') return { status: 'failed', detail: 'unavailable', ...provenance,
        ...(pdf || kind === 'image' ? { stepMap: unavailableMap } : {}) };
    const ocr = result.receipt.ocrProvenance;
    const stepMap = pdf
        ? (result.status === 'extracted' || imageOrScan || result.detail === 'empty_extraction')
            ? await pagedMap(sourceSha256, bytes, ocrPages, ocr?.pageCount)
            : { schemaVersion: 1 as const, sourceSha256, kind: 'unavailable' as const,
                reason: result.detail === 'resource_limit' ? 'resource_limit' as const : 'unreadable' as const }
        : ocrPages.size ? mapPages(sourceSha256, 1, ocrPages, [])
            : result.status === 'extracted' ? unpaginatedMap(sourceSha256, result.markdown) : undefined;
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (result.status !== 'extracted') {
        return { status: 'failed', detail: kind === 'image' && result.detail === 'unsupported_format' ? 'image_or_scan' : result.detail,
            ...provenance, ...(stepMap ? { stepMap } : {}) };
    }
    return { status: 'extracted', markdown: result.markdown,
        ocr: ocr ? { pageCount: ocr.pageCount, ocrPageCount: ocr.ocrPageCount } : null,
        ...provenance, ...(stepMap ? { stepMap } : {}) };
}

export async function extractDossierSource(request: Request): Promise<DossierExtractionHostOutcome> {
    if (active) return { status: 'busy' };
    active = true;
    let bytes: Uint8Array | null = null;
    try {
        const signal = request.signal;
        const partition = request.headers.get('x-dossier-page-partition');
        const groups = partition === null ? null : readDossierPdfPartition(partition);
        if (partition !== null && !groups) return { status: 'unreadable' };
        bytes = await readAttachmentExtractionProjectionBytes(request, { signal, current: () => !signal.aborted });
        if (!bytes || signal.aborted) return { status: 'unreadable' };
        if (groups) {
            const digest = createHash('sha256').update(bytes).digest('hex');
            if (qualifiedDossierOrigin(digest)?.lifecycle === 'draft') return { status: 'separation_unavailable' };
            const pdfs = await independentDossierPdfPages(bytes, groups, signal);
            if (!pdfs) return { status: 'separation_unavailable' };
            try { return { status: 'separated', originals: pdfs.map(pdf => pdf.toString('base64')) }; }
            finally { pdfs.forEach(pdf => pdf.fill(0)); }
        }
        const outcome = await extractBoundDossierSource(bytes, signal);
        return signal.aborted ? { status: 'unreadable' } : outcome;
    } catch {
        return { status: 'failed', detail: 'admission_unavailable' };
    } finally {
        bytes?.fill(0);
        active = false;
    }
}
