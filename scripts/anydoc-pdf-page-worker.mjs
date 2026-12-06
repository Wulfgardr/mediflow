#!/usr/bin/env node
/* @Codex */
import { createRequire, registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
import { writeSync, readFileSync, realpathSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEMA_VERSION = 'mediflow.anydoc_pdf_child_protocol.v1';
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_MAPPED_STEPS = 4_000;
const MAX_TEXT_MAP_BYTES = 512 * 1024;
const MAX_TEXT_ITEMS_PER_PAGE = 8_000;
const MAX_FONT_OPERATORS_PER_PAGE = 100_000;
const MAX_OUTLINE_GLYPHS_PER_PAGE = 100_000;
const MAX_GLYPH_PATH_BYTES = 16_384;
const MAX_BOUNDS_JSON_BYTES = 160;
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const MAX_MATERIALIZED_BYTES = 25 * 1024 * 1024;
const MAX_RENDER_PAGES = 16;
const MAX_DIMENSION_PIXELS = 4096;
const MAX_PIXELS = 12_000_000;
const MAX_RASTER_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_RASTER_BYTES = 32 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 10_000;
const CLEANUP_OBSERVATION_MS = 250;
const DPI = 144;
const PDFJS_VERSION = '4.10.38';
const CANVAS_VERSION = '0.1.100';
const PDFJS_DEFAULT_FONT_MATRIX = [0.001, 0, 0, 0.001, 0, 0];
const MAX_INPUT_BYTES = 4 + MAX_HEADER_BYTES + MAX_TOTAL_RASTER_BYTES;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const require = createRequire(import.meta.url);
const NETWORK_MODULES = new Set([
    'dgram', 'dns', 'dns/promises', 'http', 'http2', 'https', 'net', 'quic', 'tls', 'undici',
    'node:dgram', 'node:dns', 'node:dns/promises', 'node:http', 'node:http2', 'node:https',
    'node:net', 'node:quic', 'node:tls',
]);

/* @Codex: Node's permission model denies filesystem writes, child processes and
   workers, but does not currently mediate sockets. Keep the child import graph
   network-closed as a second, process-local guard. The native renderer remains
   outside this JavaScript guard and is therefore still bounded by the parent. */
function denyNetwork() {
    const error = new Error('network_disabled');
    error.code = 'MEDIFLOW_NETWORK_DISABLED';
    throw error;
}

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (NETWORK_MODULES.has(specifier)) denyNetwork();
        return nextResolve(specifier, context);
    },
});

const getBuiltinModule = process.getBuiltinModule.bind(process);
Object.defineProperty(process, 'getBuiltinModule', {
    configurable: false,
    enumerable: true,
    writable: false,
    value(specifier) {
        if (NETWORK_MODULES.has(specifier) || NETWORK_MODULES.has(`node:${specifier}`)) denyNetwork();
        return getBuiltinModule(specifier);
    },
});
Object.defineProperty(globalThis, 'fetch', {
    configurable: false,
    enumerable: true,
    writable: false,
    value: async () => denyNetwork(),
});
if ('WebSocket' in globalThis) Object.defineProperty(globalThis, 'WebSocket', {
    configurable: false,
    enumerable: true,
    writable: false,
    value: class NetworkDisabledWebSocket { constructor() { denyNetwork(); } },
});

class ResourceLimit extends Error {}
class PageTimeout extends Error {}
class EngineUnavailable extends Error {}

function exact(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const actual = Object.keys(value);
    if (actual.length !== keys.length || keys.some((key) => !actual.includes(key))) return null;
    return value;
}

function exactArray(value, maximum) {
    return Array.isArray(value) && value.length <= maximum ? value : null;
}

function encodeFrame(header, bodies = []) {
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
    if (headerBytes.byteLength < 1 || headerBytes.byteLength > MAX_HEADER_BYTES) throw new ResourceLimit();
    const prefix = Buffer.allocUnsafe(4);
    prefix.writeUInt32BE(headerBytes.byteLength, 0);
    return Buffer.concat([prefix, headerBytes, ...bodies], 4 + headerBytes.byteLength
        + bodies.reduce((total, body) => total + body.byteLength, 0));
}

function emitFailure(reason) {
    process.stdout.write(encodeFrame({ schemaVersion: SCHEMA_VERSION, status: 'error', reason, bodyByteLength: 0 }));
}

async function readInput() {
    const chunks = [];
    let total = 0;
    for await (const chunk of process.stdin) {
        total += chunk.byteLength;
        if (total > MAX_INPUT_BYTES) {
            process.stdin.destroy();
            throw new ResourceLimit();
        }
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, total);
}

function decodeFrame(input) {
    if (input.byteLength < 5) return null;
    const headerLength = input.readUInt32BE(0);
    if (headerLength < 1 || headerLength > MAX_HEADER_BYTES || input.byteLength < 4 + headerLength) return null;
    const headerText = input.subarray(4, 4 + headerLength).toString('utf8');
    let header;
    try { header = JSON.parse(headerText); } catch { return null; }
    if (JSON.stringify(header) !== headerText) return null;
    return { header, body: input.subarray(4 + headerLength) };
}

