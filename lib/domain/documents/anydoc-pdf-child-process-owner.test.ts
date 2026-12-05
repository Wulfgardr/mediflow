import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { PDFDocument, PDFName } from 'pdf-lib';

import {
    ANYDOC_PDF_CHILD_MAX_OLD_SPACE_MB,
    ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM,
    ANYDOC_PDF_CHILD_WORKER_SHA256,
    runAnyDocPdfMaterializationChild,
    runAnyDocPdfRenderingChild,
    runAnyDocPdfTextMapChild,
} from './anydoc-pdf-child-process-owner';
import { documentChildSandboxProfile } from '../../../scripts/document-child-launcher.mjs';

const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
);

test('places Type3 text using the glyph box at both PDF.js text transform scales', async () => {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const ctx = pdf.context;
    const glyphBox = [0, -120, 600, 360];
    const glyph = ctx.register(ctx.stream('600 0 0 -120 600 360 d1\n0 -120 600 480 re f\n'));
    const cases = [
        { matrixY: 0.001, rise: 0, fontBox: glyphBox, size: 0.5 },
        { matrixY: 0.003, rise: 0.1, fontBox: glyphBox, size: 0.5 },
        { matrixY: 0.001, rise: 0, fontBox: glyphBox, size: 20 },
        { matrixY: 0.003, rise: 0.1, fontBox: [0, 0, 0, 0], size: 1, useGraphicsState: true },
    ];
    for (const { matrixY, rise, fontBox, size, useGraphicsState } of cases) {
        const font = ctx.register(ctx.obj({
            Type: 'Font', Subtype: 'Type3', FontBBox: fontBox, FontMatrix: [0.001, 0, 0, matrixY, 0, rise],
            CharProcs: { A: glyph }, Encoding: { Type: 'Encoding', Differences: [65, PDFName.of('A')] },
            FirstChar: 65, LastChar: 65, Widths: [600], Resources: {},
        }));
        const page = pdf.addPage([300, 240]);
        page.node.setFontDictionary(PDFName.of('F'), font);
        if (useGraphicsState) {
            page.node.Resources()!.set(PDFName.of('ExtGState'), ctx.obj({ G: { Font: [font, size] } }));
        }
        const scale = 20 / size;
        const selectFont = useGraphicsState ? '/G gs' : `/F ${size} Tf`;
        page.node.addContentStream(ctx.register(ctx.stream(`BT ${selectFont} ${scale} 0 0 ${scale} 40 100 Tm (AAA) Tj ET\n`)));
    }

    const result = await runAnyDocPdfTextMapChild(await pdf.save());
    assert.equal(result.status, 'text_mapped');
    assert.equal(result.pages.length, cases.length);
    result.pages.forEach((page, index) => {
        const { matrixY, rise } = cases[index]!;
        assert.ok(page.complete);
        assert.deepEqual(page.steps.map(({ text }) => text), ['AAA']);
        const bounds = page.steps[0]!.bounds;
        assert.ok(bounds, `Type3 case ${index + 1} has no bounds`);
        const bottom = 100 + 20 * (-120 * matrixY + rise);
        const top = 100 + 20 * (360 * matrixY + rise);
        assert.ok(Math.abs(bounds.x - 40 / 300) < 1e-8);
        assert.ok(Math.abs(bounds.y - (240 - top) / 240) < 1e-8);
        assert.ok(Math.abs(bounds.width - 36 / 300) < 1e-8);
        assert.ok(Math.abs(bounds.height - (top - bottom) / 240) < 1e-8);
    });
});

