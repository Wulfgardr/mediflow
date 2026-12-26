import { expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { and, eq, isNull } from 'drizzle-orm';
import { CDA_CF, CDA_SIGNED_FIRST_VERSION, CDA_XML, syntheticCdaPdf } from './domain/documents/fixtures/pdf-cda-fixture';
import { DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID, type DossierPrescriptionProfile } from './domain/documents/dossier-prescription';
import { DOSSIER_PRESCRIPTION_PUBLIC_QUALIFICATION, dossierPrescriptionProfileSha256 } from './dossier-prescription-qualification';
import { prescriptionSheet, SYNTHETIC_DATE, SYNTHETIC_PRESCRIBER, SYNTHETIC_SUBJECT, syntheticPrescriptionPdf, typedPrescriptionProfile,
    typedPrescriptionSheet } from './domain/documents/fixtures/dossier-prescription-fixture';
import { sealPatientDocumentFile, openPatientDocumentFile } from './security/attachment-file-envelope';
import { decryptData, encryptData, generateMasterKey } from './security/security';
import { syntheticTaxCode } from './patient-identity.test-support.ts';
import type { DossierAcquisitionCommit } from './dossier-acquisition-protocol';
import { compareDossierCandidate } from './dossier-acquisition-comparison';
import type { ClinicalEntry } from './db';

process.env.MEDIFLOW_DATA_DIR = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'dossier-acquisition-'));
const { dbServer, openDbServer } = await import('./db-server');
openDbServer();
const { currentArchiveGeneration } = await import('./security/archive-session-generation');
const { attachments, auditEvents, entries, patients } = await import('./schema');
const { hasActiveDossierAcquisition } = await import('./dossier-acquisition-journal');
const { updateEntryOperationInTransaction } = await import('./entry-write-operation');

const master = await generateMasterKey();
const seal = async (value: unknown) => {
    const { iv, data } = await encryptData(value, master);
    return `ENC:${iv}:${data}`;
};
const open = (value: string) => {
    const [, iv, data] = value.split(':');
    return decryptData(data, iv, master);
};
const { dossierAcquisitionWriter: writer } = await import('./dossier-acquisition-production');
const signal = new AbortController().signal;
const operator = (id: string) => ({
    sessionId: `${id}-session`,
    current: true,
    assertCurrent() { if (!this.current) throw new Error('Locked session'); },
    audit: { actorType: 'user' as const, actorRef: id, sourceSurface: 'web' as const, archiveGeneration: currentArchiveGeneration(), flags: [] },
});
const first = operator('synthetic-operator-a');
const second = operator('synthetic-operator-b');
const date = '2024-02-29';
const primaryText = 'Conclusione sintetica da conservare.';
const otherText = 'Passo interno & prova.';
const content = CDA_XML.replace('  <title>', `  ${CDA_SIGNED_FIRST_VERSION}<effectiveTime value="20240229"/><title>`)
    .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', primaryText);
const pdf = await syntheticCdaPdf([content], ['Sezione principale', primaryText, 'Data del referto: 29/02/2024', 'Sezione interna', otherText]);

async function fixture(initial: Uint8Array = pdf, code = CDA_CF, existingPatientId?: string) {
    const patientId = existingPatientId ?? randomUUID();
    const attachmentId = randomUUID();
    let bytes = initial;
    let sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    let expected = { sourceRef: createHash('sha256').update(attachmentId).digest('hex'), revision: 1, freshnessEpoch: 1 };
    const { data, fileKey } = await sealPatientDocumentFile(new Uint8Array(bytes), master);
    fileKey.fill(0);
    if (!existingPatientId) dbServer.insert(patients).values({ id: patientId, firstName: 'Qax', lastName: 'Sintetica', taxCode: code }).run();
    dbServer.insert(attachments).values({ id: attachmentId, patientId, data, type: 'application/pdf', size: bytes.length,
        name: await seal('banco.pdf'), path: await seal('uploads/banco.pdf'), documentSourceRef: expected.sourceRef,
        documentRevision: expected.revision, documentFreshnessEpoch: expected.freshnessEpoch }).run();
    const target = { patientId, attachmentId };
    const probe = (actor = first) => writer.prepare(actor, { action: 'prepare', ...target, sourceSha256, fileName: 'banco.pdf',
        bytes: Buffer.from(bytes).toString('base64'), expected }, signal);
    return {
        target,
        probe,
        async prepare(actor = first) {
            const result = await probe(actor);
            if (!result.ticket || !result.candidates) throw new Error('Missing preparation ticket');
            const rows: DossierAcquisitionCommit['rows'] = await Promise.all(result.candidates.map(async candidate => ({
                action: 'create', itemId: candidate.itemId, title: await seal(candidate.title), content: await seal(candidate.text),
                metadata: await seal({ dossierAcquisition: candidate.source, documentaryPrescription: candidate.prescription }), attachments: await seal([attachmentId]),
            })));
            const chartEntries = await Promise.all(active(patientId).map(async (row): Promise<ClinicalEntry> => ({
                id: row.id, patientId: row.patientId, type: row.type as ClinicalEntry['type'], date: row.date, version: row.version,
                createdAt: row.date, updatedAt: row.date, title: String(await open(row.title)), content: String(await open(row.content)),
                metadata: row.metadata ? await open(row.metadata) as Record<string, unknown> : undefined,
            })));
            const compared: DossierAcquisitionCommit['rows'] = result.candidates.map((candidate, index) => {
                const comparison = compareDossierCandidate(candidate, chartEntries, []);
                if (typeof comparison === 'string') return { action: 'review', itemId: candidate.itemId, reason: comparison };
                if (comparison) return { action: 'already_present', itemId: candidate.itemId, record: { id: comparison.id, version: comparison.version! } };
                return rows[index];
            });
            const observed = active(patientId).map(({ id, version }) => ({ id, version }));
            const commit: DossierAcquisitionCommit = { action: 'commit', ...target, ticket: result.ticket, observed, rows: compared };
            return { commit, candidates: result.candidates };
        },
        async replace(next: Uint8Array) {
            const sealedNext = await sealPatientDocumentFile(new Uint8Array(next), master);
            sealedNext.fileKey.fill(0);
            bytes = next;
            sourceSha256 = createHash('sha256').update(next).digest('hex');
            expected = { sourceRef: createHash('sha256').update(sourceSha256).digest('hex'), revision: expected.revision + 1, freshnessEpoch: 1 };
            dbServer.update(attachments).set({ data: sealedNext.data, size: next.length, documentSourceRef: expected.sourceRef,
                documentRevision: expected.revision }).where(eq(attachments.id, attachmentId)).run();
            return sourceSha256;
        },
        cleanup() {
            dbServer.delete(entries).where(eq(entries.patientId, patientId)).run();
            dbServer.delete(attachments).where(eq(attachments.id, attachmentId)).run();
            if (!existingPatientId) dbServer.delete(patients).where(eq(patients.id, patientId)).run();
        },
    };
}