function materializeRequest(frame) {
    const header = exact(frame?.header, ['schemaVersion', 'operation', 'pageCount', 'sourceByteLength']);
    if (!header || header.schemaVersion !== SCHEMA_VERSION || !['materialize', 'materialize_dossier'].includes(header.operation)
        || !Number.isSafeInteger(header.pageCount) || header.pageCount < 1 || header.pageCount > 500
        || !Number.isSafeInteger(header.sourceByteLength) || header.sourceByteLength < 1
        || header.sourceByteLength > MAX_SOURCE_BYTES || frame.body.byteLength !== header.sourceByteLength) return null;
    return { pageCount: header.pageCount, sourceBytes: Buffer.from(frame.body), dossier: header.operation === 'materialize_dossier' };
}

function renderRequest(frame) {
    const header = exact(frame?.header, ['schemaVersion', 'operation', 'pages', 'bodyByteLength']);
    const values = exactArray(header?.pages, MAX_RENDER_PAGES);
    if (!header || header.schemaVersion !== SCHEMA_VERSION || header.operation !== 'render'
        || !values || values.length < 1 || !Number.isSafeInteger(header.bodyByteLength)
        || header.bodyByteLength < 1 || header.bodyByteLength > MAX_MATERIALIZED_BYTES
        || frame.body.byteLength !== header.bodyByteLength) return null;
    const pages = [];
    let offset = 0;
    let previous = 0;
    for (const value of values) {
        const page = exact(value, ['page', 'byteLength']);
        if (!page || !Number.isSafeInteger(page.page) || page.page <= previous || page.page > 500
            || !Number.isSafeInteger(page.byteLength) || page.byteLength < 1
            || page.byteLength > MAX_MATERIALIZED_BYTES || offset + page.byteLength > frame.body.byteLength) return null;
        pages.push({ page: page.page, pdfBytes: Buffer.from(frame.body.subarray(offset, offset + page.byteLength)) });
        offset += page.byteLength;
        previous = page.page;
    }
    return offset === frame.body.byteLength ? pages : null;
}

async function materialize(request) {
    const { PDFDocument, PDFName } = await import('pdf-lib');
    let source;
    let sourcePageCount;
    try {
        source = await PDFDocument.load(request.sourceBytes, {
            ignoreEncryption: false,
            throwOnInvalidObject: true,
            updateMetadata: false,
            capNumbers: true,
        });
        sourcePageCount = source.getPageCount();
        if (request.dossier) {
            const catalogKeys = new Set(['Type', 'Pages', 'Version', 'Lang', 'Metadata', 'ViewerPreferences', 'PageLabels']);
            if (source.catalog.keys().some(key => !catalogKeys.has(key.decodeText()))
                || source.getPages().some(page => (page.node.Annots()?.size() ?? 0) > 0
                    || page.node.has(PDFName.of('PresSteps')))) return { failure: 'render_failed' };
        }
    } catch { return { failure: 'malformed_or_encrypted_pdf' }; }
    if (sourcePageCount !== request.pageCount) return { failure: 'page_count_mismatch' };
    const pages = [];
    let total = 0;
    for (let index = 0; index < request.pageCount; index += 1) {
        try {
            const target = await PDFDocument.create({ updateMetadata: false });
            const [page] = await target.copyPages(source, [index]);
            if (!page) return { failure: 'page_count_mismatch' };
            target.addPage(page);
            const bytes = Buffer.from(await target.save({
                useObjectStreams: false,
                addDefaultPage: false,
                updateFieldAppearances: false,
            }));
            total += bytes.byteLength;
            if (bytes.byteLength < 1 || bytes.byteLength > MAX_MATERIALIZED_BYTES
                || total > MAX_MATERIALIZED_BYTES) throw new ResourceLimit();
            pages.push({ page: index + 1, bytes });
        } catch (error) {
            return { failure: error instanceof ResourceLimit ? 'resource_limit' : 'malformed_or_encrypted_pdf' };
        }
    }
    return { pages };
}

const STANDARD_FONT_MAX_BYTES = 256 * 1024;
const STANDARD_FONT_FILES = new Set([
    'FoxitDingbats.pfb', 'FoxitFixed.pfb', 'FoxitFixedBold.pfb', 'FoxitFixedBoldItalic.pfb', 'FoxitFixedItalic.pfb',
    'FoxitSerif.pfb', 'FoxitSerifBold.pfb', 'FoxitSerifBoldItalic.pfb', 'FoxitSerifItalic.pfb', 'FoxitSymbol.pfb',
    'LiberationSans-Bold.ttf', 'LiberationSans-BoldItalic.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-Regular.ttf',
]);

const WORKER_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function physicalRendererFile(packageName, ...segments) {
    const windows = process.platform === 'win32';
    const packageRoot = windows ? path.join(WORKER_ROOT, 'node_modules', packageName)
        : path.dirname(require.resolve(`${packageName}/package.json`));
    const file = path.join(packageRoot, ...segments);
    if (windows) {
        const staged = path.relative(WORKER_ROOT, file);
        if (!staged.startsWith(`node_modules${path.sep}`)) throw new EngineUnavailable();
        let directory = WORKER_ROOT;
        for (const part of path.dirname(staged).split(path.sep)) {
            directory = path.join(directory, part);
            if (!lstatSync(directory).isDirectory()) throw new EngineUnavailable();
        }
    } else {
        const relative = path.relative(realpathSync.native(WORKER_ROOT), realpathSync.native(file));
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new EngineUnavailable();
    }
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new EngineUnavailable();
    return { file, size: stat.size };
}

