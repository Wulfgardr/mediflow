import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { runAnyDocTesseractDocument, ANYDOC_TESSERACT_ARTIFACT_SET_SHA256, type AnyDocTesseractDocumentResult } from './anydoc-pdf-child-process-owner';
import { buildAnyDocPageManifest } from './anydoc-page-manifest';
import { materializeAnyDocPdfPages } from './anydoc-pdf-page-materializer';
import { ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES, renderAnyDocNeedsOcrPages, type AnyDocPdfPageRenderReceipt } from './anydoc-pdf-page-renderer';
import {
    extractAnyDocAppleVisionDocument,
    type AnyDocAppleVisionOcrDocumentResult,
} from './anydoc-apple-vision-ocr';
import {
    ANYDOC_LOCAL_EXTRACTION_MAX_MARKDOWN_BYTES,
    ANYDOC_LOCAL_OCR_PROVENANCE_SCHEMA_VERSION,
    buildAnyDocLocalExtraction,
    mapAnyDocLocalFailure,
    type LocalExtractionFailure,
    type LocalExtractionResult,
    type LocalAttachmentByteSource,
} from './anydoc-local-extraction-contract';
import { extractAnyDocLocalBytes, extractAnyDocPageRoutingBytes } from './anydoc-local-extraction-runner';
import { readDossierStepBounds, type DossierStepContent } from './dossier-step-map';

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
type Recognizer = (input: readonly Buffer[]) => Promise<AnyDocAppleVisionOcrDocumentResult | AnyDocTesseractDocumentResult>;
const recognizeForHost: Recognizer = (input) => process.platform === 'darwin'
    ? extractAnyDocAppleVisionDocument(input) : runAnyDocTesseractDocument(input);
type RecognizedPage = Extract<Awaited<ReturnType<Recognizer>>, { status: 'recognized' }>['pages'][number];
export type LocalOcrPage = Readonly<{ text: string; lines: readonly DossierStepContent[] | null }>;
type DossierOcrDestination = Readonly<{
    kind: 'pdf' | 'image';
    onOcrPages: (pages: ReadonlyMap<number, LocalOcrPage>) => void;
}>;
let activeLocalOcrDocument = false;
export async function continueAnyDocImageOrScanWithLocalOcr(
    attachmentId: string, input: unknown, initial: LocalExtractionResult, dossier?: DossierOcrDestination,
): Promise<LocalExtractionResult> {
    return continueWithRecognizer(attachmentId, input, initial, recognizeForHost, dossier);
}

async function continueWithRecognizer(attachmentId: string, input: unknown, initial: LocalExtractionResult,
    recognize: Recognizer, dossier?: DossierOcrDestination): Promise<LocalExtractionResult> {
    const standalone = dossier?.kind === 'image';
    if (initial.status !== 'review_required'
        || (initial.detail !== 'image_or_scan' && !(standalone && initial.detail === 'unsupported_format'))
        || initial.receipt.outcome !== `review_required:${initial.detail}`
        || initial.provenance.attachmentId !== attachmentId
        || types.isProxy(input) || !(input instanceof Uint8Array)) return initial;
    let bytes: Buffer; try { bytes = Buffer.from(input); } catch { return initial; }
    try {
        const sourceSha256 = sha256(bytes);
        if (bytes.byteLength !== initial.provenance.byteLength || sourceSha256 !== initial.provenance.sourceSha256) return initial;
        const source = { attachmentId, sourceSha256, byteLength: bytes.byteLength };
        if (activeLocalOcrDocument) return mapAnyDocLocalFailure(source, 'resourceLimit');
        activeLocalOcrDocument = true;
        try {
            return standalone ? await recognizeStandaloneImage(bytes, initial, source, recognize, dossier)
                : await continueAdmittedLocalOcrDocument(bytes, initial, source, recognize, dossier);
        } finally { activeLocalOcrDocument = false; }
    } finally { bytes.fill(0); }
}