function active(patientId: string) {
    return dbServer.select().from(entries).where(and(eq(entries.patientId, patientId), isNull(entries.deletedAt))).all();
}

test('the actual PDF reader, encrypted writer and journal acquire both entries and reopen the same original after a lost response', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const { commit, candidates } = await prepare();
        assert.deepEqual(candidates.map(({ title, text, date }) => ({ title, text, date })), [
            { title: 'Sezione principale', text: primaryText, date }, { title: 'Sezione interna', text: otherText, date },
        ]);
        const receipt = writer.commit(first, commit);
        assert.equal(receipt.items.length, 2);
        assert.ok(receipt.items.every(item => item.status === 'acquired' && item.source?.passages.length === 3 && item.version === 1));
        assert.deepEqual(writer.commit(first, commit), receipt);
        assert.deepEqual(writer.load(second, target), receipt);
        const entries = active(target.patientId);
        assert.equal(entries.length, 2);
        assert.deepEqual((await Promise.all(entries.map(item => open(item.content)))).sort(), [primaryText, otherText].sort());
        const source = dbServer.select().from(attachments).where(eq(attachments.id, target.attachmentId)).get()!;
        const reopened = await openPatientDocumentFile(source.data!, master);
        assert.equal(reopened, `data:application/pdf;base64,${Buffer.from(pdf).toString('base64')}`);
        const events = dbServer.select().from(auditEvents).where(eq(auditEvents.subjectRef, target.attachmentId)).all();
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, 'dossier.acquisition.recorded');
        assert.equal(events[0].actorRef, first.audit.actorRef);
        assert.ok(!events[0].redactedMetadata?.includes(primaryText));
    } finally { cleanup(); }
});

test('a ticket is bound to the unlocked operator, two valid preparations create one result, and a withdrawn item stays withdrawn', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const [a, b] = await Promise.all([prepare(first), prepare(second)]);
        assert.throws(() => writer.commit(second, a.commit));
        const locked = { ...first, current: false };
        assert.throws(() => writer.commit(locked, a.commit), /Locked session/u);
        assert.equal(active(target.patientId).length, 0);
        const created = writer.commit(first, a.commit);
        assert.deepEqual(writer.commit(second, b.commit), created);
        assert.equal(active(target.patientId).length, 2);
        const retired = writer.withdraw(second, { ...target, itemId: created.items[0].itemId })!;
        assert.deepEqual(retired.items.map(item => item.status), ['withdrawn', 'acquired']);
        assert.deepEqual(writer.commit(first, a.commit), retired);
        assert.equal(active(target.patientId).length, 1);
        const done = writer.withdraw(first, target)!;
        assert.deepEqual(done.items.map(item => item.status), ['withdrawn', 'withdrawn']);
        assert.equal(active(target.patientId).length, 0);
        assert.equal(dbServer.transaction(tx => hasActiveDossierAcquisition(tx, target.patientId, target.attachmentId)), false);
    } finally { cleanup(); }
});

