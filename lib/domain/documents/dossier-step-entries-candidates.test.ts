import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parseDossierStepEntriesResponse } from './dossier-step-entries-contract';
import { DOSSIER_MODEL_ONLY_REASON, dossierModelCandidates } from './dossier-step-entries-candidates';
import { verifyDossierStepEntries } from './dossier-step-entries-verifier';
import { fixtureSha256, fixtureStepMap, fixtureText } from './fixtures/dossier-step-entries-fixture';

const output = fs.readFileSync(new URL('../../fixtures/local-host-wire/dossier_step_entries/model-output.json', import.meta.url), 'utf8');

function verification() {
    const parsed = parseDossierStepEntriesResponse(output);
    assert.equal(parsed.ok, true);
    return verifyDossierStepEntries({
        map: fixtureStepMap('referto-endocrinologia'),
        currentSourceSha256: fixtureSha256('referto-endocrinologia'),
        response: parsed.ok ? parsed.response : (undefined as never),
        verifiedDocumentDate: '2026-02-08',
    });
}

test('i candidati restano in attesa, con origine modello e motivo dichiarato', () => {
    const candidates = dossierModelCandidates(verification(), fixtureText('referto-endocrinologia'));
    assert.equal(candidates.length, 5);
    for (const candidate of candidates) {
        assert.equal(candidate.origin, 'model');
        assert.equal(candidate.decision, 'pending');
        assert.equal(candidate.reviewReasons[0], DOSSIER_MODEL_ONLY_REASON);
        assert.ok(candidate.stepIds.every((id) => id.startsWith(`v1:${fixtureSha256('referto-endocrinologia')}:`)));
        assert.equal('decidedBy' in candidate, false);
    }
    assert.ok(!candidates.some((candidate) => candidate.values.drugName === 'apixaban'));
});

test('i dubbi arrivano al medico come motivi leggibili accanto alla voce', () => {
    const candidates = dossierModelCandidates(verification(), fixtureText('referto-endocrinologia'));
    const suspended = candidates.find((candidate) => candidate.values.status === 'suspended');
    assert.deepEqual(suspended?.reviewReasons, [DOSSIER_MODEL_ONLY_REASON, 'La fonte non dichiara la sospensione.', 'Un’altra voce sullo stesso dato ha uno stato diverso.']);
    assert.equal(suspended?.values.endDate, '2026-02-04');
    const plain = candidates.find((candidate) => candidate.values.description === 'ipotiroidismo');
    assert.deepEqual(plain?.reviewReasons, [DOSSIER_MODEL_ONLY_REASON]);
});

test('i valori seguono i campi della scheda e l’evidenza punta al passo nella pagina giusta', () => {
    const source = fixtureText('referto-endocrinologia');
    const candidates = dossierModelCandidates(verification(), source);
    const therapy = candidates.find((candidate) => candidate.values.status === 'active');
    assert.equal(therapy?.kind, 'therapy');
    assert.deepEqual({ drugName: therapy?.values.drugName, dosage: therapy?.values.dosage, startDate: therapy?.values.startDate, proposedStartDate: therapy?.values.proposedStartDate, subject: therapy?.values.subject },
        { drugName: 'levotiroxina', dosage: '50 mcg', startDate: '', proposedStartDate: '2026-02-04', subject: 'paziente' });
    const evidence = therapy!.evidence!;
    assert.equal(evidence.unit, 3);
    const unit = source.units.find((item) => item.index === 3)!;
    assert.equal(source.text.slice(unit.start, unit.end).slice(evidence.start, evidence.end), evidence.excerpt);
    const symptom = candidates.find((candidate) => candidate.kind === 'anamnesis');
    assert.deepEqual([symptom?.values.text, symptom?.values.reportedBy, symptom?.values.date], ['stanchezza al risveglio', 'sorella', '2026-01-28']);
    const service = candidates.find((candidate) => candidate.kind === 'service_prescription');
    assert.equal(service?.values.prescribedAt, '2026-02-16');
    assert.equal(dossierModelCandidates(verification(), { text: null, units: [] })[0].evidence, null);
});

test('un’astensione non produce candidati', () => {
    const base = verification();
    assert.deepEqual(dossierModelCandidates({ ...base, abstention: 'multiple_patients' }, fixtureText('referto-endocrinologia')), []);
});

test('il modello non può proporre la data documentale come diagnosi', () => {
    const base = verification();
    const verified = base.entries.find(item => item.entry.kind === 'diagnosis')!;
    const entries = ['Documentato 03/07/2025', 'ipotiroidismo; data del documento 03/07/2025'].map(concept =>
        ({ ...verified, entry: { ...verified.entry, concept } }));
    const result = dossierModelCandidates({ ...base, entries }, fixtureText('referto-endocrinologia'));
    assert.deepEqual(result.map(item => [item.values.description, item.values.date]), [['ipotiroidismo', verified.eventDate]]);
});
