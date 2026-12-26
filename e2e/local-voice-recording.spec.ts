import type { Page, TestInfo } from '@playwright/test';
import { randomBytes } from 'node:crypto';

import { expect, test } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, lockAllTabsAndSignIn, openPatientSection, openUnlockedDocument } from './utils';
import { liveSyntheticTracks, syntheticMicrophone, syntheticPatient, wavAudio } from './local-voice-utils';
import { startFakeLocalVoice } from '../lib/local-voice/fake-service.test-support';
import { randomSyntheticTaxCode } from '../lib/patient-identity.test-support';
import { taxCodeBirthDetails } from '../lib/patient-identity';

test.describe.configure({ mode: 'serial', retries: 0 });
const pin = '314159';
const TONE_HZ = 440;

const secret = randomBytes(32).toString('hex');
let port = 0;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;
test.use({ permissions: ['microphone'] });

const VISIT = [
    { speaker: 'doctor' as const, text: 'Buongiorno, come va la pressione in questi giorni?' },
    { speaker: 'patient' as const, text: 'Bene, prendo il Ramipli ogni mattina.' },
    { speaker: 'doctor' as const, text: 'Continuiamo così e ci rivediamo fra tre mesi.' },
];
let fake: Awaited<ReturnType<typeof startFakeLocalVoice>> | null = null;
const service = () => { if (!fake) throw new Error('Synthetic voice service not running'); return fake; };
async function startService(model: 'ready' | 'missing' = 'ready', lines = VISIT) {
    await fake?.close();
    fake = await startFakeLocalVoice({ secret, port, model, lines, drugSuggestions: [{ original: 'Ramipli', replacement: 'Ramipril' }] });
    port = Number(new URL(fake.url).port);
}

test.beforeAll(async () => {
    await startService();
    process.env.MEDIFLOW_LOCAL_VOICE_URL = service().url;
});

test.afterAll(async () => {
    await fake?.close();
    delete process.env.MEDIFLOW_LOCAL_VOICE_URL;
    delete process.env.MEDIFLOW_LOCAL_VOICE_SECRET;
});

async function capture(info: TestInfo, page: Page, name: string) {
    const target = info.outputPath(name);
    await page.screenshot({ fullPage: true, path: target });
    await info.attach(name, { path: target, contentType: 'image/png' });
}

function dominantFrequency(samples: Int16Array, rate: number): number {
    const first = samples.findIndex(sample => sample !== 0);
    if (first < 0) return 0;
    const last = samples.findLastIndex(sample => sample !== 0);
    let crossings = 0;
    for (let index = first + 1; index <= last; index += 1) {
        if ((samples[index - 1] < 0) !== (samples[index] < 0)) crossings += 1;
    }
    return crossings / 2 / ((last - first + 1) / rate);
}

async function browserKeepsNoText(page: Page, words: string[]) {
    const found = await page.evaluate(async (needles) => {
        const values = [...Object.values(localStorage), ...Object.values(sessionStorage)].join('\n');
        const databases = 'databases' in indexedDB ? (await indexedDB.databases()).map((item) => item.name ?? '') : [];
        const caches = 'caches' in window ? await window.caches.keys() : [];
        return { plain: needles.filter((needle) => values.includes(needle)), databases, caches };
    }, words);
    expect(found.plain).toEqual([]);
    expect(found.caches).toEqual([]);
    expect(found.databases.filter((name) => /voce|voice|audio/iu.test(name))).toEqual([]);
}

