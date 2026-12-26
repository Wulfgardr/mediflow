import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ClinicalEntry } from '../db';
import { prepareVisitCommit, type VisitDraft } from '../visit-commit-prepare';
import { toVisitDraft, visitDraftItems, type SurfaceItem } from './draft-items';
import { unregisteredChanges } from './unregistered-changes';

const entryAttempt = '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a05';
const sealed = `ENC:${'A'.repeat(16)}:`;
const date = '2026-12-25T09:30:00.000Z';
const therapy: Extract<SurfaceItem, { kind: 'therapy' }> = { id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a01', kind: 'therapy', included: true, label: 'Farmaco', aic: '000000001', drugName: 'FARMACO SINTETICO',
        dosage: ' 1 al giorno ', reported: true, catalogVersion: 'v1', catalogSha256: 'a'.repeat(64) };
const items: SurfaceItem[] = [
    therapy,
    { id: '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a02', kind: 'prosthetic', included: true, label: 'Ausilio', code: '12.22',
        selection: { entryId: 'ausilio', revision: 'b'.repeat(64) }, catalogDescription: 'Ausilio sintetico', clinicalReason: 'Motivo sintetico' },
];
const portals = [{ itemId: therapy.id, portale: 'FSE' as const, consultazione: '2026-12-24', riferimento: 'riferimento sintetico ' }];

async function registered(): Promise<ClinicalEntry> {
    const draft: VisitDraft = { ...toVisitDraft({ patientId: 'p', ambulatoryId: 'a', entryAttempt, expectedVersion: 1,
        entry: { type: 'visit', date, title: 'Visita ambulatoriale', content: '<p>Nota clinica sintetica</p>' } }, items), assessment: { mode: 'per_atti', portals } };
    const { entry } = await prepareVisitCommit(draft, { id: 'p', version: 1, diagnoses: [], exemptions: [], exemptionDetails: [] }, async value => sealed + Buffer.from(JSON.stringify(value)).toString('base64'));
    return { id: entryAttempt, patientId: 'p', type: 'visit', title: 'Visita ambulatoriale', content: '<p>Nota clinica sintetica</p>', date: new Date(date),
        createdAt: new Date(date), updatedAt: new Date(date), metadata: JSON.parse(Buffer.from(entry.metadata!.slice(sealed.length), 'base64').toString()) };
}
const same = { type: 'per_atti' as const, setting: 'ambulatory', date, items: visitDraftItems(items), portals, files: [], uploads: new Map<string, string>(), documents: [] };

test('la voce preparata e registrata senza modifiche non risulta diversa dalla bozza', async () => {
    assert.deepEqual(unregisteredChanges(await registered(), same), []);
});

test('data, posologia e portale cambiati dopo l’invio risultano non registrati', async () => {
    const changed = visitDraftItems([{ ...therapy, dosage: '2 al giorno' }, items[1]!]);
    assert.deepEqual(unregisteredChanges(await registered(), { ...same, date: '2026-12-24T09:30:00.000Z', items: changed }), ['Data e ora', 'Modifica di Terapia · FARMACO SINTETICO']);
    assert.deepEqual(unregisteredChanges(await registered(), { ...same, portals: [] }), ['Modifica di Terapia · FARMACO SINTETICO']);
});
