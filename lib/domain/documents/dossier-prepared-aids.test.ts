import { demoIdentifier } from '../../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
    acceptVerifiedAndApply, acquireDossierGroup, applyDossierDocument, buildDossierInventory, entryFactRef, loadPatientDossier,
    type DossierAttachmentMeta, type DossierPorts,
} from '../../document-dossier-session';
import { dossierFactRef, splitDossierUnits } from './dossier-import';
import { dossierFieldRecheck, dossierServiceItemCategory, preparedTokens, verifyPreparedFields, DOSSIER_PREPARED_SCHEMA, parsePreparedExtraction, type PreparedFactInput } from './dossier-prepared';

const patient = { id: 'pa', firstName: 'Xdemo', lastName: 'Zcase', taxCode: demoIdentifier(7), version: 1, diagnoses: [], exemptions: [] };
const live = { patientId: patient.id, signal: new AbortController().signal, isCurrent: () => true };
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function prepare(phrase: string, item: PreparedFactInput) {
    const markdown = `Codice fiscale paziente: ${patient.taxCode}\nData referto: 03/11/2026\n${phrase}`;
    const bytes = new TextEncoder().encode('%PDF-1.4 sintetico\n' + markdown);
    const file = { name: 'prova.pdf', relativePath: 'prova.pdf', type: 'application/pdf', size: bytes.length, lastModified: 0, read: async () => bytes.slice() };
    const attachments: DossierAttachmentMeta[] = [];
    const records = new Map<string, Record<string, unknown>>();
    const ports: DossierPorts = {
        sessionSignal: () => live.signal, newId: randomUUID, now: () => new Date('2026-11-04T10:00:00Z'),
        listPatients: async () => [patient], getPatient: async () => patient, exemptionCodes: async () => new Set<string>(),
        extract: async () => ({ status: 'extracted', markdown, ocr: null }), sha256: async data => hash(data),
        listAttachments: async () => structuredClone(attachments), readAttachmentBytes: file.read,
        async createAttachment(input) {
            attachments.push({ ...input, currentness: { sourceRef: 'c'.repeat(64), revision: 1, freshnessEpoch: 1 } });
        },
        async updateArtifact(attachment, snapshot) {
            assert.deepEqual(attachment.currentness, attachments[0]?.currentness);
            const current = attachment.currentness;
            assert.ok(current);
            attachments[0] = { ...attachment, parseEvidenceArtifactSnapshot: snapshot, currentness: { ...current, revision: current.revision + 1, freshnessEpoch: current.freshnessEpoch + 1 } };
        },
        measureCreate: async () => ({ original: bytes.length, artifact: 1, request: bytes.length + 1 }), measureArtifact: async value => value.length,
        limits: { createRequestBytes: 1_000_000, updateRequestBytes: 1_000_000 },
        currentRecords: async () => ({ diagnoses: [], exemptions: [], therapies: [], observations: [], entries: [], servicePrescriptions: [], prostheticPrescriptions: [] }),
        appendPatientCode: async () => assert.fail(), confirmTherapy: async () => assert.fail(),
        async createRecord(table, row) {
            const key = `${table}:${row.id}`;
            assert.ok(!records.has(key));
            records.set(key, structuredClone(row));
        },
        getRecord: async (table, id) => records.get(`${table}:${id}`),
    };
    const parsed = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA,
        sources: [{ sha256: hash(bytes), fileName: file.name, patient, facts: [item] }] }));
    assert.ok(parsed.ok);
    const [group] = await buildDossierInventory(ports, [file], { ...live, prepared: parsed.value });
    const target = group?.sources[0]?.facts.find(f => f.kind === item.kind && f.origin === 'prepared');
    assert.ok(group && target?.evidence);
    return { group, target, ports, records, markdown };
}

const denial = 'Non è riconosciuta indennità di accompagnamento';
const grant = 'riconosciuta indennità di accompagnamento';
const supply = 'Si prescrive la fornitura di carrozzina manuale';
const delivered = 'Fornita la carrozzina manuale';
const held = 'Non è stata consegnata la carrozzina manuale';
const wheels = '2 pezzi di carrozzina manuale a 4 ruote';
const adjacent = 'Carrozzina manuale,4 pezzi di deambulatore';
const abbreviated = 'Carrozzina a propulsione manuale';
const pieces = 'Carrozzina manuale, 4 pezzi';
const syringes = 'Siringhe tipo schizzettoni, 3/die, 90 pz/mese';
const twoAids = syringes + ' e carrozzina manuale';
const aid = (quote: string, description: string, status = 'prescribed'): PreparedFactInput =>
    ({ kind: 'prosthetic', quote, values: { description, status, category: 'standard' } });
