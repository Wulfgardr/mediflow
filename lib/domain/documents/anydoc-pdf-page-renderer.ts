import rendererProfiles from '../../../scripts/anydoc-pdf-renderer-profiles.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { ANYDOC_LOCAL_EXTRACTION_MAX_MARKDOWN_BYTES, ANYDOC_LOCAL_EXTRACTION_MAX_SOURCE_BYTES } from './anydoc-local-extraction-contract';
import { ANYDOC_PAGE_ROUTING_MAX_PAGE_COUNT, ANYDOC_PAGE_ROUTING_SCHEMA_VERSION } from './anydoc-local-extraction-runner';
import { ANYDOC_PAGE_MANIFEST_SCHEMA_VERSION, type AnyDocPageManifestSourceBinding } from './anydoc-page-manifest';
import { ANYDOC_PDF_CHILD_JOB_TIMEOUT_MS, ANYDOC_PDF_CHILD_MAX_OLD_SPACE_MB, ANYDOC_PDF_CHILD_PROTOCOL_SCHEMA_VERSION,
    ANYDOC_PDF_CHILD_WORKER_SHA256, runAnyDocPdfRenderingChild,
    type AnyDocPdfChildFailureReason } from './anydoc-pdf-child-process-owner';
import { ANYDOC_PDF_PAGE_MATERIALIZER_MAX_OUTPUT_BYTES, ANYDOC_PDF_PAGE_MATERIALIZER_SCHEMA_VERSION,
    ANYDOC_PDF_PAGE_MATERIALIZER_SHA256 } from './anydoc-pdf-page-materializer';
