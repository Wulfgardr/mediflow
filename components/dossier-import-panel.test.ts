import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PrivacyProvider } from './privacy-provider';
import type { DossierDraftSource, DossierPatient } from '../lib/document-dossier-session';

type PickerProps = { id: string; label: string; patients: readonly DossierPatient[]; value: string; disabled: boolean; onChange: (value: string) => void };
type Panel = {
    groupTitle: (key: string, sources: Pick<DossierDraftSource, 'prepared'>[]) => string;
    pickablePatients: (patients: readonly DossierPatient[], query: string, value: string) => readonly DossierPatient[];
    PatientPicker: (props: PickerProps) => ReactElement;
};

function isPanel(value: unknown): value is Panel {
    return typeof value === 'object' && value !== null && 'groupTitle' in value && 'pickablePatients' in value && 'PatientPicker' in value;
}

function loadPanel(): Panel {
    const panelPath = '/components/dossier-import-panel.tsx';
    const stub = 'data:text/javascript,export%20default%20%7B%7D';
    const unrelated = new Set(['@/lib/db', '@/lib/document-dossier-ports', '@/components/security-provider',
        '@/components/dossier-batch-patients', '@/lib/dossier-batch-patient-client',
        '@/components/patient-document-create', '@/components/first-visit-recorder', '@/components/dossier-backup-proposal', '@/components/kree8/kree8-workspace-shell', './patient-bulk-import-panel.module.css']);
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier.endsWith('.module.css') || (context.parentURL?.endsWith(panelPath) && unrelated.has(specifier))) return { url: stub, shortCircuit: true };
            return next(specifier, context);
        },
        load(url, context, next) {
            if (url === stub) return { format: 'commonjs', source: 'module.exports = {};', shortCircuit: true };
            const loaded = next(url, context);
            if (url.endsWith(panelPath)) return { ...loaded, source: `${String(loaded.source)}\nObject.assign(exports, { groupTitle, pickablePatients, PatientPicker });` };
            return loaded;
        },
    });
    try {
        const panel: unknown = createRequire(import.meta.url)('./dossier-import-panel.tsx');
        assert.ok(isPanel(panel));
        return panel;
    } finally {
        hooks.deregister();
    }
}

const patient = (id: string, lastName: string, firstName: string, taxCode: string): DossierPatient =>
    ({ id, lastName, firstName, taxCode, birthDate: '1980-01-01', diagnoses: [], exemptions: [] });
const patients = [
    patient('p1', 'Casoqag', 'Nomeq', demoIdentifier(149)),
    patient('p2', 'Esempio', 'Qax', demoIdentifier(129)),
    patient('p3', 'Esempio', 'Nomeg', demoIdentifier(144)),
];

test('il titolo del gruppo distingue gli omonimi anche se il JSON mostra la stessa data', () => {
    const { groupTitle } = loadPanel();
    const prepared = { patient: null, patientLabel: 'Zcase Xdemo · 1980-01-01', notes: [], facts: 0 };
    const titles = ['1980-01-01', '1985-12-10'].map(date => groupTitle(`nome:zcase|xdemo|${date}`,
        [{ prepared: { ...prepared, groupLabel: `Zcase Xdemo · ${date}` } }]));
    assert.deepEqual(titles, ['Zcase Xdemo · 1980-01-01', 'Zcase Xdemo · 1985-12-10']);
});

test('il selettore pazienti filtra per cognome, nome e codice fiscale senza perdere la scheda scelta', () => {
    const { pickablePatients } = loadPanel();
    const ids = (query: string, value = '') => pickablePatients(patients, query, value).map((item) => item.id);
    assert.deepEqual(ids(''), ['p1', 'p2', 'p3']);
    assert.deepEqual(ids('esempio'), ['p2', 'p3']);
    assert.deepEqual(ids('qax esempio'), ['p2']);
    assert.deepEqual(ids(demoIdentifier(144).slice(0, 6).toLowerCase()), ['p3']);
    assert.deepEqual(ids('nessuno'), []);
    assert.deepEqual(ids('casoqag', 'p3'), ['p1', 'p3']);
});

test('il selettore pazienti tiene etichetta, ricerca ed elenco accessibili', () => {
    const { PatientPicker } = loadPanel();
    const html = renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientPicker,
        { id: 'scelta', label: 'Scheda di destinazione', patients, value: 'p2', disabled: false, onChange: () => undefined })));
    assert.match(html, /<label for="scelta-search">Cerca per cognome, nome o codice fiscale<\/label><input id="scelta-search" type="search"/u);
    assert.match(html, /<label for="scelta">Scheda di destinazione<\/label><span class="grid"><select[^>]*id="scelta"[^>]*>/u);
    assert.match(html, /<option value="">Scegli una scheda<\/option><option value="p1">/u);
    assert.match(html, /<option value="p2" selected="">/u);
});

test('il gruppo avvisa dei documenti già noti e importa solo i nuovi', () => {
    const source = fs.readFileSync(new URL('./dossier-import-panel.tsx', import.meta.url), 'utf8');
    assert.match(source, /const effectiveGroup = markImportedSources\(confirmedGroup, known\[linked\]\);/u);
    assert.match(source, /role="alert" data-testid="dossier-known"><strong>ATTENZIONE: stai importando documenti già noti\.<\/strong>/u);
    assert.match(source, /'Tutti i \{count\} documenti sono già presenti in cartella: nulla da importare\.'/u);
    assert.match(source, /'Importa solo 1 nuovo documento', 'Importa solo i \{count\} nuovi documenti'/u);
    assert.match(source, /Scheda già presente trovata: /u);
    assert.match(source, /Nessuna scheda trovata per questo paziente\./u);
    assert.doesNotMatch(source, /Aggiorna elenco schede/u);
});