function pageReceiptBinding(page: number, { receipt }: RecognizedPage, raster?: AnyDocPdfPageRenderReceipt): string {
    const engineBinding = receipt.engine === 'apple_vision'
        ? ['mediflow.anydoc_apple_vision_page_receipt.v2', page, receipt.lineGeometrySha256 ?? '',
            ...(raster ? [raster.rendererSha256, raster.pageSha256, raster.viewportWidth, raster.viewportHeight] : [])]
        : ['mediflow.anydoc_tesseract_page_receipt.v1', page, ANYDOC_TESSERACT_ARTIFACT_SET_SHA256];
    return [...engineBinding, receipt.scriptSha256, receipt.inputSha256, receipt.inputByteLength,
        receipt.outputSha256, receipt.outputByteLength, receipt.averageConfidence].join('|');
}

function visiblePage(recognition: RecognizedPage, raster?: AnyDocPdfPageRenderReceipt): LocalOcrPage {
    const { text } = recognition;
    const lines = 'lines' in recognition ? recognition.lines : null;
    if (!lines || !raster) return { text, lines };
    const visibleLines = lines.map((line) => {
        if (!line.bounds) return line;
        const { x, y, width, height } = line.bounds;
        const horizontal = raster.widthPixels / raster.viewportWidth;
        const vertical = raster.heightPixels / raster.viewportHeight;
        const bounds = {
            x: x * horizontal, y: y * vertical,
            width: Math.min(1, (x + width) * horizontal) - x * horizontal,
            height: Math.min(1, (y + height) * vertical) - y * vertical,
        };
        return { text: line.text, bounds: readDossierStepBounds(bounds) ? bounds : null };
    });
    return { text, lines: visibleLines.some(({ bounds }) => bounds !== null) ? visibleLines : null };
}

function buildOcrExtraction(source: LocalAttachmentByteSource, markdown: string,
    { receipt }: RecognizedPage, pageCount: number, bindings: readonly string[]): LocalExtractionResult {
    return Buffer.byteLength(markdown, 'utf8') > ANYDOC_LOCAL_EXTRACTION_MAX_MARKDOWN_BYTES
        ? mapAnyDocLocalFailure(source, 'resourceLimit')
        : buildAnyDocLocalExtraction(source, markdown, Object.freeze({
            schemaVersion: ANYDOC_LOCAL_OCR_PROVENANCE_SCHEMA_VERSION,
            engine: receipt.engine, scriptSha256: receipt.scriptSha256, pageCount, ocrPageCount: bindings.length,
            receiptSetSha256: sha256(bindings.join('\n')),
        }));
}

async function recognizeStandaloneImage(bytes: Buffer, initial: LocalExtractionFailure,
    source: LocalAttachmentByteSource, recognize: Recognizer, dossier: DossierOcrDestination): Promise<LocalExtractionResult> {
    const recognition = await recognize([bytes]);
    if (recognition.status !== 'recognized') {
        if (recognition.reason === 'empty_output') return buildAnyDocLocalExtraction(source, '');
        if (recognition.reason === 'timeout' || recognition.reason === 'resource_limit' || recognition.reason === 'busy')
            return mapAnyDocLocalFailure(source, 'resourceLimit');
        return initial;
    }
    const [page] = recognition.pages;
    if (recognition.pages.length !== 1 || !page || page.receipt.inputSha256 !== source.sourceSha256
        || page.receipt.inputByteLength !== source.byteLength) return initial;
    const result = buildOcrExtraction(source, page.text, page, 1, [pageReceiptBinding(1, page)]);
    if (result.status === 'extracted') dossier.onOcrPages(new Map([[1, visiblePage(page)]]));
    return result;
}

