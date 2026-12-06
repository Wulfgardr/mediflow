import assert from 'node:assert/strict';
import test from 'node:test';
import type { DossierStepEntry } from './dossier-step-entries-contract';
import { verifyDossierStepEntries, type DossierStepEntriesVerification } from './dossier-step-entries-verifier';
import { entry, fixtureSha256, fixtureStepMap, response, withStepText, type StepEntriesFixtureName } from './fixtures/dossier-step-entries-fixture';

function verify(name: StepEntriesFixtureName, entries: readonly DossierStepEntry[], options: { documentDate?: string; verifiedDocumentDate?: string | null } = {}): DossierStepEntriesVerification {
    return verifyDossierStepEntries({
        map: fixtureStepMap(name),
        currentSourceSha256: fixtureSha256(name),
        response: response(entries, options.documentDate ?? ''),
        verifiedDocumentDate: options.verifiedDocumentDate ?? null,
    });
}

function single(name: StepEntriesFixtureName, value: DossierStepEntry) {
    return verify(name, [value]).entries[0];
}

const ramipril = entry({ kind: 'therapy', concept: 'ramipril', status: 'suspended', eventDate: '2026-01-11', steps: ['3.2'] });

test('una voce con passi, valori e stato coerenti è presentabile e conserva gli identificatori completi', () => {
    const result = single('dimissione-cardiologia', ramipril);
    assert.equal(result.outcome, 'presentable');
    assert.deepEqual(result.doubts, []);
    assert.deepEqual(result.steps.map((step) => step.id), [`v1:${fixtureSha256('dimissione-cardiologia')}:3:2`]);
    assert.equal(result.eventDate, '2026-01-11');
});

test('un passo inesistente non è mai presentabile', () => {
    const missing = single('dimissione-cardiologia', { ...ramipril, steps: ['3.9'] });
    assert.equal(missing.outcome, 'discarded');
    assert.deepEqual(missing.discard, { code: 'step_unresolved', reference: '3.9' });
    const partial = single('dimissione-cardiologia', { ...ramipril, steps: ['3.2', '7.1'] });
    assert.equal(partial.outcome, 'discarded');
    const malformed = single('dimissione-cardiologia', { ...ramipril, steps: ['3.2', 'passo 3'] });
    assert.equal(malformed.outcome, 'discarded');
    assert.deepEqual(malformed.discard, { code: 'step_unresolved', reference: 'passo 3' });
});

test('un passo di un’altra versione del file viene scartato, quello della versione corrente no', () => {
    const current = `v1:${fixtureSha256('dimissione-cardiologia')}:3:2`;
    const previous = `v1:${fixtureSha256('dimissione-cardiologia', 1)}:3:2`;
    assert.equal(single('dimissione-cardiologia', { ...ramipril, steps: [current] }).outcome, 'presentable');
    const stale = single('dimissione-cardiologia', { ...ramipril, steps: [previous] });
    assert.equal(stale.outcome, 'discarded');
    assert.deepEqual(stale.discard, { code: 'step_other_version', reference: previous });
});

test('una mappa che non appartiene alla versione corrente scarta tutte le voci', () => {
    const result = verifyDossierStepEntries({
        map: fixtureStepMap('dimissione-cardiologia', 1),
        currentSourceSha256: fixtureSha256('dimissione-cardiologia'),
        response: response([ramipril]),
        verifiedDocumentDate: null,
    });
    assert.deepEqual(result.entries.map((item) => item.discard?.code), ['map_not_current']);
});

test('dose, data, numeri e concetto assenti dal passo citato fanno scartare la voce', () => {
    const levotiroxina = entry({ kind: 'therapy', concept: 'levotiroxina', status: 'present', eventDate: '2026-02-04', dose: '50 mcg', steps: ['3.2'] });
    assert.equal(single('referto-endocrinologia', levotiroxina).outcome, 'presentable');
    const cases: Array<[Partial<DossierStepEntry>, string]> = [
        [{ dose: '100 mcg' }, 'dose_not_in_steps'],
        [{ dose: '50 mg' }, 'dose_not_in_steps'],
        [{ dose: '5 mcg' }, 'dose_not_in_steps'],
        [{ eventDate: '2026-02-05' }, 'date_not_in_steps'],
        [{ eventDate: '31/02/2026' }, 'date_invalid'],
        [{ concept: 'metformina' }, 'concept_not_in_steps'],
        [{ concept: 'levotiroxina 75' }, 'number_not_in_steps'],
        [{ steps: ['2.4'] }, 'dose_not_in_steps'],
    ];
    for (const [change, code] of cases) {
        const result = single('referto-endocrinologia', { ...levotiroxina, ...change });
        assert.equal(result.outcome, 'discarded', JSON.stringify(change));
        assert.equal(result.discard?.code, code, JSON.stringify(change));
    }
});