/* Non-embedded standard fonts (Helvetica, Times, Courier...) are drawn only from
   the pinned pdfjs-dist package assets; document-supplied URLs are ignored. Without
   them PDF.js silently skips the glyphs and OCR never sees overlay text. */
class PackageStandardFontDataFactory {
    constructor() {}

    async fetch({ filename }) {
        if (typeof filename !== 'string' || !STANDARD_FONT_FILES.has(filename)) throw new EngineUnavailable();
        const { file, size } = physicalRendererFile('pdfjs-dist', 'standard_fonts', filename);
        if (size < 1 || size > STANDARD_FONT_MAX_BYTES) throw new EngineUnavailable();
        return new Uint8Array(readFileSync(file));
    }
}

async function loadRenderer() {
    let stage = 'profile';
    try {
        if (process.versions.node.split('.')[0] !== '24') throw new EngineUnavailable();
        const profiles = JSON.parse(readFileSync(new URL('./anydoc-pdf-renderer-profiles.json', import.meta.url), 'utf8'));
        const profile = profiles.find((entry) => entry.platform === process.platform && entry.arch === process.arch);
        const glibc = process.platform === 'linux' ? String(process.report.getReport().header.glibcVersionRuntime).split('.').map(Number) : [];
        if (!profile || (profile.libc === 'glibc' && !(glibc[0] > 2 || (glibc[0] === 2 && glibc[1] >= 18))))
            throw new EngineUnavailable();

        stage = 'package_versions';
        if (require('pdfjs-dist/package.json').version !== PDFJS_VERSION
            || require('@napi-rs/canvas/package.json').version !== CANVAS_VERSION
            || require(`${profile.package}/package.json`).version !== CANVAS_VERSION) throw new EngineUnavailable();
        if (process.platform !== 'darwin') {
            stage = 'binary_path';
            const binary = physicalRendererFile(profile.package, profile.binary);
            stage = 'binary_identity';
            const binaryBytes = readFileSync(binary.file);
            if (binaryBytes.byteLength !== profile.binaryByteLength
                || createHash('sha256').update(binaryBytes).digest('hex') !== profile.binarySha256) throw new EngineUnavailable();
            if (process.platform === 'win32') {
                stage = 'icu_path';
                const asset = profile.icuData;
                if (asset?.file !== 'icudtl.dat') throw new EngineUnavailable();
                const icu = physicalRendererFile(profile.package, asset.file);
                if (icu.size !== asset.byteLength) throw new EngineUnavailable();
                stage = 'icu_identity';
                const bytes = readFileSync(icu.file);
                if (bytes.byteLength !== asset.byteLength
                    || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new EngineUnavailable();
                process.env.NAPI_RS_NATIVE_LIBRARY_PATH = binary.file;
            }
        }
        process.env.DISABLE_SYSTEM_FONTS_LOAD = '1';
        stage = 'canvas_import';
        const canvas = await import('@napi-rs/canvas');
        stage = 'pdfjs_import';
        const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
        stage = 'renderer_api';
        if (pdfjs.version !== PDFJS_VERSION || typeof pdfjs.getDocument !== 'function'
            || !Number.isInteger(pdfjs.OPS?.showText)
            || typeof canvas.createCanvas !== 'function') throw new EngineUnavailable();
        return { getDocument: pdfjs.getDocument, showText: pdfjs.OPS.showText, createCanvas: canvas.createCanvas };
    } catch (error) {
        if (process.argv[2] === '--smoke-renderer-init') {
            const failures = [error, ...(Array.isArray(error?.cause) ? error.cause : [error?.cause])];
            const code = ['ERR_DLOPEN_FAILED', 'ERR_ACCESS_DENIED', 'EACCES', 'EPERM', 'ENOENT', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']
                .find((value) => failures.some((failure) => failure?.code === value)) ?? 'unavailable';
            writeSync(2, `renderer-init:${stage}:${code}\n`);
        }
        throw error;
    }
}

function boundedUntil(promise, deadline, onTimeout) {
    let timer;
    const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
    if (remaining === 0) {
        try { onTimeout?.(); } catch { /* best-effort cancellation inside the already isolated child */ }
        return Promise.reject(new PageTimeout());
    }
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { onTimeout?.(); } catch { /* best-effort cancellation inside the already isolated child */ }
            reject(new PageTimeout());
        }, remaining);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function cleanup(page, document, loading) {
    try { page?.cleanup(); } catch { /* parent hard-kills a synchronous cleanup stall */ }
    const pending = [];
    try { if (document) pending.push(Promise.resolve(document.cleanup()).catch(() => undefined)); } catch { /* best effort */ }
    try { if (loading) pending.push(Promise.resolve(loading.destroy()).catch(() => undefined)); } catch { /* best effort */ }
    let timer;
    try {
        await Promise.race([
            Promise.all(pending),
            new Promise((resolve) => { timer = setTimeout(resolve, CLEANUP_OBSERVATION_MS); }),
        ]);
    } finally { clearTimeout(timer); }
}

function styleOffsets(style) {
    return Number.isFinite(style?.ascent) && Number.isFinite(style?.descent) && style.ascent > style.descent
        ? [style.descent, style.ascent] : null;
}

function normalizedTextBounds(item, offsets, viewport, overhang = [0, 0]) {
    if (!offsets || !(offsets[1] > offsets[0]) || !Number.isFinite(item.width) || !(item.width > 0) || !(item.height > 0)) return null;
    const [a, b, c, d, x, y] = item.transform;
    const baseline = Math.hypot(a, b);
    const determinant = a * d - b * c;
    if (!baseline || !Number.isFinite(determinant) || determinant === 0 || !(viewport.width > 0) || !(viewport.height > 0)) return null;
    const advanceX = a / baseline * item.width;
    const advanceY = b / baseline * item.width;
    const [before, after] = overhang.map((offset) => offset * baseline / item.width);
    const corners = [
        [offsets[0], before], [offsets[0], 1 + after], [offsets[1], before], [offsets[1], 1 + after],
    ].map(([fontOffset, advance]) => viewport.convertToViewportPoint(
        x + c * fontOffset + advanceX * advance,
        y + d * fontOffset + advanceY * advance,
    ));
    const left = Math.max(0, Math.min(...corners.map(([px]) => px)) / viewport.width);
    const top = Math.max(0, Math.min(...corners.map(([, py]) => py)) / viewport.height);
    const right = Math.min(1, Math.max(...corners.map(([px]) => px)) / viewport.width);
    const bottom = Math.min(1, Math.max(...corners.map(([, py]) => py)) / viewport.height);
    if (![left, top, right, bottom].every(Number.isFinite) || !(right > left) || !(bottom > top)) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
}

function type3TextYScale(font, sizes, ops) {
    const matrix = font.fontMatrix;
    if (matrix.every((value, index) => value === PDFJS_DEFAULT_FONT_MATRIX[index])) return 1;
    const scaledHeight = (font.bbox[3] - font.bbox[1]) * matrix[3];
    if (scaledHeight === 1 || sizes?.small && !sizes.large) return scaledHeight;
    const charProcs = Object.values(font.charProcOperatorList ?? {});
    if (sizes?.large && !sizes.small && charProcs.length > 0 && charProcs.length <= 256
        && charProcs.every((proc) => proc.fnArray?.[0] === ops.setCharWidth)) return 1;
    return null;
}

function fontOffsets(font, sizes, ops) {
    const box = font?.bbox;
    const matrix = font?.fontMatrix;
    if (font?.vertical || !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)
        || !Array.isArray(matrix) || matrix.length !== 6 || !matrix.every(Number.isFinite)) return null;
    const [left, bottom, right, top] = box;
    const [a, b, c, d, , f] = matrix;
    const determinant = a * d - b * c;
    if (left >= right || bottom >= top || !Number.isFinite(determinant) || determinant === 0) return null;
    const textYScale = font.isType3Font ? type3TextYScale(font, sizes, ops) : 1;
    if (!textYScale || !Number.isFinite(textYScale)) return null;
    const vertical = [b * left + d * bottom + f, b * right + d * bottom + f,
        b * left + d * top + f, b * right + d * top + f].map((value) => value / textYScale);
    return vertical.every(Number.isFinite) ? [Math.min(...vertical), Math.max(...vertical)] : null;
}