test('a replacement original after a full withdrawal gets its own receipt, revision and entries', async () => {
    const { target, prepare, replace, cleanup } = await fixture();
    try {
        const before = writer.commit(first, (await prepare()).commit);
        writer.withdraw(first, target);
        const withdrawn = writer.load(first, target)!;
        assert.ok(withdrawn.items.every(item => item.status === 'withdrawn'));
        const replacementText = 'Conclusione sostitutiva da conservare.';
        const replacement = await syntheticCdaPdf([content.replace(primaryText, replacementText)],
            ['Sezione principale', replacementText, 'Data del referto: 29/02/2024', 'Sezione interna', otherText]);
        const sha256 = await replace(replacement);
        assert.notEqual(sha256, before.sourceSha256);
        const after = writer.commit(first, (await prepare()).commit);
        assert.equal(after.sourceSha256, sha256);
        assert.ok(after.revision > withdrawn.revision);
        assert.deepEqual(after.items.map(item => item.status), ['acquired', 'acquired']);
        assert.deepEqual(writer.load(first, target), after);
        assert.equal(active(target.patientId).length, 2);
        assert.ok(await Promise.all(active(target.patientId).map(row => open(row.content))).then(texts => texts.some(text => String(text).includes(replacementText))));
    } finally { cleanup(); }
});

test('concurrent chart versions trigger review and withdrawal preserves pre-existing and physician-corrected entries', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const stale = await prepare();
        const preexisting = randomUUID();
        dbServer.insert(entries).values({ id: preexisting, patientId: target.patientId, type: 'note', date: new Date(date),
            title: await seal('Preesistente'), content: await seal('Sintetico') }).run();
        const changed = writer.commit(first, stale.commit);
        assert.deepEqual(changed.items.map(item => item.reason), ['comparison_changed']);
        const current = await prepare();
        current.commit.rows[0] = { action: 'already_present', itemId: current.candidates[0].itemId, record: { id: preexisting, version: 1 } };
        const written = writer.commit(first, current.commit);
        const id = written.items[1].recordId!;
        const content = await seal('Correzione del medico');
        const request = new Request('http://127.0.0.1/api/entries/' + id, { method: 'PUT',
            headers: { 'x-mediflow-read-proofs': createHash('sha256').update(String(active(target.patientId).find(row => row.id === id)!.content)).digest('hex') } });
        assert.equal(dbServer.transaction(tx => updateEntryOperationInTransaction(tx, { entryId: id, expectedVersion: 1,
            mode: 'web', values: { content }, changedFields: ['content'], audit: first.audit, request })).status, 200);
        const withdrawn = writer.withdraw(second, target)!;
        assert.deepEqual(withdrawn.items.map(item => item.status), ['already_present', 'withdrawal_blocked']);
        assert.equal(dbServer.transaction(tx => hasActiveDossierAcquisition(tx, target.patientId, target.attachmentId)), true);
        assert.equal(active(target.patientId).length, 2);
        assert.equal(await open(active(target.patientId).find(row => row.id === id)!.content), 'Correzione del medico');
    } finally { cleanup(); }
});

test('a signed CDA2 whose entries conflict with the chart or cannot be compared stays in review and writes nothing', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const { commit, candidates } = await prepare();
        assert.equal(candidates.length, 2);
        const reasons = ['conflicting_record', 'comparison_unreadable'] as const;
        commit.rows = candidates.map((candidate, index) => ({ action: 'review', itemId: candidate.itemId, reason: reasons[index] }));
        const receipt = writer.commit(first, commit);
        assert.deepEqual(receipt.items.map(item => [item.status, item.reason]), [['review', 'conflicting_record'], ['review', 'comparison_unreadable']]);
        assert.equal(active(target.patientId).length, 0);
    } finally { cleanup(); }
});

test('audit failure rolls back every new row and leaves the same ticket retryable', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const { commit } = await prepare();
        dbServer.$client.exec(`CREATE TRIGGER dossier_test_abort BEFORE INSERT ON audit_events
            WHEN NEW.event_type = 'dossier.acquisition.recorded' BEGIN SELECT RAISE(ABORT, 'synthetic roll back'); END`);
        try {
            assert.throws(() => writer.commit(first, commit), /synthetic roll back/u);
            assert.equal(active(target.patientId).length, 0);
            assert.equal(writer.load(first, target), null);
        } finally { dbServer.$client.exec('DROP TRIGGER dossier_test_abort'); }
        assert.equal(writer.commit(first, commit).items.length, 2);
        assert.equal(active(target.patientId).length, 2);
    } finally { cleanup(); }
});

test('wrong subject and a source with no definitive status get explicit outcomes and no clinical row', async () => {
    const unsafe = [
        { bytes: pdf, code: syntheticTaxCode(902), reason: 'identity_mismatch' },
        { bytes: await syntheticCdaPdf([CDA_XML]), code: CDA_CF, reason: 'not_definitive' },
    ];
    for (const { bytes, code, reason } of unsafe) {
        const { target, prepare, cleanup } = await fixture(bytes, code);
        try {
            const { commit, candidates } = await prepare();
            assert.deepEqual(candidates, []);
            const receipt = writer.commit(first, commit);
            assert.ok(receipt.items.length > 0);
            assert.ok(receipt.items.every(item => item.reason === reason));
            assert.equal(active(target.patientId).length, 0);
        } finally { cleanup(); }
    }
});