const cases: [string, PreparedFactInput, boolean][] = [
    [denial, { kind: 'invalidity', values: { text: grant, allowance: 'riconosciuta' } }, false],
    [denial, { kind: 'invalidity', values: { text: grant } }, false],
    [denial, { kind: 'invalidity', values: { text: denial, allowance: 'non riconosciuta' } }, true],
    [denial + ', revisione non prevista', { kind: 'invalidity', values: { text: grant + ', revisione non prevista' } }, false],
    ['Altra prestazione non concessa. ' + grant, { kind: 'invalidity', values: { text: grant, allowance: 'riconosciuta' } }, true],
    ['Altra prestazione non concessa; ' + grant, { kind: 'invalidity', values: { text: grant, allowance: 'riconosciuta' } }, true],
    [supply, aid(supply, 'Carrozzina manuale', 'delivered'), false],
    [supply, aid(supply, 'Carrozzina manuale'), true],
    [delivered, aid(delivered, 'Carrozzina manuale', 'delivered'), true],
    [delivered, aid(delivered, 'Carrozzina manuale'), false],
    [held, aid(held, 'Carrozzina manuale', 'delivered'), false],
    [adjacent, aid(adjacent, 'Carrozzina manuale 4 pezzi'), false],
    [abbreviated, aid(abbreviated, 'Carrozzina manuale'), true],
    [pieces, aid(pieces, pieces), true],
    [wheels, aid(wheels, 'Carrozzina manuale a 2 ruote 4 pezzi'), false],
    [wheels, aid(wheels, 'Carrozzina manuale a 4 ruote 2 pezzi'), true],
    [wheels, aid(wheels, wheels), true],
    [syringes, aid(syringes, syringes), true],
    [syringes, aid(syringes, 'Siringhe tipo schizzettoni, 90/die, 3 pz/mese'), false],
    [twoAids, aid(twoAids, syringes), true],
    [twoAids, aid(twoAids, 'Carrozzina manuale, 90 pz/mese'), false],
];

for (const [phrase, item, valid] of cases) {
    for (const saved of [null, 'verified', 'approximate'] as const) {
        test(`WUL-1039: ${saved ?? 'ingresso'} · ${phrase} · ${JSON.stringify(item.values)}`, async () => {
            const { group, target, ports, records } = await prepare(phrase, item);
            const initial = target.values.preparedCheck;
            if (saved) {
                target.decision = 'accepted';
                target.decidedBy = 'accept_verified';
                target.values.preparedCheck = saved;
            }
            const [stored] = await acquireDossierGroup(ports, { ...live, group, confirmed: true });
            assert.equal(stored?.status, 'stored');
            const doc = (await loadPatientDossier(ports, patient.id, live.signal))?.documents[0];
            const fact = doc?.record.facts.find(f => f.factId === target.factId);
            const original = doc?.record.facts.find(f => f.origin === 'parser:document');
            assert.ok(doc?.attachment.currentness && fact && original);
            if (saved) {
                const result = await applyDossierDocument(ports, { ...live, attachmentId: doc.attachment.id, expected: doc.attachment.currentness });
                assert.equal(result.stopped, null);
            } else {
                const result = await acceptVerifiedAndApply(ports, live);
                assert.equal(result.skipped, 0);
            }
            const documentRef = dossierFactRef(doc.attachment.id, original.factId);
            const rows = [...records].filter(([, row]) => entryFactRef(row.metadata) !== documentRef)
                .map(([key, row]) => [key.split(':')[0], row.patientId, row.content ?? [row.description, row.status]]);
            const expected = item.kind === 'invalidity' ? ['entries', patient.id, item.values.text]
                : ['prosthetic_prescriptions', patient.id, [item.values.description, item.values.status]];
            assert.deepEqual(rows, valid ? [expected] : []);
            assert.equal(initial, valid ? 'verified' : 'value_missing');
            assert.equal(fact.values.preparedCheck, valid ? saved ?? 'verified' : 'value_missing');
            assert.equal(fact.decision, saved && valid ? 'accepted' : 'pending');
            assert.equal(fact.decidedBy, saved && valid ? 'accept_verified' : undefined);
        });
    }
}

test('La rilettura rifiuta un’anamnesi salvata con testo diverso dalla citazione', async () => {
    const quote = 'Tosse secca persistente da tre giorni';
    const { target, markdown } = await prepare(quote, { kind: 'anamnesis', quote, values: { text: quote } });
    const units = splitDossierUnits(markdown, null).units;
    const check = dossierFieldRecheck(new Set<string>());
    assert.equal(check(target, markdown, units, '2026-11-03').values.preparedCheck, 'verified');
    const changed = { ...target, values: { ...target.values, text: 'Il paziente riferisce dolore toracico' } };
    assert.equal(check(changed, markdown, units, '2026-11-03').values.preparedCheck, 'value_missing');
});

test('Una diagnosi su due righe richiede una colonna allineata', () => {
    const check = (prefix: string) => {
        const body = 'A    Diabete\n' + prefix + 'mellito';
        const tokens = preparedTokens(body.slice(5)).map(token => token.text);
        return verifyPreparedFields('diagnosis', { description: 'Diabete mellito' }, tokens, { body, start: 5, end: body.length }).check;
    };
    assert.equal(check('B    '), 'ok');
    assert.equal(check('Voce:'), 'value_missing');
});

test('Una dose sulla riga successiva separata da ritorno carrello non appartiene al farmaco', () => {
    const check = (body: string) => verifyPreparedFields('therapy', { drugName: 'Ramipril', dosage: '5 mg' },
        preparedTokens(body).map(token => token.text), { body, start: 0, end: body.length }).check;
    assert.equal(check('Ramipril 5 mg'), 'ok');
    assert.equal(check('Ramipril\r5 mg'), 'value_missing');
});

test('Un ECG di screening resta una procedura', () => {
    assert.equal(dossierServiceItemCategory('ECG di screening'), 'procedure');
});
