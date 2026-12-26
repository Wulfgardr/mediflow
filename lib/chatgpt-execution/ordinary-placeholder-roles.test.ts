import { demoIdentifier, expandDemoIdentifiers } from '../fixtures/demo-identifiers.mjs';
void import.meta.url;
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mockOrdinaryModule } from './ordinary-module.test-support.ts';
import { createDocumentSynthesisOrdinaryTaskProfile, createSmartImportOrdinaryTaskProfile } from './ordinary-task-profile';
import { captureDocumentSynthesisSourceSet } from '../ai-providers/fabric/document-synthesis-source-set-contract';

const NEURAL: readonly (readonly [string, 'person' | 'organization'])[] = [['Qay Zkey', 'person'], ['Qai Casom', 'person'], ['Ospedale Demo', 'organization']];
mockOrdinaryModule(import.meta.url, '../gliner-redaction-runner', { namedExports: {
    readGlinerRuntimeObservation: () => null,
    createGlinerRedactionRunner: () => ({
        async extract(text: string) {
            return NEURAL.flatMap(([value, type]) => [...text.matchAll(new RegExp(value, 'gu'))]
                .map(match => ({ type, start: match.index, end: match.index + value.length, text: value, confidence: 1 })));
        },
        async close() {},
    }),
} });
const { createOrdinaryPreparation, readPreparedOrdinaryProfile, DATE_OFFSET_NOTE } = await import('./ordinary-preparation');
const { createRedactionSession } = await import('../ai-redaction-session');

const summaryOf = (value: unknown) => (value as { summary: string }).summary;
const configuration = { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' };
const known = { names: ['Qax Sintetica'], birthDates: ['17/04/1972'] };
const SENTINEL = expandDemoIdentifiers('Qax Sintetica, CF CF_TEST_00000001, nata il 17/04/1972, tel. 300 000 0003, qax.sintetica@example.invalid, indirizzo: Via Fittizia 3. ')
    + 'Accompagnata dalla figlia Qay Zkey. Visita del 12/03/2026 presso Ospedale Demo con Qai Casom; ecografia prescritta il 02/03/2026. Qax Sintetica riferisce dolore.';
const IDENTITIES = ['Qax Sintetica', demoIdentifier(1), '17/04/1972', '300 000 0003', 'qax.sintetica@example.invalid', 'Via Fittizia 3', 'Qay Zkey', 'Qai Casom', 'Ospedale Demo', '12/03/2026', '02/03/2026'];

function projection(content = SENTINEL) {
    return { schemaVersion: 'mediflow.smart-import.projection.v1', capability: 'smart_import', patientRef: 'patient_synthetic', selectionEpoch: 1, patientRevision: 1, sourceRevision: 1,
        capturedAt: '2026-09-12T10:00:00.000Z', currentDiagnoses: [], currentActiveTherapies: [], therapyCandidateHints: [],
        sources: [{ id: 'source_synthetic', kind: 'clinical-entry', label: 'Referto sintetico', date: '2026-09-12T10:00:00.000Z', content }] } as const;
}
const profile = (content?: string) => { const value = projection(content); return createSmartImportOrdinaryTaskProfile({ projection: value, generatedAt: value.capturedAt }); };
function token(payload: string, before: string, role: string): string {
    const shape = role === 'GG' ? 'GG(?:\\+0|[+-][1-9][0-9]*)' : `${role}[1-9][0-9]*`;
    const found = payload.match(new RegExp(`${before.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\[\\[MF_${shape}_[a-z2-7]{8}\\]\\])`, 'u'))?.[1];
    assert.ok(found, `${role} after ${before}`);
    return found;
}
function output(prescribedAt: string, summary = 'Sintesi sintetica', extra: Record<string, unknown> = {}) {
    return JSON.stringify({ schemaVersion: 'mediflow.ai.extract.v1', task: 'smart_import', summary, data: { diagnoses: [], therapies: [],
        servicePrescriptions: [{ serviceName: 'Ecografia addome', confidence: 'high', evidence: 'ecografia prescritta', sourceId: 'source_synthetic', prescribedAt, ...extra }] } });
}
async function prepared(content?: string) {
    const job = createOrdinaryPreparation(profile(content), configuration, undefined, known);
    return { job, read: readPreparedOrdinaryProfile(await job.ready) };
}

test('I1 and I2: exact payload bytes carry no identity and every placeholder names its role', async () => {
    const { job, read } = await prepared();
    try {
        for (const value of IDENTITIES) assert.ok(!read.payload.includes(value), value);
        const patient = token(read.payload, '', 'PAZ');
        assert.equal(read.payload.split(patient).length - 1, 2);
        const relative = token(read.payload, 'dalla figlia ', 'PER');
        const doctor = token(read.payload, 'con ', 'PER');
        assert.notEqual(relative, doctor);
        assert.notEqual(relative.replace(/_[a-z2-7]{8}\]\]$/u, ''), patient.replace(/_[a-z2-7]{8}\]\]$/u, ''));
        token(read.payload, 'CF ', 'CF');
        token(read.payload, 'tel. ', 'TEL');
        token(read.payload, ', ', 'EML');
        token(read.payload, 'indirizzo: ', 'IND');
        token(read.payload, 'presso ', 'ORG');
        token(read.payload, 'nata il ', 'NAS');
        token(read.payload, 'Visita del ', 'GG');
        assert.ok(read.content.input[0].text.endsWith(DATE_OFFSET_NOTE));
        const nonces = new Set([...read.payload.matchAll(/\[\[MF_[A-Z]+[0-9+-]+_([a-z2-7]{8})\]\]/gu)].map(match => match[1]));
        assert.equal(nonces.size, 1);
        assert.ok(!/\{\{|MF_PII/u.test(read.payload));
    } finally { await job.close(); }
});

