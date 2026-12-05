import 'server-only';
import { createHash } from 'node:crypto';

import { continueAnyDocImageOrScanWithLocalOcr } from './anydoc-apple-vision-ocr-composition';
import { extractAnyDocLocalBytes } from './anydoc-local-extraction-runner';
import { runAnyDocPdfTextMapChild } from './anydoc-pdf-child-process-owner';
import { ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES } from './attachment-extraction-projection-protocol';
import { readAttachmentExtractionProjectionBytes } from './attachment-extraction-projection-transport';
import type { DossierHostExtraction } from './dossier-import';
import { DOSSIER_MAP_MAX_CONTENT_BYTES, DOSSIER_MAP_MAX_STEPS, dossierStepId, dossierStepPageStatus, type DossierStepMap } from './dossier-step-map';

let active = false;

export type DossierExtractionHostOutcome = { status: 'busy' } | { status: 'unreadable' } | DossierHostExtraction;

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

async function pagedMap(sourceSha256: string, bytes: Uint8Array, ocrPages: ReadonlyMap<number, string>): Promise<DossierStepMap> {
    const identity = { schemaVersion: 1 as const, sourceSha256 };
    const result = await runAnyDocPdfTextMapChild(bytes);
    if (result.status !== 'text_mapped') {
        return { ...identity, kind: 'unavailable', reason: result.reason === 'resource_limit' || result.reason === 'timeout'
            ? 'resource_limit' : 'unreadable' };
    }
    const pages = result.pages.map((nativeSteps, index) => {
        const page = index + 1;
        const ocrText = ocrPages.get(page);
        const content = ocrText === undefined ? nativeSteps : [{ text: ocrText, bounds: null }];
        const variant = ocrText === undefined ? undefined : createHash('sha256').update(ocrText).digest('hex');
        const steps = content.map((step, ordinal) => ({ ...step, id: dossierStepId(sourceSha256, page, ordinal + 1, variant) }));
        return { page, status: dossierStepPageStatus(steps), steps };
    });
    let textBytes = 0;
    let stepCount = 0;
    for (const page of pages) {
        stepCount += page.steps.length;
        for (const step of page.steps) textBytes += Buffer.byteLength(step.text, 'utf8');
    }
    if (textBytes > DOSSIER_MAP_MAX_CONTENT_BYTES || stepCount > DOSSIER_MAP_MAX_STEPS) return { ...identity, kind: 'unavailable', reason: 'resource_limit' };
    return { ...identity, kind: 'paged', pages };
}

export async function extractDossierSourceBytes(input: Uint8Array, signal?: AbortSignal): Promise<DossierHostExtraction> {
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (input.byteLength > ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES) return { status: 'failed', detail: 'resource_limit' };
    const bytes = new Uint8Array(input);
    try { return await extractBoundDossierSource(bytes, signal); }
    finally { bytes.fill(0); }
}

async function extractBoundDossierSource(bytes: Uint8Array, signal?: AbortSignal): Promise<DossierHostExtraction> {
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `dossier-${sourceSha256.slice(0, 32)}`;
    const pdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
    let result = await extractAnyDocLocalBytes(id, bytes);
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (result.status === 'denied') return { status: 'failed', detail: 'unavailable' };
    const imageOrScan = result.status === 'review_required' && result.detail === 'image_or_scan';
    let ocrPages: ReadonlyMap<number, string> = new Map();
    if (imageOrScan) {
        result = await continueAnyDocImageOrScanWithLocalOcr(id, bytes, result, (pages) => { ocrPages = pages; });
        if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    }
    if (result.status === 'denied') return { status: 'failed', detail: 'unavailable' };
    const stepMap = pdf
        ? (result.status === 'extracted' || imageOrScan || result.detail === 'empty_extraction')
            ? await pagedMap(sourceSha256, bytes, ocrPages)
            : { schemaVersion: 1 as const, sourceSha256, kind: 'unavailable' as const,
                reason: result.detail === 'resource_limit' ? 'resource_limit' as const : 'unreadable' as const }
        : result.status === 'extracted' ? unpaginatedMap(sourceSha256, result.markdown) : undefined;
    if (signal?.aborted) return { status: 'failed', detail: 'unavailable' };
    if (result.status !== 'extracted') {
        return { status: 'failed', detail: result.detail, ...(stepMap ? { stepMap } : {}) };
    }
    const ocr = result.receipt.ocrProvenance;
    return { status: 'extracted', markdown: result.markdown,
        ocr: ocr ? { pageCount: ocr.pageCount, ocrPageCount: ocr.ocrPageCount } : null,
        ...(stepMap ? { stepMap } : {}) };
}

export async function extractDossierSource(request: Request): Promise<DossierExtractionHostOutcome> {
    if (active) return { status: 'busy' };
    active = true;
    let bytes: Uint8Array | null = null;
    try {
        const signal = request.signal;
        bytes = await readAttachmentExtractionProjectionBytes(request, { signal, current: () => !signal.aborted });
        if (!bytes || signal.aborted) return { status: 'unreadable' };
        const outcome = await extractBoundDossierSource(bytes, signal);
        return signal.aborted ? { status: 'unreadable' } : outcome;
    } catch {
        return { status: 'failed', detail: 'unavailable' };
    } finally {
        bytes?.fill(0);
        active = false;
    }
}