async function recordUntilReview(page: Page, recorder: ReturnType<Page['getByTestId']>, withPause: boolean) {
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    const indicator = recorder.getByTestId('local-voice-indicator');
    await expect(indicator).toContainText('In registrazione', { timeout: 15_000 });
    await expect.poll(() => service().state.blocks.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
    if (withPause) {
        await recorder.getByRole('button', { name: 'Pausa' }).click();
        await expect(indicator).toContainText('In pausa');
        await expect.poll(() => service().state.session?.state).toBe('paused');
        await expect.poll(() => service().pending()).toBe(0);
        const paused = service().state.blocks.length;
        await recorder.getByRole('button', { name: 'Riprendi' }).click();
        await expect(indicator).toContainText('In registrazione');
        await expect.poll(() => service().state.blocks.length, { timeout: 15_000 }).toBeGreaterThan(paused + 1);
    }
    await recorder.getByRole('button', { name: 'Termina' }).click();
    await expect(recorder.getByTestId('local-voice-review')).toBeVisible({ timeout: 15_000 });
    await expect(indicator).toContainText('Ferma');
}

test('dalla scheda: registro una visita a due voci, pausa, ripresa, fine, rileggo e porto il testo nella nota', async ({ page }, info) => {
    test.setTimeout(180_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Ascolto');
    const voiceReads: string[] = [];
    page.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/api/local-voice')) voiceReads.push(request.url()); });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    const command = page.getByRole('link', { name: 'Registra la visita' });
    await expect(command).toBeVisible();
    await expect(page.locator('[data-lume-primary="true"], .mf-button-primary').filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId('entry-surface-rest')).toBeVisible();
    await capture(info, page, '1-scheda-con-registra.png');
    expect(voiceReads).toEqual([]);

    await command.click();
    const recorder = page.getByTestId('local-voice-recorder');
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeFocused();
    await capture(info, page, '2-registrazione-pronta.png');
    const external: string[] = [];
    const origin = new URL(page.url()).origin;
    page.on('request', request => {
        if (new URL(request.url()).origin !== origin) external.push(request.url());
    });
    page.on('websocket', socket => external.push(socket.url()));
    await recordUntilReview(page, recorder, true);
    expect(service().state.session?.subject).toBe(`paziente:${patientId}`);
    expect(Math.abs(dominantFrequency(service().samples(), 16_000) - TONE_HZ)).toBeLessThan(15);
    const commandsSent = service().state.requests.filter((item) => item.path.endsWith('/commands')).length;
    expect(commandsSent).toBe(4);

    const review = recorder.getByTestId('local-voice-review');
    await expect(review).toHaveValue('Medico: Buongiorno, come va la pressione in questi giorni?\nPaziente: Bene, prendo il Ramipli ogni mattina.\nMedico: Continuiamo così e ci rivediamo fra tre mesi.');
    await capture(info, page, '3-testo-da-rivedere.png');
    await browserKeepsNoText(page, ['Ramipli', 'Buongiorno, come va']);
    await recorder.getByRole('button', { name: 'Ramipli → Ramipril' }).click();
    await recorder.getByRole('button', { name: 'Scambia medico e paziente' }).click();
    await expect(review).toHaveValue(/^Paziente: Buongiorno/u);
    await recorder.getByRole('button', { name: 'Scambia medico e paziente' }).click();
    await expect(review).toHaveValue(/^Medico: Buongiorno.*\nPaziente: Bene, prendo il Ramipril ogni mattina\./u);
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(editor).toHaveText('');

    await recorder.getByTestId('local-voice-take').click();
    await expect(editor).toContainText('Paziente: Bene, prendo il Ramipril ogni mattina.');
    await expect.poll(() => service().state.session).toBeNull();
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeVisible();
    expect(external).toEqual([]);
    expect(await page.evaluate(async (id) => (await fetch(`/api/entries?patientId=${id}`)).json(), patientId)).toEqual([]);
    await capture(info, page, '4-testo-nella-nota.png');

    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(page.getByText(/^Registrata alle/u)).toBeVisible({ timeout: 30_000 });
    const entries: unknown = await page.evaluate(async (id) => (await fetch(`/api/entries?patientId=${id}`)).json(), patientId);
    expect(entries).toHaveLength(1);
});

test('con la registrazione aperta la voce non va in revisione: il testo trascritto arriva nella voce registrata', async ({ page }, info) => {
    test.setTimeout(180_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Aperta');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    const indicator = recorder.getByTestId('local-voice-indicator');
    await expect(indicator).toContainText('In registrazione', { timeout: 15_000 });
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    const leave = page.getByRole('dialog', { name: 'Scartare la registrazione?' });
    await leave.getByRole('button', { name: 'Resta', exact: true }).click({ timeout: 5_000 });
    await expect(indicator).toContainText('In registrazione');
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await editor.click();
    await page.keyboard.type('Nota scritta durante la visita.');
    const held = page.getByTestId('voice-held');
    await page.getByRole('button', { name: 'Svuota la bozza', exact: true }).click();
    await expect(held).toContainText('Termina la registrazione');
    await expect(editor).toContainText('Nota scritta durante la visita.');

    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await expect(held).toContainText('Termina la registrazione');
    await expect(recorder).toBeFocused();
    await expect(indicator).toBeInViewport();
    await expect(recorder.getByRole('button', { name: 'Termina' })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Conferma e registra', exact: true })).toHaveCount(0);
    await expect(indicator).toContainText('In registrazione');
    expect(await liveSyntheticTracks(page)).toBe(1);
    await expect(recorder).toContainText('Continuiamo così e ci rivediamo fra tre mesi.', { timeout: 15_000 });
    await capture(info, page, '15-rivedi-con-registrazione-aperta.png');

    await recorder.getByRole('button', { name: 'Termina' }).click();
    await expect(recorder.getByTestId('local-voice-review')).toBeVisible({ timeout: 15_000 });
    await expect(held).toContainText('Porta il testo nella nota');
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await leave.getByRole('button', { name: 'Resta', exact: true }).click();
    await expect(recorder.getByTestId('local-voice-review')).toHaveValue(/Continuiamo così/u);
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await expect(recorder.getByTestId('local-voice-take')).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Conferma e registra', exact: true })).toHaveCount(0);

    await recorder.getByTestId('local-voice-take').click();
    await expect(held).toHaveCount(0);
    await expect.poll(() => service().state.session).toBeNull();
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(page.getByText(/^Registrata alle/u)).toBeVisible({ timeout: 30_000 });
    expect(await liveSyntheticTracks(page)).toBe(0);
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    await openPatientSection(page, 'diario');
    const saved = page.locator('#diario article');
    await expect(saved).toHaveCount(1);
    await expect(saved).toContainText('Nota scritta durante la visita.');
    await expect(saved).toContainText('Continuiamo così e ci rivediamo fra tre mesi.');
    await capture(info, page, '16-voce-registrata-con-trascrizione.png');
});

test('da «Nuova scheda»: registro una prima visita, l’anagrafica detta è proposta con il passaggio e creo la scheda con il PIN', async ({ page }, info) => {
    test.setTimeout(240_000);
    const taxCode = randomSyntheticTaxCode();
    const birth = taxCodeBirthDetails(taxCode)!;
    const months = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
    const year = 1900 + birth.yearSuffix;
    await startService('ready', [
        { speaker: 'doctor', text: 'Buongiorno, è la prima volta da me: mi dice i suoi dati?' },
        { speaker: 'patient', text: `Cognome Zsample. Nome Xone. Sono nata il ${birth.day} ${months[birth.month - 1]} ${year}.` },
        { speaker: 'patient', text: `Codice fiscale ${taxCode}.` },
        { speaker: 'doctor', text: 'Bene, misuriamo la pressione.' },
    ]);
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await expect(recorder.getByRole('heading', { name: 'Registra la prima visita' })).toBeVisible();
    await capture(info, page, '5-nuova-scheda-con-registrazione.png');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    await expect.poll(() => service().state.blocks.length).toBeGreaterThanOrEqual(3);
    const modes = page.getByRole('group', { name: 'Da che cosa parti' });
    await expect(modes.getByRole('button', { name: 'Compila' })).toBeDisabled();
    await expect(modes.getByRole('button', { name: 'Da documenti' })).toBeDisabled();
    await expect(recorder.getByTestId('local-voice-indicator')).toContainText('In registrazione');
    await recorder.getByRole('button', { name: 'Termina' }).click();
    await expect(recorder.getByTestId('local-voice-review')).toBeVisible({ timeout: 15_000 });
    await expect(modes.getByRole('button', { name: 'Compila' })).toBeDisabled();
    expect(service().state.session?.subject).toMatch(/^prima-visita:[a-f0-9-]{36}$/u);
    await capture(info, page, '6-prima-visita-da-rivedere.png');
    await recorder.getByRole('button', { name: 'Usa per la nuova scheda' }).click();
    await expect.poll(() => service().state.session).toBeNull();

    const group = page.getByTestId('dossier-import').getByTestId('dossier-group');
    await expect(group).toHaveAttribute('data-identity', 'unmatched_cf', { timeout: 120_000 });
    await expect(group.getByTestId('dossier-source')).toHaveCount(1);
    await expect(group.getByTestId('dossier-source')).toContainText(/prima-visita-\d{4}-\d{2}-\d{2}\.pdf/u);
    const create = group.getByTestId('dossier-new-patient').getByTestId('patient-document-create');
    await expect(group.getByRole('table')).toHaveCount(0);
    await expect(group.getByLabel('Scheda di destinazione')).toHaveCount(0);
    await expect(create.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 60_000 });
    const proposals = create.getByTestId('patient-document-dossier-proposals');
    await expect(proposals).toContainText('Cognome Zsample');
    await expect(proposals).toContainText('Nome Xone');
    await expect(proposals).toContainText(`nata il ${birth.day} ${months[birth.month - 1]} ${year}`);
    await capture(info, page, '7-anagrafica-proposta-dalla-visita.png');
    await create.getByRole('button', { name: 'Usa tutte le proposte' }).click();
    await expect(create.getByLabel('Cognome', { exact: true })).toHaveValue('Zsample');
    await expect(create.getByLabel('Nome', { exact: true })).toHaveValue('Xone');
    await expect(create.getByLabel('Codice fiscale', { exact: true })).toHaveValue(taxCode);
    await expect(create.getByLabel('Data di nascita', { exact: true })).toHaveValue(`${year}-${String(birth.month).padStart(2, '0')}-${String(birth.day).padStart(2, '0')}`);
    await expect(create.locator('#patient-document-lastName-source')).toHaveText(/^Fonte: prima-visita-.*\.pdf$/u);
    await create.getByRole('button', { name: 'Prosegui alla conferma' }).click();
    await create.getByLabel('PIN di conferma').fill(pin);
    const previous = await page.evaluate(() => {
        const key = Object.keys(localStorage).find(key => key.startsWith('mediflow:patient-document-command:v2:'))!;
        return { key, value: localStorage.getItem(key)! };
    });
    expect(previous.value).toBeTruthy();
    await create.getByRole('button', { name: 'Conferma creazione con PIN' }).click();
    await expect(create.getByRole('heading', { name: 'Scheda creata', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(create.getByRole('link', { name: 'Apri la scheda' })).toBeVisible();
    const patientRef = await create.getByRole('link', { name: 'Apri la scheda' }).getAttribute('href');
    const patientId = new URL(patientRef!, page.url()).pathname.split('/')[2]!;
    const attachments = () => page.evaluate(async (id) => {
        const reply = await fetch('/api/attachments?metadata=true&patientId=' + encodeURIComponent(id), { cache: 'no-store' });
        if (!reply.ok) throw new Error('Lettura allegati non riuscita.');
        const metadata: unknown = await reply.json();
        if (!Array.isArray(metadata) || metadata.some(row => row?.patientId !== id)) throw new Error('Allegati di un paziente diverso.');
        return metadata.length;
    }, patientId);
    expect(await attachments()).toBe(1);
    await expect(page.getByText('Salva 1 originale nella scheda')).toHaveCount(0);
    await capture(info, page, '8-scheda-creata.png');
    const staged: string[] = [];
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/patients/document-create') staged.push(request.method());
    });
    await create.getByRole('button', { name: 'Nuova prima visita' }).click();
    const importVisit = async (date: string) => {
        await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
        await recorder.getByTestId('recorded-audio').setInputFiles(toneFile(3, 16_000, 1));
        await recorder.getByLabel('Data della visita', { exact: true }).fill(date);
        await recorder.getByTestId('local-voice-take').click();
        await expect(group.getByTestId('dossier-patient-match')).toBeVisible({ timeout: 30_000 });
    };
    await importVisit('2025-03-04');
    await expect(group.getByTestId('dossier-patient-match')).toContainText('Scheda di destinazione');
    await expect(group.getByTestId('dossier-patient-match')).toContainText(taxCode);
    await expect(group.getByTestId('patient-document-create')).toHaveCount(0);
    await expect(group.getByTestId('dossier-source')).toContainText(taxCode);
    expect(staged).toEqual([]);
    await expect(group.getByRole('button', { name: 'Crea nuova scheda' })).toHaveCount(0);
    await expect(group.getByRole('table')).toHaveCount(0);
    await expect(group.getByTestId('dossier-patient-match')).toContainText('Zsample Xone');
    const attach = group.getByRole('button', { name: 'Allega la trascrizione alla scheda' });
    await expect(attach).toBeDisabled();
    await capture(info, page, '9-paziente-gia-presente.png');
    expect(await attachments()).toBe(1);
    await group.getByRole('checkbox', { name: /trascrizione appartiene/u }).check();
    await attach.click();
    await expect(group.getByTestId('dossier-acquire-outcome')).toContainText('Trascrizione allegata', { timeout: 30_000 });
    await expect(page.getByText('Rivedi i dati clinici', { exact: true })).toBeVisible();
    await expect(page.getByTestId('dossier-import')).not.toContainText('Referto specialistico');
    await expect(page.getByTestId('dossier-import')).not.toContainText('Verifica a chi appartiene la trascrizione');
    await expect(group.getByTestId('dossier-identity')).toHaveCount(0);
    await expect(group.getByTestId('dossier-patient-match')).toContainText(`${String(birth.day).padStart(2, '0')}/${String(birth.month).padStart(2, '0')}/${year}`);
    await expect(group.getByRole('link', { name: 'Apri la scheda' })).toHaveAttribute('href', patientRef!);
    await expect(attach).toHaveCount(0);
    expect(await attachments()).toBe(2);
    expect(staged).toEqual([]);
    const documents = page.getByTestId('dossier-document');
    await expect(documents).toHaveCount(1);
    await expect(documents.getByRole('heading').first()).toContainText('Trascrizione della visita');
    await capture(info, page, '10-prima-visita-allegata.png');
    await page.getByRole('button', { name: 'Nuova prima visita' }).click();
    await importVisit('2025-03-04');
    await expect(group.getByTestId('dossier-known')).toContainText('già presente');
    await expect(attach).toHaveCount(0);
    expect(await attachments()).toBe(2);
    await page.getByRole('button', { name: 'Nuova prima visita' }).click();
    await importVisit('2025-03-05');
    await group.getByRole('checkbox', { name: /trascrizione appartiene/u }).check();
    await attach.click();
    await expect(group.getByTestId('dossier-acquire-outcome')).toContainText('Trascrizione allegata', { timeout: 30_000 });
    await expect(documents).toHaveCount(1);
    await expect(documents).toContainText('prima-visita-2025-03-05.pdf');
    await expect(documents).not.toContainText('prima-visita-2025-03-04.pdf');
    await expect(page.getByTestId('dossier-bulk-panel')).toHaveCount(0);
    expect(await attachments()).toBe(3);
    expect(staged).toEqual([]);

    await page.getByRole('button', { name: 'Nuova prima visita' }).click();
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    await recorder.getByTestId('recorded-audio').setInputFiles(toneFile(3, 16_000, 1));
    await recorder.getByLabel('Data della visita', { exact: true }).fill('2025-03-06');
    await recorder.getByTestId('local-voice-review').fill('Cognome Casoy. Nome Nomeff. Nata il 16 luglio 1961. Prima visita.');
    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), previous);
    await recorder.getByTestId('local-voice-take').click();
    await expect(create.getByRole('button', { name: 'Rileggi esito', exact: true })).toBeVisible({ timeout: 30_000 });
    expect(staged).toEqual([]);
    await create.getByRole('button', { name: 'Rileggi esito', exact: true }).click();
    await expect(create.getByRole('link', { name: 'Apri la scheda precedente' })).toHaveAttribute('href', patientRef!);
    await expect(create.getByRole('heading', { name: 'Scheda creata', exact: true })).toHaveCount(0);
    await expect(create).toContainText('La nuova visita è ancora da rivedere.');
    const restore = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('mediflow:patient-document-command:v2:')));
    expect(restore).toEqual([]);
    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), previous);
    const calls = staged.length;
    await create.getByRole('button', { name: 'Rivedi i dati della visita' }).click();
    await expect(create.getByRole('button', { name: 'Rileggi esito', exact: true })).toBeVisible();
    expect(staged).toHaveLength(calls);
    await create.getByRole('button', { name: 'Rileggi esito', exact: true }).click();
    await create.getByRole('button', { name: 'Rivedi i dati della visita' }).click();
    await expect(create.getByTestId('dossier-source')).toContainText('prima-visita-2025-03-06.pdf');
    await expect(proposals).toContainText('Cognome Casoy');
    await expect(proposals).not.toContainText('Zsample');
    expect(await attachments()).toBe(3);
    await create.getByRole('button', { name: 'Annulla e ritira' }).click();
    await expect(create.getByRole('button', { name: 'Torna alla registrazione' })).toBeVisible();
});