test('I3: live preparations never share a nonce, even when the random source repeats', async () => {
    const randomBytes = mock.method(crypto, 'randomBytes', () => Buffer.alloc(16, 0x42));
    syncBuiltinESMExports();
    try {
        const first = await prepared(), second = await prepared();
        try {
            const mine = token(first.read.payload, 'dalla figlia ', 'PER');
            const theirs = token(second.read.payload, 'dalla figlia ', 'PER');
            assert.notEqual(mine, theirs);
            assert.equal(mine.replace(/_[a-z2-7]{8}\]\]$/u, ''), theirs.replace(/_[a-z2-7]{8}\]\]$/u, ''));
            assert.equal(summaryOf(first.read.parseOutput(output('marzo', `Accompagnata da ${mine}`))), 'Accompagnata da Qay Zkey');
            assert.throws(() => first.read.parseOutput(output('marzo', `Accompagnata da ${theirs}`)));
            assert.throws(() => second.read.parseOutput(output('marzo', `Accompagnata da ${mine}`)));
        } finally { await first.job.close(); await second.job.close(); }
        const one = createRedactionSession(), two = createRedactionSession();
        try {
            const qax = one.prepare({ text: 'Qax', entities: [{ type: 'person', start: 0, end: 3, text: 'Qax', confidence: 1 }] });
            const bea = two.prepare({ text: 'Qay', entities: [{ type: 'person', start: 0, end: 3, text: 'Qay', confidence: 1 }] });
            assert.notEqual(qax.redactedText, bea.redactedText);
            assert.equal(one.resolve(qax.redactedText).value, 'Qax');
            assert.throws(() => two.resolve(qax.redactedText));
            assert.equal(bea.rehydrate(qax.redactedText), qax.redactedText);
        } finally { one.close(); two.close(); }
    } finally { randomBytes.mock.restore(); syncBuiltinESMExports(); }
});

