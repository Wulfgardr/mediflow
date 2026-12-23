import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { matchClinicalEntry } from '../clinical-entry-matcher';
import { parseDelimitedRecords } from '../aifa-catalog';
import { parseWhoTabulation } from '../reference-data/icd11-embedded-parser';
import { ICD11_ITALIAN_LEXICON } from '../reference-data/icd11-italian-lexicon';
import { readScaleCatalog } from '../scale-catalog';
import { visitCommitSchema } from '../visit-commit-contract';
import { buildClinicalEntryCatalog, parseClinicalEntryCatalogPayload, parseClinicalEntryDiagnosesPayload,
    type ClinicalEntryCatalogPayload, type ClinicalEntryDiagnosesPayload } from './catalog-payload';
import { draftItemsReducer, existingRecordsOf, includedItems, parseDraftItems, projectChips, toVisitDraft, type DraftItemsState, type SurfaceItem } from './draft-items';

const manifest = JSON.parse(readFileSync('assets/reference-data/icd11/manifest.json', 'utf8'));
const who = parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip'), manifest);
const lexiconCodes = new Set(ICD11_ITALIAN_LEXICON.map(([code]) => code));
const exemptionRows = parseDelimitedRecords(readFileSync('assets/reference-data/lombardia/esenzioni-prestazioni.csv', 'utf8'), ',');

function syntheticDrugs(count: number) {
    const rows: ClinicalEntryCatalogPayload['drugs'] = [
        { aic: '027161052', name: 'TRIATEC', activePrinciple: 'RAMIPRIL', atc: 'C09AA05' },
        { aic: '035668019', name: 'SPIRIVA', activePrinciple: 'TIOTROPIO BROMURO MONOIDRATO', atc: 'R03BB04' },
    ];
    for (let i = 0; i < count; i++) {
        rows.push({ aic: String(100_000_000 + i), name: `PRODOTTO SINTETICO ${i.toString(36).toUpperCase()}`, activePrinciple: `PRINCIPIO SINTETICO ${(i % 3000).toString(36)}`, atc: `Z99ZZ${String(i % 100).padStart(2, '0')}` });
    }
    return rows;
}

const diagnosesJson = JSON.stringify({
    diagnoses: who.entries.filter(entry => lexiconCodes.has(entry.code)).map(({ code, uri, title }) => ({ code, uri, title })),
    diagnosisSnapshot: 'sha256:' + manifest.sha256,
} satisfies ClinicalEntryDiagnosesPayload);
const payloadJson = JSON.stringify({
    drugs: syntheticDrugs(20_000),
    drugCatalog: { version: 'sintetica', sha256: 'a'.repeat(64) },
    prosthetics: [
        { id: 'dev-1', code: '12.22.03.003', codeSystem: 'DPCM 2017', description: 'Carrozzina ad autospinta sulle ruote posteriori, pieghevole' },
        { id: 'dev-2', code: '12.22.03.006', codeSystem: 'DPCM 2017', description: 'Carrozzina ad autospinta sulle ruote posteriori, leggera' },
    ],
    prostheticsRevision: 'b'.repeat(64),
    exemptions: exemptionRows.slice(1).map(([code, description]) => ({ code, description, updatedAt: null })),
    scales: readScaleCatalog().scales.map(({ id, title }) => ({ id, title })),
} satisfies ClinicalEntryCatalogPayload);

const catalog = buildClinicalEntryCatalog(parseClinicalEntryCatalogPayload(JSON.parse(payloadJson)), parseClinicalEntryDiagnosesPayload(JSON.parse(diagnosesJson)));
const none = { diagnosisCodes: new Set<string>(), therapyAtc: new Set<string>(), exemptionCodes: new Set<string>() };
const empty: DraftItemsState = { items: [], dismissed: [] };
const note = 'Paziente con BPCO in follow-up. Inizia tiotropio, prosegue ramipril. Valutata carrozzina. Non diabete. Barthel non disponibile, eseguita ADL. ';

test('la nota sintetica di 2.000 caratteri si riconosce sotto i 50 ms con l’indice arrivato al client', () => {
    const text = note.repeat(Math.ceil(2_000 / note.length)).slice(0, 2_000);
    assert.equal(text.length, 2_000);
    const timings: number[] = [];
    for (let run = 0; run < 7; run++) {
        const started = performance.now();
        const matches = matchClinicalEntry(text, catalog.index);
        projectChips(text, matches, empty, none);
        timings.push(performance.now() - started);
    }
    timings.sort((left, right) => left - right);
    assert.ok(timings[3] < 50, `mediana ${timings[3].toFixed(2)} ms`);
    assert.ok(payloadJson.length < 4_000_000);
});