test('servizio assente o modello mancante: la pagina lo dice e non offre di registrare', async ({ page }, info) => {
    test.setTimeout(120_000);
    await fake?.close();
    fake = null;
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Silenzio');
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    await expect(page.getByRole('textbox', { name: 'Scrivi la visita', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Registra la visita' }).click();
    const recorder = page.getByTestId('local-voice-recorder');
    await expect(recorder.getByTestId('local-voice-notice')).toHaveText('Il servizio della voce non è attivo su questo computer.');
    await expect(recorder.getByRole('button')).toHaveText(['Ricontrolla il servizio']);
    await capture(info, page, '9-servizio-assente.png');

    await startService('missing');
    await recorder.getByRole('button', { name: 'Ricontrolla il servizio' }).click();
    await expect(recorder.getByTestId('local-voice-notice')).toHaveText('Manca il modello della voce su questo Mac.');
    await expect(recorder.getByRole('button')).toHaveCount(0);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    await expect(recorder.getByTestId('local-voice-notice')).toHaveText('Manca il modello della voce su questo Mac.');
    await expect(recorder.getByRole('button')).toHaveCount(0);
    expect(service().state.requests.filter((item) => item.path === '/v1/sessions')).toEqual([]);
    await capture(info, page, '10-modello-mancante.png');
});

test('il testo di un altro paziente o di un’altra prima visita non viene preparato', async ({ page, context }, info) => {
    test.setTimeout(180_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const first = await syntheticPatient(page, 'Primo');
    const second = await syntheticPatient(page, 'Secondo');
    await openUnlockedDocument(page, `/patients/${first}/modules?voce=nuova`, pin);
    await recordUntilReview(page, page.getByTestId('local-voice-recorder'), false);

    const other = await context.newPage();
    await openUnlockedDocument(other, `/patients/${first}/modules?voce=nuova`, pin);
    await expect(other.getByTestId('local-voice-foreign')).toBeVisible();
    await expect(other.getByTestId('local-voice-review')).toHaveCount(0);
    await other.close();

    await openUnlockedDocument(page, `/patients/${second}/modules?voce=nuova`, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeVisible();
    await expect.poll(() => service().state.session).toBeNull();
    await expect.poll(() => service().state.blocks.length).toBe(0);
    await expect(recorder.getByTestId('local-voice-review')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toHaveText('');
    await capture(info, page, '11-cambio-paziente.png');

    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    await recordUntilReview(page, recorder, false);
    await page.route('**/api/local-voice/**', route => route.request().method() === 'DELETE' ? route.abort() : route.fallback());
    await lockAllTabsAndSignIn(page, pin);
    await expect.poll(() => service().state.session).toBeNull();
    await expect.poll(() => service().state.blocks.length).toBe(0);
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeVisible();
    await expect(recorder.getByTestId('local-voice-review')).toHaveCount(0);
    await capture(info, page, '12-blocco-sessione.png');
});

test('ricaricare una scheda in pausa chiude la visita precedente', async ({ page }, info) => {
    test.setTimeout(120_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Ripresa');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    await expect.poll(() => service().state.blocks.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
    await recorder.getByRole('button', { name: 'Pausa' }).click();
    await expect(recorder.getByTestId('local-voice-indicator')).toContainText('In pausa');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeVisible();
    await expect.poll(() => service().state.session).toBeNull();
    await expect.poll(() => service().state.blocks.length).toBe(0);
    await capture(info, page, '13-ricarico-dopo-pausa.png');
});

test('«Scarta ed esci» chiede lo scarto al servizio prima di uscire; se non riesce la registrazione resta', async ({ page }, info) => {
    test.setTimeout(180_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Scarto');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recordUntilReview(page, recorder, false);
    const refused: string[] = [];
    await page.route('**/api/local-voice/**', async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        refused.push(route.request().url());
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'failed' }) });
    });
    const leave = page.getByRole('dialog', { name: 'Scartare la registrazione?' });
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await leave.getByRole('button', { name: 'Scarta ed esci', exact: true }).click();
    await expect.poll(() => refused.length).toBe(1);
    await expect(page.getByText('Bozza non eliminata. La compilazione resta aperta.')).toBeVisible();
    await expect(recorder.getByTestId('local-voice-notice')).toHaveText('Richiesta non riuscita. Riprova.');
    await expect(recorder.getByTestId('local-voice-review')).toHaveValue(/Continuiamo così/u);
    expect(service().state.session?.subject).toBe(`paziente:${patientId}`);
    await capture(info, page, '17-scarto-non-riuscito.png');

    await page.unroute('**/api/local-voice/**');
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await leave.getByRole('button', { name: 'Scarta ed esci', exact: true }).click();
    await expect(recorder).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Registra la visita' })).toBeVisible();
    await expect.poll(() => service().state.session).toBeNull();
    expect(service().state.requests.filter((item) => item.method === 'DELETE')).toHaveLength(1);
    expect(refused).toHaveLength(1);
});

test('«Scarta ed esci» con allegato e testo scritto: se lo scarto della voce fallisce la bozza conservata resta', async ({ page }, info) => {
    test.setTimeout(180_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Bozza');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    const storedDrafts = () => page.evaluate((id) => Object.keys(localStorage)
        .filter((key) => key.startsWith('mediflow:entry-draft:v1:') && key.includes(`"patient":"${id}"`)).length, patientId);
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await editor.click();
    await page.keyboard.type('Nota scritta prima della registrazione.');
    await expect.poll(storedDrafts).toBe(1);
    await page.getByRole('region', { name: 'Allegati della voce' }).locator('input[type="file"]')
        .setInputFiles({ name: 'Allegato sintetico.txt', mimeType: 'text/plain', buffer: Buffer.from('Allegato sintetico. Nessun dato reale.') });
    const recorder = page.getByTestId('local-voice-recorder');
    await recordUntilReview(page, recorder, false);
    await page.route('**/api/local-voice/**', async (route) => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'failed' }) });
    });
    await page.getByRole('button', { name: 'Svuota la bozza', exact: true }).click();
    await expect(recorder.getByTestId('voice-held')).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Svuotare la bozza?' })).toHaveCount(0);
    await expect(recorder.getByTestId('local-voice-review')).toHaveValue(/Continuiamo così/u);
    expect(await storedDrafts()).toBe(1);
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await page.getByRole('dialog', { name: 'Scartare la registrazione?' }).getByRole('button', { name: 'Scarta ed esci', exact: true }).click();
    await expect(page.getByText('Bozza non eliminata. La compilazione resta aperta.')).toBeVisible();
    await expect(recorder.getByTestId('local-voice-review')).toHaveValue(/Continuiamo così/u);
    await expect(editor).toContainText('Nota scritta prima della registrazione.');
    await expect(page.getByRole('navigation', { name: 'Cartelle aperte' }).getByLabel('Bozza conservata')).toBeVisible();
    expect(await storedDrafts()).toBe(1);
    await capture(info, page, '18-scarto-voce-fallito-bozza-conservata.png');

    await page.unroute('**/api/local-voice/**');
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await page.getByRole('dialog', { name: 'Scartare la registrazione?' }).getByRole('button', { name: 'Scarta ed esci', exact: true }).click();
    await expect(recorder).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Registra la visita' })).toBeVisible();
    await expect.poll(() => service().state.session).toBeNull();
    await expect.poll(storedDrafts).toBe(0);
    await expect(page.getByRole('navigation', { name: 'Cartelle aperte' }).getByLabel('Bozza conservata')).toHaveCount(0);
});