function outlineFont(font) {
    return font && !font.vertical && !font.isType3Font && !font.missingFile && !font.remeasure && !font.bbox
        && !(Number.isFinite(font.ascent) && Number.isFinite(font.descent))
        && font.fontMatrix?.every((value, index) => value === PDFJS_DEFAULT_FONT_MATRIX[index]);
}

function glyphOutline(path) {
    if (typeof path !== 'string' || path.length === 0 || path.length > MAX_GLYPH_PATH_BYTES) return null;
    let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    const command = /([MLQCZ])([^MLQCZ]*)/gy;
    let offset = 0;
    while (offset < path.length) {
        const match = command.exec(path);
        if (!match) return null;
        const coordinates = match[2] ? match[2].split(' ').map(Number) : [];
        if (coordinates.length !== { M: 2, L: 2, Q: 4, C: 6, Z: 0 }[match[1]]
            || !coordinates.every(Number.isFinite)) return null;
        for (let index = 0; index < coordinates.length; index += 2) {
            left = Math.min(left, coordinates[index]);
            right = Math.max(right, coordinates[index]);
            bottom = Math.min(bottom, coordinates[index + 1]);
            top = Math.max(top, coordinates[index + 1]);
        }
        offset = command.lastIndex;
    }
    return left < right && bottom < top ? [left, bottom, right, top] : null;
}

