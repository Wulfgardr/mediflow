import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import Database from 'better-sqlite3';
import { createCanvas } from '@napi-rs/canvas';
import { degrees, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import type { DossierHostExtraction } from './domain/documents/dossier-import';
import { DOSSIER_MAP_MAX_STEPS, dossierStepId, readDossierStepMap, type DossierStepBounds } from './domain/documents/dossier-step-map';
import { createDossierPorts } from './document-dossier-ports';
import { acquireDossierGroup, buildDossierInventory, type DossierInputFile } from './document-dossier-session';

// Archivio sintetico migrato: la route non deve scrivervi nulla.
const root = process.cwd();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-dossier-route-'));
const databasePath = path.join(dataDir, 'medical.db');
const migrationDb = new Database(databasePath);
migrationDb.pragma('foreign_keys = OFF');
for (const file of fs.readdirSync(path.join(root, 'drizzle')).filter((name) => name.endsWith('.sql')).sort()) {
    migrationDb.exec(fs.readFileSync(path.join(root, 'drizzle', file), 'utf8').replace(/^-->\s+statement-breakpoint\s*$/gmu, ''));
}
migrationDb.close();
process.env.MEDIFLOW_DATA_DIR = dataDir;

const route = await import('../app/api/documents/dossier-extraction/route.ts');
const requireCurrent = createRequire(import.meta.url);
const serverAuth = requireCurrent('./security/server-auth') as { requireSession: () => Promise<unknown> };
const post = route.POST as (request: Request) => Promise<Response>;
const session = Object.freeze({ id: 'session.synthetic.dossier', userId: 'user.synthetic.dossier', username: ['synthetic', 'dossier'].join('.'), role: 'clinician',
    authChannel: 'web', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER });
const RTF = Buffer.from('{\\rtf1\\ansi Referto sintetico dossier. Glucosio 110 mg/dL 70-99.}', 'utf8');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

async function invoke(request: Request, authenticated: unknown = session) {
    const original = serverAuth.requireSession;
    serverAuth.requireSession = async () => authenticated;
    try { return await post(request); } finally { serverAuth.requireSession = original; }
}

const local = (body: BodyInit | null, headers: Record<string, string> = {}) => new Request('http://localhost:3000/api/documents/dossier-extraction', {
    method: 'POST', body, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/octet-stream', ...headers },
});

function rowCounts() {
    const db = new Database(databasePath, { readonly: true });
    try {
        return Object.fromEntries(['attachments', 'audit_events', 'patients', 'entries'].map((table) => [table, (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n]));
    } finally { db.close(); }
}

test('authenticates before reading the request and answers no-store 401', async () => {
    let reads = 0;
    const request = new Proxy({}, { get() { reads += 1; throw new Error('synthetic trap'); } }) as Request;
    const response = await invoke(request, null);
    assert.equal(response.status, 401);
    assert.equal(reads, 0);
});

test('refuses cross-origin, non-loopback, query-bearing and non-web requests before extraction', async () => {
    // Origini estranee costruite sull'URL locale: documentation range RFC 5737 e un nome non loopback.
    const foreign = (hostname: string) => { const url = new URL('http://localhost:3000/api/documents/dossier-extraction'); url.hostname = hostname; return url; };
    const remote = foreign(['192', '0', '2', '1'].join('.'));
    const cases = [
        local(RTF, { origin: foreign(['attacker', 'example'].join('.')).origin }),
        new Request(remote, { method: 'POST', body: RTF, headers: { origin: remote.origin, 'content-type': 'application/octet-stream' } }),
        new Request('http://localhost:3000/api/documents/dossier-extraction?patientId=x', { method: 'POST', body: RTF, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/octet-stream' } }),
    ];
    for (const request of cases) assert.equal((await invoke(request)).status, 403);
    assert.equal((await invoke(local(RTF), { ...session, authChannel: 'native' })).status, 403);
    assert.equal((await invoke(local(RTF, { 'content-type': 'application/json' }))).status, 400);
});

test('extracts with the local AnyDoc worker and writes nothing', async () => {
    const before = rowCounts();
    const response = await invoke(local(RTF));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json() as DossierHostExtraction;
    assert.equal(body.status, 'extracted');
    assert.match(body.markdown!, /Glucosio 110 mg\/dL/u);
    assert.equal(body.ocr, null);
    assert.equal(body.stepMap?.kind, 'unpaginated');
    assert.deepEqual(body.stepMap.steps.map(({ text, bounds, start, end }) => ({ text, bounds, start, end })),
        [{ text: body.markdown, bounds: null, start: 0, end: body.markdown.length }]);
    assert.deepEqual(rowCounts(), before);
});

test('an unsupported source is a declared failure, not text', async () => {
    const response = await invoke(local(Buffer.from([0, 1, 2, 3, 4, 5])));
    assert.equal(response.status, 200);
    const body = await response.json() as { status: string; detail?: string; markdown?: string };
    assert.equal(body.status, 'failed');
    assert.equal(typeof body.detail, 'string');
    assert.equal(body.markdown, undefined);
});

test('D05: TXT is refused at selection through the real import producer; RTF still reaches the real route without writes', async () => {
    const before = rowCounts();
    const txt = fs.readFileSync(path.join(root, 'lib/domain/documents/fixtures/dossier-source-f09.txt'));
    const direct = await invoke(local(txt));
    assert.deepEqual(await direct.json(), { status: 'failed', detail: 'unsupported_format' });
    const requests: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        requests.push(String(input));
        return invoke(local(init!.body!));
    };
    const inputFile = (name: string, type: string, bytes: Uint8Array): DossierInputFile => ({
        name, type, size: bytes.byteLength, relativePath: `Sintetico/${name}`, lastModified: 0,
        read: async () => new Uint8Array(bytes),
    });
    const ports = { ...createDossierPorts(), exemptionCodes: async () => new Set<string>(), physicianTaxCode: async () => null,
        listPatients: async () => [{ id: 'synthetic-patient', firstName: 'Ada', lastName: 'Sintetica', taxCode: '', diagnoses: [], exemptions: [] }] };
    const live = { signal: new AbortController().signal, isCurrent: () => true };
    try {
        const [group] = await buildDossierInventory(ports, [
            inputFile('fonte.txt', 'text/plain', txt),
            inputFile('fonte-senza-estensione', 'text/plain; charset=utf-8', Buffer.concat([txt, Buffer.from('\n')])),
            inputFile('lettera.rtf', 'application/rtf', RTF),
        ], live);
        const source = group.sources[0];
        assert.equal(source.status, 'unsupported_format', 'TXT must be refused before extraction, not accepted and failed later');
        assert.equal(source.classification.extractable, false);
        assert.match(source.classification.reason, /TXT non ammesso.*PDF.*immagine.*Office/u);
        assert.deepEqual(source.extraction, { state: 'not_extracted', reason: 'text' });
        assert.equal(source.text, null);
        assert.deepEqual(source.facts, []);
        assert.equal(group.sources[1].status, 'unsupported_format');
        assert.equal(group.sources[1].classification.extractable, false);
        assert.equal(group.sources[2].status, 'ready');
        assert.equal(group.sources[2].extraction.state, 'extracted');
        assert.match(group.sources[2].text!, /Glucosio 110 mg\/dL/u);
        assert.equal(requests.length, 1, 'only the supported RTF reaches the real route');
        const rejectedOnly = { ...group, sources: [source] };
        const acquired = await acquireDossierGroup(ports, { group: rejectedOnly, patientId: 'synthetic-patient', confirmed: true, ...live });
        assert.deepEqual(acquired, [{ key: source.key, status: 'skipped', reason: 'unsupported_format' }]);
        assert.deepEqual(rowCounts(), before);
    } finally { globalThis.fetch = originalFetch; }
});

async function pdfWithRepeatedText() {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const text = 'Passo sintetico ripetuto';
    const options = { x: 60, y: 80, size: 12, font };
    for (const rotation of [0, 90]) {
        const page = pdf.addPage([300, 240]);
        page.setCropBox(20, 30, 200, 150);
        page.setRotation(degrees(rotation));
        page.drawText(text, options);
        page.drawText(text, { ...options, y: 130 });
    }
    return { bytes: Buffer.from(await pdf.save()), text, width: font.widthOfTextAtSize(text, options.size) };
}

test('il Dossier trasporta la mappa PDF dal lettore locale con riquadri sul ritaglio orientato', async () => {
    const { bytes, text, width } = await pdfWithRepeatedText();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        return invoke(local(init!.body!));
    };
    try {
        const ports = { ...createDossierPorts(), exemptionCodes: async () => new Set<string>(), physicianTaxCode: async () => null };
        const signal = new AbortController().signal;
        const original = await ports.extract(bytes, signal);
        assert.equal(original.status, 'extracted');
        assert.equal(original.stepMap?.kind, 'paged');
        const map = original.stepMap;
        assert.equal(map.sourceSha256, createHash('sha256').update(bytes).digest('hex'));
        assert.deepEqual(map.pages.map(({ page, status }) => [page, status]), [[1, 'located'], [2, 'located']]);
        assert.deepEqual(map.pages.map(({ steps }) => steps.map((step) => step.text)), [[text, text], [text, text]]);
        assert.equal(new Set(map.pages.flatMap(({ steps }) => steps.map((step) => step.id))).size, 4);

        const normal = map.pages[0].steps[0].bounds!;
        const rotated = map.pages[1].steps[0].bounds!;
        const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.0001, `${actual} ≈ ${expected}`);
        close(normal.x, 40 / 200);
        assert.ok(Math.abs(normal.width - width / 200) < 1 / 200);
        assert.ok(normal.y < 100 / 150 && normal.y + normal.height > 100 / 150);
        close(rotated.x, 1 - normal.y - normal.height);
        close(rotated.y, normal.x);
        close(rotated.width, normal.height);
        close(rotated.height, normal.width);

        const name = 'fonte-sintetica.pdf';
        const [group] = await buildDossierInventory(ports, [{
            name, type: 'application/pdf', size: bytes.length, relativePath: name, lastModified: 0,
            read: async () => new Uint8Array(bytes),
        }], { signal, isCurrent: () => true });
        assert.deepEqual(group.sources[0].extraction.stepMap, map);

        const changed = await ports.extract(Buffer.concat([bytes, Buffer.from('\n')]), signal);
        assert.equal(changed.status, 'extracted');
        assert.equal(changed.stepMap?.kind, 'paged');
        assert.notEqual(changed.stepMap.sourceSha256, map.sourceSha256);
        assert.notEqual(changed.stepMap.pages[0].steps[0].id, map.pages[0].steps[0].id);
        assert.equal(changed.stepMap.pages[0].steps[0].text, text);
        assert.equal(readDossierStepMap(map, changed.stepMap.sourceSha256), undefined);
    } finally { globalThis.fetch = originalFetch; }
});

test('la mappa dichiara illeggibile una pagina immagine vuota e omette il testo fuori ritaglio', async () => {
    const pdf = await PDFDocument.create();
    const image = await pdf.embedPng(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64'));
    pdf.addPage([200, 200]).drawImage(image, { x: 0, y: 0, width: 200, height: 200 });
    const textPage = pdf.addPage([200, 200]);
    textPage.setCropBox(50, 50, 100, 100);
    textPage.drawText('Passo fuori area', { x: 15, y: 175, size: 12 });
    textPage.drawText('Testo visibile', { x: 55, y: 85, size: 12 });
    const response = await invoke(local(Buffer.from(await pdf.save())));
    const outcome = await response.json() as DossierHostExtraction;
    assert.equal(outcome.stepMap?.kind, 'paged');
    assert.deepEqual(outcome.stepMap.pages[0], { page: 1, status: 'unreadable', steps: [] });
    assert.equal(outcome.stepMap.pages[1].status, 'located');
    assert.deepEqual(outcome.stepMap.pages[1].steps.map(({ text }) => text), ['Testo visibile']);
});

const scanLines = ['SYNTHETIC ALPHA', 'SYNTHETIC BRAVO'];
const scanWidth = 800;
const scanHeight = 360;
const secondPageInset = 108;
const lineOrigins = [{ x: 85, baseline: 110 }, { x: 250, baseline: 275 }];

function scanCanvas() {
    const canvas = createCanvas(scanWidth, scanHeight);
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = 'black';
    context.font = '44px Helvetica';
    for (const [index, { x, baseline }] of lineOrigins.entries()) context.fillText(scanLines[index], x, baseline);
    return canvas;
}

async function scannedPdf() {
    const pdf = await PDFDocument.create();
    const image = await pdf.embedPng(scanCanvas().toBuffer('image/png'));
    const first = pdf.addPage([860, 430]);
    first.setCropBox(40, 25, 800.25, 360.3);
    first.drawImage(image, { x: 40, y: 25, width: scanWidth, height: scanHeight });
    const rotated = pdf.addPage([440, 860]);
    rotated.setRotation(degrees(90));
    rotated.setCropBox(40, 25, 360.3, 800.25);
    rotated.drawImage(image, { x: 40 + scanHeight, y: 25 + secondPageInset, width: scanWidth, height: scanHeight, rotate: degrees(90) });
    return Buffer.from(await pdf.save());
}

async function withDossierRoute<T>(read: (ports: ReturnType<typeof createDossierPorts>) => Promise<T>): Promise<T> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        return invoke(local(init!.body!));
    };
    try {
        const ports = { ...createDossierPorts(), exemptionCodes: async () => new Set<string>(), physicianTaxCode: async () => null };
        return await read(ports);
    } finally { globalThis.fetch = originalFetch; }
}