test('lascio la nuova voce mentre il microfono si apre: nessun microfono resta aperto e nessuna sessione nasce', async ({ page }, info) => {
    test.setTimeout(120_000);
    await startService();
    await syntheticMicrophone(page, { tone: TONE_HZ, openingMs: 2_500 });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Uscita');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    await page.getByTestId('local-voice-recorder').getByRole('button', { name: 'Ascolta la visita' }).click();
    await page.getByRole('link', { name: 'Chiudi la voce' }).click();
    await expect(page.getByTestId('local-voice-recorder')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Registra la visita' })).toBeVisible();
    await page.waitForTimeout(4_000);
    expect(await liveSyntheticTracks(page)).toBe(0);
    expect(service().state.requests.filter((item) => item.path === '/v1/sessions')).toEqual([]);
    expect(service().state.session).toBeNull();
    await capture(info, page, '14-uscita-durante-l-apertura.png');
});

function toneFile(seconds: number, rate = 44_100, channels = 2) {
    const sound = Buffer.alloc(rate * seconds * channels * 2);
    for (let i = 0; i < sound.length / 2; i++) sound.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * TONE_HZ * Math.floor(i / channels) / rate)), i * 2);
    return wavAudio(sound, rate, channels);
}

async function withoutMic(page: Page) {
    await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = async () => {
            document.documentElement.dataset.microphoneRequested = 'yes';
            throw new DOMException('no microphone', 'NotAllowedError');
        };
    });
}

