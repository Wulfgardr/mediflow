import type { Page, TestInfo } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { syntheticMicrophone, syntheticPatient, wavAudio } from './local-voice-utils';

const enabled = process.env.E2E_LOCAL_VOICE_REAL === '1' && process.platform === 'darwin'
    && Boolean(process.env.MEDIFLOW_LOCAL_VOICE_URL && process.env.MEDIFLOW_LOCAL_VOICE_SECRET);
test.skip(!enabled, 'Mac only: needs mediflow-voice with the installed model (E2E_LOCAL_VOICE_REAL=1).');
test.describe.configure({ mode: 'serial', retries: 0 });
test.use({ permissions: ['microphone'] });
const pin = '314159';
const VOICES = { M: 'Eddy (Italian (Italy))', P: 'Grandma (Italian (Italy))' } as const;

function spoken(turns: Array<[keyof typeof VOICES, string]>): { pcm16k: string; seconds: number } {
    const work = mkdtempSync(path.join(tmpdir(), 'mediflow-voice-say-'));
    const pieces: Buffer[] = [];
    try {
        turns.forEach(([role, text], index) => {
            const aiff = path.join(work, `${index}.aiff`), wav = path.join(work, `${index}.wav`);
            if (spawnSync('/usr/bin/say', ['-v', VOICES[role], '-r', '175', '-o', aiff, text]).status !== 0) throw new Error('say failed');
            if (spawnSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav]).status !== 0) throw new Error('afconvert failed');
            const file = readFileSync(wav);
            const data = file.indexOf('data');
            pieces.push(file.subarray(data + 8), Buffer.alloc(16_000 * 2 * 0.7));
        });
    } finally { rmSync(work, { recursive: true, force: true }); }
    const pcm = Buffer.concat([Buffer.alloc(16_000), ...pieces]);
    return { pcm16k: pcm.toString('base64'), seconds: pcm.length / 2 / 16_000 };
}

async function capture(info: TestInfo, page: Page, name: string) {
    const target = info.outputPath(name);
    await page.screenshot({ path: target });
    await info.attach(name, { path: target, contentType: 'image/png' });
}

async function recordAll(page: Page, info: TestInfo, seconds: number) {
    const recorder = page.getByTestId('local-voice-recorder');
    const clicked = Date.now();
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    await expect(recorder.getByText('Avvio della trascrizione…')).toBeVisible({ timeout: 10_000 });
    await expect(recorder.getByTestId('local-voice-indicator')).toContainText('In registrazione', { timeout: 240_000 });
    const loading = (Date.now() - clicked) / 1000;
    await info.attach('avvio-secondi.txt', { body: String(loading), contentType: 'text/plain' });
    await page.waitForTimeout(Math.max(0, seconds - loading) * 1000 + 3_000);
    await recorder.getByRole('button', { name: 'Termina' }).click();
    const review = recorder.getByTestId('local-voice-review');
    await expect(review).toBeVisible({ timeout: 150_000 });
    return review;
}

test('servizio vero: visita a due voci sintetiche dalla scheda, testo attribuito nella nota', async ({ page }, info) => {
    test.setTimeout(600_000);
    const visit = spoken([
        ['M', 'Buongiorno, come è andata la pressione questo mese?'],
        ['P', 'Abbastanza bene, dottore. Prendo il ramipril cinque milligrammi ogni mattina.'],
        ['M', 'Ha avuto mal di testa o capogiri?'],
        ['P', 'No, nessun capogiro. Solo un po di stanchezza la sera.'],
        ['M', 'Bene, continuiamo così e ci rivediamo fra tre mesi.'],
    ]);
    await syntheticMicrophone(page, { pcm16k: visit.pcm16k });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Ascolto');
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    await page.getByRole('link', { name: 'Registra la visita' }).click();
    const review = await recordAll(page, info, visit.seconds);
    const text = await review.inputValue();
    await info.attach('trascrizione-visita.txt', { body: text, contentType: 'text/plain' });
    await capture(info, page, 'vero-1-testo-da-rivedere.png');
    expect(text).toMatch(/^Medico: /mu);
    expect(text).toMatch(/^Paziente: /mu);
    expect(text.toLowerCase()).toContain('pressione');
    expect(text.toLowerCase()).toContain('capogir');
    await page.getByTestId('local-voice-take').click();
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText('pressione');
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(page.getByText(/^Registrata alle/u)).toBeVisible({ timeout: 30_000 });
    await capture(info, page, 'vero-2-registrata.png');
});