function readThroughDossier(bytes: Buffer) {
    return withDossierRoute((ports) => ports.extract(bytes, new AbortController().signal));
}

function assertScanBounds(bounds: DossierStepBounds, index: number, rotated = false, inset = 0) {
    const { x: lineX, baseline } = lineOrigins[index];
    const x = lineX + inset;
    const expected = rotated
        ? { x: 1 - (baseline - 16) / scanHeight, y: (x + 50) / scanWidth }
        : { x: (x + 50) / scanWidth, y: (baseline - 16) / scanHeight };
    assert.ok(bounds.x < expected.x && expected.x < bounds.x + bounds.width, JSON.stringify({ bounds, expected }));
    assert.ok(bounds.y < expected.y && expected.y < bounds.y + bounds.height, JSON.stringify({ bounds, expected }));
    if (!rotated) assert.ok(Math.abs(bounds.x - x / scanWidth) < 0.02, JSON.stringify({ bounds, x }));
}

test('Vision localizza righe distinte nel PDF scansionato, anche sul ritaglio ruotato', { skip: process.platform !== 'darwin' }, async () => {
    const bytes = await scannedPdf();
    const name = 'scansione-sintetica.pdf';
    const [group] = await withDossierRoute((ports) => buildDossierInventory(ports, [{
        name, type: 'application/pdf', size: bytes.length, relativePath: name, lastModified: 0,
        read: async () => new Uint8Array(bytes),
    }], { signal: new AbortController().signal, isCurrent: () => true }));
    const [source] = group.sources;
    assert.equal(source.extraction.state, 'extracted');
    assert.equal(source.extraction.engine, 'anydoc_ocr');
    assert.deepEqual([source.extraction.pageCount, source.extraction.ocrPageCount], [2, 2]);
    assert.equal(source.text, `## Pagina 1\n\n${scanLines.join('\n')}\n\n---\n\n## Pagina 2\n\n${scanLines.join('\n')}`);
    const map = source.extraction.stepMap;
    assert.equal(map?.kind, 'paged');
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.equal(map.sourceSha256, digest);
    assert.equal(map.coverage, undefined);
    const ids = new Set<string>();
    for (const page of map.pages) {
        assert.equal(page.status, 'located');
        assert.deepEqual(page.steps.map(({ text }) => text), scanLines);
        for (const [index, step] of page.steps.entries()) {
            assert.ok(step.id.startsWith(dossierStepId(digest, page.page, index + 1) + ':ocr:'));
            ids.add(step.id);
            assert.ok(step.bounds);
            assertScanBounds(step.bounds, index, false, page.page === 2 ? secondPageInset : 0);
        }
        assert.ok(page.steps[0].bounds!.y + page.steps[0].bounds!.height < page.steps[1].bounds!.y);
    }
    assert.equal(ids.size, 4);
    assert.equal(readDossierStepMap(map, '0'.repeat(64)), undefined);
});

