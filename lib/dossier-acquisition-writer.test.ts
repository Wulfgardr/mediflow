import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { and, eq, isNull } from 'drizzle-orm';
import { CDA_CF, CDA_XML, syntheticCdaPdf } from './domain/documents/fixtures/pdf-cda-fixture';
import { decideCdaAcquisition, dossierReview } from './domain/documents/dossier-acquisition';
import { extractDossierSourceBytes } from './domain/documents/dossier-extraction-host';
import { sealPatientDocumentFile, openPatientDocumentFile } from './security/attachment-file-envelope';
import { decryptData, encryptData, generateMasterKey } from './security/security';
import { syntheticTaxCode } from './patient-identity.test-support.ts';
import type { DossierAcquisitionCommit } from './dossier-acquisition-protocol';

process.env.MEDIFLOW_DATA_DIR = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'dossier-acquisition-'));
const { dbServer, openDbServer } = await import('./db-server');
openDbServer();
const { currentArchiveGeneration } = await import('./security/archive-session-generation');
const { attachments, auditEvents, entries, patients } = await import('./schema');
const { hasActiveDossierAcquisition } = await import('./dossier-acquisition-journal');
const { createDossierAcquisitionWriter } = await import('./dossier-acquisition-writer');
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
const writer = createDossierAcquisitionWriter(dbServer, async ({ bytes, sha256, fileName, signal, patientId, patients }) =>
    decideCdaAcquisition({ extraction: await extractDossierSourceBytes(bytes, signal), sha256, fileName, patientId,
        patients: patients.map(patient => ({ ...patient, birthDate: patient.birthDate?.toISOString().slice(0, 10) })) })
    ?? { candidates: [], items: [dossierReview('profile_unqualified')] });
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
const content = CDA_XML.replace('  <title>', '  <statusCode code="completed"/><effectiveTime value="20240229"/><title>')
    .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', primaryText);
const pdf = await syntheticCdaPdf([content], ['Sezione principale', primaryText, 'Data del referto: 29/02/2024', 'Sezione interna', otherText]);

async function fixture(bytes = pdf, code = CDA_CF) {
    const patientId = randomUUID();
    const attachmentId = randomUUID();
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    const expected = { sourceRef: createHash('sha256').update(attachmentId).digest('hex'), revision: 1, freshnessEpoch: 1 };
    const { data, fileKey } = await sealPatientDocumentFile(bytes, master);
    fileKey.fill(0);
    dbServer.insert(patients).values({ id: patientId, firstName: 'Ada', lastName: 'Sintetica', taxCode: code }).run();
    dbServer.insert(attachments).values({ id: attachmentId, patientId, data, type: 'application/pdf', size: bytes.length,
        name: await seal('banco.pdf'), path: await seal('uploads/banco.pdf'), documentSourceRef: expected.sourceRef,
        documentRevision: expected.revision, documentFreshnessEpoch: expected.freshnessEpoch }).run();
    const target = { patientId, attachmentId };
    return {
        target,
        async prepare(actor = first) {
            const result = await writer.prepare(actor, { action: 'prepare', ...target, sourceSha256, fileName: 'banco.pdf',
                bytes: Buffer.from(bytes).toString('base64'), expected }, signal);
            if (!result.ticket || !result.candidates) throw new Error('Missing preparation ticket');
            const rows: DossierAcquisitionCommit['rows'] = await Promise.all(result.candidates.map(async candidate => ({
                action: 'create', itemId: candidate.itemId, title: await seal(candidate.title), content: await seal(candidate.text),
                metadata: await seal({ dossierAcquisition: candidate.source }), attachments: await seal([attachmentId]),
            })));
            const observed = active(patientId).map(({ id, version }) => ({ id, version }));
            const commit: DossierAcquisitionCommit = { action: 'commit', ...target, ticket: result.ticket, observed, rows };
            return { commit, candidates: result.candidates };
        },
        cleanup() {
            dbServer.delete(entries).where(eq(entries.patientId, patientId)).run();
            dbServer.delete(attachments).where(eq(attachments.id, attachmentId)).run();
            dbServer.delete(patients).where(eq(patients.id, patientId)).run();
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
        assert.equal(dbServer.transaction(tx => updateEntryOperationInTransaction(tx, { entryId: id, expectedVersion: 1,
            mode: 'web', values: { content }, changedFields: ['content'], audit: first.audit })).status, 200);
        const withdrawn = writer.withdraw(second, target)!;
        assert.deepEqual(withdrawn.items.map(item => item.status), ['already_present', 'withdrawal_blocked']);
        assert.equal(dbServer.transaction(tx => hasActiveDossierAcquisition(tx, target.patientId, target.attachmentId)), true);
        assert.equal(active(target.patientId).length, 2);
        assert.equal(await open(active(target.patientId).find(row => row.id === id)!.content), 'Correzione del medico');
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
            assert.deepEqual(receipt.items.map(item => item.reason), [reason]);
            assert.equal(active(target.patientId).length, 0);
        } finally { cleanup(); }
    }
});

test.after(() => dbServer.$client.close());
