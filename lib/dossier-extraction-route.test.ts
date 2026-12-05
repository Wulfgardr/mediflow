import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import Database from 'better-sqlite3';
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
    const body = await response.json() as { status: string; markdown?: string; ocr?: unknown };
    assert.equal(body.status, 'extracted');
    assert.match(body.markdown!, /Glucosio 110 mg\/dL/u);
    assert.equal(body.ocr, null);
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

test('CDA2 reaches Dossier review through the real loopback extraction, with no writes before confirmation', async () => {
    const { CDA_CF, CDA_XML, CDA_NARRATIVE, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaPassageId, linkCdaPagePassages, resolveCdaPassage } = await import('./domain/documents/pdf-cda-source');
    const { applyDossierDocument, evaluateDraftGroupIdentity, loadPatientDossier, saveDossierReview } = await import('./document-dossier-session');
    const [{ createHash }, { syntheticTaxCode }] = await Promise.all([import('node:crypto'), import('./patient-identity.test-support.ts')]);
    const before = rowCounts();
    const pdf = await syntheticCdaPdf();
    const inputFile = (name: string, bytes: Uint8Array): DossierInputFile => ({
        name, type: 'application/pdf', size: bytes.byteLength, relativePath: `Sintetico/${name}`, lastModified: 0,
        read: async () => new Uint8Array(bytes),
    });
    const patient = { id: 'target', firstName: 'Ada', lastName: 'Sintetica', taxCode: CDA_CF, diagnoses: [], exemptions: [] };
    const other = { ...patient, id: 'other', taxCode: syntheticTaxCode(519) };
    const patients = [patient, other];
    const live = { signal: new AbortController().signal, isCurrent: () => true };
    const currentness = { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 };
    const attachments: Awaited<ReturnType<ReturnType<typeof createDossierPorts>['listAttachments']>> = [];
    let original: Uint8Array | null = null;
    const clinicalWrites: Array<Record<string, unknown>> = [];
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
            row.parseEvidenceArtifactSnapshot = snapshot;
        },
        currentRecords: async () => ({ diagnoses: [], exemptions: [], entries: [], therapies: [],
            observations: [], servicePrescriptions: [], prostheticPrescriptions: [] }),
        createRecord: async (table, record) => {
            assert.equal(table, 'entries');
            clinicalWrites.push(record);
        },
        getRecord: async (table, id) => {
            assert.equal(table, 'entries');
            return clinicalWrites.find((record) => record.id === id);
        },
    };
    const originalFetch = globalThis.fetch;
    const step = { id: 'synthetic-step', text: CDA_NARRATIVE, bounds: { x: 12, y: 8, width: 40, height: 12 } };
    let mapMode: 'absent' | 'unique' | 'duplicate' | 'partial' = 'unique';
    globalThis.fetch = async (input, init) => {
        assert.equal(input, '/api/documents/dossier-extraction');
        const response = await invoke(local(init!.body!));
        const payload = await response.json();
        if (payload.cda?.status !== 'structured' || mapMode === 'absent') return Response.json(payload, { status: response.status });
        const steps = mapMode === 'duplicate' ? [step, { ...step, id: 'duplicate' }] : [step];
        const stepMap = { kind: 'paged', sourceSha256: payload.cda.sourceSha256, ...(mapMode === 'partial' ? { coverage: 'partial' } : {}), pages: [{ page: 1, status: 'located', steps }] };
        return Response.json({ ...payload, stepMap }, { status: response.status });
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
        const steps = { kind: 'paged', sourceSha256: source.sha256, pages: [{ page: 1, status: 'located', steps: [step] }] } as const;
        const refs = linkCdaPagePassages(cda, steps);
        assert.deepEqual(refs.get(cdaPassageId(cda, section)), { page: 1, stepId: step.id, bounds: step.bounds });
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
        for (const mode of ['absent', 'duplicate', 'partial'] as const) {
            mapMode = mode;
            const [withoutWitness] = await buildDossierInventory(ports, [inputFile('documento.pdf', pdf)], live);
            assert.equal(withoutWitness.sources[0].cda?.status, 'structured');
            assert.deepEqual(withoutWitness.sources[0].facts, []);
        }
        mapMode = 'unique';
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
        assert.deepEqual(view?.documents[0].record.cda, cda);
        assert.deepEqual(view?.documents[0].record.facts, [fact]);
        const document = { patientId: patient.id, attachmentId: attachments[0].id, expected: currentness, ...live };
        assert.deepEqual((await applyDossierDocument(ports, document)).outcomes, []);
        assert.equal(clinicalWrites.length, 0);
        await saveDossierReview(ports, { ...document, change: (record) => ({
            ...record, facts: record.facts.map((item) => ({ ...item, decision: 'accepted' })),
        }) });
        assert.equal(clinicalWrites.length, 0);
        const applied = await applyDossierDocument(ports, document);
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
        steps: [{ id: 'synthetic-result', text: narrative, bounds: { x: 10, y: 1, width: 120, height: 14 } }] }] } as const);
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

test('CDA2 with coded entries and no narrative stays readable, and an empty body abstains', async () => {
    const { CDA_XML, syntheticCdaPdf } = await import('./domain/documents/fixtures/pdf-cda-fixture.ts');
    const { cdaDossierFacts } = await import('./domain/documents/dossier-cda-facts');
    const { extractPdfCda } = await import('./domain/documents/pdf-cda-extraction');
    const coded = CDA_XML.replace(/<text>.*?<\/text>/gsu, '');
    const result = await extractPdfCda(await syntheticCdaPdf([coded]));
    assert.equal(result.status, 'structured');
    if (result.status !== 'structured') assert.fail();
    assert.deepEqual(result.sections.map(({ narrative }) => narrative), ['', '']);
    assert.equal(result.sections[0].codes[0].code, 'XQ-17');
    assert.deepEqual(cdaDossierFacts(result, undefined, 'XQ-17', [{ kind: 'page', index: 1, start: 0, end: 5 }], []), []);
    const empty = coded.replace(/<entry>.*?<\/entry>/gsu, '');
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