export const ANYDOC_PDF_PAGE_RENDERER_SCHEMA_VERSION = 'mediflow.anydoc_pdf_page_renderer.v1' as const;
const hostProfile = rendererProfiles.find((entry) => entry.platform === process.platform && entry.arch === process.arch);
export const ANYDOC_PDF_PAGE_RENDERER_RUNTIME_PROFILE_ID = `mediflow.pdfjs_png.node24.${process.platform}_${process.arch}.v1`;
export const ANYDOC_PDF_PAGE_RENDERER_DPI = 144; export const ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES = 16;
export const ANYDOC_PDF_PAGE_RENDERER_MAX_DIMENSION_PIXELS = 4096;
export const ANYDOC_PDF_PAGE_RENDERER_MAX_PIXELS = 12_000_000;
export const ANYDOC_PDF_PAGE_RENDERER_MAX_RASTER_BYTES = 16 * 1024 * 1024;
export const ANYDOC_PDF_PAGE_RENDERER_MAX_TOTAL_RASTER_BYTES = 32 * 1024 * 1024;
export const ANYDOC_PDF_PAGE_RENDERER_PAGE_TIMEOUT_MS = 10_000;
export const ANYDOC_PDF_PAGE_RENDERER_CLEANUP_OBSERVATION_MS = 250;
const PDFJS_VERSION = '4.10.38';
const PDFJS_TARBALL_SHA256 = '1011b38553532d7078c59f26b15a471f8dae00f101b60e2add9b8511737a1ce0';
const CANVAS_VERSION = '0.1.100';
const CANVAS_TARBALL_SHA256 = 'ec7dc504d4ade7fd36846d16643e50eed5c914335f3a86b6a2a8d632391e5bfa';
const BACKEND_ID = '@napi-rs/canvas';
const BACKEND_PROFILE_ID = hostProfile?.package ?? 'unsupported';
const BACKEND_PROFILE_TARBALL_SHA256 = hostProfile?.tarballSha256 ?? '';
export const ANYDOC_PDF_PAGE_RENDERER_ENGINE_DESCRIPTOR = [
    'engine=pdfjs-dist@4.10.38;integrity=sha512-/Y3fcFrXEAsMjJXeL9J8+ZG9U01LbuWaYypvDW2ycW1jL269L3js3DVBjDJ0Up9Np1uqDXsDrRihHANhZOlwdQ==;tarballSha256=1011b38553532d7078c59f26b15a471f8dae00f101b60e2add9b8511737a1ce0',
    'backend=@napi-rs/canvas@0.1.100;integrity=sha512-xglYA6q3XO5P3BNJYxVZ1IV7DLVjp1Py6nwag88YntrS+3vKHyYcMqXVS4ZztJmwz2uGvz1FWhI/4LgbR5uQDA==;tarballSha256=ec7dc504d4ade7fd36846d16643e50eed5c914335f3a86b6a2a8d632391e5bfa',
    `backendProfile=${BACKEND_PROFILE_ID}@${CANVAS_VERSION};integrity=${hostProfile?.integrity ?? ''};tarballSha256=${BACKEND_PROFILE_TARBALL_SHA256}`,
    `profile=${ANYDOC_PDF_PAGE_RENDERER_RUNTIME_PROFILE_ID};platform=${process.platform};arch=${process.arch};node=24`,
    `isolation=${ANYDOC_PDF_CHILD_PROTOCOL_SCHEMA_VERSION};workerSha256=${ANYDOC_PDF_CHILD_WORKER_SHA256};concurrency=1;queue=none;hardTimeout=${ANYDOC_PDF_CHILD_JOB_TIMEOUT_MS};termination=SIGKILL;maxOldSpaceMb=${ANYDOC_PDF_CHILD_MAX_OLD_SPACE_MB};permission=readOnlyPackageRoot,noWrite,noChild,noWorker;addons=renderOnly;networkGuard=closedImportsAndGlobals`,
    'options=disableWorker:true,isEvalSupported:false,useSystemFonts:false,standardFonts:pdfjsPackageAllowlist,useWorkerFetch:false,stopAtErrors:true,disableRange:true,disableStream:true,disableAutoFetch:true,durationMode:sharedDeadline,parentDigest:true,parentPngStructure:true',
    `limits=dpi:${ANYDOC_PDF_PAGE_RENDERER_DPI},pages:${ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES},dimension:${ANYDOC_PDF_PAGE_RENDERER_MAX_DIMENSION_PIXELS},pixels:${ANYDOC_PDF_PAGE_RENDERER_MAX_PIXELS},raster:${ANYDOC_PDF_PAGE_RENDERER_MAX_RASTER_BYTES},totalRaster:${ANYDOC_PDF_PAGE_RENDERER_MAX_TOTAL_RASTER_BYTES},pageTimeout:${ANYDOC_PDF_PAGE_RENDERER_PAGE_TIMEOUT_MS},cleanupObservation:${ANYDOC_PDF_PAGE_RENDERER_CLEANUP_OBSERVATION_MS}`,
].join('\n');
export const ANYDOC_PDF_PAGE_RENDERER_ENGINE_SHA256 = createHash('sha256').update(ANYDOC_PDF_PAGE_RENDERER_ENGINE_DESCRIPTOR).digest('hex');
const SHA256 = /^[a-f0-9]{64}$/u;
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
export type AnyDocPdfPageRendererFailureReason = 'invalid_manifest' | 'routing_manifest_mismatch'
    | 'invalid_materialization' | 'source_binding_mismatch' | 'page_evidence_mismatch'
    | 'resource_limit' | 'engine_unavailable' | 'render_failed' | 'timeout';