test('la geometria OCR mancante conserva pagina, testo e ID del passo testuale', { skip: process.platform !== 'darwin' }, async () => {
    const bytes = await scannedPdf();
    const text = scanLines.join('\n');
    const envelope = JSON.stringify({ schemaVersion: 'mediflow.apple_vision_ocr.v2', engine: 'apple_vision',
        ok: true, text, avgConfidence: 1, lineBounds: null });
    const spawn = childProcess.spawn;
    const substitution = mock.method(childProcess, 'spawn', (command: string, args: string[], options: childProcess.SpawnOptions) =>
        command === '/usr/bin/sandbox-exec' && args[2] === '/usr/bin/xcrun'
            ? spawn(process.execPath, ['-e',
                `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(envelope)}));`], options)
            : spawn(command, args, options));
    syncBuiltinESMExports();
    try {
        const outcome = await readThroughDossier(bytes);
        assert.equal(outcome.status, 'extracted');
        assert.deepEqual(outcome.ocr, { pageCount: 2, ocrPageCount: 2 });
        assert.equal(outcome.stepMap?.kind, 'paged');
        const textDigest = createHash('sha256').update(text).digest('hex');
        for (const page of outcome.stepMap.pages) {
            assert.equal(page.status, 'unlocated');
            assert.deepEqual(page.steps, [{ id: dossierStepId(outcome.stepMap.sourceSha256, page.page, 1, textDigest), text, bounds: null }]);
        }
    } finally {
        substitution.mock.restore();
        syncBuiltinESMExports();
    }
});