test('the public promemoria profile is not qualified: every row goes to review with its reason and passages, and nothing is written', async () => {
    assert.deepEqual(DOSSIER_PRESCRIPTION_PUBLIC_QUALIFICATION, { [DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID]: { qualified: false } });
    for (const kind of ['medication', 'service'] as const) {
        const { target, prepare, cleanup } = await fixture(await syntheticPrescriptionPdf([prescriptionSheet(kind)]), SYNTHETIC_SUBJECT);
        try {
            const { commit, candidates } = await prepare();
            assert.equal(candidates.length, 0);
            const receipt = writer.commit(first, commit);
            assert.equal(receipt.items.length, 2);
            for (const item of receipt.items) {
                assert.deepEqual([item.status, item.reason, item.source?.readerProfile], ['review', 'profile_unqualified', DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID]);
                assert.deepEqual(new Set(item.source?.passages.map(passage => passage.field)),
                    new Set(['subject', 'nre', 'date', 'kind', 'description', 'quantity', 'code', 'prescriber']));
            }
            assert.equal(active(target.patientId).length, 0);
        } finally { cleanup(); }
    }
});

test('a qualified promemoria profile preserves typed fields, the prescribed role and each citation in the real writer', async () => {
    const profileEnv = 'MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES';
    const qualificationEnv = 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES';
    const saved = [process.env[profileEnv], process.env[qualificationEnv]];
    process.env[profileEnv] = JSON.stringify([privateProfile]);
    process.env[qualificationEnv] = `${privateProfile.id}@${dossierPrescriptionProfileSha256(privateProfile)}`;
    try { for (const kind of ['medication', 'service'] as const) {
        const sheet = prescriptionSheet(kind).map(line => line.text === 'PRESCRIZIONE' ? { ...line, text: 'Modulo sintetico' } : line);
        const { target, prepare, cleanup } = await fixture(await syntheticPrescriptionPdf([sheet]), SYNTHETIC_SUBJECT);
        try {
            const prepared = await prepare();
            const { commit, candidates } = prepared;
            const receipt = writer.commit(first, commit);
            assert.equal(candidates.length, 2, JSON.stringify(receipt.items));
            const role = kind === 'medication' ? 'prescribed_medication' : 'requested_service';
            assert.ok(candidates.every(candidate => candidate.role === role));
            assert.ok(receipt.items.every(item => item.status === 'acquired' && item.source?.readerProfile === privateProfile.id));
            for (const item of receipt.items) {
                const expected = candidates.find(candidate => candidate.itemId === item.itemId)!;
                const stored = active(target.patientId).find(row => row.id === item.recordId)!;
                assert.equal(stored.type, 'note');
                assert.deepEqual(await open(stored.content), expected.text);
                const metadata = await open(stored.metadata!) as Record<string, unknown>;
                assert.deepEqual(metadata.documentaryPrescription, expected.prescription);
                const index = candidates.indexOf(expected);
                assert.deepEqual(metadata.documentaryPrescription, {
                    nre: expandDemoIdentifiers('NRE_TEST_000012'), subject: SYNTHETIC_SUBJECT, date: '2025-04-03', kind: role,
                    description: `${kind === 'medication' ? 'Prodotto' : 'Prestazione'} fittizi${kind === 'medication' ? 'o' : 'a'} ${index ? 'Beta' : 'Alfa'}`,
                    quantity: index ? 1 : 2, code: (kind === 'medication' ? ['000000011', '000000022'] : ['99.99.A', '99.99.B'])[index],
                });
                assert.deepEqual(new Set(item.source?.passages.map(passage => passage.field)),
                    new Set(['subject', 'nre', 'date', 'kind', 'description', 'quantity', 'code', 'prescriber']));
            }
        } finally { cleanup(); }
    } } finally {
        for (const [index, key] of [profileEnv, qualificationEnv].entries()) {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }
    }
});

test('production admission excludes a registered internal draft before creating any note', async () => {
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const previous = process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS;
    process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS = `${sha256}:draft`;
    const { target, prepare, cleanup } = await fixture();
    try {
        const { commit, candidates } = await prepare();
        assert.equal(candidates.length, 0);
        const receipt = writer.commit(first, commit);
        assert.deepEqual(receipt.items, [{ itemId: 'document', status: 'excluded', reason: 'excluded_origin' }]);
        assert.equal(active(target.patientId).length, 0);
    } finally {
        if (previous === undefined) delete process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS;
        else process.env.MEDIFLOW_DOSSIER_INTERNAL_ORIGINS = previous;
        cleanup();
    }
});


test('withdrawal rolls back the whole document if the journal cannot commit, then blocks restoration of retired entries', async () => {
    const { target, prepare, cleanup } = await fixture();
    try {
        const { commit } = await prepare();
        const receipt = writer.commit(first, commit);
        dbServer.$client.exec(`CREATE TRIGGER dossier_test_abort BEFORE INSERT ON audit_events
            WHEN NEW.event_type = 'dossier.acquisition.withdrawn' BEGIN SELECT RAISE(ABORT, 'synthetic withdrawal abort'); END`);
        try {
            assert.throws(() => writer.withdraw(second, target), /synthetic withdrawal abort/u);
            assert.equal(active(target.patientId).length, 2);
            assert.deepEqual(writer.load(first, target), receipt);
        } finally { dbServer.$client.exec('DROP TRIGGER dossier_test_abort'); }
        const withdrawn = writer.withdraw(second, target)!;
        assert.ok(withdrawn.items.every(item => item.status === 'withdrawn'));
        assert.equal(active(target.patientId).length, 0);
        const item = withdrawn.items[0];
        const restoration = dbServer.transaction(tx => updateEntryOperationInTransaction(tx, { entryId: item.recordId!,
            expectedVersion: 2, mode: 'web', values: { deletedAt: null }, changedFields: ['deletedAt'], audit: first.audit }));
        assert.equal(restoration.status, 409);
        assert.equal(active(target.patientId).length, 0);
    } finally { cleanup(); }
});

