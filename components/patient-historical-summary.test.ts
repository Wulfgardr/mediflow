import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as insight from '../lib/patient-insight-view-model.ts';
import { element, find, flatten, mountContract, text } from './settings/settings-presentation.test-support.ts';

function renderSummary(props: Record<string, unknown>) {
    const mounted = mountContract('components/patient-historical-summary.tsx', 'PatientHistoricalSummary', {
        props,
        imports: {
            'next/dynamic': {
                default: () => (childProps: Record<string, unknown>) => element('div', childProps),
            },
            '@/components/disclosure': {
                Disclosure: (childProps: Record<string, unknown>) => element('section', childProps),
            },
            '@/lib/patient-insight-view-model': insight,
            '@/components/privacy-blur': {
                default: (childProps: Record<string, unknown>) => element('div', { ...childProps, 'data-stub': 'privacy-blur' }),
            },
        },
    });
    return mounted.render();
}

test('PatientHistoricalSummary mostra origine con data e ora quando presente', () => {
    const generatedAt = new Date(2026, 2, 3, 10, 20, 0);
    const tree = renderSummary({
        summary: '## Quadro attuale\nControllo sintetico stabile.',
        generatedAt,
        patientUpdatedAt: new Date(generatedAt.getTime() + 4_000),
        entryDates: [generatedAt],
        therapyDates: [generatedAt],
        latestObservation: { observedAt: generatedAt, createdAt: new Date(generatedAt.getTime() + 4_000) },
    });
    const section = find(tree, node => node.props['data-testid'] === 'patient-insight-historical-summary');
    const rendered = text(section);
    assert.ok(rendered.includes('Scritto da un modello il 3 marzo 2026 alle 10:20. Non si aggiorna.'), rendered);
    assert.equal(rendered.includes('Dati modificati dopo la generazione'), false);
    assert.ok(rendered.includes('Stato attuale'), rendered);
    assert.match(text(find(section, node => node.props['data-stub'] === 'privacy-blur')), /Controllo sintetico stabile/u);
    assert.equal(rendered.includes('Quadro attuale'), false);
});

test('PatientHistoricalSummary segnala la data non registrata quando assente o non valida', () => {
    const newer = new Date(2026, 5, 1, 12, 0, 0);
    for (const generatedAt of [undefined, null, 'non-una-data']) {
        const tree = renderSummary({
            summary: 'Sintesi storica sintetica.',
            generatedAt,
            patientUpdatedAt: newer,
            entryDates: [newer],
            therapyDates: [newer],
        });
        const rendered = text(tree);
        assert.ok(rendered.includes('Scritto da un modello, data non registrata. Non si aggiorna.'), rendered);
        assert.equal(rendered.includes('Dati modificati dopo la generazione'), false);
    }
});

test('PatientHistoricalSummary mostra l’avviso quando i dati della scheda sono più recenti', () => {
    const generatedAt = new Date(2026, 2, 3, 10, 20, 0);
    const newer = new Date(generatedAt.getTime() + 60_000);
    for (const override of [
        { patientUpdatedAt: newer },
        { entryDates: [newer] },
        { therapyDates: [newer] },
        { latestObservation: { observedAt: new Date(2026, 1, 1), createdAt: newer } },
    ]) {
        const tree = renderSummary({
            summary: 'Sintesi storica sintetica.',
            generatedAt,
            patientUpdatedAt: generatedAt,
            entryDates: [],
            therapyDates: [],
            latestObservation: null,
            ...override,
        });
        const rendered = text(tree);
        assert.ok(rendered.includes('Scritto da un modello il 3 marzo 2026 alle 10:20. Non si aggiorna.'), rendered);
        assert.ok(rendered.includes('Dati modificati dopo la generazione'), rendered);
    }
});

test('un riepilogo salvato che non si legge lo dice e non mostra il contenuto grezzo', () => {
    const tree = renderSummary({ summary: '{"choices":[{"message":{"content":', generatedAt: new Date(2026, 2, 3, 10, 20, 0) });
    const rendered = text(tree);
    assert.match(rendered, /non è leggibile\. Resta conservato/u);
    assert.match(rendered, /Scritto da un modello il 3 marzo 2026/u);
    assert.doesNotMatch(rendered, /choices/u);
    assert.equal(flatten(tree).some(node => node.props['data-stub'] === 'privacy-blur'), false);
});

test('PatientHistoricalSummary non monta alcun blocco senza riepilogo salvato', () => {
    for (const summary of [undefined, null, '', '   ']) {
        assert.equal(renderSummary({ summary, generatedAt: new Date(2026, 2, 3, 10, 20, 0), patientUpdatedAt: new Date(2026, 3, 1) }), null);
    }
});

test('la scheda paziente monta PatientHistoricalSummary dentro Documenti con data e calcolo di aggiornamento', () => {
    const source = readFileSync('app/patients/[id]/modules/page.tsx', 'utf8');
    const documentsBlock = source.slice(source.indexOf('id="documenti"'), source.indexOf('id="scale"'));
    assert.match(source, /import\s*\{[^}]*PatientHistoricalSummary[^}]*\}\s*from\s*['"]@\/components\/patient-historical-summary['"]/u);
    assert.match(documentsBlock, /<PatientHistoricalSummary\b/u);
    assert.match(documentsBlock, /summary=\{patient\.aiSummary\}/u);
    assert.match(documentsBlock, /generatedAt=\{patient\.aiSummaryGeneratedAt\}/u);
    assert.match(documentsBlock, /patientUpdatedAt=\{patient\.updatedAt\}/u);
    assert.match(documentsBlock, /entryDates=\{activeEntries\.map\(\(entry\) => entry\.date\)\}/u);
    assert.match(documentsBlock, /therapyDates=\{\(activeTherapies \?\? \[\]\)\.map\(\(therapy\) => therapy\.updatedAt \?\? therapy\.startDate \?\? therapy\.createdAt\)\}/u);
    assert.match(documentsBlock, /latestObservation=\{latestObservation\}/u);
});
