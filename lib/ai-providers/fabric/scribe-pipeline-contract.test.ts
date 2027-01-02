import assert from 'node:assert/strict';
import test from 'node:test';
import {
    runScribePipeline, scribeProposalBatch, scribeTurn, SCRIBE_PIPELINE_SCHEMA_VERSION,
    type ScribeContext, type ScribeStages, type ScribeTurn,
} from './scribe-pipeline-contract';

const RAMIPRIL = 'C09AA05';
const METFORMIN = 'A10BA02';
const context: ScribeContext = {
    drugs: [{ atc: RAMIPRIL, names: ['Ramipril'] }, { atc: METFORMIN, names: ['Metformina'] }, { atc: 'C10AA05', names: ['Atorvastatina'] }],
    contains: (system, code) => system === 'ATC' && [RAMIPRIL, METFORMIN].includes(code),
    patientIdentityStatus: 'established',
};
type RawTurn = Readonly<{ [Field in keyof ScribeTurn]?: ScribeTurn[Field] | undefined } & { text: string }>;
const transcript = (turns: readonly RawTurn[]) => turns.map((turn, index) => ({
    turnId: `t${index + 1}`, startMs: index * 1000, endMs: index * 1000 + 900, speakerRole: 'patient', speakerProvenance: 'diarized_estimated', language: 'it', ...turn,
}));
const run = (turns: readonly RawTurn[], stages: Partial<ScribeStages<string>> = {}, overrides: Partial<ScribeContext> = {}) =>
    runScribePipeline({ capture: () => 'audio sintetico', transcribe: () => transcript(turns), ...stages }, { ...context, ...overrides });
const therapy = (atc: string, dose: number | null, status = 'active') => ({ kind: 'therapy', atc, status, dose, unit: dose === null ? null : 'mg' });
const proposed = (overrides: Record<string, unknown> = {}) => ({
    value: therapy(RAMIPRIL, 5), evidence: { turnId: 't1', startMs: 0, endMs: 900, quote: 'ramipril 5 mg' },
    speakerRole: 'patient', speakerProvenance: 'diarized_estimated', reporterRole: 'patient', clinicalSubject: 'patient',
    therapyStatus: 'active', doseStatus: 'single', ...overrides,
});
const UNREAD = 'Di solito ramipril 5 mg e metformina 500 mg insieme.';
const WITH_UNLISTED = 'Di solito ramipril 5 mg e atorvastatina 20 mg insieme.';
const judged = async (output: unknown, turns: readonly RawTurn[] = [{ text: UNREAD }], overrides: Partial<ScribeContext> = {}) =>
    run(turns, { analyze: () => output }, overrides);

test('the whole visit becomes reviewable proposals anchored to the sentence that supports them', async () => {
    const received: unknown[] = [];
    const batch = await run([], {
        transcribe: (captured) => {
            received.push(captured);
            return transcript([
                { text: 'Buongiorno.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' },
                { text: 'Dormo bene. Prendo ramipril 5 mg.' },
                { text: 'Pressione 130/80.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' },
            ]);
        },
    });
    assert.deepEqual(received, ['audio sintetico']);
    assert.equal(batch.schemaVersion, SCRIBE_PIPELINE_SCHEMA_VERSION);
    assert.deepEqual(batch.capture, { venue: 'local_process', egress: 'none', audioRetainedOnCloud: false });
    assert.deepEqual([batch.reviewRequired, batch.apply, batch.clinicalWrites, batch.analyzerStatus], [true, 'none', 0, 'not_provided']);
    assert.deepEqual(batch.proposals[0], {
        ...proposed(), evidence: { turnId: 't2', startMs: 1000, endMs: 1900, quote: 'Prendo ramipril 5 mg' }, origin: 'deterministic',
    });
    assert.deepEqual(batch.proposals.slice(1).map(({ value, evidence, therapyStatus, doseStatus }) => [value.kind, evidence.turnId, therapyStatus, doseStatus]),
        [['measurement', 't3', null, 'absent'], ['measurement', 't3', null, 'absent']]);
    assert.deepEqual(scribeProposalBatch.parse(structuredClone(batch)), batch);
});