test('una voce per catalogo diventa un chip e la scala assente viene segnalata', () => {
    const chips = projectChips(note, matchClinicalEntry(note, catalog.index), empty, none);
    const byLabel = Object.fromEntries(chips.map(chip => [chip.label.toLowerCase(), chip]));
    assert.equal(byLabel['broncopneumopatia cronica ostruttiva'].action, 'add-diagnosis');
    assert.equal(byLabel['broncopneumopatia cronica ostruttiva'].code, 'CA22');
    assert.equal(byLabel.tiotropio.action, 'find-drug');
    assert.equal(byLabel.carrozzina.action, 'find-prosthetic');
    assert.match(byLabel.carrozzina.note, /2 voci nel nomenclatore/u);
    assert.equal(byLabel['diabete mellito'].state, 'negated');
    assert.equal(byLabel['diabete mellito'].action, 'find-diagnosis');
    assert.equal(byLabel.barthel.state, 'missing');
    assert.equal(byLabel.barthel.note, 'non nel catalogo delle scale');
    assert.equal(byLabel.barthel.action, 'none');
    assert.ok(chips.some(chip => chip.category === 'scale' && chip.action === 'open-scale'));
    assert.match(byLabel['broncopneumopatia cronica ostruttiva'].accessibleName, /^Proposta: Broncopneumopatia cronica ostruttiva, ICD-11 CA22, aggiungi a Problemi$/u);
});

test('già in scheda, accettato e scartato cambiano il chip senza duplicarlo', () => {
    const matches = matchClinicalEntry(note, catalog.index);
    const present = projectChips(note, matches, empty, { ...none, therapyAtc: new Set(['C09AA05']) });
    assert.deepEqual(present.filter(chip => chip.code === 'C09AA05').map(chip => [chip.state, chip.action]), [['present', 'none']]);
    const accepted = projectChips(note, matches, { items: [diagnosis()], dismissed: [] }, none);
    assert.deepEqual(accepted.filter(chip => chip.code === 'CA22').map(chip => chip.state), ['accepted']);
    const dismissed = projectChips(note, matches, { items: [], dismissed: ['drug:' + JSON.stringify(['ATC', 'R03BB04', 'tiotropio'])] }, none);
    assert.equal(dismissed.some(chip => chip.code === 'R03BB04'), false);
});

test('una scheda con diagnosi o esenzioni illeggibili non fa proporre come nuova una voce che potrebbe già esserci', async () => {
    const { LOCKED_DATA_PLACEHOLDER } = await import('../locked-field-guard');
    const readable = existingRecordsOf({ diagnoses: [{ code: 'CA22' }], exemptions: ['048'] }, [{ atc: 'C09AA05' }, {}]);
    assert.deepEqual([readable.diagnosisCodes, readable.exemptionCodes, readable.therapyAtc].map(set => set && [...set]), [['CA22'], ['048'], ['C09AA05']]);
    assert.deepEqual(existingRecordsOf(undefined, []).diagnosisCodes, new Set());
    const locked = existingRecordsOf({ diagnoses: LOCKED_DATA_PLACEHOLDER, exemptions: LOCKED_DATA_PLACEHOLDER }, []);
    assert.equal(locked.diagnosisCodes, null);
    assert.equal(locked.exemptionCodes, null);
    const chip = projectChips(note, matchClinicalEntry(note, catalog.index), empty, locked).find(item => item.code === 'CA22');
    assert.deepEqual(chip && [chip.state, chip.action, chip.note], ['unreadable', 'none', 'scheda non leggibile']);
    assert.match(chip?.accessibleName ?? '', /scheda non leggibile$/u);
});

function diagnosis(): SurfaceItem {
    const row = catalog.diagnosis('CA22')!;
    return { id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a01', kind: 'diagnosis', included: true, chip: 'diagnosis:' + row.uri, label: 'Broncopneumopatia cronica ostruttiva',
        code: row.code, description: row.title, canonicalUri: row.uri, datasetSnapshotId: 'sha256:' + manifest.sha256 };
}

