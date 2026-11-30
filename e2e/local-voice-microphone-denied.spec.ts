import { randomBytes } from 'node:crypto';

import { expect, test } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { syntheticPatient } from './local-voice-utils';
import { startFakeLocalVoice } from '../lib/local-voice/fake-service.test-support';

test.describe.configure({ mode: 'serial', retries: 0 });
const pin = '314159';
const secret = randomBytes(32).toString('hex');
const port = 40_000 + Math.floor(Math.random() * 9_000);
process.env.MEDIFLOW_LOCAL_VOICE_URL = `http://127.0.0.1:${port}`;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;
test.use({ permissions: [] });

let fake: Awaited<ReturnType<typeof startFakeLocalVoice>> | null = null;

test.afterAll(async () => {
    await fake?.close();
    delete process.env.MEDIFLOW_LOCAL_VOICE_URL;
    delete process.env.MEDIFLOW_LOCAL_VOICE_SECRET;
});

test('microfono negato dal browser: il medico legge il motivo, nessuna sessione nasce e nulla viene scritto', async ({ page }, info) => {
    test.setTimeout(120_000);
    fake = await startFakeLocalVoice({ secret, port, model: 'ready', lines: [{ speaker: 'doctor', text: 'Testo che non deve arrivare.' }] });
    await bootstrapUnlockedSession(page, pin);
    const patientId = await syntheticPatient(page, 'Negato');
    await openUnlockedDocument(page, `/patients/${patientId}/modules?voce=nuova`, pin);
    const writes: string[] = [];
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && /^\/api\/(?:local-voice|entries|patients)/u.test(path)) writes.push(`${request.method()} ${path}`);
    });
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();

    const notice = recorder.getByTestId('local-voice-notice');
    await expect(notice).toHaveText('Il browser non ha il permesso di usare il microfono.', { timeout: 15_000 });
    await expect(notice).toHaveAttribute('role', 'alert');
    await expect(recorder.getByRole('button', { name: 'Ascolta la visita' })).toBeEnabled();
    await expect(recorder.getByTestId('local-voice-indicator')).toHaveCount(0);
    await expect(recorder.getByTestId('local-voice-review')).toHaveCount(0);
    const target = info.outputPath('microfono-negato.png');
    await page.screenshot({ fullPage: true, path: target });
    await info.attach('microfono-negato.png', { path: target, contentType: 'image/png' });

    expect(fake.state.requests.filter((item) => item.path === '/v1/sessions')).toEqual([]);
    expect(fake.state.session).toBeNull();
    expect(fake.state.blocks).toEqual([]);
    expect(writes).toEqual([]);
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toHaveText('');
    expect(await page.evaluate(async (id) => (await fetch(`/api/entries?patientId=${id}`)).json(), patientId)).toEqual([]);
});