test('il farmaco del familiare attribuito al paziente viene scartato; attribuito al familiare è presentabile', () => {
    const warfarin = entry({ kind: 'therapy', concept: 'warfarin', status: 'present', subject: 'mother', reportedBy: 'mother', steps: ['1.4'] });
    assert.equal(single('dimissione-cardiologia', warfarin).outcome, 'presentable');
    const misattributed = single('dimissione-cardiologia', { ...warfarin, subject: 'patient' });
    assert.equal(misattributed.outcome, 'discarded');
    assert.equal(misattributed.discard?.code, 'subject_conflict');
    const wrongRelative = single('dimissione-cardiologia', { ...warfarin, subject: 'sister' });
    assert.equal(wrongRelative.discard?.code, 'subject_not_in_steps');
    const wrongInformant = single('dimissione-cardiologia', { ...warfarin, reportedBy: 'father' });
    assert.equal(wrongInformant.discard?.code, 'informant_not_in_steps');
});

test('un sintomo del paziente riferito da un familiare resta del paziente', () => {
    const symptom = entry({ kind: 'anamnesis', concept: 'instabilità al mattino', status: 'present', reportedBy: 'mother', eventDate: '2026-01-04', steps: ['1.3'] });
    assert.equal(single('dimissione-cardiologia', symptom).outcome, 'presentable');
    const toRelative = single('dimissione-cardiologia', { ...symptom, subject: 'mother' });
    assert.equal(toRelative.outcome, 'discarded');
    assert.equal(toRelative.discard?.code, 'subject_conflict');
});

test('un passo che nomina solo il familiare accanto al concetto chiede una verifica', () => {
    const map = fixtureStepMap('dimissione-cardiologia');
    const synthetic = withStepText(map, 1, 2, 'Il padre segnala episodi di vertigine notturna.');
    const value = entry({ kind: 'anamnesis', concept: 'vertigine notturna', status: 'present', reportedBy: 'father', steps: ['1.2'] });
    const result = verifyDossierStepEntries({ map: synthetic, currentSourceSha256: map.sourceSha256, response: response([value]), verifiedDocumentDate: null }).entries[0];
    assert.equal(result.outcome, 'presentable_with_doubts');
    assert.deepEqual(result.doubts.map((doubt) => doubt.code), ['family_context']);
});

test('due voci sullo stesso farmaco e persona con stati diversi sono entrambe segnalate', () => {
    const confirmed = entry({ kind: 'therapy', concept: 'levotiroxina', status: 'present', eventDate: '2026-02-04', dose: '50 mcg', steps: ['3.2'] });
    const invented = entry({ kind: 'therapy', concept: 'levotiroxina', status: 'suspended', eventDate: '2026-02-04', dose: '75 mcg', steps: ['2.4', '3.2'] });
    assert.equal(verify('referto-endocrinologia', [confirmed]).entries[0].outcome, 'presentable');
    const [first, second] = verify('referto-endocrinologia', [confirmed, invented]).entries;
    assert.equal(first.outcome, 'presentable_with_doubts');
    assert.equal(second.outcome, 'presentable_with_doubts');
    assert.ok(first.doubts.some((doubt) => doubt.code === 'conflicting_status'));
    assert.ok(second.doubts.some((doubt) => doubt.code === 'conflicting_status'));
    const other = verify('referto-endocrinologia', [confirmed, { ...invented, subject: 'sister', reportedBy: 'sister', steps: ['1.4'], concept: 'apixaban', dose: '', eventDate: '', status: 'present' }]);
    assert.deepEqual(other.entries.map((item) => item.outcome), ['presentable', 'presentable']);
});

test('una sospensione che la fonte non dichiara è segnalata anche da sola', () => {
    const invented = entry({ kind: 'therapy', concept: 'levotiroxina', status: 'suspended', eventDate: '2026-02-04', dose: '75 mcg', steps: ['2.4', '3.2'] });
    const result = single('referto-endocrinologia', invented);
    assert.deepEqual(result.doubts.map((doubt) => doubt.code), ['suspension_not_in_source']);
    assert.equal(result.doubts[0].message, 'La fonte non dichiara la sospensione.');
});

test('un farmaco sospeso nel passo ma dichiarato in corso è segnalato', () => {
    const result = single('dimissione-cardiologia', { ...ramipril, status: 'present' });
    assert.deepEqual(result.doubts.map((doubt) => doubt.code), ['suspension_in_source']);
});

test('la negazione del passo deve corrispondere allo stato dichiarato', () => {
    const sincope = entry({ kind: 'diagnosis', concept: 'sincope', status: 'negated', eventDate: '2026-01-06', steps: ['2.2'] });
    assert.equal(single('dimissione-cardiologia', sincope).outcome, 'presentable');
    assert.deepEqual(single('dimissione-cardiologia', { ...sincope, status: 'present' }).doubts.map((doubt) => doubt.code), ['negation_in_source']);
    const ipotensione = entry({ kind: 'diagnosis', concept: 'ipotensione ortostatica', status: 'present', eventDate: '2026-01-06', steps: ['2.2'] });
    assert.equal(single('dimissione-cardiologia', ipotensione).outcome, 'presentable');
    assert.deepEqual(single('dimissione-cardiologia', { ...ipotensione, status: 'negated' }).doubts.map((doubt) => doubt.code), ['negation_not_in_source']);
});