test('preserves non-Type3 text and only uses its nondegenerate declared bounds', async () => {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const ctx = pdf.context;
    for (const fontBox of [[0, -120, 600, 360], [0, 0, 600, 0]]) {
        const descriptor = ctx.register(ctx.obj({
            Type: 'FontDescriptor', FontName: 'SyntheticGeometry', Flags: 32, FontBBox: fontBox,
        }));
        const font = ctx.register(ctx.obj({
            Type: 'Font', Subtype: 'TrueType', BaseFont: 'SyntheticGeometry', FontDescriptor: descriptor,
            Encoding: 'WinAnsiEncoding', FirstChar: 65, LastChar: 65, Widths: [600],
        }));
        const page = pdf.addPage([300, 240]);
        page.node.setFontDictionary(PDFName.of('F'), font);
        page.node.addContentStream(ctx.register(ctx.stream('BT /F 0.5 Tf 40 0 0 40 40 100 Tm (AAA) Tj ET\n')));
    }

    const result = await runAnyDocPdfTextMapChild(await pdf.save());
    assert.equal(result.status, 'text_mapped');
    assert.equal(result.pages.length, 2);
    const [located, unlocated] = result.pages;
    assert.ok(located?.complete);
    assert.deepEqual(located.steps.map(({ text }) => text), ['AAA']);
    const bounds = located.steps[0]!.bounds;
    assert.ok(bounds);
    assert.ok(Math.abs(bounds.x - 40 / 300) < 1e-8);
    assert.ok(Math.abs(bounds.y - (240 - 107.2) / 240) < 1e-8);
    assert.ok(Math.abs(bounds.width - 36 / 300) < 1e-8);
    assert.ok(Math.abs(bounds.height - 9.6 / 240) < 1e-8);
    assert.deepEqual(unlocated, { complete: true, steps: [{ text: 'AAA', bounds: null }] });
});

test('hard-kills a synchronously hung PDF worker and keeps the parent owner usable', async () => {
    const started = performance.now();
    const hung = await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runSynchronousHang();

    assert.deepEqual(hung, {
        status: 'failed',
        reason: 'timeout',
        terminationSignal: 'SIGKILL',
    });
    assert.ok(performance.now() - started < 2_000);
    assert.deepEqual(await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runValidFailure(), {
        status: 'failed',
        reason: 'malformed_or_encrypted_pdf',
        terminationSignal: null,
    });
});

test('kills oversized output and rejects a malformed child envelope without publishing bytes', async () => {
    assert.deepEqual(await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runOversizedOutput(), {
        status: 'failed',
        reason: 'resource_limit',
        terminationSignal: 'SIGKILL',
    });
    assert.deepEqual(await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runMalformedOutput(), {
        status: 'failed',
        reason: 'protocol_error',
        terminationSignal: null,
    });
});

test('admits at most one PDF child job per process and releases ownership after kill', async () => {
    const first = ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runSynchronousHang();
    const concurrent = await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runValidFailure();

    assert.deepEqual(concurrent, {
        status: 'failed',
        reason: 'busy',
        terminationSignal: null,
    });
    assert.equal((await first).reason, 'timeout');
    assert.equal((await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runValidFailure()).reason,
        'malformed_or_encrypted_pdf');
});

test('shares one page deadline and denies network entrypoints inside the permission-bound child', async () => {
    assert.deepEqual(await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runSharedDeadline(), {
        status: 'failed',
        reason: 'timeout',
        terminationSignal: null,
    });
    assert.deepEqual(await ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.runNetworkDenied(), {
        status: 'failed',
        reason: 'invalid_request',
        terminationSignal: null,
    });
});

test('accepts only bounded complete PNG structure whose IHDR matches the child header', () => {
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(ONE_PIXEL_PNG, 1, 1), true);
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(ONE_PIXEL_PNG, 2, 1), false);
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(ONE_PIXEL_PNG.subarray(0, -12), 1, 1), false);
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(
        Buffer.concat([ONE_PIXEL_PNG, Buffer.from([0])]), 1, 1,
    ), false);

    const duplicateIhdr = Buffer.concat([
        ONE_PIXEL_PNG.subarray(0, 33),
        ONE_PIXEL_PNG.subarray(8, 33),
        ONE_PIXEL_PNG.subarray(33),
    ]);
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(duplicateIhdr, 1, 1), false);

    const oversizedChunk = Buffer.from(ONE_PIXEL_PNG);
    oversizedChunk.writeUInt32BE(0xffff_ffff, 33);
    assert.equal(ANYDOC_PDF_CHILD_PROCESS_INTERNAL_TEST_SEAM.validatePng(oversizedChunk, 1, 1), false);
});

