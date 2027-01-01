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
import { decodePDFRawStream, degrees, PDFDict, PDFDocument, PDFName, PDFRawStream, rgb, StandardFonts } from 'pdf-lib';
import type { DossierHostExtraction } from './domain/documents/dossier-import';
import { DOSSIER_MAP_MAX_STEPS, dossierStepId, readDossierStepMap, type DossierStepBounds } from './domain/documents/dossier-step-map';
import { createDossierPorts } from './document-dossier-ports';
import { prescriptionSheet, syntheticPrescriptionPdf } from './domain/documents/fixtures/dossier-prescription-fixture';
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
        listPatients: async () => [{ id: 'synthetic-patient', firstName: 'Qax', lastName: 'Sintetica', taxCode: '', diagnoses: [], exemptions: [] }] };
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

test('CDA2 reaches Dossier review through the real loopback extraction, with no writes before confirmation', async () => {
    const { CDA_CF, CDA_XML, CDA_NARRATIVE, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaPassageId, linkCdaPagePassages, resolveCdaPassage } = await import('./domain/documents/pdf-cda-source');
    const { applyDossierDocument, evaluateDraftGroupIdentity, loadPatientDossier, saveDossierReview } = await import('./document-dossier-session');
    const [{ createHash }, { syntheticTaxCode }] = await Promise.all([import('node:crypto'), import('./patient-identity.test-support.ts')]);
    const before = rowCounts();
    const printed = ['Passo sintetico.', 'Valore XQ-17.', 'Data referto: 10/01/2025.'];
    const pdf = await syntheticCdaPdf([CDA_XML], ['Referto di laboratorio', 'Glucosio 110 mg/dL 70-99 H', ...printed]);
    const inputFile = (name: string, bytes: Uint8Array): DossierInputFile => ({
        name, type: 'application/pdf', size: bytes.byteLength, relativePath: `Sintetico/${name}`, lastModified: 0,
        read: async () => new Uint8Array(bytes),
    });
    const patient = { id: 'target', firstName: 'Qax', lastName: 'Sintetica', taxCode: CDA_CF, diagnoses: [], exemptions: [] };
    const other = { ...patient, id: 'other', taxCode: syntheticTaxCode(519) };
    const patients = [patient, other];
    const live = { signal: new AbortController().signal, isCurrent: () => true };
    const currentness = { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 };
    const attachments: Awaited<ReturnType<ReturnType<typeof createDossierPorts>['listAttachments']>> = [];
    let original: Uint8Array | null = null;
    const clinicalWrites: Array<Record<string, unknown>> = [];
    let hideStoredCitation = false;
    const ports: ReturnType<typeof createDossierPorts> = {
        ...createDossierPorts(), physicianTaxCode: async () => null, exemptionCodes: async () => new Set<string>(),
        listPatients: async () => patients, getPatient: async (id) => patients.find((item) => item.id === id),
        listAttachments: async () => attachments.map((row) => ({ ...row })),
        readAttachmentBytes: async () => original && new Uint8Array(original),
        measureCreate: async () => ({ original: 1, artifact: 1, request: 1 }), measureArtifact: async () => 1,
        createAttachment: async (input) => {
            original = new Uint8Array(input.bytes);
            attachments.push({ ...input, currentness });
        },
        updateArtifact: async (attachment, snapshot) => {
            const row = attachments.find((item) => item.id === attachment.id);
            assert.ok(row);
            const previous = row.currentness;
            assert.ok(previous);
            assert.deepEqual(attachment.currentness, previous);
            row.parseEvidenceArtifactSnapshot = snapshot;
            row.currentness = { ...previous, revision: previous.revision + 1, freshnessEpoch: previous.freshnessEpoch + 1 };
        },
        currentRecords: async () => ({ diagnoses: [], exemptions: [], entries: [], therapies: [],
            observations: [], servicePrescriptions: [], prostheticPrescriptions: [] }),
        createRecord: async (table, record) => {
            assert.equal(table, 'entries');
            clinicalWrites.push(record);
        },
        getRecord: async (table, id) => {
            assert.equal(table, 'entries');
            const stored = clinicalWrites.find((record) => record.id === id);
            if (!stored || !hideStoredCitation) return stored;
            const { dossier } = stored.metadata as { dossier: { factRef: string } };
            return { ...stored, metadata: { dossier: { factRef: dossier.factRef } } };
        },
    };
    const originalFetch = globalThis.fetch;
    let omitMap = false;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        const response = await invoke(local(init!.body!));
        if (!omitMap) return response;
        const payload = await response.json();
        delete payload.stepMap;
        return Response.json(payload, { status: response.status });
    };
    try {
        const [group] = await buildDossierInventory(ports, [inputFile('documento.pdf', pdf)], live);
        const [source] = group.sources;
        assert.equal(source.extraction.state, 'extracted');
        assert.equal(source.facts.length, 1);
        const cda = source.cda;
        assert.equal(cda?.status, 'structured');
        if (cda.status !== 'structured') assert.fail();
        assert.equal(cda.sourceSha256, createHash('sha256').update(pdf).digest('hex'));
        assert.equal(cda.attachmentSha256, createHash('sha256').update(CDA_XML).digest('hex'));
        assert.deepEqual(cda.sections.map(({ narrative }) => narrative), [CDA_NARRATIVE, 'Passo interno & prova.']);
        const section = cda.sections[0];
        const [code, hidden] = section.codes;
        assert.equal(code.code, 'XQ-17');
        assert.equal(code.codeSystem, '2.25.12345');
        assert.equal(hidden.code, 'ALT-9');
        assert.equal(resolveCdaPassage(cda, cdaPassageId(cda, code)), code);
        assert.equal(resolveCdaPassage(cda, cdaPassageId({ ...cda, sourceSha256: 'f'.repeat(64) }, code)), null);
        const steps = source.extraction.stepMap;
        assert.equal(steps?.kind, 'paged');
        if (steps?.kind !== 'paged') assert.fail();
        const [step, secondStep, thirdStep] = steps.pages[0].steps.filter((item) => printed.includes(item.text));
        assert.ok(step?.bounds);
        const refs = linkCdaPagePassages(cda, steps);
        assert.deepEqual(refs.get(cdaPassageId(cda, section)), {
            page: 1, stepId: step.id, bounds: step.bounds,
            additionalSteps: [
                { stepId: secondStep.id, bounds: secondStep.bounds, narrativeStart: printed[0].length + 1 },
                { stepId: thirdStep.id, bounds: thirdStep.bounds, narrativeStart: printed[0].length + printed[1].length + 2 },
            ],
        });
        assert.deepEqual(refs.get(cdaPassageId(cda, code)), refs.get(cdaPassageId(cda, section)));
        assert.equal(refs.has(cdaPassageId(cda, hidden)), false);
        assert.equal(linkCdaPagePassages(cda, { ...steps, sourceSha256: 'f'.repeat(64) }).size, 0);
        assert.equal(linkCdaPagePassages(cda, { ...steps, coverage: 'partial' }).size, 0);
        assert.equal(linkCdaPagePassages(cda, { ...steps, pages: [...steps.pages,
            { page: 2, status: 'located', coverage: 'partial', steps: [] }] }).size, 0);
        assert.equal(linkCdaPagePassages(cda, { ...steps, pages: [...steps.pages,
            { page: 2, status: 'unreadable', steps: [] }] }).size, 0);
        assert.equal(linkCdaPagePassages(cda, { ...steps, pages: [{ ...steps.pages[0], steps: [step, { ...step, id: 'duplicate' }] }] }).size, 0);
        assert.equal(linkCdaPagePassages(cda, { ...steps, pages: [{ ...steps.pages[0], steps: [{ ...step, bounds: null }] }] }).size, 0);
        const [fact] = source.facts;
        assert.equal(fact.origin, 'parser:cda');
        assert.equal(fact.kind, 'document_entry');
        assert.equal(fact.decision, 'pending');
        assert.equal(fact.values.text, CDA_NARRATIVE);
        assert.equal(fact.values.date, '2025-01-10');
        assert.deepEqual(fact.cdaEvidence, { sectionId: cdaPassageId(cda, section), ...refs.get(cdaPassageId(cda, section)) });
        omitMap = true;
        const [withoutMap] = await buildDossierInventory(ports, [inputFile('documento.pdf', pdf)], live);
        assert.equal(withoutMap.sources[0].cda?.status, 'structured');
        assert.deepEqual(withoutMap.sources[0].facts, []);
        omitMap = false;
        for (const lines of [
            ['Sintetico senza passo.'],
            [CDA_NARRATIVE, CDA_NARRATIVE],
            [`Paziente: Altra Sintetica codice fiscale ${other.taxCode}`, CDA_NARRATIVE],
        ]) {
            const doubtful = await syntheticCdaPdf([CDA_XML], lines);
            const [withoutWitness] = await buildDossierInventory(ports, [inputFile('documento.pdf', doubtful)], live);
            assert.deepEqual(withoutWitness.sources[0].facts, []);
        }
        await assert.rejects(acquireDossierGroup(ports, { group, patientId: patient.id, confirmed: false, ...live }), /confermato/u);
        await assert.rejects(acquireDossierGroup(ports, { group, patientId: other.id, confirmed: true, ...live }), /non corrispondono/u);
        assert.equal(evaluateDraftGroupIdentity(group, [patient, { ...patient, id: 'duplicate' }], patient.id).blocking, true);
        assert.equal(evaluateDraftGroupIdentity(group, [{ ...patient, firstName: 'Altra' }], patient.id).blocking, true);
        assert.equal(attachments.length, 0);
        const result = await acquireDossierGroup(ports, { group, patientId: patient.id, confirmed: true, ...live });
        assert.equal(result[0].status, 'stored');
        const view = await loadPatientDossier(ports, patient.id, live.signal);
        const stored = attachments[0];
        const opened = view?.documents[0];
        assert.ok(stored && opened);
        assert.equal(opened.attachment.id, stored.id);
        assert.deepEqual(opened.record.cda, cda);
        assert.deepEqual(opened.record.facts, [fact]);
        const verified = opened.attachment.currentness;
        assert.ok(verified);
        assert.deepEqual(verified, { ...currentness, revision: 2, freshnessEpoch: 2 });
        const initial = { patientId: patient.id, attachmentId: stored.id, expected: verified, ...live };
        assert.equal((await applyDossierDocument(ports, { ...initial, expected: currentness })).stopped, 'stale');
        assert.deepEqual((await applyDossierDocument(ports, initial)).outcomes, []);
        assert.equal(clinicalWrites.length, 0);
        await saveDossierReview(ports, { ...initial, change: (record) => ({
            ...record, facts: record.facts.map((item) => ({ ...item, decision: 'accepted' })),
        }) });
        assert.equal(clinicalWrites.length, 0);
        const reviewed = stored.currentness;
        assert.ok(reviewed);
        assert.deepEqual(reviewed, { ...currentness, revision: 3, freshnessEpoch: 3 });
        assert.equal((await applyDossierDocument(ports, initial)).stopped, 'stale');
        const document = { ...initial, expected: reviewed };
        const acceptedSnapshot = stored.parseEvidenceArtifactSnapshot;
        assert.ok(acceptedSnapshot);
        const unquoted = JSON.parse(acceptedSnapshot);
        const manual = unquoted.dossier.facts[0];
        manual.origin = 'manual';
        manual.evidence = null;
        delete manual.cdaEvidence;
        stored.parseEvidenceArtifactSnapshot = JSON.stringify(unquoted);
        assert.deepEqual((await applyDossierDocument(ports, document)).outcomes, []);
        assert.equal(clinicalWrites.length, 0);
        const withoutGeometry = JSON.parse(acceptedSnapshot);
        delete withoutGeometry.dossier.extraction.stepMap;
        stored.parseEvidenceArtifactSnapshot = JSON.stringify(withoutGeometry);
        assert.deepEqual((await applyDossierDocument(ports, document)).outcomes, []);
        assert.equal(clinicalWrites.length, 0);
        const incompleteCitation = JSON.parse(acceptedSnapshot);
        incompleteCitation.dossier.facts[0].cdaEvidence.additionalSteps.pop();
        stored.parseEvidenceArtifactSnapshot = JSON.stringify(incompleteCitation);
        assert.deepEqual((await applyDossierDocument(ports, document)).outcomes, []);
        assert.equal(clinicalWrites.length, 0);
        for (const [field, value] of Object.entries({
            title: 'Titolo inventato', date: '2025-01-11', subject: 'familiare', temporality: 'storica',
            certainty: 'ipotetica', preparedNotes: 'Nota inventata', textSource: 'prepared',
        })) {
            const altered = JSON.parse(acceptedSnapshot);
            altered.dossier.facts[0].values[field] = value;
            stored.parseEvidenceArtifactSnapshot = JSON.stringify(altered);
            assert.deepEqual((await applyDossierDocument(ports, document)).outcomes, [], field);
            assert.equal(clinicalWrites.length, 0, field);
        }
        stored.parseEvidenceArtifactSnapshot = acceptedSnapshot;
        hideStoredCitation = true;
        const unverified = await applyDossierDocument(ports, document);
        assert.deepEqual(unverified.outcomes.map(({ outcome }) => outcome), ['conflict']);
        hideStoredCitation = false;
        const released = stored.currentness;
        assert.ok(released);
        assert.deepEqual(released, { ...currentness, revision: 5, freshnessEpoch: 5 });
        assert.equal((await applyDossierDocument(ports, document)).stopped, 'stale');
        const applied = await applyDossierDocument(ports, { ...document, expected: released });
        assert.deepEqual(applied.outcomes.map(({ outcome }) => outcome), ['applied']);
        assert.deepEqual(clinicalWrites.map(({ content }) => content), [CDA_NARRATIVE]);
        assert.deepEqual((clinicalWrites[0].metadata as { dossier: { cdaEvidence: unknown } }).dossier.cdaEvidence, fact.cdaEvidence);
        assert.deepEqual(rowCounts(), before);
        const [ordinaryGroup] = await buildDossierInventory(ports, [inputFile('ordinario.pdf', await syntheticCdaPdf([]))], live);
        assert.equal(ordinaryGroup.sources[0].cda, undefined);
        assert.equal(ordinaryGroup.sources[0].extraction.state, 'extracted');
        assert.ok(ordinaryGroup.sources[0].facts.some(({ kind }) => kind === 'observation'));
    } finally { globalThis.fetch = originalFetch; }
});