test('servizio vero: prima visita detta, proposte d’anagrafica dalla trascrizione', async ({ page }, info) => {
    test.setTimeout(600_000);
    const visit = spoken([
        ['M', 'Buongiorno, è la prima volta da me. Mi dice cognome e nome?'],
        ['P', 'Mi chiamo Anna Bianchi. Sono nata il 12 marzo 1951.'],
        ['M', 'Grazie. Che farmaci prende?'],
        ['P', 'Prendo la metformina mille milligrammi due volte al giorno.'],
    ]);
    await syntheticMicrophone(page, { pcm16k: visit.pcm16k });
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const review = await recordAll(page, info, visit.seconds);
    const text = await review.inputValue();
    await info.attach('trascrizione-prima-visita.txt', { body: text, contentType: 'text/plain' });
    await capture(info, page, 'vero-3-prima-visita-da-rivedere.png');
    await page.getByRole('button', { name: 'Usa per la nuova scheda' }).click();
    const group = page.getByTestId('dossier-import').getByTestId('dossier-group');
    await expect(group.getByTestId('dossier-source')).toHaveCount(1, { timeout: 120_000 });
    await capture(info, page, 'vero-4-fonte-nel-motore.png');
    const create = group.getByTestId('dossier-new-patient').getByTestId('patient-document-create');
    await expect(create.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 30_000 });
    const proposals = create.getByTestId('patient-document-dossier-proposals');
    await expect(proposals).toContainText('Bianchi');
    await expect(proposals).toContainText('Anna');
    await expect(proposals).toContainText('12 marzo 1951');
    await capture(info, page, 'vero-5-proposte.png');
});

