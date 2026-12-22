import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildPatientReviewQueueSummary,
    type PatientReviewQueueInput,
} from './patient-review-queue-summary';

function baseInput(): PatientReviewQueueInput {
    return {
        evidence: [],
        archive: { attachmentsCount: 0, missingTextCount: 0 },
    };
}

test('empty patient produces explicit empty states for document rows', () => {
    const summary = buildPatientReviewQueueSummary(baseInput());

    assert.equal(summary.rows.length, 2);
    assert.deepEqual(
        summary.rows.map((row) => row.id),
        ['evidence', 'archive'],
    );

    const evidence = summary.rows[0];
    assert.equal(evidence.state, 'vuoto');
    assert.equal(evidence.anchor, '#documenti');

    const archive = summary.rows[1];
    assert.equal(archive.state, 'vuoto');
    assert.equal(archive.anchor, '#documenti');

    assert.equal(summary.attentionCount, 0);
});

test('evidence row prioritises non-green quality as "da rivedere"', () => {
    const input = baseInput();
    input.evidence = [
        { qualityLevel: 'green', appliedDiagnosesCount: 0 },
        { qualityLevel: 'yellow', appliedDiagnosesCount: 0 },
        { qualityLevel: 'red', appliedDiagnosesCount: 0 },
        { qualityLevel: undefined, appliedDiagnosesCount: 0 },
    ];

    const evidence = buildPatientReviewQueueSummary(input).rows[0];
    assert.equal(evidence.state, 'da-rivedere');
    assert.equal(evidence.stateLabel, 'Da rivedere');
    assert.match(evidence.detail, /3 referti su 4/);
    assert.match(evidence.detail, /1 con qualità critica/);
});

test('evidence row reports verified referti with applied diagnoses as "già applicato"', () => {
    const input = baseInput();
    input.evidence = [
        { qualityLevel: 'green', appliedDiagnosesCount: 2 },
        { qualityLevel: 'green', appliedDiagnosesCount: 0 },
    ];

    const evidence = buildPatientReviewQueueSummary(input).rows[0];
    assert.equal(evidence.state, 'gia-applicato');
    assert.equal(evidence.stateLabel, 'Già applicato');
    assert.match(evidence.detail, /2 diagnosi già applicate/);
});

test('un referto, una diagnosi e un allegato concordano al singolare', () => {
    const input = baseInput();
    input.evidence = [{ qualityLevel: 'yellow', appliedDiagnosesCount: 0 }];
    input.archive = { attachmentsCount: 1, missingTextCount: 1 };
    let summary = buildPatientReviewQueueSummary(input);
    assert.equal(summary.rows[0].detail, '1 referto su 1 ancora in revisione.');
    assert.equal(summary.rows[1].detail,
        '1 allegato su 1 senza testo estratto: estrazione locale o revisione manuale da completare.');

    input.evidence = [{ qualityLevel: 'green', appliedDiagnosesCount: 1 }];
    input.archive.missingTextCount = 0;
    summary = buildPatientReviewQueueSummary(input);
    assert.equal(summary.rows[0].detail,
        '1 referto verificato · 1 diagnosi già applicata alla scheda.');
    assert.equal(summary.rows[1].detail,
        '1 allegato con testo disponibile per revisione e analisi.');
    input.evidence[0].appliedDiagnosesCount = 0;
    assert.equal(buildPatientReviewQueueSummary(input).rows[0].detail,
        '1 referto verificato, nessuna revisione in sospeso.');
});

test('archive row flags attachments without extracted text as "serve testo"', () => {
    const input = baseInput();
    input.archive = { attachmentsCount: 5, missingTextCount: 2 };

    const archive = buildPatientReviewQueueSummary(input).rows[1];
    assert.equal(archive.state, 'serve-testo');
    assert.match(archive.detail, /2 allegati su 5/);
    assert.match(archive.detail, /estrazione locale o revisione manuale/);

    const complete = baseInput();
    complete.archive = { attachmentsCount: 3, missingTextCount: 0 };
    assert.equal(buildPatientReviewQueueSummary(complete).rows[1].state, 'disponibile');
});

test('attentionCount counts only rows that need clinician action', () => {
    const input: PatientReviewQueueInput = {
        evidence: [{ qualityLevel: 'yellow', appliedDiagnosesCount: 0 }],
        archive: { attachmentsCount: 2, missingTextCount: 1 },
    };

    const summary = buildPatientReviewQueueSummary(input);
    assert.equal(summary.attentionCount, 2);

    const calm: PatientReviewQueueInput = {
        evidence: [{ qualityLevel: 'green', appliedDiagnosesCount: 0 }],
        archive: { attachmentsCount: 1, missingTextCount: 0 },
    };
    assert.equal(buildPatientReviewQueueSummary(calm).attentionCount, 0);
});