function outlinesForPage(page, operators, fonts, ops) {
    const outlines = new Map([...fonts].map((name) => [name, new Map()]));
    let name;
    let examined = 0;
    const saved = [];
    for (const [index, operator] of operators.fnArray.entries()) {
        const args = operators.argsArray[index];
        if (operator === ops.save || operator === ops.paintFormXObjectBegin) saved.push(name);
        if (operator === ops.restore || operator === ops.paintFormXObjectEnd) name = saved.pop();
        if (operator === ops.setFont) [name] = args;
        if (operator === ops.setGState) name = args[0].find(([key]) => key === 'Font')?.[1][0] ?? name;
        const glyphs = outlines.get(name);
        if (!glyphs || operator !== ops.showText) continue;
        for (const glyph of args[0]) {
            if (++examined > MAX_OUTLINE_GLYPHS_PER_PAGE) return new Map();
            if (typeof glyph !== 'object' || !glyph || typeof glyph.unicode !== 'string') continue;
            const previous = glyphs.get(glyph.unicode);
            if (previous !== undefined) {
                if (previous && (previous.fontChar !== glyph.fontChar || previous.width !== glyph.width
                    || glyph.accent || !glyph.isInFont)) glyphs.set(glyph.unicode, null);
                continue;
            }
            const key = `${name}_path_${glyph.fontChar}`;
            const box = glyph.isInFont && !glyph.accent && page.commonObjs.has(key) ? glyphOutline(page.commonObjs.get(key)) : null;
            glyphs.set(glyph.unicode, box && Number.isFinite(glyph.width) && glyph.width > 0
                ? { box, fontChar: glyph.fontChar, width: glyph.width } : null);
        }
    }
    return outlines;
}

function outlineTextBounds(item, glyphs, viewport) {
    if (!glyphs) return null;
    let before = 0, after = 0;
    for (const character of item.str.normalize('NFC')) {
        if (character === ' ') continue;
        const glyph = glyphs.get(character);
        if (!glyph) return null;
        const [left, , right] = glyph.box;
        before = Math.min(before, left);
        after = Math.max(after, right - glyph.width * PDFJS_DEFAULT_FONT_MATRIX[0]);
    }
    const boxes = [...glyphs.values()].flatMap((glyph) => glyph ? [glyph.box] : []);
    const fontExtent = [Math.min(0, ...boxes.map(([, low]) => low)), Math.max(0, ...boxes.map(([, , , high]) => high))];
    return normalizedTextBounds(item, fontExtent, viewport, [before, after]);
}

async function loadFallbackBounds(page, pending, pdfjs, viewport) {
    if (!pending.length) return new Map();
    const operators = await page.getOperatorList({ annotationMode: pdfjs.AnnotationMode.DISABLE });
    const offsets = new Map();
    if (operators.fnArray.length > MAX_FONT_OPERATORS_PER_PAGE) return new Map();
    const sizes = new Map();
    const outlineFonts = new Set();
    for (const [index, operator] of operators.fnArray.entries()) {
        const args = operators.argsArray[index];
        const setting = operator === pdfjs.OPS.setFont ? args
            : operator === pdfjs.OPS.setGState ? args[0].find(([key]) => key === 'Font')?.[1] : null;
        if (!setting) continue;
        const [name, size] = setting;
        const usage = sizes.get(name) ?? { small: false, large: false };
        usage.small ||= !Number.isFinite(size) || size <= 1;
        usage.large ||= !Number.isFinite(size) || size > 1;
        sizes.set(name, usage);
    }
    for (const { item } of pending) {
        const name = item.fontName;
        if (offsets.has(name)) continue;
        const font = page.commonObjs.has(name) ? page.commonObjs.get(name)
            : page.objs.has(name) ? page.objs.get(name) : null;
        offsets.set(name, fontOffsets(font, sizes.get(name), pdfjs.OPS));
        if (!offsets.get(name) && outlineFont(font)) outlineFonts.add(name);
    }
    const outlines = outlineFonts.size ? outlinesForPage(page, operators, outlineFonts, pdfjs.OPS) : new Map();
    return new Map(pending.map(({ item }) => [item,
        normalizedTextBounds(item, offsets.get(item.fontName), viewport) ?? outlineTextBounds(item, outlines.get(item.fontName), viewport)]));
}

