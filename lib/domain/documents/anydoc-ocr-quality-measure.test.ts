import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { ANYDOC_APPLE_VISION_OCR_SCRIPT_SHA256, type AnyDocAppleVisionOcrDocumentResult } from './anydoc-apple-vision-ocr';
import { continueAnyDocWithTesseractForTest } from './anydoc-apple-vision-ocr-composition';
import { extractAnyDocLocalBytes } from './anydoc-local-extraction-runner';

const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const NATIVE = 'PAGINA NATIVA SINTETICA. Testo originale conservato senza OCR.';
type SimulatedPage = Readonly<{ text: string; confidence: number }>;

async function mixedPdf() {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    document.addPage([800, 300]).drawText(NATIVE, { x: 25, y: 220, size: 16, font });
    const png = await document.embedPng(readFileSync(new URL('../../../e2e/fixtures/ocr-desktop-synthetic.png', import.meta.url)));
    for (const inset of [0, 60]) document.addPage([800, 300]).drawImage(png, { x: inset, y: 0, width: 800 - inset, height: 300 });
    return Buffer.from(await document.save());
}

function simulatedRecognizer(pages: readonly SimulatedPage[], seen: Buffer[][] = [],
    arrange: (inputs: readonly Buffer[]) => readonly Buffer[] = (inputs) => inputs) {
    return async (inputs: readonly Buffer[]): Promise<AnyDocAppleVisionOcrDocumentResult> => {
        seen.push([...inputs]);
        return {
            schemaVersion: 'mediflow.anydoc_apple_vision_ocr_document.v1', status: 'recognized',
            review: 'required', writes: 0, apply: 'none',
            pages: arrange(inputs).map((input, index) => {
                const { text, confidence } = pages[index] ?? { text: '', confidence: 0 };
                return {
                    schemaVersion: 'mediflow.anydoc_apple_vision_ocr.v1', status: 'recognized', text, lines: null,
                    review: 'required', writes: 0, apply: 'none',
                    receipt: {
                        engine: 'apple_vision', scriptSha256: ANYDOC_APPLE_VISION_OCR_SCRIPT_SHA256,
                        inputSha256: sha256(input), inputByteLength: input.byteLength,
                        outputSha256: sha256(text), outputByteLength: Buffer.byteLength(text, 'utf8'),
                        averageConfidence: confidence, lineGeometrySha256: null, network: 'denied', temporaryInput: 'none',
                        timeoutMs: 30_000, durationMs: 1, review: 'required', writes: 0, apply: 'none',
                    },
                };
            }),
        };
    };
}

const sourcePdf = mixedPdf();

async function compose(pages: readonly SimulatedPage[], seen?: Buffer[][],
    arrange?: (inputs: readonly Buffer[]) => readonly Buffer[]) {
    const bytes = await sourcePdf;
    const initial = await extractAnyDocLocalBytes('synthetic.mixed', bytes);
    const result = await continueAnyDocWithTesseractForTest('synthetic.mixed', bytes, initial,
        simulatedRecognizer(pages, seen, arrange));
    return { initial, result };
}

test('mixed PDF sends only needsOcr rasters to the simulated recognizer and keeps native text in order', async () => {
    const seen: Buffer[][] = [];
    const { result } = await compose([{ text: 'LETTURA SIMULATA DUE', confidence: 0.9 },
        { text: 'LETTURA SIMULATA TRE', confidence: 0.9 }], seen);
    assert.equal(seen.length, 1); assert.equal(seen[0]?.length, 2);
    assert.equal(result.status, 'extracted');
    if (result.status !== 'extracted') return;
    const native = result.markdown.indexOf(NATIVE);
    assert.ok(native >= 0 && native < result.markdown.indexOf('LETTURA SIMULATA DUE'));
    assert.ok(result.markdown.indexOf('LETTURA SIMULATA DUE') < result.markdown.indexOf('LETTURA SIMULATA TRE'));
    assert.equal(result.receipt.ocrProvenance?.pageCount, 3);
    assert.equal(result.receipt.ocrProvenance?.ocrPageCount, 2);
    assert.equal(result.candidateUse, 'review_only'); assert.equal(result.writes, 0); assert.equal(result.apply, 'none');
});

test('only changing the confidence of either OCR page changes the receipt for the same PDF and text', async () => {
    async function measure(first: number, second: number) {
        const { result } = await compose([{ text: 'LETTURA', confidence: first }, { text: 'LETTURA', confidence: second }]);
        assert.equal(result.status, 'extracted');
        const digest = result.receipt.ocrProvenance?.receiptSetSha256;
        assert.ok(digest);
        return { markdown: result.markdown, digest };
    }
    const reference = await measure(0.9, 0.9);
    assert.deepEqual(await measure(0.9, 0.9), reference);
    const lowFirst = await measure(0.05, 0.9);
    const lowSecond = await measure(0.9, 0.05);
    assert.equal(lowFirst.markdown, reference.markdown);
    assert.equal(lowSecond.markdown, reference.markdown);
    assert.equal(new Set([reference.digest, lowFirst.digest, lowSecond.digest]).size, 3);
});

test('low confidence never authorizes automatic use of a mixed PDF', async () => {
    const { result } = await compose([{ text: 'LETTURA', confidence: 0.9 }, { text: 'LETTURA INCERTA', confidence: 0.01 }]);
    assert.equal(result.review, 'required');
    assert.equal(result.writes, 0);
    assert.equal(result.apply, 'none');
    assert.equal(result.candidateUse, 'review_only');
});

test('a blank OCR page blocks partial text even if the other pages are readable', async () => {
    for (const text of ['', ' \n\t ']) {
        const { result, initial } = await compose([{ text: 'LETTURA', confidence: 0.9 }, { text, confidence: 0 }]);
        assert.equal(result.status, 'review_required');
        assert.equal(result.candidateUse, 'blocked');
        assert.equal(result, initial);
    }
});

test('shuffled, duplicated or missing simulated OCR pages fail closed to the initial review result', async () => {
    const pages = [{ text: 'A', confidence: 0.9 }, { text: 'B', confidence: 0.9 }];
    for (const arrange of [(inputs: readonly Buffer[]) => [...inputs].reverse(),
        (inputs: readonly Buffer[]) => inputs.slice(0, 1).concat(inputs.slice(0, 1)),
        (inputs: readonly Buffer[]) => inputs.slice(0, 1)]) {
        const seen: Buffer[][] = [];
        const { initial, result } = await compose(pages, seen, arrange);
        assert.equal(seen[0]?.length, 2);
        assert.equal(result, initial);
    }
});