export interface AnyDocPdfPageRenderReceipt {
    readonly documentSourceRef: string; readonly documentRevision: number; readonly documentFreshnessEpoch: number;
    readonly sourceSha256: string; readonly sourceByteLength: number; readonly page: number; readonly admission: 'needsOcr';
    readonly pageSha256: string; readonly pageByteLength: number; readonly routingSha256: string;
    readonly materializerSha256: typeof ANYDOC_PDF_PAGE_MATERIALIZER_SHA256;
    readonly rendererProfileId: typeof ANYDOC_PDF_PAGE_RENDERER_RUNTIME_PROFILE_ID;
    readonly rendererSha256: typeof ANYDOC_PDF_PAGE_RENDERER_ENGINE_SHA256;
    readonly engine: 'pdfjs-dist'; readonly engineVersion: typeof PDFJS_VERSION; readonly engineSha256: typeof PDFJS_TARBALL_SHA256;
    readonly backend: typeof BACKEND_ID; readonly backendVersion: typeof CANVAS_VERSION; readonly backendSha256: typeof CANVAS_TARBALL_SHA256;
    readonly backendProfile: typeof BACKEND_PROFILE_ID; readonly backendProfileSha256: typeof BACKEND_PROFILE_TARBALL_SHA256;
    readonly format: 'png'; readonly dpi: typeof ANYDOC_PDF_PAGE_RENDERER_DPI; readonly widthPixels: number;
    readonly heightPixels: number; readonly pixelCount: number; readonly rasterSha256: string; readonly rasterByteLength: number;
    readonly viewportWidth: number; readonly viewportHeight: number;
    readonly durationMs: number; readonly timeoutMs: typeof ANYDOC_PDF_PAGE_RENDERER_PAGE_TIMEOUT_MS;
}
export type AnyDocPdfPageRendererResult = Readonly<{
    schemaVersion: typeof ANYDOC_PDF_PAGE_RENDERER_SCHEMA_VERSION; status: 'rendered';
    sourceBinding: AnyDocPageManifestSourceBinding; routingSha256: string; pageCount: number;
    pages: readonly Readonly<{ page: number; pngBytes: Buffer; receipt: AnyDocPdfPageRenderReceipt }>[];
    review: 'required'; writes: 0; apply: 'none';
}> | Readonly<{
    schemaVersion: typeof ANYDOC_PDF_PAGE_RENDERER_SCHEMA_VERSION; status: 'review_required';
    reason: AnyDocPdfPageRendererFailureReason; review: 'required'; writes: 0; apply: 'none';
}>;
type Exact = Record<string, unknown>;
type ManifestPage = Readonly<{ page: number; status: 'native' | 'needsOcr'; pageSha256: string; pageByteLength: number }>;
type SnapshotPage = Readonly<{ page: number; pdfBytes: Buffer; pageSha256: string; pageByteLength: number }>;
type Snapshot = Readonly<{ sourceBinding: AnyDocPageManifestSourceBinding; routingSha256: string;
    pageCount: number; pages: readonly SnapshotPage[] }>;
type SnapshotResult = Readonly<{ snapshot: Snapshot; failure: null }>
    | Readonly<{ snapshot: null; failure: AnyDocPdfPageRendererFailureReason }>;
const snapshotFailure = (failure: AnyDocPdfPageRendererFailureReason): SnapshotResult =>
    Object.freeze({ snapshot: null, failure });