async function extractTextPages(sourceBytes) {
    const log = console.log;
    let pdfjs;
    try {
        console.log = () => undefined;
        pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    } finally { console.log = log; }
    if (pdfjs.version !== PDFJS_VERSION) throw new EngineUnavailable();
    const loading = pdfjs.getDocument({
        data: new Uint8Array(sourceBytes),
        isEvalSupported: false,
        useSystemFonts: false,
        disableFontFace: true,
        maxImageSize: MAX_PIXELS,
        canvasMaxAreaInBytes: MAX_PIXELS * 4,
        StandardFontDataFactory: PackageStandardFontDataFactory,
        useWorkerFetch: false,
        stopAtErrors: true,
        disableRange: true,
        disableStream: true,
        disableAutoFetch: true,
        verbosity: 0,
    });
    let document;
    try {
        document = await loading.promise;
        if (!Number.isSafeInteger(document.numPages) || document.numPages < 1 || document.numPages > 500) throw new ResourceLimit();
        const pages = [];
        let stepsLeft = MAX_MAPPED_STEPS;
        let bytesLeft = MAX_TEXT_MAP_BYTES - 32 * document.numPages - 2;
        for (let number = 1; number <= document.numPages; number += 1) {
            const pagesLeft = document.numPages - number + 1;
            const stepBudget = Math.floor(stepsLeft / pagesLeft);
            const byteBudget = Math.floor(bytesLeft / pagesLeft);
            let page;
            let reader;
            let viewport;
            const steps = [];
            const pending = [];
            let usedBytes = 0;
            let examined = 0;
            let complete = false;
            try {
                page = await document.getPage(number);
                viewport = page.getViewport({ scale: 1 });
                const styles = Object.create(null);
                reader = page.streamTextContent().getReader();
                readPage: for (;;) {
                    const { value, done } = await reader.read();
                    if (done) {
                        complete = true;
                        break;
                    }
                    Object.assign(styles, value.styles);
                    for (const item of value.items) {
                        if (++examined > MAX_TEXT_ITEMS_PER_PAGE) break readPage;
                        if (typeof item.str !== 'string' || !item.str.trim()) continue;
                        if (steps.length === stepBudget || item.str.length > byteBudget - usedBytes) break readPage;
                        const style = styles[item.fontName];
                        const offsets = styleOffsets(style);
                        const needsFont = style && !style.vertical && !offsets;
                        const step = { text: item.str, bounds: style?.vertical ? null : normalizedTextBounds(item, offsets, viewport) };
                        const bytes = 1 + Buffer.byteLength(JSON.stringify(step), 'utf8') + (needsFont ? MAX_BOUNDS_JSON_BYTES : 0);
                        if (usedBytes + bytes > byteBudget) break readPage;
                        usedBytes += bytes;
                        steps.push(step);
                        if (needsFont) pending.push({ item, step });
                    }
                }
            } catch {
                complete = false;
            } finally {
                await reader?.cancel(new Error('text_map_page_finished')).catch(() => undefined);
            }
            if (pending.length) {
                const bounds = await loadFallbackBounds(page, pending, pdfjs, viewport).catch(() => new Map());
                for (const { item, step } of pending) {
                    step.bounds = bounds.get(item) ?? null;
                    usedBytes -= MAX_BOUNDS_JSON_BYTES - (step.bounds ? Buffer.byteLength(JSON.stringify(step.bounds), 'utf8') - 4 : 0);
                }
            }
            page?.cleanup();
            stepsLeft -= steps.length;
            bytesLeft -= usedBytes;
            pages.push({ complete, steps });
        }
        return pages;
    } finally {
        await cleanup(null, document, loading);
    }
}

async function mapPdfText(frame) {
    const header = exact(frame?.header, ['schemaVersion', 'operation', 'sourceByteLength']);
    if (!header || header.schemaVersion !== SCHEMA_VERSION || header.operation !== 'map_text'
        || !Number.isSafeInteger(header.sourceByteLength) || header.sourceByteLength < 1
        || header.sourceByteLength > MAX_SOURCE_BYTES || frame.body.byteLength !== header.sourceByteLength) {
        emitFailure('invalid_request');
        return;
    }
    const pages = await extractTextPages(frame.body);
    const body = Buffer.from(JSON.stringify(pages));
    if (body.byteLength > MAX_TEXT_MAP_BYTES) throw new ResourceLimit();
    process.stdout.write(encodeFrame({ schemaVersion: SCHEMA_VERSION, status: 'text_mapped', bodyByteLength: body.byteLength }, [body]));
}

async function renderPage(engine, bytes) {
    const started = performance.now();
    const deadline = started + PAGE_TIMEOUT_MS;
    let loading = null;
    let document = null;
    let page = null;
    let task = null;
    let canvas = null;
    try {
        const { preparePdfRasterInput, PdfRasterLimit, hasUnresolvedPdfGlyph } = await import('../lib/pdf-raster-preflight.mjs');
        let checkedBytes;
        try {
            checkedBytes = await boundedUntil(preparePdfRasterInput(bytes, {
                maxPixels: MAX_PIXELS, maxDimension: MAX_DIMENSION_PIXELS, maxBytes: MAX_SOURCE_BYTES,
            }), deadline);
        } catch (error) {
            if (error instanceof PdfRasterLimit) throw new ResourceLimit();
            throw error;
        }
        loading = engine.getDocument({
            data: checkedBytes,
            disableWorker: true,
            isEvalSupported: false,
            useSystemFonts: false,
            StandardFontDataFactory: PackageStandardFontDataFactory,
            useWorkerFetch: false,
            stopAtErrors: true,
            disableRange: true,
            disableStream: true,
            disableAutoFetch: true,
            maxImageSize: MAX_PIXELS,
            canvasMaxAreaInBytes: MAX_PIXELS * 4,
            verbosity: 0,
        });
        document = await boundedUntil(loading.promise, deadline, () => loading?.destroy());
        if (document.numPages !== 1) throw new Error('not_single_page');
        page = await boundedUntil(document.getPage(1), deadline, () => loading?.destroy());
        const viewport = page.getViewport({ scale: DPI / 72 });
        const width = Math.ceil(viewport.width);
        const height = Math.ceil(viewport.height);
        const pixels = width * height;
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
            || width > MAX_DIMENSION_PIXELS || height > MAX_DIMENSION_PIXELS
            || !Number.isSafeInteger(pixels) || pixels > MAX_PIXELS) throw new ResourceLimit();
        // A glyph without an outline would reach OCR as a gap inside a value.
        // render() reuses this display operator list instead of rebuilding it.
        const operators = await boundedUntil(page.getOperatorList(), deadline, () => loading?.destroy());
        if (hasUnresolvedPdfGlyph(operators.fnArray, operators.argsArray, engine.showText)) throw new Error('unresolved_glyph');
        canvas = engine.createCanvas(width, height);
        const context = canvas.getContext('2d');
        context.beginPath();
        context.rect(0, 0, viewport.width, viewport.height);
        context.clip();
        task = page.render({ canvasContext: context, viewport, background: '#ffffff' });
        await boundedUntil(task.promise, deadline, () => task?.cancel());
        const pngBytes = Buffer.from(canvas.toBuffer('image/png'));
        const durationMs = Math.max(0, Math.ceil(performance.now() - started));
        if (durationMs > PAGE_TIMEOUT_MS) throw new PageTimeout();
        if (pngBytes.byteLength < PNG_SIGNATURE.byteLength
            || !pngBytes.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)
            || pngBytes.byteLength > MAX_RASTER_BYTES) throw new ResourceLimit();
        return { pngBytes, width, height, viewportWidth: viewport.width, viewportHeight: viewport.height, durationMs };
    } finally {
        await cleanup(page, document, loading);
        if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
}