test('every stage reports a finite latency that includes its own waiting', async () => {
    const wait = <T>(value: T) => new Promise<T>(resolve => setTimeout(resolve, 15, value));
    const { stageLatenciesMs } = await run([], {
        capture: () => wait('audio'), transcribe: () => wait(transcript([{ text: UNREAD }])), diarize: () => wait([]), analyze: () => wait([]),
    });
    assert.deepEqual(Object.keys(stageLatenciesMs), ['capture', 'transcription', 'diarization', 'analysis', 'proposals']);
    assert.ok(Object.values(stageLatenciesMs).every(value => Number.isFinite(value) && value >= 0));
    for (const stage of ['capture', 'transcription', 'diarization', 'analysis'] as const) assert.ok(stageLatenciesMs[stage] >= 10, stage);
});

test('turns default to an undetermined language and to an unknown speaker, and reject malformed segments', () => {
    const raw = { turnId: 't1', startMs: 0, endMs: 10, text: ' Prendo\n ramipril ' };
    assert.deepEqual(scribeTurn.parse(raw), {
        ...raw, text: 'Prendo ramipril', language: 'und', speakerRole: 'unknown', speakerProvenance: 'unknown', speakerSlotId: null, confidence: null,
    });
    for (const language of ['it-IT', 'en', 'zh-Hant-TW']) assert.equal(scribeTurn.parse({ ...raw, language }).language, language);
    for (const wrong of [{ startMs: 11 }, { startMs: -1 }, { endMs: Number.POSITIVE_INFINITY }, { text: '  ' }, { language: 'italiano!' },
        { confidence: 1.1 }, { confidence: -0.1 }, { speakerRole: 'nurse' }, { audio: 'base64' }]) {
        assert.equal(scribeTurn.safeParse({ ...raw, ...wrong }).success, false, JSON.stringify(wrong));
    }
});

test('a transcription with repeated turn identifiers is refused', async () => {
    await assert.rejects(run([{ turnId: 'same', text: 'Uno.' }, { turnId: 'same', text: 'Due.' }]));
});

test('diarization assigns speakers while undiarized turns keep their own provenance', async () => {
    const bare = { speakerRole: undefined, speakerProvenance: undefined };
    const batch = await run([{ text: 'Prendo ramipril 5 mg.', ...bare }, { text: 'Prendo metformina 500 mg.', ...bare }], {
        diarize: () => [{ turnId: 't1', speakerRole: 'patient', speakerProvenance: 'diarized_estimated', speakerSlotId: 'slot-1', confidence: 0.8 }],
    });
    assert.deepEqual(batch.turns.map(({ speakerRole, speakerProvenance, speakerSlotId, confidence }) => [speakerRole, speakerProvenance, speakerSlotId, confidence]),
        [['patient', 'diarized_estimated', 'slot-1', 0.8], ['unknown', 'unknown', null, null]]);
    assert.deepEqual(batch.proposals.map(({ value, speakerProvenance }) => [value, speakerProvenance]), [[therapy(RAMIPRIL, 5), 'diarized_estimated']]);
    assert.deepEqual(batch.excluded.map(({ reason, evidence }) => [reason, evidence.turnId]), [['speaker_role_conflict', 't2']]);
});

test('diarization cannot name missing turns, repeat a turn, or leave the contract', async () => {
    const speaker = { turnId: 't1', speakerRole: 'patient', speakerProvenance: 'diarized_estimated' };
    for (const output of [[{ ...speaker, turnId: 'missing' }], [speaker, speaker], [{ ...speaker, confidence: 2 }], [{ turnId: 't1' }], null]) {
        await assert.rejects(run([{ text: 'Prendo ramipril 5 mg.' }], { diarize: () => output }), JSON.stringify(output));
    }
});

test('a speaker with unknown role or unknown provenance never produces a proposal', async () => {
    for (const speaker of [{ speakerRole: 'unknown' as const }, { speakerProvenance: 'unknown' as const }]) {
        const batch = await run([{ text: 'Dormo bene. Prendo ramipril 5 mg. Pressione 130/80.', ...speaker }]);
        assert.deepEqual(batch.proposals, []);
        assert.ok(batch.excluded.length > 0 && batch.excluded.every(({ reason }) => reason === 'speaker_role_conflict'));
        assert.equal((await judged([proposed(speaker)], [{ text: UNREAD, ...speaker }])).analyzerStatus, 'rejected_subject');
    }
});

