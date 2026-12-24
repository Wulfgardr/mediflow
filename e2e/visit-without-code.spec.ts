import { expect, test } from './fixtures/isolated-runtime';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { agentVisitPassphrase, createSyntheticAgentMandate } from './agent-visit-utils';

const captures = process.env.MEDIFLOW_SENZA_CODICE_CAPTURES;
const motherCode = 'CF_TEST_00000053';
test.describe.configure({ retries: 0 });

test('WUL-852: una visita senza codice arriva dalla riga di comando ed entra nella scheda che il medico sceglie', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(300000);
    const credentials = info.outputPath('private-agent'), directory = info.outputPath('visita');
    for (const created of [credentials, directory]) mkdirSync(created, { mode: 0o700 });
    const agent = async (...args: string[]) => {
        const { stdout } = await promisify(execFile)(process.execPath, ['scripts/run-strip-types.mjs', 'packages/agent-client/src/cli.ts', ...args, '--credenziali', credentials],
            { env: { ...process.env, MEDIFLOW_DATA_DIR: info.outputPath('unused-clinical') } });
        return JSON.parse(stdout);
    };
    const written = (name: string, text: string) => { const file = path.join(directory, name); writeFileSync(file, text); return file; };

    await createSyntheticAgentMandate(page);
    const pairing = await agent('collega', '--origine', isolatedRuntime.url, '--nome', 'Riga di comando sintetica');
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const { agentRef } = await agent('completa', '--richiesta', pairing.requestId);
    const addChart = (fields: object) => page.evaluate(async chart => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: '', phone: '', diagnoses: [], ...chart }) });
        if (!response.ok) throw new Error('SYNTHETIC_PATIENT_SETUP_FAILED');
        const { id }: { id: string } = await response.json();
        return id;
    }, fields);
    const unnumbered = (firstName: string, lastName: string, birthYear: number) => ({ firstName, lastName, birthYear, identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated' });
    const elder = await addChart(unnumbered('Xdemo', 'Zcase', 1950)), younger = await addChart(unnumbered('Xdemo', 'Zcase', 1985)), archived = await addChart(unnumbered('Xdemo', 'Zcase', 1931));
    const baby = await addChart(unnumbered('Xset', 'Casoy', 2026)), mother = await addChart({ firstName: 'Enote', lastName: 'Casoy', taxCode: motherCode, birthDate: '1980-01-01T00:00:00.000Z' });
    await page.evaluate(async id => {
        const response = await fetch('/api/patients/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1, isArchived: true }) });
        if (!response.ok) throw new Error('SYNTHETIC_PATIENT_UPDATE_FAILED');
    }, archived);

    for (let year = 1960; year < 1981; year++) await addChart(unnumbered('Persona', 'Inventata', year));

    const visitId = randomUUID(), birthVisit = randomUUID();
    const deposit = (id: string, ...files: string[]) => agent('deposita-senza-codice', '--agente', agentRef, '--visita', id, '--data', '2026-12-07', ...files);
    const files = ['--nota', written('nota.txt', 'S: Tosse da tre giorni.\nO: Torace libero.\nA: Tosse.\nP: Controllo fra una settimana.'),
        '--trascrizione', written('trascrizione.txt', 'Visito il signor Xdemo Zcase, tosse da tre giorni. È qui la figlia, la signora Xdema Zcase. Torace libero.')];
    const receipt = await deposit(visitId, ...files);
    expect(receipt).toMatchObject({ status: 'closed', itemCount: 2 });
    expect(await deposit(visitId, ...files)).toEqual(receipt);
    await deposit(birthVisit, '--trascrizione', written('neonato.txt', `Neonato Xset Casoy. Codice fiscale della mamma ${motherCode}.`));

    await page.goto(isolatedRuntime.url + '/da-decidere');
    await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    const chooser = visit.getByRole('region', { name: 'Scheda del paziente', exact: true });
    const search = chooser.getByRole('searchbox', { name: 'Cerca fra le schede', exact: true });
    const rows = chooser.getByRole('list', { name: 'Schede', exact: true }).getByRole('listitem');
    const row = (year: number) => rows.filter({ hasText: `anno stimato ${year}` });
    const pick = (year: number) => row(year).getByRole('button', { name: 'È questa persona', exact: true });
    const apply = visit.getByRole('button', { name: 'Applica la visita', exact: true });
    const change = chooser.getByRole('button', { name: 'Cambia scheda', exact: true });
    const layouts = async (name: string, target = visit) => {
        for (const width of [1440, 1024]) for (const colorScheme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 1600 });
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
            await expect(page.locator('html')).toHaveClass(new RegExp('\\b' + colorScheme + '\\b'));
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await target.screenshot({ path: path.join(captures ?? info.outputPath(), `${name}-${width}-${colorScheme}.png`) });
        }
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: null });
    };

    await expect(visit.getByRole('heading', { name: 'Paziente senza codice fiscale', exact: true })).toBeVisible({ timeout: 30000 });
    await expect(visit.getByText('Visita del 07/12/2026', { exact: true })).toBeVisible();
    await expect(search).toHaveValue('');
    await expect(rows).toHaveCount(0);
    await expect(apply).toBeDisabled();
    const spoken = chooser.getByRole('button', { name: 'Xdemo Zcase', exact: true }), daughter = chooser.getByRole('button', { name: 'Xdema Zcase', exact: true });
    await expect(spoken).toHaveAccessibleDescription(/Visito il signor Xdemo Zcase/u);
    await expect(daughter).toHaveAccessibleDescription(/figlia, la signora Xdema Zcase[\s\S]*familiare o un accompagnatore/u);
    await layouts('1-nomi-letti');

    const transcript = visit.locator('details').filter({ hasText: 'Trascrizione' });
    await transcript.locator('summary').click();
    await transcript.getByRole('button', { name: 'Scarta', exact: true }).click();
    await expect(transcript.getByText('Da scartare', { exact: true })).toBeVisible();

    await search.fill('Zsample');
    await expect(chooser.getByRole('status')).toHaveText('Nessuna scheda in questo ambulatorio');
    await search.fill('inventata');
    await expect(chooser.getByRole('status')).toHaveText('Prime 20 schede su 21: aggiungi un’altra parola.');
    await expect(rows).toHaveCount(20);
    await spoken.focus();
    await page.keyboard.press('Enter');
    await expect(search).toHaveValue('Xdemo Zcase');
    await expect(spoken).toBeFocused();
    await expect(chooser.getByRole('status')).toHaveText('3 schede');
    await expect(row(1931)).toContainText('archiviata');
    await expect(row(1931).getByRole('button')).toHaveCount(0);
    await expect(pick(1985)).toHaveAccessibleDescription('Zcase Xdemo anno stimato 1985 · senza codice fiscale');
    await expect(apply).toBeDisabled();
    await layouts('2-omonimi');

    await pick(1985).focus();
    await page.keyboard.press('Enter');
    await expect(change).toBeFocused();
    await expect(apply).toBeEnabled();
    await expect(apply).toHaveAccessibleDescription('Zcase Xdemo anno stimato 1985 · senza codice fiscale');
    await expect(visit.getByRole('heading', { name: 'Zcase Xdemo', exact: true })).toBeVisible();
    await expect(transcript.getByText('Da scartare', { exact: true })).toBeVisible();
    await layouts('3-scheda-scelta');

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const entries = () => database.prepare<[], { chart: string; date: number }>('SELECT patient_id AS chart, date FROM entries').all();
        const posts: string[] = [];
        page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/agent-mandates/incoming')) posts.push(request.url()); });
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/api/agent-mandates/incoming?visit=' + visitId, async route => { await held; await route.continue(); }, { times: 1 });
        await change.click();
        await expect(search).toBeFocused();
        await expect(search).toHaveValue('Xdemo Zcase');
        await pick(1950).click();
        await expect(apply).toBeDisabled();
        await expect(visit.getByRole('heading', { name: 'Paziente senza codice fiscale', exact: true })).toBeVisible();
        release();
        await expect(apply).toBeEnabled();
        await expect(apply).toHaveAccessibleDescription('Zcase Xdemo anno stimato 1950 · senza codice fiscale');
        expect(posts).toEqual([]);

        const privacy = page.getByTestId('privacy-mode-header-toggle');
        await privacy.click();
        await expect(visit).toBeHidden();
        await expect(page.getByText('Xdemo Zcase')).toBeHidden();
        await privacy.click();
        await expect(apply).toBeEnabled();

        await apply.click();
        await expect(visit).toHaveCount(0);
        expect(entries()).toEqual([{ chart: elder, date: Date.parse('2026-12-07') / 1000 }]);
        expect(database.prepare('SELECT count(*) FROM patients').pluck().get()).toBe(26);
        const outcome = await agent('esito-conferma', '--agente', agentRef, '--riferimento', visitId);
        expect(outcome.outcome).toEqual({ stato: 'registrata', registrate: 1, giaInScheda: 0, corrette: 0, scartate: 1, restano: 0 });

        const second = page.getByRole('region', { name: 'Visita ' + birthVisit }), choice = second.getByRole('region', { name: 'Scheda del paziente', exact: true });
        const owner = choice.getByRole('group', { name: `Di chi è ${motherCode}?`, exact: true });
        const picks = choice.getByRole('button', { name: 'È questa persona', exact: true });
        const finish = second.getByRole('button', { name: /^(?:Applica|Crea scheda e applica) la visita$/u });
        await expect(owner).toHaveAccessibleDescription(/Codice fiscale della mamma[\s\S]*familiare o un accompagnatore/u);
        await expect(choice.getByRole('searchbox')).toHaveCount(0);
        await expect(second.getByText('Indica di chi è il codice fiscale nel testo.', { exact: true })).toBeVisible();
        await expect(finish).toBeDisabled();
        await layouts('4-di-chi-e-il-codice', second);
        await owner.getByRole('radio', { name: 'È del paziente', exact: true }).check();
        await expect(second.getByRole('heading', { name: 'Casoy Enote', exact: true })).toBeVisible();
        await expect(finish).toHaveAccessibleDescription(`Casoy Enote 01/01/1980 · ${motherCode}`);
        await owner.getByRole('radio', { name: 'È di un’altra persona', exact: true }).check();
        await expect(second.getByRole('heading', { name: 'Paziente senza codice fiscale', exact: true })).toBeVisible();
        await choice.getByRole('searchbox').fill('casoy');
        await expect(choice.getByRole('status')).toHaveText('2 schede');
        await expect(choice.getByRole('listitem').filter({ hasText: motherCode }).getByText('Hai indicato che il codice è di un’altra persona.', { exact: true })).toBeVisible();
        await expect(picks).toHaveCount(1);
        await layouts('5-scheda-della-madre', second);
        await picks.click();
        await choice.getByRole('button', { name: 'Cambia scheda', exact: true }).click();
        await expect(choice.getByRole('searchbox')).toBeFocused();
        await owner.getByRole('radio', { name: 'È del paziente', exact: true }).check();
        await expect(choice.getByRole('searchbox')).toHaveCount(0);
        await owner.getByRole('radio', { name: 'È di un’altra persona', exact: true }).check();
        await expect(choice.getByRole('searchbox')).toBeVisible();
        await expect(owner.getByRole('radio', { name: 'È di un’altra persona', exact: true })).toBeFocused();
        await picks.click();
        await expect(finish).toHaveAccessibleDescription('Casoy Xset anno stimato 2026 · senza codice fiscale');
        await finish.click();
        await expect(second).toHaveCount(0);
        expect(entries().map(({ chart }) => chart)).toEqual([elder, baby]);
        expect(entries().filter(({ chart }) => [mother, younger, archived].includes(chart))).toEqual([]);

        const gone = await addChart(unnumbered('Xone', 'Zrow', 1960)), kept = await addChart(unnumbered('Xone', 'Zrow', 1960));
        const closing = randomUUID(), later = randomUUID();
        await deposit(closing, '--nota', written('nota-due.txt', 'Tosse.'), '--trascrizione', written('trascrizione-due.txt', 'Paziente Xone Zrow, tosse.'));
        await deposit(later, '--nota', written('nota-tre.txt', 'Febbre.'));
        const third = page.getByRole('region', { name: 'Visita ' + closing }), waiting = page.getByRole('region', { name: 'Visita ' + later }).getByRole('searchbox');
        const people = third.getByRole('region', { name: 'Scheda del paziente', exact: true }), listed = people.getByRole('list', { name: 'Schede', exact: true }).getByRole('listitem');
        const same = 'Un’altra scheda ha gli stessi dati. Aprile entrambe per distinguerle.', rest = third.getByRole('button', { name: 'Applica le voci rimaste', exact: true });
        await expect(waiting).toBeVisible({ timeout: 30000 });
        await third.getByLabel('Nome', { exact: true }).fill('Xset');
        await third.getByLabel('Cognome', { exact: true }).fill('Casoy');
        await people.getByRole('searchbox').fill(motherCode);
        await expect(people.getByRole('status')).toHaveText('2 schede');
        await expect(listed).toHaveCount(2);
        await third.locator('details').filter({ hasText: 'Trascrizione' }).locator('summary').click();
        await third.locator('details').getByRole('button', { name: 'Scarta', exact: true }).click();
        await third.getByLabel('Nome', { exact: true }).fill('');
        await third.getByLabel('Cognome', { exact: true }).fill('');
        await people.getByRole('searchbox').fill('zrow');
        await expect(listed).toHaveCount(2);
        await expect(people.getByText(same, { exact: true })).toHaveCount(2);
        await layouts('6-schede-con-gli-stessi-dati', third);
        const take = (id: string) => listed.filter({ has: page.locator(`a[href*="${id}"]`) }).getByRole('button', { name: 'È questa persona', exact: true }).click();
        await take(gone);
        await expect(people.getByRole('button', { name: 'Cambia scheda', exact: true })).toBeFocused();
        await waiting.focus();
        await page.evaluate(async id => {
            const response = await fetch('/api/patients/' + id, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1 }) });
            if (!response.ok) throw new Error('SYNTHETIC_PATIENT_DELETE_FAILED');
        }, gone);
        await expect(people.getByRole('searchbox')).toBeVisible({ timeout: 30000 });
        await expect(waiting).toBeFocused();
        await people.getByRole('searchbox').fill('zrow');
        await expect(listed).toHaveCount(1);
        await expect(people.getByText(same, { exact: true })).toHaveCount(0);
        await take(kept);
        await third.getByRole('article').filter({ hasText: 'Nota' }).getByRole('button', { name: 'Tieni', exact: true }).click();
        await expect(rest).toBeEnabled();
        await page.waitForResponse(response => response.url().endsWith('/incoming?visit=' + closing));
        await expect(rest).toBeEnabled();
        await expect(third.getByText('Da scartare', { exact: true })).toHaveCount(1);
        await expect(third.getByText('Tieni la nota o la trascrizione.', { exact: true })).toHaveCount(0);
        await layouts('7-voci-rimaste', third);
        await rest.click();
        await expect(third).toHaveCount(0);
        expect(entries().map(({ chart }) => chart)).toEqual([elder, baby, kept]);
        expect((await agent('esito-conferma', '--agente', agentRef, '--riferimento', closing)).outcome)
            .toEqual({ stato: 'registrata', registrate: 1, giaInScheda: 0, corrette: 0, scartate: 1, restano: 0 });
    } finally { database.close(); }
});