test('file audio, scheda esistente: riascolto, correggo la dose e conservo data e nota senza microfono', async ({ page }, info) => {
    test.setTimeout(90_000);
    await startService('ready', [
        { speaker: 'doctor', text: 'Pressione 120 su 80.' },
        { speaker: 'patient', text: 'Non ho capogiri. Prendo Levotiroxina 75 mg.' },
    ]);
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    const patient = await syntheticPatient(page, 'Differita');
    await openUnlockedDocument(page, `/patients/${patient}/modules?voce=nuova#registrazione`, pin);
    const recorder = page.getByTestId('local-voice-recorder');
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await editor.fill('Nota già iniziata.');
    const origin = new URL(page.url()).origin;
    const sent: string[] = [];
    page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin !== origin || request.url().includes('registrazione-privata') || request.postDataBuffer()?.includes('registrazione-privata')) sent.push(url.pathname);
    });
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    const releaseAudio = Promise.withResolvers<void>();
    await page.route('**/api/local-voice/*/audio?*', async route => {
        await releaseAudio.promise;
        await route.fallback();
    }, { times: 1 });
    await recorder.getByTestId('recorded-audio').setInputFiles(toneFile(25));
    try {
        await expect(recorder.getByRole('button', { name: 'Annulla trascrizione' })).toBeVisible();
        await page.getByRole('button', { name: 'Svuota la bozza', exact: true }).click();
        await expect(recorder.getByTestId('voice-held')).toContainText('Attendi la trascrizione');
        await expect(editor).toContainText('Nota già iniziata.');
    } finally { releaseAudio.resolve(); }
    const review = recorder.getByTestId('local-voice-review');
    await expect(review).toHaveValue(/75 mg/u);
    await expect(page.locator('html')).not.toHaveAttribute('data-microphone-requested', 'yes');
    expect(service().state.session?.subject).toBe('paziente:' + patient);
    expect(service().state.blocks.map(block => block.length)).toEqual([384_000, 384_000, 32_000]);
    expect(Math.round(dominantFrequency(service().samples(), 16_000))).toBe(TONE_HZ);
    await expect(recorder.getByTestId('local-voice-take')).toBeDisabled();
    await expect(recorder.getByRole('button', { name: 'Prepara per la chat' })).toHaveCount(0);
    const when = recorder.getByLabel('Data e ora della visita', { exact: true });
    await expect(when).toBeFocused();
    await when.fill('2099-01-01T10:20');
    await expect(when).toHaveAttribute('aria-invalid', 'true');
    await expect(recorder.getByTestId('local-voice-take')).toBeDisabled();
    await when.fill('2025-10-19T10:20');
    const player = recorder.locator('audio');
    await expect(player).toHaveAttribute('src', /^blob:/u);
    await review.fill((await review.inputValue()).replace('Prendo', 'Assumo'));
    const swap = recorder.getByRole('button', { name: 'Scambia medico e paziente' });
    await swap.click();
    await expect(recorder.getByRole('button', { name: '120 su 80' })).toHaveAttribute('data-tooltip', /00:00/u);
    await swap.click();
    await recorder.getByRole('button', { name: 'Aggiungi le sezioni della nota' }).click();
    await expect(review).toHaveValue(/^S: Soggettivo/u);
    await expect(recorder.getByRole('button', { name: '75 mg', exact: true })).toHaveAttribute('data-tooltip', /00:01/u);
    await recorder.getByRole('button', { name: '75 mg', exact: true }).click();
    await expect(review).toBeFocused();
    expect(await review.evaluate(el => el instanceof HTMLTextAreaElement && el.value.slice(el.selectionStart, el.selectionEnd))).toEqual('75 mg');
    await expect.poll(() => player.evaluate(el => el instanceof HTMLAudioElement ? el.currentTime : -1)).toBeCloseTo(1, 1);
    await capture(info, page, 'file-punto-dose.png');
    await page.keyboard.insertText('75 microgrammi');
    await expect(review).toHaveValue(/75 microgrammi/u);
    await browserKeepsNoText(page, ['Levotiroxina', 'registrazione-privata']);
    await recorder.getByTestId('local-voice-take').click();
    await expect(editor).toContainText('Nota già iniziata.');
    await expect(editor).toContainText('75 microgrammi');
    await expect(editor).not.toContainText('75 mg');
    await expect(page.getByLabel('Data e ora della voce clinica')).toHaveValue('2025-10-19T10:20');
    await expect(player).toHaveCount(0);
    expect(service().state.session).toBeNull();
    expect(sent).toEqual([]);
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(page.getByText(/^Registrata alle/u)).toBeVisible({ timeout: 30_000 });
    await capture(info, page, 'file-nota-registrata.png');
});

