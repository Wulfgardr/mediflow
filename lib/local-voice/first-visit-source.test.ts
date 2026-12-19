import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstVisitSource } from './first-visit-source.ts';

test('la stessa visita mantiene l’impronta al secondo caricamento, cambiano data o testo e cambia l’originale', async t => {
    const day = new Date(2025, 2, 4, 12);
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2025, 2, 5, 10) });
    const text = 'Paziente: Mi chiamo Xone Zsample.\nMedico: Buongiorno.';
    const first = await firstVisitSource(text, day);
    t.mock.timers.tick(90_000);
    const repeated = await firstVisitSource(text, day);
    assert.deepEqual(await first.bytes(), await repeated.bytes());
    assert.notDeepEqual(await first.bytes(), await (await firstVisitSource(text, new Date(2025, 2, 5, 12))).bytes());
    assert.notDeepEqual(await first.bytes(), await (await firstVisitSource('Altra visita.', day)).bytes());
});
