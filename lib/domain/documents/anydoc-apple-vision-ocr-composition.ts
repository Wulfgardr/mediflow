import { createHash } from 'node:crypto';
import { types } from 'node:util';

import { runAnyDocTesseractDocument, ANYDOC_TESSERACT_ARTIFACT_SET_SHA256, type AnyDocTesseractDocumentResult } from './anydoc-pdf-child-process-owner';
import { buildAnyDocPageManifest } from './anydoc-page-manifest';
import { materializeAnyDocPdfPages } from './anydoc-pdf-page-materializer';
import { ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES, renderAnyDocNeedsOcrPages } from './anydoc-pdf-page-renderer';
import {
    ANYDOC_APPLE_VISION_OCR_SCRIPT_SHA256,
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
} from './anydoc-local-extraction-contract';
import { extractAnyDocLocalBytes, extractAnyDocPageRoutingBytes } from './anydoc-local-extraction-runner';

const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
type Recognizer = (input: readonly Buffer[]) => Promise<AnyDocAppleVisionOcrDocumentResult | AnyDocTesseractDocumentResult>;
const recognizeForHost: Recognizer = (input) => process.platform === 'darwin'
    ? extractAnyDocAppleVisionDocument(input) : runAnyDocTesseractDocument(input);
type OnOcrPages = (pages: ReadonlyMap<number, string>) => void;
let activeLocalOcrDocument = false;
function originalFailure(input: LocalExtractionResult): input is LocalExtractionFailure {
    return input.status === 'review_required' && input.detail === 'image_or_scan'
        && input.receipt.outcome === 'review_required:image_or_scan';
}

/** Continues only an AnyDoc image_or_scan result; the outer source authority retains final currentness. */
export async function continueAnyDocImageOrScanWithLocalOcr(
    attachmentId: string, input: unknown, initial: LocalExtractionResult, onOcrPages?: OnOcrPages,
): Promise<LocalExtractionResult> {
    return continueWithRecognizer(attachmentId, input, initial, recognizeForHost, onOcrPages);
}

async function continueWithRecognizer(attachmentId: string, input: unknown, initial: LocalExtractionResult,
    recognize: Recognizer, onOcrPages?: OnOcrPages): Promise<LocalExtractionResult> {
    if (!originalFailure(initial) || initial.provenance.attachmentId !== attachmentId
        || types.isProxy(input) || !(input instanceof Uint8Array)) return initial;
    let bytes: Buffer; try { bytes = Buffer.from(input); } catch { return initial; }
    const sourceSha256 = sha256(bytes);
    if (bytes.byteLength !== initial.provenance.byteLength || sourceSha256 !== initial.provenance.sourceSha256) return initial;
    const source = { attachmentId, sourceSha256, byteLength: bytes.byteLength };
    if (activeLocalOcrDocument) return mapAnyDocLocalFailure(source, 'resourceLimit');
    activeLocalOcrDocument = true;
    try { return await continueAdmittedLocalOcrDocument(bytes, initial, source, sourceSha256, recognize, onOcrPages); }
    finally { activeLocalOcrDocument = false; }
}

async function continueAdmittedLocalOcrDocument(bytes: Buffer, initial: LocalExtractionResult,
    source: Readonly<{ attachmentId: string; sourceSha256: string; byteLength: number }>,
    sourceSha256: string, recognize: Recognizer, onOcrPages?: OnOcrPages): Promise<LocalExtractionResult> {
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
    const ocrReceiptBindings: string[] = [];
    for (let pageIndex = 0; pageIndex < manifest.pageCount; pageIndex += 1) {
        const page = manifest.pages[pageIndex]; const materialized = materialization.pages[pageIndex];
        if (!page || !materialized || page.page !== pageIndex + 1 || materialized.page !== page.page) return initial;
        let text: string;
        if (page.status === 'needsOcr') {
            const raster = rendered.get(page.page); if (!raster) return initial;
            const pageRecognition = recognized.get(page.page); if (!pageRecognition) return initial;
            if (pageRecognition.receipt.inputSha256 !== raster.receipt.rasterSha256
                || pageRecognition.receipt.inputByteLength !== raster.receipt.rasterByteLength) return initial;
            ocrReceiptBindings.push([
                pageRecognition.receipt.engine === 'apple_vision'
                    ? 'mediflow.anydoc_apple_vision_page_receipt.v1' : 'mediflow.anydoc_tesseract_page_receipt.v1', page.page,
                ...(pageRecognition.receipt.engine === 'tesseract_wasm' ? [ANYDOC_TESSERACT_ARTIFACT_SET_SHA256] : []),
                pageRecognition.receipt.scriptSha256, pageRecognition.receipt.inputSha256,
                pageRecognition.receipt.inputByteLength, pageRecognition.receipt.outputSha256,
                pageRecognition.receipt.outputByteLength, pageRecognition.receipt.averageConfidence,
            ].join('|'));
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
    const result = Buffer.byteLength(markdown, 'utf8') > ANYDOC_LOCAL_EXTRACTION_MAX_MARKDOWN_BYTES
        ? mapAnyDocLocalFailure(source, 'resourceLimit')
        : buildAnyDocLocalExtraction(source, markdown, Object.freeze({
            schemaVersion: ANYDOC_LOCAL_OCR_PROVENANCE_SCHEMA_VERSION,
            engine: recognition.pages[0].receipt.engine,
            scriptSha256: recognition.pages[0].receipt.engine === 'apple_vision'
                ? ANYDOC_APPLE_VISION_OCR_SCRIPT_SHA256 : recognition.pages[0].receipt.scriptSha256,
            pageCount: manifest.pageCount,
            ocrPageCount: ocrReceiptBindings.length,
            receiptSetSha256: sha256(ocrReceiptBindings.join('\n')),
        }));
    if (result.status === 'extracted') onOcrPages?.(new Map([...recognized].map(([page, { text }]) => [page, text])));
    return result;
}

/* real WASM composition smoke on the development host; no platform impersonation. */
export async function continueAnyDocWithTesseractForTest(attachmentId: string, input: unknown,
    initial: LocalExtractionResult): Promise<LocalExtractionResult> {
    if (!process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return initial;
    return continueWithRecognizer(attachmentId, input, initial, runAnyDocTesseractDocument);
}