for (const target of ['una scheda esistente', 'la prima visita', 'un’altra persona']) test('servizio vero, registrazione differita per ' + target, async ({ page }, info) => {
    const first = target === 'la prima visita';
    test.setTimeout(180_000);
    const visit = spoken([
        ['M', 'Buongiorno, come sta oggi? Mi ricorda il suo nome?'],
        ['P', 'Mi chiamo Anna Bianchi. Sono nata il dodici marzo del millenovecentocinquantuno.'],
        ['M', 'Che farmaci prende? Ha ancora capogiri?'],
        ['P', 'Non ho più capogiri. Prendo il ramipril da cinque milligrammi al mattino.'],
        ['M', 'La pressione è centoventi su ottanta. Non cambiamo la terapia.'],
    ]);
    await bootstrapUnlockedSession(page, pin);
    const path = first ? '/patients/new#registrazione' : '/patients/' + (target === 'un’altra persona'
        ? await syntheticPatient(page, 'Differita') : await syntheticPatient(page, 'Bianchi', 'Anna', '1951-03-12')) + '/modules?voce=nuova#registrazione';
    await openUnlockedDocument(page, path, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    const started = performance.now();
    const steps: object[] = [];
    page.on('response', async response => {
        const path = new URL(response.url()).pathname;
        if (!path.startsWith('/api/local-voice')) return;
        const { state, acceptedSamples, nextSequence, sequence, limitReached, fault, error } = await response.json().catch(() => ({}));
        steps.push({ ms: Math.round(performance.now() - started), method: response.request().method(), status: response.status(),
            state, acceptedSamples, nextSequence, sequence, limitReached, fault, error });
    });
    await recorder.getByTestId('recorded-audio').setInputFiles(wavAudio(Buffer.from(visit.pcm16k, 'base64')));
    const review = recorder.getByTestId('local-voice-review');
    await expect(review.or(recorder.getByRole('alert')).first()).toBeVisible({ timeout: 120_000 });
    await info.attach('passaggi.json', { body: JSON.stringify(steps), contentType: 'application/json' });
    await expect(review, JSON.stringify(steps)).toBeVisible({ timeout: 1_000 });
    const text = await review.inputValue();
    const metrics = info.outputPath('file-locale.json');
    writeFileSync(metrics, JSON.stringify({ seconds: visit.seconds, ms: Math.round(performance.now() - started), text, steps }));
    await info.attach('file-locale.json', { path: metrics, contentType: 'application/json' });
    expect(steps).toContainEqual(expect.objectContaining({ state: 'review', acceptedSamples: Math.round(visit.seconds * 16_000) }));
    expect(text).toMatch(/Bianchi/iu);
    expect(text).toMatch(/capogir/iu);
    expect(text).toMatch(/pressione/iu);
    expect(text).toMatch(/ramipril da 5 (mg|milligrammi)\b/iu);
    expect(text).toMatch(/non ho più capogiri/iu);
    await recorder.getByLabel(first ? 'Data della visita' : 'Data e ora della visita', { exact: true }).fill(first ? '2025-03-04' : '2025-03-04T15:30');
    await capture(info, page, 'file-vero.png');
    if (target === 'un’altra persona') {
        await expect(recorder.getByTestId('local-voice-take')).toBeDisabled();
        await expect(recorder.getByRole('button', { name: 'Prepara per la chat' })).toBeDisabled();
        const conflict = recorder.getByTestId('voice-identity');
        await expect(conflict).toContainText('Bianchi');
        await expect(conflict).toContainText('Differita Voce');
        await conflict.scrollIntoViewIfNeeded();
        await capture(info, page, 'file-identita-diversa.png');
        await recorder.getByRole('button', { name: 'Scarta', exact: true }).click();
        await page.getByRole('dialog', { name: 'Scartare la registrazione?' }).getByRole('button', { name: 'Scarta' }).click();
        await expect(review).toHaveCount(0);
        await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).not.toContainText(/Bianchi|120 su 80/iu);
        return;
    }
    await expect(recorder.getByTestId('voice-identity')).toHaveCount(0);
    await recorder.getByTestId('local-voice-take').click();
    if (first) {
        await expect(page.getByTestId('dossier-source')).toContainText('prima-visita-2025-03-04.pdf', { timeout: 60_000 });
        const create = page.getByTestId('dossier-new-patient').getByTestId('patient-document-create');
        await expect(create.locator('pre')).toContainText(/\n\nPaziente: Mi chiamo/u);
        const proposals = create.getByTestId('patient-document-dossier-proposals');
        await expect(proposals).toContainText('Bianchi', { timeout: 30_000 });
        await expect(proposals).toContainText('Anna');
        await expect(proposals.getByText('12/03/1951', { exact: true })).toBeVisible();
        await expect(proposals.getByText('Bianchi', { exact: true })).toBeVisible();
        await expect(create.getByLabel('Cognome', { exact: true })).toHaveValue('');
        await capture(info, page, 'file-proposte.png');
        await proposals.getByRole('button', { name: 'Usa tutte le proposte' }).click();
        await expect(create.getByLabel('Cognome', { exact: true })).toHaveValue('Bianchi');
        await expect(create.getByLabel('Nome', { exact: true })).toHaveValue('Anna');
        await expect(create.getByLabel('Data di nascita', { exact: true })).toHaveValue('1951-03-12');
    } else {
        await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText(/pressione/iu);
        await expect(page.getByLabel('Data e ora della voce clinica')).toHaveValue('2025-03-04T15:30');
    }
});
