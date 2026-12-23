import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ClinicalEntry } from '@/lib/db';
import { projectPatientSummary, type PatientSummary, type PatientSummaryInput } from '@/lib/patient-summary';
import { projectVisitReference } from '@/lib/patient-therapy-changes';

registerHooks({
    load: (url, context, next) => url.endsWith('.module.css')
        ? { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' } : next(url, context),
});

const patientId = 'persona inventata', readAt = new Date('2026-11-28T12:00:00Z'), before = new Date('2026-11-10T12:00:00Z'), after = new Date('2026-11-20T12:00:00Z');
const visit: ClinicalEntry = { id: 'visita', patientId, type: 'visit', title: 'Visita', content: 'Testo', date: before, createdAt: before, updatedAt: before };
const summary = (overrides: Partial<PatientSummaryInput> = {}) => projectPatientSummary({
    patient: { id: patientId, allergies: ['Iodio', 'Lattice', 'Nichel'].map(substance => ({ substance })), diagnoses: [{ id: 'uno', sourceEntryId: 'visita', code: 'X01', description: 'Problema', system: 'ICD-10', date: before }] },
    reference: projectVisitReference(patientId, [visit], readAt), readAt, entries: [visit], therapies: [], observations: [], checkups: [], servicePrescriptions: [], servicePrescriptionItems: [], prostheticPrescriptions: [],
    attachments: [{ id: 'lettera/1', patientId, name: 'Lettera.pdf', type: 'application/pdf', size: 1, path: 'uploads/lettera.pdf', createdAt: after }], ...overrides,
});
const draw = async (shown: PatientSummary | undefined, open: (() => void) | { sheet: string }) => {
    const [{ PrivacyProvider }, { PatientFiveLines }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-five-lines')]);
    return renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientFiveLines, { summary: shown, open })));
};
const text = (html: string) => html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
const line = (html: string, name: string) => html.split('<div role="group" ').find(part => part.startsWith(`aria-label="${name}"`)) ?? '';

test('nella coda ogni voce porta alla sua fonte nella scheda: sezione, documento o voce del diario', async () => {
    const html = await draw(summary(), { sheet: '/patients/p/modules' });
    assert.equal(html.match(/role="group"/gu)?.length, 5);
    assert.match(line(html, 'Da sapere subito'), /href="\/patients\/p\/modules#identita"/u);
    assert.match(line(html, 'Da sapere subito'), /href="\/patients\/p\/modules\?voce=visita"/u);
    assert.match(line(html, 'Cambiato dall’ultima visita'), /href="\/patients\/p\/modules\?documento=lettera%2F1"/u);
    assert.doesNotMatch(html, /<button/u);
});

test('la riga conta le voci nascoste, nomina le allergie e le tiene apribili sul posto', async () => {
    const known = line(await draw(summary(), () => {}), 'Da sapere subito');
    assert.match(known, /<summary[^>]*>\+2, di cui 1 allergia<\/summary>/u);
    assert.match(known.slice(known.indexOf('</summary>')), /Nichel/u);
    assert.doesNotMatch(known.slice(0, known.indexOf('<details')), /Nichel/u);
});

test('in lettura e con una sezione non letta non compare mai un «nessuna»', async () => {
    assert.equal(text(await draw(undefined, () => {})).trim(), 'Lettura della scheda…');
    const html = await draw(summary({ attachments: null, observations: null, therapies: null }), () => {});
    assert.match(line(html, 'Da chiarire'), /Terapie non lette.*Documenti non letti/u);
    assert.match(line(html, 'Cambiato dall’ultima visita'), /Parametri non letti/u);
    for (const name of ['Da chiarire', 'Cambiato dall’ultima visita']) assert.doesNotMatch(text(line(html, name)), /nessun/iu);
    assert.match(line(await draw(summary({ attachments: [] }), () => {}), 'Cambiato dall’ultima visita'), /Nessun cambiamento in terapie, parametri e documenti\./u);
});