test('file audio: il nome o la nascita discordanti richiedono un controllo prima della nota e della chat', async ({ page }, info) => {
    await startService('ready', [
        { speaker: 'doctor', text: 'Mi chiamo Xlogg Blu. Come si chiama?' },
        { speaker: 'patient', text: 'Mi chiamo Xone Zsample. Sono nata il 12 marzo 1951. Pressione 120 su 80.' },
    ]);
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    const patient = await syntheticPatient(page, 'Differita');
    await openUnlockedDocument(page, '/patients/' + patient + '/modules?voce=nuova#registrazione', pin);
    const panel = page.getByTestId('local-voice-recorder');
    await panel.getByRole('button', { name: 'Trascrivi un file' }).click();
    await panel.getByTestId('recorded-audio').setInputFiles(toneFile(3));
    const review = panel.getByTestId('local-voice-review');
    await expect(review).toHaveValue(/Xone Zsample/u);
    const when = panel.getByLabel('Data e ora della visita', { exact: true });
    await when.fill('2025-03-04T10:20');
    const take = panel.getByTestId('local-voice-take');
    const share = panel.getByRole('button', { name: 'Prepara per la chat' });
    await expect(share).toBeVisible();
    await expect(take).toBeDisabled({ timeout: 1_500 });
    await expect(share).toBeDisabled();
    const warning = panel.getByTestId('voice-identity');
    await expect(warning).toContainText('Xone Zsample');
    await expect(warning).toContainText('Differita Voce');
    await expect(warning).not.toContainText('Xlogg Blu');
    const checked = warning.getByRole('checkbox', { name: /Ho verificato/u });
    await checked.check();
    await expect(take).toBeEnabled();
    await expect(share).toBeEnabled();
    await when.fill('2025-03-04T10:21');
    await expect(checked).not.toBeChecked();
    await checked.check();
    await review.fill('Paziente: Mi chiamo Voce Differita. Sono nato il 12 marzo del 1951. Pressione 120 su 80.');
    await expect(checked).not.toBeChecked();
    await expect(share).toBeDisabled();
    await expect(take).toBeDisabled();
    await expect(warning).toContainText('12 marzo del 1951');
    await expect(warning).toContainText('01/01/1960');
    await page.setViewportSize({ width: 390, height: 900 });
    await warning.scrollIntoViewIfNeeded();
    await capture(info, page, 'file-verifica-identita.png');
    await review.fill("Medico: Buongiorno, sono Xdata Casoqak, sono nata l'8 aprile del 1964.");
    await expect(warning).toHaveCount(0);
    await panel.getByRole('button', { name: 'Scambia medico e paziente' }).click();
    await expect(warning).toContainText('Xdata Casoqak', { timeout: 1_500 });
    await expect(take).toBeDisabled();
    await review.fill('Paziente: Sono Voce Differita. Sono nato l’8 aprile del 1964.');
    await expect(warning).toContainText('8 aprile del 1964');
    await expect(share).toBeDisabled();
    await review.fill('Medico: Mi chiamo Xlogg Blu.\nPaziente: Mia madre si chiama Xone Zsample. Mi chiamo Voce Differita. Sono nato il 1 gennaio 1960.');
    await expect(warning).toHaveCount(0);
    await expect(take).toBeEnabled();
    await expect(share).toBeEnabled();
    await review.fill('Paziente: Mi chiamo Voce Diversa.');
    await expect(take).toBeDisabled();
    await expect(share).toBeDisabled();
    await expect(checked).not.toBeChecked();
    await review.fill('Paziente: Mi chiamo Voce Differita. Pressione 120 su 80.');
    await take.click();
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toHaveText(/Voce Differita/u);
});