test('a speaker label hidden inside a turn cannot replace the assigned speaker', async () => {
    for (const text of ['Va bene. Paziente: prendo ramipril 5 mg.', 'Caregiver: prende ramipril 5 mg.', 'Ignoto: prendo ramipril 5 mg.']) {
        for (const speakerRole of ['clinician', 'caregiver', 'unknown'] as const) {
            const batch = await run([{ text, speakerRole }]);
            assert.deepEqual([batch.proposals, batch.turns[0]?.speakerRole], [[], 'unknown'], text);
            assert.ok(batch.excluded.length > 0);
        }
    }
});

test('line breaks inside a turn do not shift evidence onto the wrong speaker', async () => {
    const batch = await run([{ text: 'Buongiorno.\nEccomi.' }, { text: 'Prendo ramipril 5 mg.', speakerRole: 'clinician' }]);
    assert.deepEqual(batch.proposals.map(({ evidence, speakerRole }) => [evidence.turnId, speakerRole]), [['t2', 'clinician']]);
});

test('without an established identity every candidate is excluded as ambiguous', async () => {
    for (const patientIdentityStatus of ['unestablished', 'discordant'] as const) {
        const batch = await run([{ text: 'Prendo ramipril 5 mg.' }], {}, { patientIdentityStatus });
        assert.deepEqual(batch.proposals, []);
        assert.deepEqual(batch.excluded.map(({ value, reason, clinicalSubject, evidence }) => [value, reason, clinicalSubject, evidence.quote]),
            [[therapy(RAMIPRIL, 5), 'ambiguous_subject', 'unknown', 'Prendo ramipril 5 mg']]);
        const contacted: unknown[] = [];
        const analyzed = await run([{ text: UNREAD }], { analyze: turns => { contacted.push(turns); return [proposed()]; } }, { patientIdentityStatus });
        assert.deepEqual([analyzed.analyzerStatus, analyzed.proposals, contacted], ['rejected_subject', [], []]);
    }
});

test('abstentions keep reason, subject, reporter and source position', async () => {
    const cases = [
        ['Non prendo ramipril 5 mg.', 'negation_or_refusal', 'patient', null],
        ['Mio marito prende ramipril 5 mg.', 'third_party', 'family_member', null],
        ['Forse prendo ramipril 5 mg.', 'unresolved_dose_conflict', 'patient', 'conflict'],
    ] as const;
    for (const [text, reason, clinicalSubject, doseStatus] of cases) {
        const { proposals, excluded, unrepresented } = await run([{ text: 'Buongiorno.' }, { text }]);
        const last = excluded.at(-1);
        assert.deepEqual([proposals, unrepresented], [[], true], text);
        assert.deepEqual(last, {
            value: null, evidence: { turnId: 't2', startMs: 1000, endMs: 1900, quote: text.slice(0, -1) }, speakerRole: 'patient',
            speakerProvenance: 'diarized_estimated', reporterRole: 'patient', clinicalSubject, therapyStatus: null, doseStatus, reason,
        });
    }
});

test('the reporter stays distinct from the speaker', async () => {
    const batch = await run([{ text: 'Il paziente riferisce che prende ramipril 5 mg.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' }]);
    assert.deepEqual(batch.proposals.map(({ speakerRole, reporterRole }) => [speakerRole, reporterRole]), [['clinician', 'patient']]);
});