test('I4: the reserved placeholder form is refused before preparation, ordinary MF_ text is not', async () => {
    for (const forged of ['[[MF_PER1_abcdefgh]]', 'paziente [[ mf_paz1_abcdefgh]]', 'valore MF_PAZ 1 alterato', 'scostamento MF_GG+12', 'testo [[MF_qualunque']) {
        assert.throws(() => createOrdinaryPreparation(profile(`${SENTINEL} ${forged}`), configuration, undefined, known), forged);
    }
    for (const legitimate of ['Allegato Referto_MF_2024.pdf', 'sigla MF_ nel referto', 'micofenolato MMF_dose 500 mg', 'campione MF_A2']) {
        const { job } = await prepared(`${SENTINEL} ${legitimate}`);
        await job.close();
    }
});

test('I5: a role outside the field contract, a forged or a keyed placeholder rejects the whole response', async () => {
    const { job, read } = await prepared();
    try {
        const patient = token(read.payload, '', 'PAZ');
        const relative = token(read.payload, 'dalla figlia ', 'PER');
        const date = token(read.payload, 'ecografia prescritta il ', 'GG');
        const birth = token(read.payload, 'nata il ', 'NAS');
        const fiscal = token(read.payload, 'CF ', 'CF');
        const accepted = read.parseOutput(output(date, `${patient} con ${relative}`));
        assert.equal(summaryOf(accepted), 'Qax Sintetica con Qay Zkey');
        assert.equal((accepted as unknown as { servicePrescriptions: { prescribedAt?: string }[] }).servicePrescriptions[0].prescribedAt, '02/03/2026');
        for (const wire of [
            output(patient), output(`il ${relative}`), output(birth), output(date, 'Sintesi', { requestReference: fiscal }),
            output(date, `${patient.replace(/PAZ1/u, 'PAZ9')}`), output(date, patient.replace(/_[a-z2-7]{8}\]\]$/u, '_aaaaaaaa]]')),
            output(date, patient.replace('[[', '[')), output(date).replace('"summary":', `"${patient}":`),
        ]) assert.throws(() => read.parseOutput(wire), wire);
    } finally { await job.close(); }
});

const offsetOf = (placeholder: string) => Number(/MF_GG([+-][0-9]+)_/u.exec(placeholder)![1]);
const withOffset = (placeholder: string, offset: number) => placeholder.replace(/GG[+-][0-9]+_/u, `GG${offset < 0 ? '-' : '+'}${Math.abs(offset)}_`);

test('I6: clinical dates leave as offsets that keep intervals, and the model can return a new one', async () => {
    const { job, read } = await prepared();
    try {
        const visit = token(read.payload, 'Visita del ', 'GG'), prescription = token(read.payload, 'ecografia prescritta il ', 'GG');
        assert.equal(offsetOf(visit) - offsetOf(prescription), 10);
        assert.ok(read.content.input[0].text.endsWith(DATE_OFFSET_NOTE));
        const restored = (placeholder: string) => (read.parseOutput(output(placeholder)) as unknown as { servicePrescriptions: { prescribedAt: string }[] }).servicePrescriptions[0].prescribedAt;
        assert.equal(restored(prescription), '02/03/2026');
        assert.equal(restored(withOffset(visit, offsetOf(visit) + 30)), '11/04/2026');
        assert.equal(summaryOf(read.parseOutput(output(prescription, `Controllo il ${withOffset(visit, offsetOf(visit) - 365)}`))), 'Controllo il 12/03/2025');
        for (const bad of [visit.replace(/GG([+-])/u, 'GG$10'), withOffset(visit, 36_526), withOffset(visit, offsetOf(visit) + 30_000),
            visit.replace(/_[a-z2-7]{8}\]\]$/u, '_aaaaaaaa]]'), visit.replace('GG', 'GG '), visit.replace(/[+-]/u, '±')]) {
            assert.throws(() => read.parseOutput(output(bad)), bad);
        }
        assert.throws(() => read.parseOutput(output(prescription, 'Sintesi', { requestReference: visit })));
    } finally { await job.close(); }
});