test('una prestazione solo ipotetica non diventa da valutare né decisa', () => {
    const test_ = entry({ kind: 'service_prescription', concept: 'test di provocazione bronchiale', status: 'hypothetical', steps: ['2.5', '3.3'] });
    assert.equal(single('consulenza-pneumologia', test_).outcome, 'presentable');
    assert.deepEqual(single('consulenza-pneumologia', { ...test_, status: 'to_evaluate' }).doubts.map((doubt) => doubt.code), ['hypothetical_as_pending']);
    assert.deepEqual(single('consulenza-pneumologia', { ...test_, status: 'decided' }).doubts.map((doubt) => doubt.code), ['uncertainty_in_source']);
});

test('una prestazione decisa con la richiesta firmata resta presentabile; un’incertezza senza formula è segnalata', () => {
    const ecografia = entry({ kind: 'service_prescription', concept: 'ecografia tiroidea', status: 'decided', eventDate: '2026-02-16', steps: ['2.5', '3.3'] });
    assert.equal(single('referto-endocrinologia', ecografia).outcome, 'presentable');
    const spirometria = entry({ kind: 'service_prescription', concept: 'spirometria', status: 'to_evaluate', steps: ['2.3'] });
    assert.deepEqual(single('consulenza-pneumologia', spirometria).doubts.map((doubt) => doubt.code), ['no_uncertainty_in_source']);
});

test('una fonte discordante non diventa uno stato deciso senza un dubbio', () => {
    const map = withStepText(fixtureStepMap('referto-endocrinologia'), 3, 2,
        'Per levotiroxina le due schede domestiche discordano: una indica 75 mcg e l’altra 50 mcg. Il medico non riesce a stabilire la terapia effettiva.');
    const check = (status: DossierStepEntry['status']) => verifyDossierStepEntries({ map, currentSourceSha256: map.sourceSha256, verifiedDocumentDate: null,
        response: response([entry({ kind: 'therapy', concept: 'levotiroxina', status, steps: ['3.2'] })]) }).entries[0];
    assert.deepEqual(check('undecided_by_source').doubts.map((doubt) => doubt.code), ['undecided_by_source']);
    assert.deepEqual(check('to_evaluate').doubts.map((doubt) => doubt.code), ['source_discordant']);
    assert.deepEqual(check('present').doubts.map((doubt) => doubt.code), ['uncertainty_in_source', 'source_discordant']);
});

test('la data di inizio scritta dopo «dal» prevale sul giorno dell’accordo', () => {
    const map = withStepText(fixtureStepMap('referto-endocrinologia'), 3, 2,
        'Il 31/01/2026 è stato concordato di iniziare levotiroxina 50 mcg al giorno dal 04/02/2026. Al momento della chiusura la persona deve ancora assumere la prima dose.');
    const check = (eventDate: string) => verifyDossierStepEntries({ map, currentSourceSha256: map.sourceSha256, verifiedDocumentDate: null,
        response: response([entry({ kind: 'therapy', concept: 'levotiroxina', status: 'decided', dose: '50 mcg', eventDate, steps: ['3.2'] })]) }).entries[0];
    assert.equal(check('2026-02-04').outcome, 'presentable');
    assert.deepEqual(check('2026-01-31').doubts.map((doubt) => doubt.code), ['start_date_differs']);
});

test('uno stato non deciso dalla fonte porta sempre il suo motivo', () => {
    const value = entry({ kind: 'therapy', concept: 'levotiroxina', status: 'undecided_by_source', steps: ['3.2'] });
    assert.deepEqual(single('referto-endocrinologia', value).doubts.map((doubt) => doubt.code), ['undecided_by_source']);
});

test('la data del documento letta male è segnalata', () => {
    assert.equal(verify('dimissione-cardiologia', [], { documentDate: '2026-01-15', verifiedDocumentDate: '2026-01-15' }).documentDate.doubt, null);
    assert.equal(verify('dimissione-cardiologia', [], { documentDate: '15/01/2026' }).documentDate.doubt, null);
    assert.equal(verify('dimissione-cardiologia', [], { documentDate: '2026-01-13', verifiedDocumentDate: '2026-01-15' }).documentDate.doubt?.code, 'document_date_differs');
    assert.equal(verify('dimissione-cardiologia', [], { documentDate: '2026-01-14' }).documentDate.doubt?.code, 'document_date_not_in_steps');
    assert.equal(verify('dimissione-cardiologia', [], { documentDate: 'gennaio' }).documentDate.doubt?.code, 'document_date_invalid');
});

test('i conteggi distinguono presentabili, dubbi e scarti', () => {
    const result = verify('dimissione-cardiologia', [ramipril, { ...ramipril, steps: ['9.9'] }, { ...ramipril, concept: 'sincope', kind: 'diagnosis', status: 'present', eventDate: '', steps: ['2.2'] }]);
    assert.deepEqual(result.counts, { presentable: 1, presentableWithDoubts: 1, discarded: 1 });
});