function jpegWithOrientation(orientation: number) {
    const jpeg = scanCanvas().toBuffer('image/jpeg');
    const exif = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010000000000000000', 'hex');
    exif.writeUInt16BE(orientation, 28);
    return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
}

test('una immagine autonoma mantiene pagina 1 e proietta i riquadri nell’orientamento EXIF', { skip: process.platform !== 'darwin' }, async () => {
    for (const [bytes, rotate] of [
        [scanCanvas().toBuffer('image/png'), false], [jpegWithOrientation(6), true], [scanCanvas().toBuffer('image/webp'), false],
    ] as const) {
        const outcome = await readThroughDossier(bytes);
        assert.equal(outcome.status, 'extracted');
        assert.equal(outcome.markdown, scanLines.join('\n'));
        assert.deepEqual(outcome.ocr, { pageCount: 1, ocrPageCount: 1 });
        assert.equal(outcome.stepMap?.kind, 'paged');
        const [page] = outcome.stepMap.pages;
        assert.equal(page.page, 1);
        assert.equal(page.status, 'located');
        for (const [index, step] of page.steps.entries()) {
            assert.ok(step.bounds);
            assertScanBounds(step.bounds, index, rotate);
        }
    }
});

test('il Dossier conserva passi distribuiti quando il PDF supera il limite della mappa', async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const pageCount = 56;
    const lineCount = 85;
    const marker = 'DUPLICATO SINTETICO';
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
        const page = pdf.addPage([400, 900]);
        for (let line = 0; line < lineCount; line += 1) {
            const text = (pageIndex === 0 && line === lineCount - 1) || (pageIndex === pageCount - 1 && line === 0)
                ? marker : `Pagina ${pageIndex + 1} riga ${line + 1}`;
            page.drawText(text, { x: 20, y: 870 - 10 * line, font, size: 8 });
        }
    }
    const result = await readThroughDossier(Buffer.from(await pdf.save()));
    assert.equal(result.status, 'extracted');
    assert.equal(result.markdown.split(marker).length - 1, 2);
    const map = result.stepMap;
    assert.equal(map?.kind, 'paged');
    assert.equal(map.coverage, 'partial');
    assert.equal(map.pages.length, pageCount);
    assert.ok(map.pages.every((page) => page.steps.length && page.status === 'located'));
    assert.equal(map.pages[0].coverage, 'partial');
    assert.equal(map.pages.at(-1)?.page, pageCount);
    assert.ok(map.pages.flatMap(({ steps }) => steps).length <= DOSSIER_MAP_MAX_STEPS);
    assert.equal(map.pages.flatMap(({ steps }) => steps).filter(({ text }) => text === marker).length, 1);
    const restored = readDossierStepMap({ ...map, coverage: undefined });
    assert.equal(restored?.kind, 'paged');
    assert.equal(restored.coverage, 'partial');
});