test('I6: the anchor does not follow from the payload bytes and the birth date never leaves as an offset', async () => {
    const offsets = new Set<number>();
    for (let index = 0; index < 8; index++) {
        const { job, read } = await prepared();
        try {
            const visit = offsetOf(token(read.payload, 'Visita del ', 'GG'));
            assert.equal(visit - offsetOf(token(read.payload, 'ecografia prescritta il ', 'GG')), 10);
            assert.ok(!/nata il \[\[MF_GG/u.test(read.payload));
            offsets.add(visit);
        } finally { await job.close(); }
    }
    assert.ok(offsets.size > 1);
});

test('a damaged marker or two tokens in a single date field invalidate the response', async () => {
    const { job, read } = await prepared();
    try {
        const date = token(read.payload, 'ecografia prescritta il ', 'GG');
        const patient = token(read.payload, '', 'PAZ');
        for (const wire of [output(`${date} ${date}`), output(date, patient.replace('MF_', 'MX_')),
            output(date, `[${patient}]`), output(date, patient.replace('MF_', 'ＭＦ＿'))]) {
            assert.throws(() => read.parseOutput(wire));
        }
    } finally { await job.close(); }
});

test('an identifier in a structural source reference prevents issuing the outbound payload', async () => {
    const value = projection('Testo sintetico.');
    const unsafe = { ...value, sources: [{ ...value.sources[0], id: demoIdentifier(1) }] };
    const task = createSmartImportOrdinaryTaskProfile({ projection: unsafe, generatedAt: value.capturedAt });
    const job = createOrdinaryPreparation(task, configuration, undefined, known);
    try { await assert.rejects(job.ready, /ordinary_preparation_invalid/u); } finally { await job.close(); }
});

test('clear identity from the registry or neural preparation cannot be substituted for an issued marker', async () => {
    const { job, read } = await prepared();
    try {
        const patient = token(read.payload, '', 'PAZ');
        const date = token(read.payload, 'ecografia prescritta il ', 'GG');
        for (const raw of IDENTITIES) {
            assert.throws(() => read.parseOutput(output(date, `${patient} con ${raw}`)), raw);
        }
    } finally { await job.close(); }
});

test('a provider accepts its facility but rejects other roles and nonconsecutive people', async () => {
    const { job, read } = await prepared();
    try {
        const date = token(read.payload, 'ecografia prescritta il ', 'GG');
        const facility = token(read.payload, 'presso ', 'ORG');
        const patient = token(read.payload, '', 'PAZ');
        const relative = token(read.payload, 'dalla figlia ', 'PER');
        const doctor = token(read.payload, 'con ', 'PER');
        assert.doesNotThrow(() => read.parseOutput(output(date, 'Sintesi', { provider: facility })));
        for (const swapped of [patient, date]) assert.throws(() => read.parseOutput(output(date, 'Sintesi', { provider: swapped })));
        assert.throws(() => read.parseOutput(output(date, 'Sintesi', { provider: `${relative} e ${doctor}` })), /ordinary_preparation_invalid/u);
    } finally { await job.close(); }
});

test('Smart Import cannot assemble a provider from the last token of one field and the first of another', async () => {
    const value = projection('Medico Qai Casom.');
    const sources = [{ ...value.sources[0], label: '📄\n\u241e\nReferente Qay Zkey', date: null }];
    const task = createSmartImportOrdinaryTaskProfile({ projection: { ...value, sources }, generatedAt: value.capturedAt });
    const job = createOrdinaryPreparation(task, configuration);
    try {
        const read = readPreparedOrdinaryProfile(await job.ready);
        const pair = `${token(read.payload, 'Referente ', 'PER')} e ${token(read.payload, 'Medico ', 'PER')}`;
        assert.equal(summaryOf(read.parseOutput(output('marzo', pair))), 'Qay Zkey e Qai Casom');
        assert.throws(() => read.parseOutput(output('marzo', 'Sintesi', { provider: pair })), /ordinary_preparation_invalid/u);
    } finally { await job.close(); }
});

test('Smart Import restores both provider roles and accepts only one date and one request reference', async () => {
    const reference = 'RIF-DEMO-X';
    const source = `${SENTINEL} Team Qay Zkey e Qai Casom. Date 02/03/2026 e 02/03/2026. Riferimento ${reference} e ${reference}.`;
    const job = createOrdinaryPreparation(profile(source), configuration, undefined, { ...known, identifiers: [reference] });
    try {
        const read = readPreparedOrdinaryProfile(await job.ready);
        const facility = token(read.payload, 'presso ', 'ORG');
        const doctor = token(read.payload, 'con ', 'PER');
        const date = token(read.payload, 'ecografia prescritta il ', 'GG');
        const id = token(read.payload, 'Riferimento ', 'ID');
        const colleague = token(read.payload, 'Team ', 'PER');
        assert.ok(read.payload.includes(`${date} e ${date}`) && read.payload.includes(`${id} e ${id}`));
        const fields = { provider: `${facility} con ${doctor}`, requestReference: id };
        const team = read.parseOutput(output(date, 'Sintesi', { provider: `${colleague} e ${doctor}` }));
        assert.ok('servicePrescriptions' in team);
        assert.equal(team.servicePrescriptions[0]?.provider, 'Qay Zkey e Qai Casom');
        for (const provider of [`${doctor} e ${colleague}`, `${doctor} e ${doctor}`]) {
            assert.throws(() => read.parseOutput(output(date, 'Sintesi', { provider })), /ordinary_preparation_invalid/u);
        }
        const result = read.parseOutput(output(date, 'Sintesi', fields));
        assert.ok('servicePrescriptions' in result);
        const [service] = result.servicePrescriptions;
        assert.equal(service.provider, 'Ospedale Demo con Qai Casom');
        assert.equal(service.prescribedAt, '02/03/2026');
        assert.equal(service.requestReference, reference);
        for (const wire of [output(`${date} / ${date}`, 'Sintesi', fields),
            output(date, 'Sintesi', { ...fields, requestReference: `${id} / ${id}` }),
            output(date, 'Sintesi', { ...fields, provider: `${facility} con ${id}` })]) {
            assert.throws(() => read.parseOutput(wire), /ordinary_preparation_invalid/u);
        }
    } finally { await job.close(); }
});

test('Document Synthesis restores the facility and clinician in the prescription and its citation', async () => {
    const provider = 'Ospedale Demo con Qai Casom';
    const sourceText = `Ecografia presso ${provider}.`;
    const captured = captureDocumentSynthesisSourceSet({ sources: [{ documentSourceRef: 'doc-synthetic', documentRevision: BigInt(1),
        documentFreshnessEpoch: BigInt(1), sourceText }], sourceSetEpoch: BigInt(1), revocationGeneration: BigInt(1) });
    assert.equal(captured.status, 'available');
    const job = createOrdinaryPreparation(createDocumentSynthesisOrdinaryTaskProfile(captured.sourceSet), configuration);
    try {
        const read = readPreparedOrdinaryProfile(await job.ready);
        const pair = `${token(read.payload, 'presso ', 'ORG')} con ${token(read.payload, 'con ', 'PER')}`;
        const result = read.parseOutput(JSON.stringify({
            schemaVersion: 'mediflow.document-synthesis.provider-envelope.v2',
            output: { schemaVersion: 'mediflow.ai.extract.v1', task: 'document_synthesis', summary: 'Ecografia',
                data: { qualityLevel: 'green', medications: [], diagnoses: [], problemStatements: [], therapyCandidates: [],
                    servicePrescriptions: [{ serviceName: 'Ecografia', confidence: 'high', evidence: 'Ecografia', provider: pair }] } },
            citations: [{ label: 'S1', quote: `Ecografia presso ${pair}.` }],
            claims: ['summary', 'data.qualityLevel', 'data.servicePrescriptions[0]'].map(claimPath => ({ claimPath, labels: ['S1'] })),
        }));
        assert.ok('citations' in result);
        assert.equal(result.output.data.servicePrescriptions[0].provider, provider);
        assert.equal(result.citations[0].quote, sourceText);
    } finally { await job.close(); }
});