test('CDA preserves a uniquely dated narrative and reviews measurements or competing dates', async () => {
    for (const [label, expectedDate] of [
        ['Data referto: 10/01/2025', '2025-01-10'],
        ['Data visita: 10/01/2025', '2025-01-10'],
        ['Data prelievo: 10/01/2025', undefined],
        ['Data referto: 10/01/2025. Data visita: 11/01/2025', undefined],
        ['Data di nascita: 10/01/2025', undefined],
    ] as const) {
        const narrative = `${primaryText} ${label}`;
        const xml = content.replace(primaryText, narrative);
        const bytes = await syntheticCdaPdf([xml], ['Sezione principale', narrative]);
        const { target, prepare, cleanup } = await fixture(bytes);
        try {
            const { commit } = await prepare();
            const [item] = writer.commit(first, commit).items;
            if (expectedDate) {
                assert.equal(item.status, 'acquired', JSON.stringify(item));
                assert.equal(item.source?.dateRole, label.startsWith('Data visita') ? 'visit' : 'document_date');
                assert.equal(item.source?.passages.filter(passage => passage.field === 'date').length, 1);
                assert.equal(active(target.patientId)[0].date.toISOString().slice(0, 10), expectedDate);
            } else {
                assert.equal(item.status, 'review');
                assert.equal(item.reason, 'date_unverified');
                assert.ok(item.source?.passages.some(passage => passage.field === 'text'));
                assert.equal(active(target.patientId).length, 0);
            }
        } finally { cleanup(); }
    }
});

test('a partial map keeps valid prescription passages and the missing quantity reason without writes', async () => {
    const bytes = await syntheticPrescriptionPdf([prescriptionSheet('service', { quantity: '' }), []]);
    const { target, prepare, cleanup } = await fixture(bytes, SYNTHETIC_SUBJECT);
    try {
        const { commit, candidates } = await prepare();
        assert.equal(candidates.length, 0);
        const receipt = writer.commit(first, commit);
        const missing = receipt.items.find(item => item.reason === 'missing_quantity');
        assert.equal(missing?.status, 'review');
        assert.deepEqual(new Set(missing.source?.passages.map(passage => passage.field)),
            new Set(['subject', 'nre', 'date', 'kind', 'description', 'code', 'prescriber']));
        assert.equal(active(target.patientId).length, 0);
    } finally { cleanup(); }
});

const privateProfile: DossierPrescriptionProfile = {
    id: 'synthetic-private:v1',
    anchors: [
        { text: 'SERVIZIO SANITARIO NAZIONALE', box: [0.11, 0.18, 0.53, 0.208] },
        { text: 'DATI DELL’ASSISTITO', box: [0.11, 0.21, 0.33, 0.232] },
        { text: 'Modulo sintetico', box: [0.11, 0.44, 0.33, 0.46] },
        { text: 'Quantità', box: [0.37, 0.467, 0.45, 0.486] },
    ],
    subject: [0.32, 0.241, 0.535, 0.268], nre: [0.535, 0.179, 0.905, 0.216], date: [0.528, 0.764, 0.905, 0.781],
    prescriber: [0.528, 0.781, 0.905, 0.798],
    rows: [
        { description: [0.108, 0.486, 0.37, 0.499], quantity: [0.37, 0.486, 0.451, 0.499] },
        { description: [0.108, 0.499, 0.37, 0.512], quantity: [0.37, 0.499, 0.451, 0.512] },
    ],
};

test('a private profile requires the exact canonical definition and version in local qualification', async () => {
    const profileEnv = 'MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES';
    const qualificationEnv = 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES';
    const saved = [process.env[profileEnv], process.env[qualificationEnv]];
    const digest = dossierPrescriptionProfileSha256(privateProfile);
    assert.equal(dossierPrescriptionProfileSha256(Object.fromEntries(Object.entries(privateProfile).reverse()) as DossierPrescriptionProfile), digest);
    const sheet = prescriptionSheet('service').map(line => line.text === 'PRESCRIZIONE' ? { ...line, text: 'Modulo sintetico' } : line);
    const bytes = await syntheticPrescriptionPdf([sheet]);
    const { nre, ...otherProfileFields } = privateProfile;
    const modified: DossierPrescriptionProfile = { ...otherProfileFields, nre: [nre[0], nre[1], nre[2] - 0.01, nre[3]] };
    try {
        process.env[profileEnv] = JSON.stringify([privateProfile]);
        delete process.env[qualificationEnv];
        const sameSource = await fixture(bytes, SYNTHETIC_SUBJECT);
        try {
            const review = writer.commit(first, (await sameSource.prepare()).commit);
            assert.ok(review.items.every(item => item.reason === 'profile_unqualified'));
            assert.deepEqual(writer.commit(first, (await sameSource.prepare()).commit), review);
            process.env[qualificationEnv] = `${privateProfile.id}@${digest}`;
            const upgraded = writer.commit(first, (await sameSource.prepare()).commit);
            assert.ok(upgraded.items.every(item => item.status === 'acquired'));
            assert.equal(upgraded.revision, review.revision + 1);
            assert.equal(active(sameSource.target.patientId).length, 2);
        } finally { sameSource.cleanup(); }
        for (const sample of [
            { profile: privateProfile, admission: undefined, expected: 'review' },
            { profile: modified, admission: `${privateProfile.id}@${digest}`, expected: 'review' },
            { profile: privateProfile, admission: `${privateProfile.id}@${digest}`, expected: 'acquired' },
        ]) {
            process.env[profileEnv] = JSON.stringify([sample.profile]);
            if (sample.admission) process.env[qualificationEnv] = sample.admission;
            else delete process.env[qualificationEnv];
            const { target, prepare, cleanup } = await fixture(bytes, SYNTHETIC_SUBJECT);
            try {
                const { commit } = await prepare();
                const receipt = writer.commit(first, commit);
                assert.deepEqual(receipt.items.map(item => item.status), [sample.expected, sample.expected]);
                assert.ok(receipt.items.every(item => item.source?.readerProfileSha256 === dossierPrescriptionProfileSha256(sample.profile)));
                if (sample.expected === 'review') {
                    assert.ok(receipt.items.every(item => item.reason === 'profile_unqualified'));
                    assert.equal(active(target.patientId).length, 0);
                }
            } finally { cleanup(); }
        }
    } finally {
        for (const [index, key] of [profileEnv, qualificationEnv].entries()) {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }
    }
});

