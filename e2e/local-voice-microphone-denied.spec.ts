import type { Page, TestInfo } from '@playwright/test';
import { randomBytes } from 'node:crypto';

import { expect, test } from './fixtures/isolated-runtime';
import { secureBrowserUse } from './fixtures/secure-browser';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { syntheticPatient } from './local-voice-utils';
import { startFakeLocalVoice } from '../lib/local-voice/fake-service.test-support';

test.describe.configure({ mode: 'serial', retries: 0 });
const pin = '314159';
const secret = randomBytes(32).toString('hex');
const port = 40_000 + Math.floor(Math.random() * 9_000);
process.env.MEDIFLOW_LOCAL_VOICE_URL = `http://127.0.0.1:${port}`;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;
const hardening = secureBrowserUse.launchOptions ?? {};
test.use({
    channel: 'chromium',
    permissions: [],
    launchOptions: { ...hardening, args: [...(hardening.args ?? []), '--use-fake-device-for-media-stream'] },
});

let fake: Awaited<ReturnType<typeof startFakeLocalVoice>> | null = null;
const service = () => { if (!fake) throw new Error('Synthetic voice service not running'); return fake; };

test.beforeAll(async () => {
    fake = await startFakeLocalVoice({ secret, port, model: 'ready', lines: [{ speaker: 'doctor', text: 'Testo che non deve arrivare.' }] });
});

test.afterAll(async () => {
    await fake?.close();
    delete process.env.MEDIFLOW_LOCAL_VOICE_URL;
    delete process.env.MEDIFLOW_LOCAL_VOICE_SECRET;
});

async function startWithoutMicrophone(page: Page, info: TestInfo, surname: string, browserAnswer: string, notice: string) {
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, surname);
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    expect(await page.evaluate(async () => {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            stream.getTracks().forEach((track) => track.stop());
            return 'granted';
        } catch (error) { return error instanceof DOMException ? error.name : String(error); }
    })).toBe(browserAnswer);
    const writes: string[] = [];
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && /^\/api\/(?:local-voice|entries|patients)/u.test(path) && !path.endsWith('/profile-query')) writes.push(`${request.method()} ${path}`);
    });
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();

    const shown = recorder.getByTestId('local-voice-notice');
    await expect(shown).toHaveText(notice, { timeout: 15_000 });
    await expect(shown).toHaveAttribute('role', 'alert');
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeEnabled();
    await expect(recorder.getByTestId('local-voice-indicator')).toHaveCount(0);
    await expect(recorder.getByTestId('local-voice-review')).toHaveCount(0);
    const target = info.outputPath(`${surname.toLowerCase()}.png`);
    await page.screenshot({ fullPage: true, path: target });
    await info.attach(`${surname.toLowerCase()}.png`, { path: target, contentType: 'image/png' });

    expect(service().state.requests.filter((item) => item.path === '/v1/sessions')).toEqual([]);
    expect(service().state.session).toBeNull();
    expect(service().state.blocks).toEqual([]);
    expect(writes).toEqual([]);
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toHaveText('');
    expect(await page.evaluate(async (id) => (await fetch(`/api/entries?patientId=${id}`)).json(), patientId)).toEqual([]);
}

test('microfono negato dal browser: il medico legge il motivo, nessuna sessione nasce e nulla viene scritto', async ({ page }, info) => {
    test.setTimeout(120_000);
    await startWithoutMicrophone(page, info, 'Negato', 'NotAllowedError', 'Il browser non ha il permesso di usare il microfono.');
});

test('nessun microfono collegato: il medico legge che manca, nessuna sessione nasce e nulla viene scritto', async ({ page }, info) => {
    test.setTimeout(120_000);
    await page.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Requested device not found', 'NotFoundError'); };
    });
    await startWithoutMicrophone(page, info, 'Assente', 'NotFoundError', 'Nessun microfono disponibile.');
});