async function render(pages) {
    let engine;
    try { engine = await loadRenderer(); } catch { return { failure: 'engine_unavailable' }; }
    const output = [];
    let total = 0;
    for (const input of pages) {
        try {
            const result = await renderPage(engine, input.pdfBytes);
            total += result.pngBytes.byteLength;
            if (total > MAX_TOTAL_RASTER_BYTES) throw new ResourceLimit();
            output.push({ page: input.page, ...result });
        } catch (error) {
            if (error instanceof PageTimeout) return { failure: 'timeout' };
            if (error instanceof ResourceLimit) return { failure: 'resource_limit' };
            return { failure: 'render_failed' };
        }
    }
    return { pages: output };
}

function emitMaterialized(pages) {
    const bodyByteLength = pages.reduce((total, page) => total + page.bytes.byteLength, 0);
    const header = {
        schemaVersion: SCHEMA_VERSION,
        status: 'materialized',
        pages: pages.map((page) => ({ page: page.page, byteLength: page.bytes.byteLength })),
        bodyByteLength,
    };
    process.stdout.write(encodeFrame(header, pages.map((page) => page.bytes)));
}

function emitRendered(pages) {
    const bodyByteLength = pages.reduce((total, page) => total + page.pngBytes.byteLength, 0);
    const header = {
        schemaVersion: SCHEMA_VERSION,
        status: 'rendered',
        pages: pages.map((page) => ({ page: page.page, byteLength: page.pngBytes.byteLength,
            width: page.width, height: page.height, viewportWidth: page.viewportWidth, viewportHeight: page.viewportHeight,
            durationMs: page.durationMs })),
        bodyByteLength,
    };
    process.stdout.write(encodeFrame(header, pages.map((page) => page.pngBytes)));
}

/* @Codex: one LSTM core instance per bounded document, no nested worker or native addon. */
async function recognizeTesseract(frame) {
    const h = exact(frame?.header, ['schemaVersion', 'operation', 'pages', 'bodyByteLength']);
    if (!h || h.schemaVersion !== SCHEMA_VERSION || h.operation !== 'recognize_tesseract'
        || !Array.isArray(h.pages) || h.pages.length < 1 || h.pages.length > MAX_RENDER_PAGES
        || h.bodyByteLength !== frame.body.byteLength || h.bodyByteLength > MAX_TOTAL_RASTER_BYTES)
        return { failure: 'invalid_request' };
    let offset = 0;
    const inputs = [];
    for (const entry of h.pages) {
        if (!exact(entry, ['byteLength']) || !Number.isSafeInteger(entry.byteLength)
            || entry.byteLength < 57 || entry.byteLength > MAX_RASTER_BYTES
            || offset + entry.byteLength > frame.body.byteLength) return { failure: 'invalid_request' };
        const png = frame.body.subarray(offset, offset + entry.byteLength);
        if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('ascii', 12, 16) !== 'IHDR'
            || png.readUInt32BE(16) < 1 || png.readUInt32BE(20) < 1
            || png.readUInt32BE(16) > MAX_DIMENSION_PIXELS || png.readUInt32BE(20) > MAX_DIMENSION_PIXELS
            || png.readUInt32BE(16) * png.readUInt32BE(20) > MAX_PIXELS) return { failure: 'resource_limit' };
        inputs.push(png); offset += entry.byteLength;
    }
    if (offset !== frame.body.byteLength) return { failure: 'invalid_request' };
    let core, model, createCore;
    try {
        const root = realpathSync.native(fileURLToPath(new URL('..', import.meta.url)));
        const manifest = JSON.parse(readFileSync(new URL('./anydoc-tesseract-artifacts.json', import.meta.url), 'utf8'));
        const directory = path.join(root, manifest.directory);
        const artifacts = new Map();
        for (const artifact of manifest.files) {
            const file = path.join(directory, artifact.name);
            const relative = path.relative(root, realpathSync.native(file));
            if (!lstatSync(file).isFile() || relative.startsWith('..') || path.isAbsolute(relative)) throw new EngineUnavailable();
            const bytes = readFileSync(file);
            if (bytes.byteLength !== artifact.byteLength
                || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) throw new EngineUnavailable();
            artifacts.set(artifact.name, bytes);
        }
        core = artifacts.get('tesseract-core-lstm.wasm'); model = artifacts.get('ita.traineddata');
        createCore = require(path.join(directory, 'tesseract-core-lstm.js'));
    } catch { return { failure: 'engine_unavailable' }; }
    let tessModule, api;
    try {
        tessModule = await createCore({ wasmBinary: core, print() {}, printErr() {} });
        tessModule.FS.writeFile('/ita.traineddata', model);
        api = new tessModule.TessBaseAPI();
        if (api.Init('/', 'ita', 1) !== 0) return { failure: 'engine_unavailable' };
        api.SetPageSegMode(3);
        const pages = [];
        for (const png of inputs) {
            tessModule.FS.writeFile('/input', png);
            if (api.SetImageFile(0, 0) !== 0 || api.Recognize(null) !== 0) return { failure: 'recognition_failed' };
            const text = api.GetUTF8Text().trim();
            const confidence = api.MeanTextConf() / 100;
            if (!text) return { failure: 'empty_output' };
            if (Buffer.byteLength(text) > 1024 * 1024 || !Number.isFinite(confidence)
                || confidence < 0 || confidence > 1) return { failure: 'resource_limit' };
            pages.push({ text, confidence }); api.Clear(); tessModule.FS.unlink('/input');
        }
        return { pages };
    } catch { return { failure: 'recognition_failed' }; }
    finally { if (api) { api.End(); tessModule.destroy(api); } }
}