test('an archived chart with the same fiscal code still makes the subject ambiguous', async () => {
    const { target, prepare, cleanup } = await fixture();
    const archivedId = randomUUID();
    dbServer.insert(patients).values({ id: archivedId, taxCode: CDA_CF, firstName: 'Qax', lastName: 'Sintetica', isArchived: true }).run();
    try {
        const { commit } = await prepare();
        const receipt = writer.commit(first, commit);
        assert.deepEqual(receipt.items.map(item => item.reason), ['identity_duplicate']);
        assert.equal(active(target.patientId).length, 0);
    } finally {
        dbServer.delete(patients).where(eq(patients.id, archivedId)).run();
        cleanup();
    }
});

test.after(() => dbServer.$client.close());

test('a source whose identity MediFlow cannot read goes to review with its reason, even when the physician saved it', async () => {
    const { decideVerifiedDossierSource } = await import('./dossier-acquisition-decision');
    const { extractDossierSourceBytes } = await import('./domain/documents/dossier-extraction-host');
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const patientId = randomUUID();
    const chart = [{ id: patientId, taxCode: CDA_CF, firstName: 'Qax', lastName: 'Sintetica' }];
    const extracted = await extractDossierSourceBytes(pdf);
    assert.equal(extracted.status, 'extracted');
    assert.equal(extracted.stepMap?.kind, 'paged');
    const verified = decideVerifiedDossierSource({ extraction: extracted, sha256, fileName: 'banco.pdf', patients: chart, patientId });
    assert.ok(verified.candidates.length > 0);
    const scan = decideVerifiedDossierSource({ extraction: { status: 'failed', detail: 'image_or_scan' }, sha256, fileName: 'banco.pdf', patients: chart, patientId });
    assert.deepEqual(scan, { candidates: [], items: [{ itemId: 'document', status: 'review', reason: 'identity_unverified' }] });
    const bytes = await syntheticPrescriptionPdf([prescriptionSheet('service'), []]);
    const prescription = await extractDossierSourceBytes(bytes);
    const rows = decideVerifiedDossierSource({ extraction: prescription, sha256: createHash('sha256').update(bytes).digest('hex'), fileName: 'promemoria.pdf',
        patients: [{ ...chart[0], taxCode: SYNTHETIC_SUBJECT }], patientId });
    assert.equal(rows.candidates.length, 0);
    assert.deepEqual(rows.items[0], { itemId: 'document', status: 'review', reason: 'identity_unverified' });
    assert.ok(rows.items.slice(1).length > 0 && rows.items.slice(1).every(item => item.status === 'review' && item.source?.passages.length));
});