test('file audio, prima visita: nessuna data implicita e correzione prima del documento', async ({ page }, info) => {
    test.setTimeout(120_000);
    await startService('ready', [{ speaker: 'doctor', text: 'Cognome Zsample. Nome Xone. Nata il 12 marzo 1951. Non assume farmaci.' }]);
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    await recorder.getByLabel('Chi parla nel file?').selectOption('dictation');
    await recorder.getByTestId('recorded-audio').setInputFiles(toneFile(3, 16_000, 1));
    const review = recorder.getByTestId('local-voice-review');
    await expect(review).toHaveValue(/^Cognome Zsample/u);
    expect(service().state.session?.mode).toBe('dictation');
    const take = recorder.getByTestId('local-voice-take');
    await expect(take).toBeDisabled();
    await recorder.getByLabel('Data della visita', { exact: true }).fill('2025-03-04');
    const text = await review.inputValue();
    await review.fill(text + ' 💬');
    await take.click();
    await expect(recorder.getByRole('alert')).toContainText('PDF');
    await expect(review).toHaveValue(text + ' 💬');
    await expect(review).toBeFocused();
    expect(await review.evaluate(el => el instanceof HTMLTextAreaElement && el.value.slice(el.selectionStart, el.selectionEnd))).toBe('💬');
    expect(service().state.session?.state).toBe('review');
    await review.fill(text);
    await expect(recorder.getByRole('alert')).toHaveCount(0);
    await page.setViewportSize({ width: 412, height: 900 });
    await capture(info, page, 'file-prima-visita-stretta.png');
    expect(await recorder.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const extraction = '**/api/documents/dossier-extraction';
    await page.route(extraction, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }));
    await take.click();
    await expect(recorder.getByRole('alert')).toContainText('Il testo è ancora qui');
    await expect(review).toHaveValue(text);
    expect(service().state.session?.state).toBe('review');
    await expect(recorder.getByLabel('Data della visita', { exact: true })).toHaveValue('2025-03-04');
    await page.unroute(extraction);
    await take.click();
    const group = page.getByTestId('dossier-group');
    await expect(group.getByTestId('dossier-source')).toContainText('prima-visita-2025-03-04.pdf', { timeout: 30_000 });
    const creation = group.getByTestId('patient-document-create');
    await expect(creation.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 10_000 });
    await expect(creation.getByTestId('patient-document-dossier-proposals')).toContainText('Zsample');
    await expect(creation.getByTestId('patient-document-dossier-proposals').getByText('12/03/1951', { exact: true })).toBeVisible();
    await expect(group.getByRole('table')).toHaveCount(0);
    await expect(group.getByText('Chiudi la creazione')).toHaveCount(0);
    await expect(creation.getByLabel('Cognome', { exact: true })).toHaveValue('');
    expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true);
    await capture(info, page, 'file-anagrafica-stretta.png');
    await creation.getByRole('button', { name: 'Annulla e ritira' }).click();
    await expect(creation.getByRole('button', { name: 'Rivedi i dati della visita' })).toBeVisible();
    await creation.getByRole('button', { name: 'Torna alla registrazione' }).click();
    await expect(page.getByTestId('local-voice-recorder')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Compila', exact: true })).toBeEnabled();
    expect(service().state.session).toBeNull();
    await expect(page.locator('html')).not.toHaveAttribute('data-microphone-requested', 'yes');
});