test('pins the regular owned worker and keeps all PDF engines out of parent runtime modules', () => {
    const workerUrl = new URL('../../../scripts/anydoc-pdf-page-worker.mjs', import.meta.url);
    const worker = readFileSync(workerUrl);
    const owner = readFileSync(new URL('./anydoc-pdf-child-process-owner.ts', import.meta.url), 'utf8');
    const materializer = readFileSync(new URL('./anydoc-pdf-page-materializer.ts', import.meta.url), 'utf8');
    const renderer = readFileSync(new URL('./anydoc-pdf-page-renderer.ts', import.meta.url), 'utf8');

    assert.equal(createHash('sha256').update(worker).digest('hex'), ANYDOC_PDF_CHILD_WORKER_SHA256);
    assert.equal(ANYDOC_PDF_CHILD_MAX_OLD_SPACE_MB, 256);
    assert.doesNotMatch(`${owner}\n${materializer}\n${renderer}`,
        /from ['"](?:pdf-lib|pdfjs-dist|@napi-rs\/canvas)|import\(['"](?:pdf-lib|pdfjs-dist|@napi-rs\/canvas)/u);
    assert.match(worker.toString('utf8'), /import\('pdf-lib'\)/u);
    assert.match(worker.toString('utf8'), /import\('pdfjs-dist\/legacy\/build\/pdf\.mjs'\)/u);
    assert.match(worker.toString('utf8'), /import\('@napi-rs\/canvas'\)/u);
    assert.match(worker.toString('utf8'), /registerHooks/u);
    assert.match(worker.toString('utf8'), /MEDIFLOW_NETWORK_DISABLED/u);
    assert.match(worker.toString('utf8'), /const deadline = started \+ PAGE_TIMEOUT_MS/u);
    assert.doesNotMatch(worker.toString('utf8'),
        /documentSourceRef|documentRevision|documentFreshnessEpoch|attachmentId|patientId|receipt/u);
});

test('both real PDF callers pass the exact owned root, heap and conditional addon permission to spawn', async () => {
    const root = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
    const worker = realpathSync(fileURLToPath(new URL('../../../scripts/anydoc-pdf-page-worker.mjs', import.meta.url)));
    const original = childProcess.spawn;
    const calls: { command: string; args: readonly string[] }[] = [];
    childProcess.spawn = (command: string, args?: unknown) => {
        assert.ok(Array.isArray(args) && args.every(arg => typeof arg === 'string'));
        calls.push({ command, args });
        throw new Error('Synthetic stop before execution');
    };
    syncBuiltinESMExports();
    try {
        const unavailable = { status: 'failed', reason: 'worker_unavailable', terminationSignal: null };
        assert.deepEqual(await runAnyDocPdfMaterializationChild(Buffer.from('%PDF-synthetic'), 1), unavailable);
        assert.deepEqual(await runAnyDocPdfRenderingChild([{ page: 1, pdfBytes: Buffer.from('%PDF-synthetic') }]), unavailable);
    } finally { childProcess.spawn = original; syncBuiltinESMExports(); }
    assert.equal(calls.length, 2);
    for (const [index, call] of calls.entries()) {
        if (process.platform === 'win32') {
            assert.equal(call.command, path.join(root, 'scripts', 'document-windows-sandbox', 'launcher-x64.exe'));
            assert.match(call.args[0]!, /^MediFlow\.Document\.[a-f0-9]{32}$/u);
            assert.equal(call.args[2], path.join(call.args[1]!, 'node.exe'));
            assert.ok(call.args[3]?.includes(`"--allow-fs-read=${call.args[1]}"`));
            assert.ok(call.args[3]?.includes(`"${path.join(call.args[1]!, 'scripts', path.basename(worker))}"`));
            assert.equal(call.args[3]?.includes('"--allow-addons"'), index === 1);
            continue;
        }
        const core = ['--max-old-space-size=256', '--permission', '--disable-warning=SecurityWarning', `--allow-fs-read=${root}`,
            ...(index === 1 ? ['--allow-addons'] : []), worker];
        const command = process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : process.platform === 'linux' ? '/usr/bin/prlimit' : process.execPath;
        const networkNamespace = process.platform === 'linux' && process.arch === 'arm64'
            ? ['/usr/bin/unshare', '--user', '--map-current-user', '--net', '--']
            : [];
        const prefix = process.platform === 'darwin' ? ['-p', documentChildSandboxProfile(process.execPath), process.execPath]
            : process.platform === 'linux' ? ['--data=1073741824', '--', ...networkNamespace, process.execPath] : [];
        assert.equal(call.command, command);
        assert.deepEqual(call.args, [...prefix, ...core]);
    }
});
