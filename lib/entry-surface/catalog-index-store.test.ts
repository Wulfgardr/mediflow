import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createClinicalEntryIndex, matchClinicalEntry } from '../clinical-entry-matcher';
import { parseWhoTabulation } from '../reference-data/icd11-embedded-parser';
import { createClinicalEntryCatalogStore, type CatalogIndexState } from './catalog-index-store';
import { addClinicalEntryDiagnoses, buildClinicalEntryCatalog } from './catalog-payload';
import type { ClinicalEntryCatalogPayload, ClinicalEntryDiagnosesPayload } from './catalog-payload';

const CATALOGS = '/api/clinical-entry/catalogs';
const DIAGNOSES = CATALOGS + '?part=diagnoses';
const catalogs: ClinicalEntryCatalogPayload = {
    drugs: [{ aic: '027161052', name: 'TRIATEC', activePrinciple: 'RAMIPRIL', atc: 'C09AA05' }],
    drugCatalog: { version: 'sintetica', sha256: 'a'.repeat(64) },
    prosthetics: [], prostheticsRevision: 'b'.repeat(64), exemptions: [], scales: [],
};
const manifest = JSON.parse(readFileSync('assets/reference-data/icd11/manifest.json', 'utf8'));
const who = parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip'), manifest);
const icd: ClinicalEntryDiagnosesPayload = {
    diagnoses: who.entries.filter(entry => entry.code === 'CA22').map(({ code, uri, title }) => ({ code, uri, title })),
    diagnosisSnapshot: 'sha256:' + manifest.sha256,
};

function archive(replies: Record<string, () => Response> = {}) {
    const requests: string[] = [];
    const store = createClinicalEntryCatalogStore(async url => {
        requests.push(String(url));
        return (replies[String(url)] ?? (() => Response.json(url === DIAGNOSES ? icd : catalogs)))();
    });
    const settled = async (accept: (state: CatalogIndexState) => boolean) => {
        for (let attempt = 0; attempt < 200 && !accept(store.read()); attempt++) await wait(5);
        const state = store.read();
        assert.ok(accept(state), JSON.stringify({ status: state.status, requests }));
        return state;
    };
    const ready = async (diagnoses: string) => {
        const state = await settled(current => current.status === 'ready' && current.diagnoses === diagnoses);
        assert.equal(state.status, 'ready');
        return state as CatalogIndexState & { status: 'ready' };
    };
    return { store, requests, settled, ready };
}

const codes = (state: CatalogIndexState & { status: 'ready' }, text: string) => matchClinicalEntry(text, state.catalog.index).candidates.map(entry => entry.code);

test('la bozza attivata legge i cataloghi senza ICD-11 e una diagnosi richiesta lo aggiunge con una sola lettura', async () => {
    const { store, requests, ready } = archive();
    store.load();
    store.load();
    const generic = await ready('idle');
    assert.deepEqual(requests, [CATALOGS]);
    assert.deepEqual(codes(generic, 'BPCO, prosegue ramipril.'), ['C09AA05']);
    assert.equal(generic.catalog.diagnosisSnapshot, null);

    let published = 0;
    store.subscribe(() => { published++; });
    store.loadDiagnoses();
    store.loadDiagnoses();
    assert.equal(published, 0);
    const complete = await ready('ready');
    assert.deepEqual(requests, [CATALOGS, DIAGNOSES]);
    assert.deepEqual(codes(complete, 'BPCO, prosegue ramipril.'), ['CA22', 'C09AA05']);
    assert.equal(complete.catalog.diagnosisSnapshot, icd.diagnosisSnapshot);
    assert.deepEqual(codes(generic, 'BPCO, prosegue ramipril.'), ['C09AA05']);
    assert.ok(generic.catalog.index.children.has('ramipril'));
    assert.equal(complete.catalog.index.children.get('ramipril'), generic.catalog.index.children.get('ramipril'));
    assert.deepEqual(complete.catalog.diagnosis('CA22'), icd.diagnoses[0]);
    store.loadDiagnoses();
    store.load();
    await wait(20);
    assert.deepEqual(requests, [CATALOGS, DIAGNOSES]);
});

test('una diagnosi richiesta prima dei cataloghi li legge entrambi, prima quelli della bozza', async () => {
    const { store, requests, ready } = archive();
    store.loadDiagnoses();
    assert.equal(store.read().status, 'loading');
    await ready('ready');
    assert.deepEqual(requests, [CATALOGS, DIAGNOSES]);
});

test('ICD-11 non leggibile lascia pronti gli altri cataloghi e si rilegge alla richiesta successiva', async () => {
    let available = false;
    const { store, requests, ready } = archive({
        [DIAGNOSES]: () => available ? Response.json(icd) : Response.json({ code: 'INTERNAL' }, { status: 500 }),
    });
    store.loadDiagnoses();
    const failed = await ready('error');
    assert.deepEqual(codes(failed, 'BPCO, prosegue ramipril.'), ['C09AA05']);
    available = true;
    store.loadDiagnoses();
    assert.deepEqual(codes(await ready('ready'), 'BPCO'), ['CA22']);
    assert.deepEqual(requests, [CATALOGS, DIAGNOSES, DIAGNOSES]);
});

test('cataloghi non leggibili o non riconosciuti si dichiarano e si rileggono', async () => {
    let reply = () => Response.json({ code: 'INTERNAL' }, { status: 500 });
    const { store, requests, settled, ready } = archive({ [CATALOGS]: () => reply() });
    store.load();
    await settled(state => state.status === 'error');
    reply = () => Response.json({ ...catalogs, drugs: [{ aic: '' }] });
    store.load();
    await settled(state => state.status === 'error' && requests.length === 2);
    reply = () => Response.json(catalogs);
    store.load();
    await ready('idle');
    assert.deepEqual(requests, [CATALOGS, CATALOGS, CATALOGS]);
});

test('l’aggiunta delle diagnosi preserva omonimi, precedenze e termini più lunghi', () => {
    const drug = catalogs.drugs[0];
    assert.ok(drug);
    const payload = { ...catalogs, drugs: ['BPCO', 'BPCO lunga', 'RAMIPRIL'].map(name => ({ ...drug, name })) };
    const before = buildClinicalEntryCatalog(payload);
    const after = addClinicalEntryDiagnoses(before, icd);
    const whole = createClinicalEntryIndex({ ...payload, diagnoses: icd.diagnoses });
    for (const text of ['BPCO', 'nega BPCO', 'BPCO lunga', 'BPCO, ramipril']) {
        assert.deepEqual(matchClinicalEntry(text, after.index), matchClinicalEntry(text, whole));
    }
    assert.equal(matchClinicalEntry('BPCO', before.index).candidates.some(term => term.category === 'diagnosis'), false);
});