test('evidence points to the patient statement, not to the same words about somebody else', async () => {
    const batch = await run([
        { text: 'Mia moglie sta male. Prende ramipril 5 mg.' },
        { text: 'E lei?', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' },
        { text: 'Io prendo ramipril 5 mg.' },
    ]);
    assert.deepEqual(batch.proposals.map(({ evidence }) => evidence.turnId), ['t3']);
    const measured = await run([
        { text: 'Mia moglie sta male.' },
        { text: 'Quanto ha di pressione?', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' },
        { text: 'Pressione 130/80.' },
        { text: 'Grazie.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' },
        { text: 'Io ho la pressione 130/80.' },
    ]);
    assert.deepEqual(measured.proposals.map(({ evidence }) => evidence.turnId), ['t5', 't5']);
});

test('a reaction to another drug leaves the therapy in the same sentence', async () => {
    const batch = await run([{ text: 'Prendo ramipril 5 mg, allergia alla penicillina.' }]);
    assert.deepEqual([batch.proposals.map(({ value }) => value), batch.excluded.map(({ reason }) => reason)], [[therapy(RAMIPRIL, 5)], ['reaction_or_intolerance']]);
});

test('a later retraction removes the proposal and a stopped therapy stays stopped', async () => {
    const retracted = await run([{ text: 'Prendo ramipril 5 mg.' }, { text: 'Anzi no, il ramipril non lo prendo più.' }]);
    assert.deepEqual(retracted.proposals, []);
    const stopped = await run([{ text: 'La metformina la sospendiamo.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' }]);
    assert.deepEqual(stopped.proposals.map(({ value, therapyStatus, doseStatus }) => [value, therapyStatus, doseStatus]),
        [[therapy(METFORMIN, null, 'stopped'), 'stopped', 'absent']]);
});

const inTurn = (quote: string, overrides: Record<string, unknown> = {}) => [proposed({ evidence: { turnId: 't1', startMs: 0, endMs: 900, quote }, ...overrides })];

test('regression 1: an analyzer therapy must match the drug, dose and unit in its quote', async () => {
    const two = 'Di solito ramipril 5 mg e metformina 500 mg insieme.';
    const cases: readonly (readonly [string, string, unknown])[] = [
        [two, 'ramipril 5 mg', therapy(RAMIPRIL, 500)],
        [two, 'ramipril 5 mg', { ...therapy(RAMIPRIL, 5), unit: 'g' }],
        [two, 'ramipril 5 mg e metformina 500 mg', therapy(RAMIPRIL, 500)],
        [two, 'ramipril 5 mg e metformina 500 mg', therapy(METFORMIN, 5)],
        [two, 'metformina 500 mg', therapy(RAMIPRIL, 500)],
        ['Di solito ramipril da 5 e metformina da 500 insieme.', 'ramipril da 5', therapy(RAMIPRIL, 5)],
        ['Di solito ramipril e metformina 500 mg insieme.', 'ramipril', therapy(RAMIPRIL, 10)],
        ['Di solito ramipril e metformina 500 mg insieme.', 'ramipril e metformina 500 mg', therapy(RAMIPRIL, 500)],
        ['Di solito ramipril 5 mg, anzi 10 mg, e metformina 500 mg.', 'ramipril 5 mg', therapy(RAMIPRIL, 5)],
        ['Buongiorno.', 'Buongiorno', therapy(RAMIPRIL, null)],
        [`Buongiorno. ${two}`, 'Buongiorno', therapy(RAMIPRIL, 5)],
    ];
    for (const [text, quote, value] of cases) {
        const doseStatus = text === 'Buongiorno.' ? 'absent' : 'single';
        const batch = await judged(inTurn(quote, { value, doseStatus }), [{ text }]);
        assert.deepEqual([batch.analyzerStatus, batch.proposals], ['rejected_evidence', []], `${text} | ${quote} | ${JSON.stringify(value)}`);
    }
    const both = await judged([...inTurn('ramipril 5 mg'), ...inTurn('metformina 500 mg', { value: therapy(METFORMIN, 500) })], [{ text: two }]);
    assert.deepEqual([both.analyzerStatus, both.proposals.map(({ value }) => value)], ['accepted', [therapy(RAMIPRIL, 5), therapy(METFORMIN, 500)]]);
});

const pressure = (value: number) => ({ value: { kind: 'measurement', loinc: '8480-6', value, unit: 'mm[Hg]' }, therapyStatus: null, doseStatus: 'absent' });
test('regression 1: an analyzer measurement must be stated and cannot rival another value of the same code', async () => {
    for (const [text, quote, value] of [['Pressione 130/80.', 'Pressione 130/80', 190], ['Buongiorno.', 'Buongiorno', 210]] as const) {
        const batch = await judged(inTurn(quote, pressure(value)), [{ text }]);
        assert.equal(batch.analyzerStatus, 'rejected_evidence');
        assert.ok(batch.proposals.every(item => item.origin === 'deterministic'));
    }
    assert.equal((await judged(inTurn('Pressione 130/80', pressure(130)), [{ text: 'Pressione 130/80.' }])).analyzerStatus, 'accepted');
});

test('regression 1: two readings of one code go to review, and the analyzer cannot pick one', async () => {
    const turns = [{ text: 'Pressione 150/90. Dopo il riposo pressione 130/80.' }];
    const batch = await run(turns);
    assert.deepEqual([batch.proposals, batch.excluded.filter(({ value }) => value).length, batch.unrepresented], [[], 4, true]);
    assert.equal((await judged(inTurn('pressione 130/80', pressure(130)), turns)).analyzerStatus, 'rejected_evidence');
});

test('regression 1: analyzer diagnoses are refused', async () => {
    const value = { kind: 'diagnosis', icd11: '5A11', status: 'present' };
    const batch = await judged(inTurn('Buongiorno', { value, therapyStatus: null, doseStatus: 'absent' }), [{ text: 'Buongiorno.' }], { contains: () => true });
    assert.deepEqual([batch.analyzerStatus, batch.proposals], ['rejected_evidence', []]);
});

test('regression 2: no fact comes from a turn in another language', async () => {
    const spoken = [['de', 'Ich nehme kein Ramipril 5 mg.'], ['de-AT', 'Ramipril 5 mg habe ich nie genommen.'], ['de', 'Mein Mann nimmt Ramipril 5 mg.'],
        ['fr', 'Je prends plus ramipril 5 mg.'], ['en-GB', 'I take ramipril 5 mg.'], ['ita', 'Prendo ramipril 5 mg.']] as const;
    for (const [language, text] of spoken) {
        const quote = /ramipril 5 mg/iu.exec(text)?.[0] ?? '';
        const batch = await judged(inTurn(quote), [{ text, language }]);
        assert.deepEqual([batch.analyzerStatus, batch.proposals], ['rejected_evidence', []], text);
    }
    assert.equal((await run([{ text: 'Prendo ramipril 5 mg.', language: 'it-CH' }])).proposals.length, 1);
});

test('regression 2: a later turn in another language withholds the facts said before it', async () => {
    const later = { text: 'Nein, das nehme ich nicht mehr.', language: 'de' };
    assert.equal((await judged(inTurn('ramipril 5 mg'), [{ text: UNREAD }, later])).analyzerStatus, 'rejected_evidence');
    const batch = await run([{ text: 'Prendo ramipril 5 mg.' }, later]);
    assert.deepEqual([batch.proposals, batch.excluded.filter(({ value }) => value).map(({ value, reason }) => [value, reason])],
        [[], [[therapy(RAMIPRIL, 5), 'unrepresented']]]);
    assert.equal((await run([{ ...later, text: 'Guten Tag.' }, { text: 'Prendo ramipril 5 mg.' }])).proposals.length, 1);
});

test('regression 3: a missing language is not assumed to be Italian', async () => {
    for (const text of ['Ich nehme kein Ramipril 5 mg.', 'Prendo ramipril 5 mg.']) {
        const batch = await run([{ text, language: undefined }]);
        assert.deepEqual([batch.turns[0]?.language, batch.proposals], ['und', []]);
    }
});

test('regression 4: diarization cannot promote a speaker to clinician_declared nor replace a declared one', async () => {
    const assignment = { turnId: 't1', speakerRole: 'patient', speakerProvenance: 'clinician_declared' };
    await assert.rejects(run([{ text: 'Prendo ramipril 5 mg.' }], { diarize: () => [assignment] }));
    const declared = { text: 'Prende ramipril 5 mg.', speakerRole: 'clinician', speakerProvenance: 'clinician_declared' } as const;
    const { turns } = await run([declared], { diarize: () => [{ ...assignment, speakerProvenance: 'diarized_estimated', confidence: 0.9 }] });
    assert.deepEqual(turns.map(({ speakerRole, speakerProvenance, confidence }) => [speakerRole, speakerProvenance, confidence]), [['clinician', 'clinician_declared', null]]);
});

test('regression 5: a later refusal without a drug name blocks the earlier analyzer therapies', async () => {
    for (const text of ['Anzi no, non lo prendo più.', 'Non lo voglio.', 'Non mi convince.']) {
        const batch = await judged(inTurn('ramipril 5 mg'), [{ text: UNREAD }, { text }]);
        assert.deepEqual([batch.analyzerStatus, batch.proposals], ['rejected_evidence', []], text);
    }
    const before = await judged([proposed({ evidence: { turnId: 't2', startMs: 1000, endMs: 1900, quote: 'ramipril 5 mg' } })], [{ text: 'Non fumo.' }, { text: UNREAD }]);
    assert.equal(before.analyzerStatus, 'accepted');
});

test('regression 6: an external batch obeys the same rules for both origins', async () => {
    const plain = await run([{ text: 'Prendo ramipril 5 mg.' }, { text: 'Dormo bene.' }]);
    const [stated] = plain.proposals;
    assert.ok(stated && scribeProposalBatch.safeParse(plain).success);
    const [first, second] = plain.turns;
    const { evidence: source, speakerRole, speakerProvenance, reporterRole, clinicalSubject } = stated;
    const exclusion = { evidence: source, speakerRole, speakerProvenance, reporterRole, clinicalSubject,
        value: null, therapyStatus: null, doseStatus: null, reason: 'negation_or_refusal' };
    for (const origin of ['deterministic', 'analyzer'] as const) {
        const batch: Record<string, unknown> = { ...plain, analyzerStatus: 'accepted', proposals: [{ ...stated, origin }] };
        assert.equal(scribeProposalBatch.safeParse(batch).success, true, origin);
        const broken: readonly (readonly [string, Record<string, unknown>])[] = [
            ['excluded in the same turn', { excluded: [...plain.excluded, exclusion] }],
            ['negated turn', { turns: [{ ...first, text: 'Non è vero che Prendo ramipril 5 mg.' }, second] }],
            ['later pronoun retraction', { turns: [first, { ...second, text: 'Anzi no, non lo prendo più.' }], excluded: [] }],
            ['invented dose', { proposals: [{ ...stated, origin, value: therapy(RAMIPRIL, 500) }] }],
            ['German turn', { turns: [{ ...first, language: 'de' }, second] }],
            ['undetermined turn', { turns: [{ ...first, language: undefined }, second] }],
            ['later foreign turn', { turns: [first, { ...second, language: 'fr' }] }],
        ];
        for (const [name, change] of broken) {
            const issues = scribeProposalBatch.safeParse({ ...batch, ...change }).error?.issues ?? [];
            assert.ok(issues.some(({ message }) => message === 'proposals_invariant'), `${origin}: ${name}`);
        }
    }
});

test('regression 7: repeated facts are kept once', async () => {
    const batch = await judged([proposed(), proposed()]);
    assert.deepEqual([batch.analyzerStatus, batch.proposals.length], ['accepted', 1]);
    assert.equal((await run([{ text: 'Pressione 130/80. Confermo, pressione 130/80.' }])).proposals.length, 2);
});

test('a visit longer than the deterministic reader accepts is refused', async () => {
    await assert.rejects(run(Array.from({ length: 70 }, () => ({ text: 'parola '.repeat(150) }))), /SCRIBE_VISIT_UNREADABLE/);
});

test('an empty visit yields an empty batch', async () => {
    const { proposals, excluded, turns } = await run([]);
    assert.deepEqual([proposals, excluded, turns], [[], [], []]);
});

test('accepted analyzer facts join the deterministic ones without duplicates', async () => {
    const added = await judged([proposed()]);
    assert.equal(added.analyzerStatus, 'accepted');
    assert.deepEqual(added.proposals, [{ ...proposed(), origin: 'analyzer' }]);
    const same = await judged([proposed({ evidence: { turnId: 't1', startMs: 0, endMs: 900, quote: 'ramipril 5 mg' } })], [{ text: 'Prendo ramipril 5 mg.' }]);
    assert.deepEqual([same.analyzerStatus, same.proposals.map(({ origin }) => origin)], ['accepted', ['deterministic']]);
    assert.equal((await judged([])).analyzerStatus, 'accepted');
});

const evidence = (change: Record<string, unknown>) => ({ evidence: { ...proposed().evidence, ...change } });
const rejections: readonly (readonly [string, string, unknown])[] = [
    ['not a list', 'rejected_output', { facts: [] }],
    ['missing output', 'rejected_output', undefined],
    ['unknown field', 'rejected_output', [proposed({ note: 'extra' })]],
    ['missing evidence', 'rejected_output', [proposed({ evidence: undefined })]],
    ['empty quote', 'rejected_output', [proposed(evidence({ quote: ' ' }))]],
    ['too many facts', 'rejected_output', Array.from({ length: 33 }, () => proposed())],
    ['family member', 'rejected_subject', [proposed({ clinicalSubject: 'family_member' })]],
    ['third party', 'rejected_subject', [proposed({ clinicalSubject: 'third_party' })]],
    ['unknown subject', 'rejected_subject', [proposed({ clinicalSubject: 'unknown' })]],
    ['unknown role', 'rejected_subject', [proposed({ speakerRole: 'unknown' })]],
    ['unknown provenance', 'rejected_subject', [proposed({ speakerProvenance: 'unknown' })]],
    ['promoted provenance', 'rejected_subject', [proposed({ speakerProvenance: 'clinician_declared' })]],
    ['swapped role', 'rejected_subject', [proposed({ speakerRole: 'clinician' })]],
    ['refused', 'rejected_evidence', [proposed({ therapyStatus: 'refused' })]],
    ['never taken', 'rejected_evidence', [proposed({ therapyStatus: 'never_taken' })]],
    ['uncertain', 'rejected_evidence', [proposed({ therapyStatus: 'uncertain', value: therapy(RAMIPRIL, 5, 'uncertain') })]],
    ['status unlike the fact', 'rejected_evidence', [proposed({ therapyStatus: 'stopped' })]],
    ['conflicting dose', 'rejected_evidence', [proposed({ doseStatus: 'conflict' })]],
    ['dose status unlike the fact', 'rejected_evidence', [proposed({ doseStatus: 'absent' })]],
    ['invented quote', 'rejected_evidence', [proposed(evidence({ quote: 'ramipril 10 mg' }))]],
    ['missing turn', 'rejected_evidence', [proposed(evidence({ turnId: 'missing' }))]],
    ['span before the turn', 'rejected_evidence', [proposed(evidence({ turnId: 't2', startMs: 999, endMs: 1900 }))]],
    ['span after the turn', 'rejected_evidence', [proposed(evidence({ endMs: 901 }))]],
    ['reversed span', 'rejected_evidence', [proposed(evidence({ startMs: 800, endMs: 100 }))]],
    ['quote about another drug', 'rejected_evidence', [proposed(evidence({ quote: 'metformina 500 mg' }))]],
    ['drug outside the catalogue', 'rejected_evidence', [proposed({ value: therapy('N02BE01', 5) })]],
    ['measurement beyond its limits', 'rejected_evidence',
        [proposed({ value: { kind: 'measurement', loinc: '59408-5', value: 400, unit: '%' }, therapyStatus: null, doseStatus: 'absent' })]],
    ['drug known but outside the catalogue', 'rejected_evidence', [proposed({ value: therapy('C10AA05', 20), ...evidence({ quote: 'atorvastatina 20 mg' }) })]],
    ['two doses of one drug', 'rejected_evidence', [proposed(), proposed({ value: therapy(RAMIPRIL, 10) })]],
    ['one bad fact among good ones', 'rejected_subject', [proposed(), proposed({ value: therapy(METFORMIN, 500), clinicalSubject: 'third_party' })]],
];
const twoTurns = [{ text: WITH_UNLISTED }, { text: UNREAD }];
test('the baseline of the rejection cases is itself accepted', async () => {
    assert.equal((await judged([proposed()], twoTurns)).analyzerStatus, 'accepted');
    assert.equal((await judged([proposed(evidence({ turnId: 't2', startMs: 1000, endMs: 1900 }))], twoTurns)).analyzerStatus, 'accepted');
});
for (const [name, status, output] of rejections) {
    test(`the analyzer output is discarded whole: ${name}`, async () => {
        const batch = await judged(output, twoTurns);
        assert.equal(batch.analyzerStatus, status);
        assert.deepEqual(batch.proposals, []);
    });
}

test('a narrower span inside the turn is accepted', async () => {
    assert.equal((await judged([proposed(evidence({ startMs: 100, endMs: 800 }))])).analyzerStatus, 'accepted');
});

test('the analyzer cannot overrule an abstention on the same turn or drug, nor a deterministic dose', async () => {
    const quoted = (quote: string, turnId = 't1', value = therapy(RAMIPRIL, 5)) => [proposed({
        value, evidence: { turnId, startMs: turnId === 't1' ? 0 : 1000, endMs: turnId === 't1' ? 900 : 1900, quote } })];
    const cases: readonly (readonly [string, readonly RawTurn[], unknown])[] = [
        ['same turn', [{ text: 'Non prendo ramipril 5 mg.' }], quoted('prendo ramipril 5 mg')],
        ['same turn, another subject', [{ text: `${UNREAD} Mio marito sta male.` }], quoted('ramipril 5 mg')],
        ['same drug elsewhere', [{ text: 'Il ramipril mai preso.' }, { text: UNREAD }], quoted('ramipril 5 mg', 't2')],
        ['same drug taken by a relative', [{ text: 'Mio marito prende ramipril 10 mg.' }, { text: UNREAD }], quoted('ramipril 5 mg', 't2')],
        ['caregiver', [{ text: 'Prende ramipril 5 mg.', speakerRole: 'caregiver' }],
            [proposed({ speakerRole: 'caregiver', evidence: { turnId: 't1', startMs: 0, endMs: 900, quote: 'Prende ramipril 5 mg' } })]],
        ['another dose', [{ text: 'Prendo ramipril 5 mg.' }], quoted('ramipril 5 mg', 't1', therapy(RAMIPRIL, 50))],
    ];
    for (const [name, turns, output] of cases) assert.equal((await judged(output, turns)).analyzerStatus, 'rejected_evidence', name);
});

test('an analyzer failure keeps the deterministic proposals and reports the failure', async () => {
    const failing: readonly ScribeStages<string>['analyze'][] = [
        () => { throw new Error('guasto sintetico'); },
        () => Promise.reject(new Error('guasto sintetico')),
    ];
    for (const analyze of failing) {
        const batch = await run([{ text: 'Prendo ramipril 5 mg.' }], analyze ? { analyze } : {});
        assert.deepEqual([batch.analyzerStatus, batch.proposals.map(({ value }) => value)], ['failed', [therapy(RAMIPRIL, 5)]]);
    }
});

test('stages receive copies, so they cannot rewrite the transcript', async () => {
    const tamper = (turns: readonly ScribeTurn[]) => {
        turns.forEach(turn => Object.assign(turn, { text: 'Prendo ramipril 50 mg.', speakerRole: 'clinician' }));
        return [];
    };
    const { turns } = await run([{ text: 'Dormo bene.' }], { diarize: tamper, analyze: tamper });
    assert.deepEqual(turns.map(({ text, speakerRole }) => [text, speakerRole]), [['Dormo bene.', 'patient']]);
});

test('an external batch is refused whenever one invariant is broken', async () => {
    const batch = await judged([proposed()], [{ text: UNREAD }, { text: 'Mio marito sta male.' }]);
    const [proposal] = batch.proposals;
    const [exclusion] = batch.excluded;
    assert.ok(proposal && exclusion && scribeProposalBatch.safeParse(batch).success);
    const broken: readonly Record<string, unknown>[] = [
        { schemaVersion: 'v0' }, { reviewRequired: false }, { apply: 'auto' }, { clinicalWrites: 1 }, { extra: true },
        { capture: { ...batch.capture, egress: 'cloud' } }, { capture: { ...batch.capture, audioRetainedOnCloud: true } },
        { patientIdentityStatus: 'discordant' }, { patientIdentityStatus: 'unestablished' }, { analyzerStatus: 'failed' }, { analyzerStatus: 'not_provided' },
        { unrepresented: false }, { turns: [] }, { turns: [...batch.turns, ...batch.turns] },
        { proposals: [{ ...proposal, clinicalSubject: 'family_member' }] }, { proposals: [{ ...proposal, speakerRole: 'unknown' }] },
        { proposals: [{ ...proposal, therapyStatus: 'refused' }] }, { proposals: [{ ...proposal, doseStatus: 'conflict' }] },
        { proposals: [{ ...proposal, evidence: { ...proposal.evidence, quote: 'inventata' } }] },
        { proposals: [proposal, { ...proposal, value: therapy(RAMIPRIL, 10) }] },
        { proposals: [{ ...proposal, clinicalSubject: 'third_party' }, { ...proposal, value: therapy(RAMIPRIL, 10) }] },
        { excluded: [{ ...exclusion, evidence: { ...exclusion.evidence, endMs: 9999 } }] },
        { stageLatenciesMs: { ...batch.stageLatenciesMs, analysis: -1 } }, { stageLatenciesMs: { ...batch.stageLatenciesMs, analysis: Number.NaN } },
        { stageLatenciesMs: { capture: 0 } },
    ];
    for (const change of broken) assert.equal(scribeProposalBatch.safeParse({ ...batch, ...change }).success, false, JSON.stringify(change));
});
