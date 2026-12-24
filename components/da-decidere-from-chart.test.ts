import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { summaryInFiveLines } from '@/lib/patient-summary-lines';

registerHooks({
    load: (url, context, next) => url.endsWith('.module.css')
        ? { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' } : next(url, context),
});

const patientId = 'persona', visitId = 'visita-in-coda';
const visit = (id: string, createdAt: string, provenance: Record<string, unknown>) => ({ id, patientId, type: 'visit', title: 'Visita', content: 'Testo', date: createdAt, createdAt, updatedAt: createdAt, metadata: { provenance } });

const empty: Record<string, unknown> = Object.fromEntries(['entries', 'therapies', 'observations', 'checkups', 'attachments', 'service-prescriptions', 'service-prescription-items', 'prosthetic-prescriptions'].map(name => [name, []]));

async function read(context: TestContext, answers: Record<string, unknown>, refusal = 500) {
    context.mock.method(globalThis, 'fetch', async (input: string) => {
        const path = input.split('?')[0]!.replace('/api/', '');
        return answers[path] ? Response.json(answers[path]) : new Response('{}', { status: refusal });
    });
    const { readSummary } = await import('@/app/da-decidere/from-chart');
    return summaryInFiveLines(await readSummary(patientId, visitId));
}

test('una visita chiusa non monta la lettura della scheda', async () => {
    const { FromChart } = await import('@/app/da-decidere/from-chart');
    const draw = (open: boolean) => renderToStaticMarkup(createElement(FromChart, { patientId, visitId, open, onOpenChange: () => {} }));
    assert.doesNotMatch(draw(false), /Lettura della scheda/u);
    assert.match(draw(true), /Lettura della scheda/u);
});

for (const [refusal, name] of [[500, 'se falliscono tutte le sezioni'], [401, 'se la sessione scade durante la lettura']] as const) test(name + ' la scheda resta leggibile e ogni riga dice che cosa manca', async context => {
    const lines = await read(context, { ['patients/' + patientId]: { id: patientId, allergies: null, diagnoses: [] } }, refusal);
    assert.deepEqual(lines.map(line => line.unread.map(row => row.title)), [
        ['Terapie non lette', 'Documenti non letti'], ['Ausili non letti', 'Terapie non lette'],
        ['Diario non letto', 'Terapie non lette', 'Parametri non letti', 'Documenti non letti', 'Prestazioni non lette'], ['Parametri non letti', 'Prestazioni non lette'],
        ['Terapie non lette', 'Parametri non letti', 'Controlli non letti', 'Documenti non letti', 'Prestazioni non lette'],
    ]);
});

test('se non si leggono le sole voci delle prestazioni la riga lo dice e non nega i referti', async context => {
    const lines = await read(context, { ...empty, ['patients/' + patientId]: { id: patientId, diagnoses: [] }, 'service-prescription-items': undefined });
    assert.deepEqual(lines.filter(line => line.unread.some(row => row.title === 'Prestazioni non lette')).map(line => [line.id, line.empty]), [['cambiato', null], ['risultati', null], ['in_sospeso', null]]);
});

test('la voce scritta da questa visita non diventa l’ultima visita di confronto', async context => {
    const lines = await read(context, { ...empty, ['patients/' + patientId]: { id: patientId, diagnoses: [] },
        therapies: [{ id: 'nuova', patientId, drugName: 'Farmaco', dosage: '1', status: 'active', version: 1, createdAt: '2026-11-15T12:00:00Z', startDate: '2026-11-15T12:00:00Z' }],
        entries: [visit('precedente', '2026-11-10T12:00:00Z', {}), visit('questa', '2026-11-20T12:00:00Z', { visitId })] });
    assert.deepEqual(lines.find(line => line.id === 'cambiato')?.shown.map(row => row.title), ['Farmaco']);
});

test('se non si legge la scheda la lettura fallisce per intero, senza righe parziali', async context => {
    await assert.rejects(read(context, {}));
});