test('il riquadro di un font Type3 senza ascent e descent usa il FontBBox e la FontMatrix dichiarati', async () => {
    const pdf = await PDFDocument.create();
    const ctx = pdf.context;
    const glyphs = ctx.obj({
        A: ctx.register(ctx.stream('600 0 0 -100 600 400 d1\n0 -100 600 500 re f\n')),
    });
    const font = ctx.register(ctx.obj({
        Type: 'Font', Subtype: 'Type3', FontBBox: [0, -100, 600, 400], FontMatrix: [0.001, 0, 0, 0.002, 0, 0.1],
        CharProcs: glyphs, Encoding: { Type: 'Encoding', Differences: [65, PDFName.of('A')] },
        FirstChar: 65, LastChar: 65, Widths: [600], Resources: {},
    }));
    const page = pdf.addPage([300, 240]);
    page.node.setFontDictionary(PDFName.of('TypeThree'), font);
    page.node.addContentStream(ctx.register(ctx.stream('BT /TypeThree 20 Tf 40 100 Td (AAA) Tj ET\n')));
    page.drawText('Text marker', { x: 40, y: 190 });
    const outcome = await readThroughDossier(Buffer.from(await pdf.save()));
    assert.ok(outcome.status !== 'busy');
    assert.equal(outcome.stepMap?.kind, 'paged');
    const step = outcome.stepMap.pages[0].steps.find(({ text }) => text === 'AAA');
    assert.ok(step?.bounds);
    const expected = { x: 40 / 300, y: (240 - 118) / 240, width: 36 / 300, height: 20 / 240 };
    for (const key of ['x', 'y', 'width', 'height'] as const) {
        assert.ok(Math.abs(step.bounds[key] - expected[key]) < 0.0001, JSON.stringify(step.bounds));
    }
});