const selfTest = process.argv[2];
if (selfTest === '--self-test=sync-hang') {
    while (true) { /* hard-kill fixture: deliberately blocks the child event loop */ }
} else if (selfTest === '--self-test=oversized-output') {
    writeSync(1, Buffer.alloc(4 * 1024, 0x78));
    while (true) { /* leave the process alive so the owner observes SIGKILL */ }
} else if (selfTest === '--self-test=malformed-output') {
    writeSync(1, Buffer.from([0, 0, 0, 3, 0x7b]));
} else if (selfTest === '--self-test=valid-failure') {
    emitFailure('malformed_or_encrypted_pdf');
} else if (selfTest === '--self-test=shared-deadline') {
    const deadline = performance.now() + 100;
    const delayed = () => new Promise((resolve) => setTimeout(resolve, 45));
    try {
        await boundedUntil(delayed(), deadline);
        await boundedUntil(delayed(), deadline);
        await boundedUntil(delayed(), deadline);
        emitFailure('render_failed');
    } catch (error) {
        emitFailure(error instanceof PageTimeout ? 'timeout' : 'render_failed');
    }
} else if (selfTest === '--self-test=network-denied') {
    let denials = 0;
    try { await import('node:net'); } catch (error) {
        if (error?.code === 'MEDIFLOW_NETWORK_DISABLED') denials += 1;
    }
    try { process.getBuiltinModule('node:http'); } catch (error) {
        if (error?.code === 'MEDIFLOW_NETWORK_DISABLED') denials += 1;
    }
    try { await globalThis.fetch('http://127.0.0.1:9'); } catch (error) {
        if (error?.code === 'MEDIFLOW_NETWORK_DISABLED') denials += 1;
    }
    emitFailure(denials === 3 ? 'invalid_request' : 'render_failed');
} else if (selfTest !== undefined && selfTest !== '--smoke-renderer-init') {
    emitFailure('invalid_request');
} else {
    try {
        const frame = decodeFrame(await readInput());
        if (frame?.header?.operation === 'inspect_cda') {
            const header = exact(frame.header, ['schemaVersion', 'operation', 'sourceByteLength']);
            if (!header || header.schemaVersion !== SCHEMA_VERSION || header.sourceByteLength !== frame.body.byteLength
                || frame.body.byteLength < 1 || frame.body.byteLength > MAX_SOURCE_BYTES) {
                emitFailure('invalid_request');
            } else {
                const reader = new URL('./pdf-cda-reader.mjs', import.meta.url);
                if (createHash('sha256').update(readFileSync(reader)).digest('hex') !== 'e833e554ad2874784ea59b8353b85c4b38f7a18938dc429048044f3a6c4f6ec6') {
                    throw new EngineUnavailable();
                }
                const { inspectPdfCda } = await import('./pdf-cda-reader.mjs');
                const body = Buffer.from(JSON.stringify(await inspectPdfCda(frame.body)));
                if (body.length > 1024 * 1024) throw new ResourceLimit();
                process.stdout.write(encodeFrame({ schemaVersion: SCHEMA_VERSION, status: 'inspected_cda', bodyByteLength: body.length }, [body]));
            }
        } else if (frame?.header?.operation === 'map_text') {
            await mapPdfText(frame);
        } else if (frame?.header?.operation === 'recognize_tesseract') {
            const result = await recognizeTesseract(frame);
            if (result.failure) emitFailure(result.failure);
            else {
                const body = Buffer.from(JSON.stringify(result.pages));
                process.stdout.write(encodeFrame({ schemaVersion: SCHEMA_VERSION, status: 'recognized', bodyByteLength: body.byteLength }, [body]));
            }
        } else {
            const materialization = materializeRequest(frame);
            if (materialization) {
                const result = await materialize(materialization);
                if (result.failure) emitFailure(result.failure);
                else emitMaterialized(result.pages);
            } else {
                const pages = renderRequest(frame);
                if (!pages) emitFailure('invalid_request');
                else {
                    const result = await render(pages);
                    if (result.failure) emitFailure(result.failure);
                    else emitRendered(result.pages);
                }
            }
        }
    } catch (error) {
        emitFailure(error instanceof ResourceLimit ? 'resource_limit' : 'invalid_request');
    }
}