test('CDA2 abstains on ambiguous attachments and identity, malformed XML, drafts and non-CDA content', async () => {
    const { CDA_XML, CDA_SUBJECT, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const cases = [
        { attachments: [CDA_XML, CDA_XML.replace('Relazione di prova', 'Altro documento')], reason: 'ambiguous_attachment' },
        { attachments: [CDA_XML.replace(CDA_SUBJECT, CDA_SUBJECT.repeat(2))], reason: 'ambiguous_identity' },
        { attachments: [CDA_XML.replace('</ClinicalDocument>', '')], reason: 'invalid_xml_or_cda' },
        { attachments: [CDA_XML.replace('Relazione di prova', 'Bozza dimostrativa')], reason: 'draft' },
        { attachments: [CDA_XML.replace('<title>', '<sdtc:statusCode xmlns:sdtc="urn:hl7-org:sdtc" code="active"/><title>')], reason: 'draft' },
        { attachments: [CDA_XML.replace('POCD_HD000040', 'OTHER_CDA')], reason: 'invalid_xml_or_cda' },
        { attachments: [CDA_XML.replace('urn:hl7-org:v3', 'urn:other')], reason: 'invalid_xml_or_cda' },
        { attachments: [CDA_XML.replace('<ClinicalDocument', '<!DOCTYPE ClinicalDocument [<!ENTITY test "dimostrativa">]><ClinicalDocument')], reason: 'invalid_xml_or_cda' },
    ];
    for (const { attachments, reason } of cases) {
        assert.deepEqual(await extractPdfCda(await syntheticCdaPdf(attachments)), { status: 'abstained', reason });
    }
    assert.deepEqual(await extractPdfCda(await syntheticCdaPdf(['<xml>altro formato</xml>'])), { status: 'absent' });
    assert.deepEqual(await extractPdfCda(new TextEncoder().encode(CDA_XML)), { status: 'absent' });
    const ministerialCda = CDA_XML.replace('POCD_HD000040', 'POCD_MT000040UV02');
    const accepted = await extractPdfCda(await syntheticCdaPdf([ministerialCda]));
    assert.equal(accepted.status, 'structured');
    if (accepted.status === 'structured') assert.equal(accepted.sections[0].codes[0].code, 'XQ-17');
});


test('a prepared observation keeps its pending decision only with the same authored CDA quantity and printed code', async () => {
    const { CDA_XML, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaDossierFacts } = await import('./domain/documents/dossier-cda-facts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const narrative = 'Glucosio 110 mg/dL. Codice 2345-7. Data prelievo: 10/01/2025.';
    const authored = CDA_XML
        .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', narrative)
        .replace('<observation><code code="XQ-17" codeSystem="2.25.12345" displayName="Valore dimostrativo"/>', '<observation moodCode="EVN"><code code="2345-7" codeSystem="2.16.840.1.113883.6.1" displayName="Glucosio"/>')
        .replace('<value code="ALT-9" codeSystem="2.25.12346"/>', '<value value="110" unit="mg/dL"/>');
    const [cda, discordant] = await Promise.all([
        extractPdfCda(await syntheticCdaPdf([authored], [narrative])),
        syntheticCdaPdf([authored.replace('value="110"', 'value="111"')], [narrative]),
    ]);
    const evidence = { unit: 1, start: 0, end: narrative.length, excerpt: narrative };
    const units = [{ index: 1, kind: 'page', start: 0, end: narrative.length }] as const;
    const candidate = { origin: 'prepared', kind: 'observation', decision: 'pending', factId: 'prepared-synthetic', negated: false, evidence,
        values: { display: 'Glucosio', code: '2345-7', value: '110', unitCode: 'mg/dL', observedAt: '2025-01-10', preparedCheck: 'verified' } } as const;
    const pageMap = (sourceSha256: string) => ({ kind: 'paged', sourceSha256, pages: [{ page: 1, status: 'located',
        steps: [{ id: 'synthetic-result', text: narrative, bounds: { x: 0.1, y: 0.1, width: 0.6, height: 0.05 } }] }] } as const);
    assert.equal(cda.status, 'structured');
    if (cda.status !== 'structured') assert.fail();
    const [fact] = cdaDossierFacts(cda, pageMap(cda.sourceSha256), narrative, units, [candidate]);
    assert.equal(fact.factId, candidate.factId);
    assert.equal(fact.origin, 'prepared');
    assert.equal(fact.decision, 'pending');
    assert.equal(fact.cdaEvidence?.stepId, 'synthetic-result');
    const conflicting = await extractPdfCda(discordant);
    assert.equal(conflicting.status, 'structured');
    if (conflicting.status !== 'structured') assert.fail();
    assert.deepEqual(cdaDossierFacts(conflicting, pageMap(conflicting.sourceSha256), narrative, units, [candidate]).map(({ kind }) => kind), ['document_entry']);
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

test('CDA2 with coded entries and no narrative stays readable, and an empty body abstains', async () => {
    const { CDA_XML, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaDossierFacts } = await import('./domain/documents/dossier-cda-facts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const coded = CDA_XML.replace(/<text>[\s\S]*?<\/text>/gu, '');
    const result = await extractPdfCda(await syntheticCdaPdf([coded]));
    assert.equal(result.status, 'structured');
    if (result.status !== 'structured') assert.fail();
    assert.deepEqual(result.sections.map(({ narrative }) => narrative), ['', '']);
    assert.equal(result.sections[0].codes[0].code, 'XQ-17');
    assert.deepEqual(cdaDossierFacts(result, undefined, 'XQ-17', [{ kind: 'page', index: 1, start: 0, end: 5 }], []), []);
    const empty = coded.replace(/<entry>[\s\S]*?<\/entry>/gu, '');
    assert.deepEqual(await extractPdfCda(await syntheticCdaPdf([empty])), { status: 'abstained', reason: 'invalid_xml_or_cda' });
});

test('CDA2 preserves section codes and narrative when entry codes exceed the receipt budget', async () => {
    const { CDA_XML, CDA_NARRATIVE, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaPassageId, linkCdaPagePassages, resolveCdaPassage } = await import('./domain/documents/pdf-cda-source');
    const { cdaDossierFacts } = await import('./domain/documents/dossier-cda-facts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const entries = Array.from({ length: 520 }, (_, index) =>
        `<entry><observation><code code="DEMO-${index}" codeSystem="2.25.12345"/></observation></entry>`).join('');
    const xml = CDA_XML.replace('</entry>', `</entry>${entries}`)
        .replace('<title>Sezione interna</title>', '<code code="SEZIONE" codeSystem="2.25.12345"/><title>Sezione interna</title>');
    const result = await extractPdfCda(await syntheticCdaPdf([xml]));
    assert.equal(result.status, 'structured');
    if (result.status !== 'structured') assert.fail();
    assert.equal(result.coverage, 'partial');
    assert.equal(result.sections[0].codesOmitted, true);
    assert.deepEqual(result.sections.map(({ narrative }) => narrative), [CDA_NARRATIVE, 'Passo interno & prova.']);
    assert.equal(result.sections.flatMap(({ codes }) => codes).length, 512);
    const code = result.sections[1].codes[0];
    assert.equal(code.code, 'SEZIONE');
    assert.equal(resolveCdaPassage(result, cdaPassageId(result, code)), code);
    const map = { kind: 'paged', sourceSha256: result.sourceSha256, pages: [{ page: 1, status: 'located', steps: [
        { id: 'synthetic-visible', text: CDA_NARRATIVE, bounds: { x: 1, y: 1, width: 10, height: 10 } },
    ] }] } as const;
    assert.equal(linkCdaPagePassages(result, map).size, 0);
    assert.deepEqual(cdaDossierFacts(result, map, CDA_NARRATIVE,
        [{ kind: 'page', index: 1, start: 0, end: CDA_NARRATIVE.length }], []), []);
});

test('CDA2 honors an explicit ISO-8859-1 declaration and declines a conflicting UTF-8 BOM', async () => {
    const { CDA_XML, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const xml = CDA_XML.replace('UTF-8', 'ISO-8859-1').replace('Relazione di prova', 'Relazione con caffè');
    const encoded = Buffer.from(xml, 'latin1');
    const result = await extractPdfCda(await syntheticCdaPdf([encoded]));
    assert.equal(result.status, 'structured');
    if (result.status !== 'structured') assert.fail();
    assert.equal(result.title, 'Relazione con caffè');
    const conflicting = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encoded]);
    assert.deepEqual(await extractPdfCda(await syntheticCdaPdf([conflicting])), { status: 'abstained', reason: 'invalid_xml_or_cda' });
});

test('the Dossier producer carries prescription fields through the authenticated route without clinical writes', async () => {
    const before = rowCounts();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        return invoke(local(init!.body!));
    };
    try {
        const ports = { ...createDossierPorts(), exemptionCodes: async () => new Set<string>(), physicianTaxCode: async () => null };
        const signal = new AbortController().signal;
        const service = prescriptionSheet('service');
        const pdfs = await Promise.all([
            syntheticPrescriptionPdf([prescriptionSheet('medication')]),
            syntheticPrescriptionPdf([service]),
            syntheticPrescriptionPdf([[...service, { text: 'Conferma di prenotazione', x: 0.11, y: 0.16 }]]),
        ]);
        const [group] = await buildDossierInventory(ports, pdfs.map((bytes, index) => {
            const name = `sintetico-${index}.pdf`;
            return { name, relativePath: name, size: bytes.length, type: 'application/pdf', lastModified: 0, read: async () => new Uint8Array(bytes) };
        }), { signal, isCurrent: () => true });
        assert.deepEqual(group.sources.map(({ prescription }) => prescription?.status), ['recognized', 'recognized', 'excluded']);
        const selected = group.sources.slice(0, 2);
        for (const [index, source] of selected.entries()) {
            const rows = source.prescription!.rows;
            assert.equal(rows.length, 2);
            assert.deepEqual(rows.map(({ role }) => role), Array(2).fill(index === 0 ? 'prescribed_medication' : 'requested_service'));
            assert.ok(rows.every(({ sourceSha256 }) => sourceSha256 === source.sha256));
            assert.ok(rows.every(({ fields }) => Object.values(fields).every((field) => field?.citations.length)));
        }
        assert.deepEqual(group.sources[2].prescription?.rows, []);
        assert.ok(group.sources.every(({ facts }) => facts.every(({ kind }) => kind !== 'therapy' && kind !== 'service_prescription')));
        assert.deepEqual(rowCounts(), before);
    } finally { globalThis.fetch = originalFetch; }
});

test('internal draft provenance uses the complete digest and keeps a similarly worded external source and an internal final', async () => {
    const { evaluateDossierAdmission } = await import('./domain/documents/dossier-admission');
    const draft = Buffer.from('{\\rtf1\\ansi Bozza di referto sintetico A.}');
    const external = Buffer.from('{\\rtf1\\ansi Bozza di referto sintetico B.}');
    const final = Buffer.from('{\\rtf1\\ansi Referto sintetico C.}');
    const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const prior = process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS;
    process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS = `${digest(draft)}:draft,${digest(final)}:final`;
    const before = rowCounts();
    try {
        for (const [bytes, status] of [[draft, 'excluded'], [external, 'admitted'], [final, 'admitted']] as const) {
            const response = await invoke(local(bytes, { 'x-document-origin': 'internal:draft' }));
            const host = await response.json() as DossierHostExtraction;
            assert.equal(host.status, status === 'excluded' ? 'failed' : 'extracted');
            assert.equal(evaluateDossierAdmission(host, digest(bytes), 'bozza.rtf').status, status);
        }
        assert.deepEqual(rowCounts(), before);
    } finally {
        if (prior === undefined) delete process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS;
        else process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS = prior;
    }
});

test('real PDF extraction and confirmed partition keep only each subject’s pages; shared pages and attachments stay blocked', async () => {
    const [{ confirmDossierSeparation }, { syntheticTaxCode }, { inspectAnyDocDesktopOcrCapability }] = await Promise.all([
        import('./document-dossier-session'), import('./patient-identity.test-support.ts'),
        import('./domain/documents/anydoc-pdf-child-process-owner'),
    ]);
    const hasOcr = process.platform === 'darwin' || inspectAnyDocDesktopOcrCapability().status === 'artifacts_verified';
    const [first, second, relative, physician] = [541, 542, 543, 544].map(syntheticTaxCode);
    const linesFor = (subject: string, marker: string) => [`Codice fiscale paziente: ${subject}`, marker];
    const pageA = [...linesFor(first, 'Verifica del mattino'), `Codice fiscale del familiare: ${relative}`, `Codice fiscale del medico: ${physician}`];
    const pageB = linesFor(second, 'Verifica del pomeriggio');
    const pdf = async (pages: string[][], attach = false) => {
        const document = await PDFDocument.create();
        const font = await document.embedFont(StandardFonts.Helvetica);
        for (const [number, lines] of pages.entries()) {
            const page = document.addPage(number === 1 ? [800, 600] : [600, 800]);
            if (number === 1) {
                page.setCropBox(40, 20, 740, 560);
                page.setRotation(degrees(90));
                lines.forEach((text, index) => page.drawText(text,
                    { x: 740 - index * 32, y: 50, rotate: degrees(90), size: 18, font }));
                page.drawRectangle({ x: 620, y: 55, width: 8, height: 8, color: rgb(0, 0, 1) });
            } else {
                page.setCropBox(20, 40, 560, 740);
                lines.forEach((text, index) => page.drawText(text, { x: 50, y: 740 - index * 32, size: 18, font }));
                page.drawRectangle({ x: 55, y: 600, width: 8, height: 8, color: number === 0 ? rgb(1, 0, 0) : rgb(0, 1, 0) });
            }
            page.drawRectangle({ x: 2, y: 2, width: 12, height: 12, color: rgb(1, 0, 1) });
            page.drawText('Nota di stampa riservata al margine', { x: 50, y: 9, size: 8, font });
        }
        if (attach) await document.attach(Buffer.from('Allegato sintetico'), 'dati.txt');
        return document.save();
    };
    const patient = (taxCode: string) => ({ id: taxCode, firstName: 'Qax', lastName: 'Sintetica', taxCode, diagnoses: [], exemptions: [] });
    const tape = [patient(first), patient(second)];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        return invoke(local(init!.body!, Object.fromEntries(new Headers(init!.headers))));
    };
    const ports = { ...createDossierPorts(), physicianTaxCode: async () => null, listPatients: async () => tape,
        exemptionCodes: async () => new Set<string>() };
    const live = { signal: new AbortController().signal, isCurrent: () => true };
    const read = async (bytes: Uint8Array) => (await buildDossierInventory(ports, [{
        name: 'sintetico.pdf', relativePath: 'sintetico.pdf', size: bytes.byteLength, type: 'application/pdf', lastModified: 0,
        read: async () => new Uint8Array(bytes),
    }], live))[0].sources[0];
    try {
        assert.equal((await read(await pdf([pageA]))).status, 'ready');
        const shared = await read(await pdf([[...pageA, ...pageB]]));
        assert.equal(shared.admission?.code, 'shared_page');
        await assert.rejects(confirmDossierSeparation(ports, { source: shared, confirmed: true, ...live }));
        const bundled = await read(await pdf([pageA, pageB], true));
        await assert.rejects(confirmDossierSeparation(ports, { source: bundled, confirmed: true, ...live }), /Carica originali distinti/u);
        const parent = await read(await pdf([pageA, pageB, pageA]));
        assert.deepEqual(parent.admission, { status: 'blocked', code: 'separation_required',
            assignments: [{ patientCode: first, pages: [1, 3] }, { patientCode: second, pages: [2] }] });
        await assert.rejects(confirmDossierSeparation(ports, { source: parent, confirmed: false, ...live }));
        const confirm = () => confirmDossierSeparation(ports, { source: parent, confirmed: true, ...live });
        const sources = hasOcr ? (await buildDossierInventory(ports, await confirm(), live)).flatMap(group => group.sources) : [];
        if (hasOcr) {
            assert.equal(new Set([parent.sha256, ...sources.map(source => source.sha256)]).size, 3);
            assert.deepEqual(sources.map(source => source.separation?.parentPages), [[1, 3], [2]]);
            assert.ok(sources.every(source => source.separation?.parentSha256 === parent.sha256));
        } else {
            await assert.rejects(confirm(), /Carica originali distinti/u);
        }
        const originals = hasOcr ? await Promise.all(sources.map(source => source.file.read()))
            : await ports.renderSeparation!(await parent.file.read(), [[1, 3], [2]], live.signal);
        assert.equal(originals?.length, 2);
        for (const [index, bytes] of originals.entries()) {
            const derivative = await PDFDocument.load(bytes);
            assert.equal(derivative.getPageCount(), index === 0 ? 2 : 1);
            const expectedColors = index === 0 ? [[255, 0, 0], [0, 255, 0]] : [[0, 0, 255]];
            assert.deepEqual(derivative.catalog.keys().map(key => key.decodeText()).sort(), ['Pages', 'Type']);
            for (const [sequence, page] of derivative.getPages().entries()) {
                assert.deepEqual(page.getSize(), { width: 560, height: 740 });
                assert.equal(page.getRotation().angle, 0);
                assert.equal(page.node.Annots()?.size() ?? 0, 0);
                const resources = page.node.Resources()!;
                const images = resources.lookup(PDFName.of('XObject'), PDFDict);
                assert.equal(images.keys().length, 1);
                assert.equal(resources.lookup(PDFName.of('Font'), PDFDict).keys().length, 0);
                const image = images.lookup(images.keys()[0]);
                assert.ok(image instanceof PDFRawStream);
                assert.equal(image.dict.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'Image');
                const pixels = decodePDFRawStream(image).decode();
                const primaries = new Set<string>();
                for (let offset = 0; offset < pixels.length; offset += 3) {
                    const r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2];
                    if (Math.max(r, g, b) - Math.min(r, g, b) >= 240) primaries.add(`${r},${g},${b}`);
                }
                assert.deepEqual([...primaries], [expectedColors[sequence].join(',')]);
            }
            if (!hasOcr) continue;
            const source = sources[index];
            assert.match(source.text!, index === 0 ? /del mattino/u : /del pomeriggio/u);
            assert.doesNotMatch(source.text!, index === 0 ? /del pomeriggio|Nota di stampa/u : /del mattino|Nota di stampa/u);
            assert.ok(source.extraction.state === 'extracted' && source.extraction.stepMap?.kind === 'paged');
            assert.ok(source.extraction.stepMap.pages.every(page => page.steps.every(step => step.id.includes(':ocr:'))));
            assert.equal(source.status, 'ready');
        }
    } finally { globalThis.fetch = originalFetch; }
});

test('local extraction rejects even a matching proposed start', async () => {
    const before = rowCounts();
    for (const text of [
        'Ramipril 5 mg dal 01/09/2026',
        'Ramipril 5 mg al mattino, Bisoprololo 2 mg dal 01/09/2026',
        'Ridotta dose di\\par Ramipril 5 mg al mattino inizio: 01/09/2026',
        'Sospendere\\par Ramipril 5 mg al mattino iniziato il 01/09/2026',
    ]) {
        const document = Buffer.from(`{\\rtf1\\ansi ${text}.}`);
        const response = await invoke(local(document, { 'X-Dossier-Starts': JSON.stringify([[0, 13, '2026-09-01']]) }));
        assert.equal(response.status, 400);
    }
    assert.deepEqual(rowCounts(), before);
});