async function continueAdmittedLocalOcrDocument(bytes: Buffer, initial: LocalExtractionResult,
    source: LocalAttachmentByteSource, recognize: Recognizer, dossier?: DossierOcrDestination): Promise<LocalExtractionResult> {
    const { sourceSha256 } = source;
    const routing = await extractAnyDocPageRoutingBytes(bytes);
    if (!routing || routing.pageCount > ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES) return initial;
    const materialization = await materializeAnyDocPdfPages(bytes, sourceSha256, routing);
    if (materialization.status !== 'materialized') return initial;

    // This content-only binding never leaves the fallback. Database currentness remains owned by finalize().
    const manifest = await buildAnyDocPageManifest({ documentSourceRef: sourceSha256, documentRevision: 1,
        documentFreshnessEpoch: 1, sourceSha256, sourceByteLength: bytes.byteLength }, routing, materialization);
    if (manifest.status !== 'classified') return initial;
    const rendering = await renderAnyDocNeedsOcrPages(manifest, materialization);
    if (rendering.status !== 'rendered') return initial;
    const rendered = new Map(rendering.pages.map((page) => [page.page, page] as const));
    const recognition = await recognize(rendering.pages.map((page) => page.pngBytes));
    if (recognition.status !== 'recognized') {
        return recognition.reason === 'empty_output'
            ? buildAnyDocLocalExtraction(source, '')
            : mapAnyDocLocalFailure(source,
                recognition.reason === 'busy' || recognition.reason === 'resource_limit' || recognition.reason === 'timeout' ? 'resourceLimit' : 'io');
    }
    if (recognition.pages.length !== rendering.pages.length) return initial;
    const recognized = new Map(rendering.pages.map((page, index) => [page.page, recognition.pages[index]] as const));
    const output: string[] = [];
    const ocrPages = new Map<number, LocalOcrPage>();
    const ocrReceiptBindings: string[] = [];
    for (let pageIndex = 0; pageIndex < manifest.pageCount; pageIndex += 1) {
        const page = manifest.pages[pageIndex]; const materialized = materialization.pages[pageIndex];
        if (!page || !materialized || page.page !== pageIndex + 1 || materialized.page !== page.page) return initial;
        let text: string;
        if (page.status === 'needsOcr') {
            const raster = rendered.get(page.page); if (!raster) return initial;
            const pageRecognition = recognized.get(page.page); if (!pageRecognition?.text.trim()) return initial;
            if (pageRecognition.receipt.inputSha256 !== raster.receipt.rasterSha256
                || pageRecognition.receipt.inputByteLength !== raster.receipt.rasterByteLength) return initial;
            ocrReceiptBindings.push(pageReceiptBinding(page.page, pageRecognition, raster.receipt));
            if (dossier) ocrPages.set(page.page, visiblePage(pageRecognition, raster.receipt));
            text = pageRecognition.text;
        } else if (page.status === 'native') {
            const native = await extractAnyDocLocalBytes(`${sourceSha256}:p${page.page}`, materialized.pdfBytes);
            if (native.status !== 'extracted' || native.provenance.sourceSha256 !== page.pageSha256
                || native.receipt.markdownSha256 !== page.nativeEvidence?.markdownSha256) return initial;
            text = native.markdown;
        } else return initial;
        output.push(manifest.pageCount === 1 ? text : `## Pagina ${page.page}\n\n${text}`);
    }
    if (ocrReceiptBindings.length < 1 || ocrReceiptBindings.length !== rendered.size) return initial;
    const markdown = output.join('\n\n---\n\n');
    const result = buildOcrExtraction(source, markdown, recognition.pages[0], manifest.pageCount, ocrReceiptBindings);
    if (result.status === 'extracted') dossier?.onOcrPages(ocrPages);
    return result;
}

/* real WASM composition smoke on the development host; no platform impersonation. */
export async function continueAnyDocWithTesseractForTest(attachmentId: string, input: unknown,
    initial: LocalExtractionResult, recognize: Recognizer = runAnyDocTesseractDocument): Promise<LocalExtractionResult> {
    if (!process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return initial;
    return continueWithRecognizer(attachmentId, input, initial, recognize);
}