test('il riduttore non duplica, deseleziona senza cancellare e ricorda gli scarti', () => {
    const item = diagnosis();
    let state = draftItemsReducer(empty, { type: 'accept', item });
    assert.equal(draftItemsReducer(state, { type: 'accept', item: { ...item, id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a02' } }), state);
    state = draftItemsReducer(state, { type: 'toggle', id: item.id });
    assert.deepEqual(includedItems(state.items), []);
    assert.equal(state.items.length, 1);
    state = draftItemsReducer(state, { type: 'dismiss', chip: 'x' });
    assert.equal(draftItemsReducer(state, { type: 'dismiss', chip: 'x' }), state);
    assert.deepEqual(draftItemsReducer(state, { type: 'remove', id: item.id }).items, []);
});

test('la bozza diventa un VisitDraft con i soli elementi scelti, accettato dal contratto dopo la preparazione', async () => {
    const therapy: SurfaceItem = { id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a03', kind: 'therapy', included: true, reported: true, label: 'Tiotropio', aic: '035668019',
        drugName: 'SPIRIVA', atc: 'R03BB04', catalogVersion: 'sintetica', catalogSha256: 'a'.repeat(64), dosage: '  1 inalazione al mattino ' };
    const exemption: SurfaceItem = { id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a04', kind: 'exemption', included: false, label: 'Esenzione', code: '024',
        description: 'Sintetica', catalogUpdatedAt: null, startDate: '2026-12-03' };
    const draft = toVisitDraft({ entryAttempt: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a05', patientId: 'p', ambulatoryId: 'a', expectedVersion: 3,
        entry: { type: 'visit', date: '2026-12-03T09:00:00.000Z', setting: 'ambulatory', title: 'Visita ambulatoriale', content: '<p>Nota</p>' } },
    [diagnosis(), therapy, exemption]);
    assert.deepEqual(draft.items.map(item => item.kind), ['diagnosis', 'therapy']);
    assert.ok(draft.items[1] && 'reported' in draft.items[1] && draft.items[1].reported);
    assert.equal((draft.items[1] as { dosage: string }).dosage, '1 inalazione al mattino');
    assert.equal('label' in draft.items[0], false);
    assert.equal('attachmentIds' in draft, false);
    const { prepareVisitCommit } = await import('../visit-commit-prepare');
    const { encryptData, generateMasterKey } = await import('../security/security');
    const key = await generateMasterKey();
    const seal = async (value: unknown) => { const { iv, data } = await encryptData(value, key); return `ENC:${iv}:${data}`; };
    const command = await prepareVisitCommit(draft, { id: 'p', version: 3, diagnoses: [], exemptions: [] }, seal);
    assert.equal(visitCommitSchema.safeParse(command).success, true);
});

test('il richiamo vaccinale entra nella bozza, si serializza e produce un comando visit-commit valido', async () => {
    const checkup: SurfaceItem = {
        id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a09',
        kind: 'checkup',
        included: true,
        label: 'Richiamo vaccino: herpes zoster',
        title: 'Richiamo vaccino: herpes zoster',
        followUpDate: '2027-02-28',
        dose: '1',
    };
    const once = draftItemsReducer(empty, { type: 'accept', item: checkup });
    assert.equal(draftItemsReducer(once, { type: 'accept', item: { ...checkup, id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a10' } }), once);
    assert.deepEqual(parseDraftItems(once.items, []).items, [checkup]);
    assert.throws(() => parseDraftItems([{ ...checkup, followUpDate: '28/02/2027' }], []));
    const draft = toVisitDraft({
        entryAttempt: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a11',
        patientId: 'p',
        ambulatoryId: 'a',
        expectedVersion: 3,
        entry: { type: 'visit', date: '2026-12-03T09:00:00.000Z', setting: 'ambulatory', title: 'Visita ambulatoriale', content: '<p>Vaccinazione: herpes zoster; dose 1; richiamo dal 28/02/2027</p>' },
    }, once.items);
    assert.equal(draft.items.length, 1);
    const item = draft.items[0];
    assert.ok(item && item.kind === 'checkup');
    assert.equal(item.title, 'Richiamo vaccino: herpes zoster');
    assert.equal(item.notes, 'Dopo la dose 1 del 03/12/2026');
    assert.match(item.date, /^2027-02-28T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    const { prepareVisitCommit } = await import('../visit-commit-prepare');
    const { encryptData, generateMasterKey } = await import('../security/security');
    const key = await generateMasterKey();
    const seal = async (value: unknown) => { const { iv, data } = await encryptData(value, key); return `ENC:${iv}:${data}`; };
    const command = await prepareVisitCommit(draft, { id: 'p', version: 3, diagnoses: [], exemptions: [] }, seal);
    assert.equal(visitCommitSchema.safeParse(command).success, true);
});