test('with a qualified promemoria profile, unsafe sources and chart conflicts write nothing without confirmation', async () => {
    const profileEnv = 'MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES';
    const qualificationEnv = 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES';
    const saved = [process.env[profileEnv], process.env[qualificationEnv]];
    process.env[profileEnv] = JSON.stringify([privateProfile]);
    process.env[qualificationEnv] = `${privateProfile.id}@${dossierPrescriptionProfileSha256(privateProfile)}`;
    const sheet = prescriptionSheet('medication').map(line => line.text === 'PRESCRIZIONE' ? { ...line, text: 'Modulo sintetico' } : line);
    const stamped = (text: string) => [...sheet, { text, x: 0.6, y: 0.62 }];
    try {
        const unsafe = [
            { bytes: await syntheticPrescriptionPdf([stamped('RICETTA ANNULLATA')]), code: SYNTHETIC_SUBJECT, reason: 'not_definitive' },
            { bytes: await syntheticPrescriptionPdf([stamped('Prescrizione revocata')]), code: SYNTHETIC_SUBJECT, reason: 'not_definitive' },
            { bytes: await syntheticPrescriptionPdf([stamped('BOZZA')]), code: SYNTHETIC_SUBJECT, reason: 'not_definitive' },
            { bytes: await syntheticPrescriptionPdf([sheet]), code: syntheticTaxCode(903), reason: 'identity_mismatch' },
            { bytes: await syntheticPrescriptionPdf([sheet, []]), code: SYNTHETIC_SUBJECT, reason: 'identity_unverified' },
            { bytes: await syntheticPrescriptionPdf([[...sheet, { text: 'Firma', x: 0.88, y: 0.79 }]]), code: SYNTHETIC_SUBJECT, reason: 'passage_missing' },
        ];
        for (const { bytes, code, reason } of unsafe) {
            const { target, prepare, cleanup } = await fixture(bytes, code);
            try {
                const { commit, candidates } = await prepare();
                assert.deepEqual(candidates, [], reason);
                const receipt = writer.commit(first, commit);
                assert.ok(receipt.items.length > 0 && receipt.items.every(item => item.status === 'review'), reason);
                assert.ok(receipt.items.some(item => item.reason === reason), `${reason}: ${JSON.stringify(receipt.items.map(item => item.reason))}`);
                assert.equal(active(target.patientId).length, 0, reason);
            } finally { cleanup(); }
        }

        const bytes = await syntheticPrescriptionPdf([sheet]);
        const conflicting = await fixture(bytes, SYNTHETIC_SUBJECT);
        try {
            const { candidates } = await conflicting.prepare();
            assert.equal(candidates.length, 2);
            for (const candidate of candidates) {
                const quantity = candidate.prescription!.quantity + 1;
                dbServer.insert(entries).values({ id: randomUUID(), patientId: conflicting.target.patientId, type: 'note', date: new Date(`${candidate.date}T00:00:00Z`),
                    title: await seal(candidate.title), content: await seal(candidate.text.replace(/^Quantità \d+$/mu, `Quantità ${quantity}`)),
                    metadata: await seal({ documentaryPrescription: { ...candidate.prescription, quantity } }) }).run();
            }
            const before = active(conflicting.target.patientId).map(({ id, version, content }) => ({ id, version, content }));
            const receipt = writer.commit(first, (await conflicting.prepare()).commit);
            assert.deepEqual(receipt.items.map(item => [item.status, item.reason]), [['review', 'conflicting_record'], ['review', 'conflicting_record']]);
            assert.deepEqual(active(conflicting.target.patientId).map(({ id, version, content }) => ({ id, version, content })), before);
        } finally { conflicting.cleanup(); }

        const original = await fixture(bytes, SYNTHETIC_SUBJECT);
        try {
            const acquired = writer.commit(first, (await original.prepare()).commit);
            assert.deepEqual(acquired.items.map(item => item.status), ['acquired', 'acquired']);
            assert.deepEqual(await original.probe(), { receipt: acquired });
            const copy = await fixture(bytes, SYNTHETIC_SUBJECT, original.target.patientId);
            const reprint = await fixture(await syntheticPrescriptionPdf([[...sheet, { text: 'Copia', x: 0.6, y: 0.9 }]]), SYNTHETIC_SUBJECT, original.target.patientId);
            try {
                assert.deepEqual(await copy.probe(), { receipt: acquired });
                const reprinted = writer.commit(first, (await reprint.prepare()).commit);
                assert.deepEqual(reprinted.items.map(item => [item.status, item.reason]), [['already_present', 'same_record'], ['already_present', 'same_record']]);
                assert.equal(active(original.target.patientId).length, 2);
            } finally { copy.cleanup(); reprint.cleanup(); }
        } finally { original.cleanup(); }
    } finally {
        for (const [index, key] of [profileEnv, qualificationEnv].entries()) {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }
    }
});

const labelledProfile = {
    ...Object.fromEntries(Object.entries(typedPrescriptionProfile).filter(([key]) => key !== 'dateLabel')),
    id: 'synthetic-labelled:v1', date: [0.24, 0.59, 0.94, 0.625], fieldLabels: { date: 'Giorno di emissione', prescriber: 'Medico' },
} as DossierPrescriptionProfile;

function labelledSheet(subject = SYNTHETIC_SUBJECT) {
    return typedPrescriptionSheet('medication').filter(line => line.text !== 'Giorno di emissione' && line.text !== SYNTHETIC_DATE)
        .map(line => line.text === `*${SYNTHETIC_SUBJECT}*` ? { ...line, text: `*${subject}*` }
            : line.text === SYNTHETIC_PRESCRIBER ? { ...line, text: `Medico: ${SYNTHETIC_PRESCRIBER}` } : line)
        .concat({ ...typedPrescriptionSheet('medication')[0], text: `Giorno di emissione: ${SYNTHETIC_DATE}`, x: 0.28, y: 0.609 });
}