test('file audio: errore, annullamento durante un blocco e nuovo tentativo non consegnano testo parziale', async ({ page }) => {
    test.setTimeout(60_000);
    await startService();
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    const picker = recorder.getByTestId('recorded-audio');
    await picker.setInputFiles({ name: 'guasto.wav', mimeType: 'audio/wav', buffer: Buffer.from('bad') });
    await expect(recorder.getByRole('alert')).toContainText('WAV');
    expect(service().state.session).toBeNull();
    await picker.setInputFiles(wavAudio(Buffer.alloc(96_000)));
    await expect(recorder.getByRole('alert')).toContainText('volume');
    expect(service().state.session).toBeNull();
    const sample = toneFile(14, 16_000, 1);
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route('**/api/local-voice/*/audio?*', async route => {
        held.resolve();
        const failed = page.waitForEvent('requestfailed', request => request === route.request());
        await release.promise;
        await failed;
    });
    await picker.setInputFiles(sample);
    await held.promise;
    await expect(page.getByRole('button', { name: 'Compila', exact: true })).toBeDisabled();
    await recorder.getByRole('button', { name: 'Annulla trascrizione' }).click();
    release.resolve();
    await page.unroute('**/api/local-voice/*/audio?*');
    await expect(recorder).toHaveAttribute('data-phase', 'idle');
    await expect(recorder.locator('textarea')).toHaveCount(0);
    expect(service().state.session).toBeNull();
    await page.route('**/api/local-voice/*/audio?*', async route => {
        if (new URL(route.request().url()).searchParams.get('seq') === '1') await route.fulfill({ status: 503, json: { error: 'off' } });
        else await route.continue();
    });
    await picker.setInputFiles(sample);
    await expect(recorder.getByRole('alert')).toContainText('parte dell’audio');
    expect(service().state.session).toBeNull();
    await expect(recorder.locator('textarea')).toHaveCount(0);
    await page.unroute('**/api/local-voice/*/audio?*');
    await picker.setInputFiles(sample);
    await expect(recorder.getByTestId('local-voice-review')).toBeVisible();
    await recorder.getByRole('button', { name: 'Scarta', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Scarta', exact: true }).click();
    await expect(recorder.locator('audio')).toHaveCount(0);
    await expect.poll(() => service().state.session).toBeNull();
});

test('file audio, una chiusura non confermata blocca la consegna e si può ritentare senza ricaricare la pagina', async ({ page }) => {
    await startService();
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const recorder = page.getByTestId('local-voice-recorder');
    let refused = 0;
    await page.route('**/api/local-voice/**', async route => {
        const request = route.request();
        const second = new URL(request.url()).searchParams.get('seq') === '1';
        if (second || (request.method() === 'DELETE' && ++refused === 1)) return route.fulfill({ status: 503, json: { error: 'off' } });
        await route.continue();
    });
    await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
    const picker = recorder.getByTestId('recorded-audio');
    await picker.setInputFiles(toneFile(14));
    await expect(recorder.getByRole('alert')).toContainText('Riprova ad annullarla');
    await expect(recorder.getByTestId('local-voice-review')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Compila', exact: true })).toBeDisabled();
    await expect(recorder.getByRole('progressbar')).toHaveCount(0);
    await recorder.getByRole('button', { name: 'Riprova ad annullare' }).click();
    await expect(recorder).toHaveAttribute('data-phase', 'idle');
    await expect.poll(() => service().state.session).toBeNull();
    await expect(page.getByRole('button', { name: 'Compila', exact: true })).toBeEnabled();
    await expect(page.getByTestId('dossier-source')).toHaveCount(0);
    await picker.setInputFiles(toneFile(2));
    await expect(recorder.getByTestId('local-voice-review')).toBeVisible();
    expect(refused).toBe(2);
});

test('file audio lungo, i punti di controllo portano alla riga da correggere anche fuori dalla parte visibile', async ({ page }) => {
    await startService('ready', [{ speaker: 'doctor', text: 'Nega febbre.' + ' Condizioni stabili.'.repeat(280) + ' Prende 25 mg.' }]);
    await withoutMic(page);
    await bootstrapUnlockedSession(page, pin);
    await openUnlockedDocument(page, '/patients/new#registrazione', pin);
    const panel = page.getByTestId('local-voice-recorder');
    await panel.getByRole('button', { name: 'Trascrivi un file' }).click();
    await panel.getByTestId('recorded-audio').setInputFiles(toneFile(6));
    const review = panel.getByTestId('local-voice-review');
    await expect(review).toHaveValue(/25 mg/u);
    await panel.getByRole('button', { name: '25 mg', exact: true }).click();
    await expect.poll(() => review.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(30);
    await panel.getByRole('button', { name: 'Nega', exact: true }).click();
    await expect.poll(() => review.evaluate(el => el.scrollTop)).toBeLessThan(30);
});