function exact(value: unknown, keys: readonly string[]): Exact | null {
    if (!value || typeof value !== 'object' || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).length !== keys.length) return null;
    const result: Exact = Object.create(null);
    for (const key of keys) {
        const descriptor = descriptors[key];
        if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true) return null;
        result[key] = descriptor.value;
    }
    return result;
}
function arrayValues(value: unknown, maximum: number): readonly unknown[] | null {
    if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<string, PropertyDescriptor>;
    const length = descriptors.length?.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > maximum || Reflect.ownKeys(descriptors).length !== length + 1) return null;
    const output: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
        const descriptor = descriptors[index];
        if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true) return null;
        output.push(descriptor.value);
    }
    return output;
}
function denied(reason: AnyDocPdfPageRendererFailureReason): AnyDocPdfPageRendererResult {
    return Object.freeze({ schemaVersion: ANYDOC_PDF_PAGE_RENDERER_SCHEMA_VERSION, status: 'review_required', reason,
        review: 'required', writes: 0, apply: 'none' });
}
function sourceBinding(value: unknown): AnyDocPageManifestSourceBinding | null {
    const input = exact(value, ['documentSourceRef', 'documentRevision', 'documentFreshnessEpoch', 'sourceSha256', 'sourceByteLength']);
    if (!input || typeof input.documentSourceRef !== 'string' || !SHA256.test(input.documentSourceRef)
        || !Number.isSafeInteger(input.documentRevision) || (input.documentRevision as number) < 1
        || !Number.isSafeInteger(input.documentFreshnessEpoch) || (input.documentFreshnessEpoch as number) < 1
        || typeof input.sourceSha256 !== 'string' || !SHA256.test(input.sourceSha256)
        || !Number.isSafeInteger(input.sourceByteLength) || (input.sourceByteLength as number) < 1
        || (input.sourceByteLength as number) > ANYDOC_LOCAL_EXTRACTION_MAX_SOURCE_BYTES) return null;
    return Object.freeze({ documentSourceRef: input.documentSourceRef, documentRevision: input.documentRevision as number,
        documentFreshnessEpoch: input.documentFreshnessEpoch as number, sourceSha256: input.sourceSha256,
        sourceByteLength: input.sourceByteLength as number });
}
function manifestSnapshot(value: unknown): { source: AnyDocPageManifestSourceBinding; routingSha256: string;
    pageCount: number; pages: readonly ManifestPage[] } | AnyDocPdfPageRendererFailureReason {
    const input = exact(value, ['schemaVersion', 'status', 'reason', 'sourceBinding', 'routingSha256', 'pageCount', 'pages', 'review', 'writes', 'apply']);
    const source = sourceBinding(input?.sourceBinding);
    if (!input || input.schemaVersion !== ANYDOC_PAGE_MANIFEST_SCHEMA_VERSION || input.status !== 'classified'
        || input.reason !== null || !source || typeof input.routingSha256 !== 'string' || !SHA256.test(input.routingSha256)
        || !Number.isSafeInteger(input.pageCount) || (input.pageCount as number) < 1
        || (input.pageCount as number) > ANYDOC_PAGE_ROUTING_MAX_PAGE_COUNT
        || input.review !== 'required' || input.writes !== 0 || input.apply !== 'none') return 'invalid_manifest';
    const values = arrayValues(input.pages, input.pageCount as number);
    if (!values || values.length !== input.pageCount) return 'invalid_manifest';
    const pages: ManifestPage[] = []; const needsOcr: number[] = [];
    for (let index = 0; index < values.length; index += 1) {
        const page = exact(values[index], ['page', 'status', 'pageSha256', 'pageByteLength', 'materializerSha256', 'nativeEvidence']);
        if (!page || page.page !== index + 1 || (page.status !== 'native' && page.status !== 'needsOcr')
            || typeof page.pageSha256 !== 'string' || !SHA256.test(page.pageSha256)
            || !Number.isSafeInteger(page.pageByteLength) || (page.pageByteLength as number) < 1
            || (page.pageByteLength as number) > ANYDOC_PDF_PAGE_MATERIALIZER_MAX_OUTPUT_BYTES
            || page.materializerSha256 !== ANYDOC_PDF_PAGE_MATERIALIZER_SHA256) return 'invalid_manifest';
        if (page.status === 'needsOcr') {
            if (page.nativeEvidence !== null) return 'invalid_manifest';
            needsOcr.push(index + 1);
        } else { const native = exact(page.nativeEvidence, ['receiptId', 'markdownSha256', 'markdownByteLength']); if (!native || typeof native.receiptId !== 'string' || !SHA256.test(native.receiptId) || typeof native.markdownSha256 !== 'string' || !SHA256.test(native.markdownSha256) || !Number.isSafeInteger(native.markdownByteLength) || (native.markdownByteLength as number) < 1 || (native.markdownByteLength as number) > ANYDOC_LOCAL_EXTRACTION_MAX_MARKDOWN_BYTES) return 'invalid_manifest'; }
        pages.push(Object.freeze({ page: index + 1, status: page.status, pageSha256: page.pageSha256,
            pageByteLength: page.pageByteLength as number }));
    }
    if (needsOcr.length < 1 || needsOcr.length > ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES) return 'resource_limit';
    const routingSha256 = sha256(`${ANYDOC_PAGE_ROUTING_SCHEMA_VERSION}|${input.pageCount}|${needsOcr.join(',')}`);
    if (routingSha256 !== input.routingSha256) return 'routing_manifest_mismatch';
    return { source, routingSha256, pageCount: input.pageCount as number, pages: Object.freeze(pages) };
}
function snapshotInputs(manifestInput: unknown, materializationInput: unknown): SnapshotResult {
    const manifest = manifestSnapshot(manifestInput);
    if (typeof manifest === 'string') return snapshotFailure(manifest);
    const input = exact(materializationInput,
        ['schemaVersion', 'status', 'sourceSha256', 'sourceByteLength', 'pageCount', 'pages', 'review', 'writes', 'apply']);
    if (!input || input.schemaVersion !== ANYDOC_PDF_PAGE_MATERIALIZER_SCHEMA_VERSION || input.status !== 'materialized'
        || input.review !== 'required' || input.writes !== 0 || input.apply !== 'none'
        || typeof input.sourceSha256 !== 'string' || !SHA256.test(input.sourceSha256)
        || !Number.isSafeInteger(input.sourceByteLength) || !Number.isSafeInteger(input.pageCount))
        return snapshotFailure('invalid_materialization');
    if (input.sourceSha256 !== manifest.source.sourceSha256 || input.sourceByteLength !== manifest.source.sourceByteLength)
        return snapshotFailure('source_binding_mismatch');
    if (input.pageCount !== manifest.pageCount) return snapshotFailure('page_evidence_mismatch');
    const values = arrayValues(input.pages, manifest.pageCount);
    if (!values || values.length !== manifest.pageCount) return snapshotFailure('page_evidence_mismatch');
    const pages: SnapshotPage[] = []; let totalBytes = 0;
    for (let index = 0; index < values.length; index += 1) {
        const page = exact(values[index], ['page', 'pdfBytes', 'receipt']);
        const receipt = exact(page?.receipt, ['sourceSha256', 'sourceByteLength', 'page', 'pageSha256', 'pageByteLength', 'materializerSha256']);
        const expected = manifest.pages[index];
        if (!page || page.page !== index + 1 || !receipt || receipt.page !== index + 1
            || receipt.sourceSha256 !== manifest.source.sourceSha256 || receipt.sourceByteLength !== manifest.source.sourceByteLength
            || receipt.pageSha256 !== expected?.pageSha256 || receipt.pageByteLength !== expected.pageByteLength
            || receipt.materializerSha256 !== ANYDOC_PDF_PAGE_MATERIALIZER_SHA256
            || types.isProxy(page.pdfBytes) || !(page.pdfBytes instanceof Uint8Array))
            return snapshotFailure('page_evidence_mismatch');
        let pdfBytes: Buffer; try { pdfBytes = Buffer.from(page.pdfBytes); }
        catch { return snapshotFailure('page_evidence_mismatch'); }
        totalBytes += pdfBytes.byteLength;
        if (pdfBytes.byteLength > ANYDOC_PDF_PAGE_MATERIALIZER_MAX_OUTPUT_BYTES
            || totalBytes > ANYDOC_PDF_PAGE_MATERIALIZER_MAX_OUTPUT_BYTES) return snapshotFailure('resource_limit');
        if (pdfBytes.byteLength !== expected.pageByteLength || sha256(pdfBytes) !== expected.pageSha256)
            return snapshotFailure('page_evidence_mismatch');
        if (expected.status === 'needsOcr') pages.push(Object.freeze({ page: index + 1, pdfBytes,
            pageSha256: expected.pageSha256, pageByteLength: expected.pageByteLength }));
    }
    return Object.freeze({ snapshot: Object.freeze({ sourceBinding: manifest.source, routingSha256: manifest.routingSha256,
        pageCount: manifest.pageCount, pages: Object.freeze(pages) }), failure: null });
}
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function childFailureReason(reason: AnyDocPdfChildFailureReason): AnyDocPdfPageRendererFailureReason {
    if (reason === 'timeout') return 'timeout';
    if (reason === 'busy' || reason === 'resource_limit') return 'resource_limit';
    if (reason === 'engine_unavailable' || reason === 'worker_unavailable') return 'engine_unavailable';
    return 'render_failed';
}
async function renderSnapshot(snapshot: Snapshot): Promise<AnyDocPdfPageRendererResult> {
    const isolated = await runAnyDocPdfRenderingChild(snapshot.pages.map((page) => Object.freeze({
        page: page.page,
        pdfBytes: page.pdfBytes,
    })));
    if (isolated.status !== 'rendered') return denied(childFailureReason(isolated.reason));
    if (isolated.pages.length !== snapshot.pages.length) return denied('render_failed');
    const pages: Array<Readonly<{ page: number; pngBytes: Buffer; receipt: AnyDocPdfPageRenderReceipt }>> = [];
    let totalRasterBytes = 0;
    for (let index = 0; index < snapshot.pages.length; index += 1) {
        const input = snapshot.pages[index]; const raster = isolated.pages[index];
        if (!input || !raster || raster.page !== input.page) return denied('render_failed');
        const pngBytes = Buffer.from(raster.pngBytes);
        const pixels = raster.width * raster.height;
        totalRasterBytes += pngBytes.byteLength;
        if (!Number.isSafeInteger(raster.width) || !Number.isSafeInteger(raster.height)
            || raster.width < 1 || raster.height < 1
            || raster.width > ANYDOC_PDF_PAGE_RENDERER_MAX_DIMENSION_PIXELS
            || raster.height > ANYDOC_PDF_PAGE_RENDERER_MAX_DIMENSION_PIXELS
            || !Number.isSafeInteger(pixels) || pixels > ANYDOC_PDF_PAGE_RENDERER_MAX_PIXELS
            || pngBytes.byteLength < PNG_SIGNATURE.byteLength
            || !pngBytes.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)
            || pngBytes.byteLength > ANYDOC_PDF_PAGE_RENDERER_MAX_RASTER_BYTES
            || totalRasterBytes > ANYDOC_PDF_PAGE_RENDERER_MAX_TOTAL_RASTER_BYTES
            || !Number.isSafeInteger(raster.durationMs) || raster.durationMs < 0
            || raster.durationMs > ANYDOC_PDF_PAGE_RENDERER_PAGE_TIMEOUT_MS) return denied('resource_limit');
            const receipt: AnyDocPdfPageRenderReceipt = Object.freeze({ ...snapshot.sourceBinding, page: input.page,
                admission: 'needsOcr', pageSha256: input.pageSha256, pageByteLength: input.pageByteLength,
                routingSha256: snapshot.routingSha256, materializerSha256: ANYDOC_PDF_PAGE_MATERIALIZER_SHA256,
                rendererProfileId: ANYDOC_PDF_PAGE_RENDERER_RUNTIME_PROFILE_ID, rendererSha256: ANYDOC_PDF_PAGE_RENDERER_ENGINE_SHA256,
                engine: 'pdfjs-dist', engineVersion: PDFJS_VERSION, engineSha256: PDFJS_TARBALL_SHA256,
                backend: BACKEND_ID, backendVersion: CANVAS_VERSION, backendSha256: CANVAS_TARBALL_SHA256,
                backendProfile: BACKEND_PROFILE_ID, backendProfileSha256: BACKEND_PROFILE_TARBALL_SHA256,
                format: 'png', dpi: ANYDOC_PDF_PAGE_RENDERER_DPI, widthPixels: raster.width, heightPixels: raster.height,
                viewportWidth: raster.viewportWidth, viewportHeight: raster.viewportHeight,
                pixelCount: pixels, rasterSha256: sha256(pngBytes),
                rasterByteLength: pngBytes.byteLength, durationMs: raster.durationMs,
                timeoutMs: ANYDOC_PDF_PAGE_RENDERER_PAGE_TIMEOUT_MS });
            pages.push(Object.freeze({ page: input.page, pngBytes, receipt }));
    }
    return Object.freeze({ schemaVersion: ANYDOC_PDF_PAGE_RENDERER_SCHEMA_VERSION, status: 'rendered',
        sourceBinding: snapshot.sourceBinding, routingSha256: snapshot.routingSha256, pageCount: snapshot.pageCount,
        pages: Object.freeze(pages), review: 'required', writes: 0, apply: 'none' });
}
/** Snapshots the classified manifest and materialized bytes; caller cannot choose page, format, DPI, path, or engine. */
export function renderAnyDocNeedsOcrPages(
    manifestInput: unknown, materializationInput: unknown,
): Promise<AnyDocPdfPageRendererResult> {
    const result = snapshotInputs(manifestInput, materializationInput);
    return result.snapshot ? renderSnapshot(result.snapshot) : Promise.resolve(denied(result.failure));
}