test('two qualified layouts read together: the second one acquires, and voided or two-subject copies write nothing', async () => {
    const profileEnv = 'MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES';
    const qualificationEnv = 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES';
    const saved = [process.env[profileEnv], process.env[qualificationEnv]];
    process.env[profileEnv] = JSON.stringify([privateProfile, labelledProfile]);
    process.env[qualificationEnv] = [privateProfile, labelledProfile].map(profile => `${profile.id}@${dossierPrescriptionProfileSha256(profile)}`).join(',');
    const privateSheet = prescriptionSheet('service').map(line => line.text === 'PRESCRIZIONE' ? { ...line, text: 'Modulo sintetico' } : line);
    try {
        const valid = await fixture(await syntheticPrescriptionPdf([labelledSheet()]), SYNTHETIC_SUBJECT);
        try {
            const receipt = writer.commit(first, (await valid.prepare()).commit);
            assert.deepEqual(receipt.items.map(item => [item.status, item.source?.readerProfile]), [['acquired', labelledProfile.id]]);
            assert.equal(active(valid.target.patientId).length, 1);
        } finally { valid.cleanup(); }
        const unsafe = [
            { pages: [[...labelledSheet(), { text: 'RICETTA ANNULLATA', x: 0.1, y: 0.9 }]], reason: 'not_definitive' },
            { pages: [labelledSheet(), labelledSheet(syntheticTaxCode(904))], reason: 'multiple_subjects' },
            { pages: [privateSheet, labelledSheet(syntheticTaxCode(905))], reason: 'multiple_subjects' },
        ];
        for (const { pages, reason } of unsafe) {
            const { target, prepare, cleanup } = await fixture(await syntheticPrescriptionPdf(pages), SYNTHETIC_SUBJECT);
            try {
                const { commit, candidates } = await prepare();
                assert.deepEqual(candidates, [], reason);
                const receipt = writer.commit(first, commit);
                assert.ok(receipt.items.length > 0 && receipt.items.every(item => item.status === 'review'), reason);
                assert.ok(receipt.items.some(item => item.reason === reason), `${reason}: ${JSON.stringify(receipt.items.map(item => item.reason))}`);
                assert.equal(active(target.patientId).length, 0, reason);
            } finally { cleanup(); }
        }
    } finally {
        for (const [index, key] of [profileEnv, qualificationEnv].entries()) {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }
    }
});

test('with a qualified table layout, rows beside unattributed table text write nothing and name the reason', async () => {
    const profileEnv = 'MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES';
    const qualificationEnv = 'MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES';
    const saved = [process.env[profileEnv], process.env[qualificationEnv]];
    process.env[profileEnv] = JSON.stringify([labelledProfile]);
    process.env[qualificationEnv] = `${labelledProfile.id}@${dossierPrescriptionProfileSha256(labelledProfile)}`;
    const font = typedPrescriptionSheet('service')[0];
    const print = (text: string, y: number, x = 0.12) => ({ ...font, text, x, y });
    const item = (code: string, quantity: string, y: number) => [print(`${code} Prestazione sintetica`, y), print(quantity, y, 0.75)];
    const page = (...table: ReturnType<typeof print>[]) => [...labelledSheet().filter(({ y }) => y < 0.35 || y > 0.53), ...table];
    const alfa = item('EX-11', '1', 0.37);
    const beta = item('EX-22', '2', 0.40);
    const gamma = item('EX-33', '3', 0.46);
    try {
        const cases = [
            { name: 'clean', pages: [page(...alfa, ...beta, ...gamma)], acquired: ['EX-11', 'EX-22', 'EX-33'] },
            { name: 'second line', pages: [page(...alfa, ...beta, print('seconda parte', 0.4169), ...gamma)], acquired: ['EX-11'] },
            { name: 'third line', pages: [page(...alfa, ...beta, print('seconda parte', 0.4169), print('terza parte', 0.4338), ...gamma)], acquired: ['EX-11'] },
            { name: 'note', pages: [page(...alfa, ...beta, print('Nota libera', 0.43), ...gamma)], acquired: ['EX-11'] },
            { name: 'loose passage', pages: [page(...alfa, ...beta, print('x', 0.43, 0.712), ...gamma)], acquired: ['EX-11'] },
            { name: 'spill', pages: [page(...alfa, ...beta, print('che sconfina', 0.4169, 0.66), ...gamma)], acquired: ['EX-11'] },
            { name: 'page break', pages: [page(...alfa, ...item('EX-22', '2', 0.51)), page(print('seconda parte', 0.37), ...item('EX-33', '3', 0.40), ...item('EX-44', '4', 0.43))],
                acquired: ['EX-11', 'EX-44'] },
        ];
        for (const { name, pages, acquired } of cases) {
            const { target, prepare, cleanup } = await fixture(await syntheticPrescriptionPdf(pages), SYNTHETIC_SUBJECT);
            try {
                const { commit, candidates } = await prepare();
                assert.deepEqual(candidates.map(candidate => candidate.prescription?.code), acquired, name);
                const receipt = writer.commit(first, commit);
                const written = await Promise.all(active(target.patientId).map(async row => (await open(row.metadata!) as {
                    documentaryPrescription: { code: string } }).documentaryPrescription.code));
                assert.deepEqual(written.sort(), acquired, name);
                const blocked = receipt.items.filter(item => item.status === 'review');
                if (name !== 'clean') assert.ok(blocked.some(item => item.reason === 'table_text_unresolved'), `${name}: ${JSON.stringify(blocked.map(item => item.reason))}`);
                assert.ok(receipt.items.every(item => item.status === 'review' || item.status === 'acquired'), name);
            } finally { cleanup(); }
        }
    } finally {
        for (const [index, key] of [profileEnv, qualificationEnv].entries()) {
            if (saved[index] === undefined) delete process.env[key];
            else process.env[key] = saved[index];
        }
    }
});
