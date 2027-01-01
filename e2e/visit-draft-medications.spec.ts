import { fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test, type APIResponse } from '@playwright/test';
import { openSyntheticPatient, unlockSyntheticSheet } from './fixtures/synthetic-sheet';
import { startEntry } from './utils';

test('la bozza distingue sospensione e inizio, conserva i decimali e non importa farmaci', async ({ page, baseURL }) => {
    const { post, archivePath } = await unlockSyntheticSheet(page, baseURL);
    const lastName = `Sintetico ${randomUUID().slice(0, 8)}`;
    const id = await post('patients', { firstName: 'Demo', lastName, identifierType: 'none', taxCode: '',
        birthDatePrecision: 'estimated', birthYear: 1960 });
    await openSyntheticPatient(page, lastName, `${lastName} Demo`, id);
    const editor = await startEntry(page);
    await page.getByText('Bozza locale e sessione', { exact: true }).click();
    const sentence = 'Sospende Zeprova 0,25 mg e inizia Telfinto 10 mg.';
    await page.locator('#dictated-draft').fill(sentence);
    const ready = page.waitForResponse(response => new URL(response.url()).pathname === '/api/visit-session/draft');
    await page.getByRole('button', { name: 'Elabora bozza', exact: true }).click();
    const response = await ready;
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.safety.writesPerformed).toEqual([]);
    expect(result.medications).toMatchObject([
        { drugQuery: 'Zeprova', dosage: '0,25 mg', therapyState: 'inactive', canApply: false, evidence: sentence },
        { drugQuery: 'Telfinto', dosage: '10 mg', therapyState: 'active', canApply: false, evidence: sentence },
    ]);
    const session = page.locator('#sessione-visita');
    await expect(session.getByText('Non importati', { exact: true })).toBeVisible();
    const rows = session.getByRole('list', { name: 'Farmaci rilevati' }).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    const first = rows.filter({ has: page.getByText('Zeprova 0,25 mg', { exact: true }) });
    await expect(first).toContainText('Sospensione o mancata assunzione');
    await expect(rows.filter({ has: page.getByText('Telfinto 10 mg', { exact: true }) })).toContainText('Assunzione da confermare');
    await first.getByText('Leggi la frase', { exact: true }).click();
    await expect(first.getByText(sentence, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Attiva modalità riservata', exact: true }).click();
    const masked = rows.locator('[data-privacy-masked="true"]');
    await expect(masked).toHaveCount(8);
    expect(await masked.evaluateAll(items => items.every(item =>
        getComputedStyle(item).filter.includes('blur') && item.querySelector('[aria-hidden="true"][inert]')))).toBe(true);
    await page.getByRole('button', { name: 'Disattiva modalità riservata', exact: true }).click();
    await page.locator('#dictated-draft').fill('Assume Zeprova 0,25 mg, Telfinto.');
    await expect(rows).toHaveCount(0);
    await page.getByRole('button', { name: 'Elabora bozza', exact: true }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByText('Zeprova 0,25 mg', { exact: true })).toBeVisible();
    await expect(rows.last().getByText('Telfinto', { exact: true })).toBeVisible();
    await expect(rows.last()).toContainText('Nessuna corrispondenza proposta');
    await page.locator('#dictated-draft').fill('Assume Zeprova 0, 25 mg.');
    await expect(rows).toHaveCount(0);
    await page.getByRole('button', { name: 'Elabora bozza', exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(['Dose da verificare nella frase originale.']);
    await expect(editor).toHaveText('');
    const archive = new Database(archivePath, { readonly: true, fileMustExist: true });
    try {
        expect(archive.prepare('SELECT id FROM therapies WHERE patient_id = ?').all(id)).toEqual([]);
        expect(archive.prepare('SELECT id FROM entries WHERE patient_id = ?').all(id)).toEqual([]);
    } finally { archive.close(); }
});

test('una bozza già divisa resta modificabile senza una seconda elaborazione', async ({ page, baseURL }) => {
    const { post } = await unlockSyntheticSheet(page, baseURL);
    const lastName = `Sintetico ${randomUUID().slice(0, 8)}`;
    const id = await post('patients', { firstName: 'Demo', lastName, identifierType: 'none', taxCode: '',
        birthDatePrecision: 'estimated', birthYear: 1960 });
    await openSyntheticPatient(page, lastName, `${lastName} Demo`, id);
    await startEntry(page);
    await page.getByText('Bozza locale e sessione', { exact: true }).click();
    const draft = page.locator('#dictated-draft');
    const elaborate = page.getByRole('button', { name: 'Elabora bozza', exact: true });
    const run = async (status: number) => {
        const ready = page.waitForResponse(response => new URL(response.url()).pathname === '/api/visit-session/draft');
        await elaborate.click();
        expect((await ready).status()).toBe(status);
    };
    await draft.fill('Riferisce tosse. Controllo a 48 ore.');
    await run(200);
    await expect(draft).toHaveValue(/^S: Riferisce tosse\./u);
    const amended = (await draft.inputValue()) + '\nriga aggiunta\n- Zeprova 5 mg\n- Telfinto 10 mg';
    await draft.fill(amended);
    await run(400);
    await expect(page.getByRole('alert').filter({ hasText: 'La bozza è già divisa' })).toBeVisible();
    await expect(draft).toHaveValue(amended);
    await expect(page.getByRole('list', { name: 'Farmaci rilevati' })).toHaveCount(0);
    await page.getByRole('checkbox', { name: /Ho rivisto questa proposta/ }).check();
    await page.getByRole('button', { name: 'Inserisci nel resoconto' }).click();
    await expect(draft).toHaveValue('');
    await expect(page.locator('[contenteditable="true"]').filter({ hasText: 'riga aggiunta' })).toContainText('Telfinto 10 mg');
});

test('una negazione interrotta non propone il farmaco e lascia la bozza modificabile', async ({ page, baseURL }) => {
    const { post } = await unlockSyntheticSheet(page, baseURL);
    const lastName = `Sintetico ${randomUUID().slice(0, 8)}`;
    const id = await post('patients', { firstName: 'Demo', lastName, identifierType: 'none', taxCode: '',
        birthDatePrecision: 'estimated', birthYear: 1960 });
    await openSyntheticPatient(page, lastName, `${lastName} Demo`, id);
    await startEntry(page);
    await page.getByText('Bozza locale e sessione', { exact: true }).click();
    const draft = page.locator('#dictated-draft');
    const original = 'Non è\npiù in terapia con Zeprova 5 mg.';
    const elaborate = page.getByRole('button', { name: 'Elabora bozza', exact: true });
    const rows = page.getByRole('list', { name: 'Farmaci rilevati' });
    await draft.fill(original);
    const ready = page.waitForResponse(response => new URL(response.url()).pathname === '/api/visit-session/draft');
    await elaborate.click();
    expect((await ready).status()).toBe(200);
    await expect(page.getByRole('alert').filter({ hasText: 'Il testo su più righe' })).toBeVisible();
    await expect(draft).toHaveValue(original);
    await expect(rows).toHaveCount(0);
    const inline = 'Tosse. O: Assume Zeprova 5 mg.';
    await draft.fill(inline);
    const response = page.waitForResponse(item => new URL(item.url()).pathname === '/api/visit-session/draft');
    await elaborate.click();
    expect((await response).status()).toBe(200);
    await expect(page.getByRole('alert').filter({ hasText: 'Il testo è rimasto invariato' })).toBeVisible();
    await expect(draft).toHaveValue(inline);
    await expect(rows).toHaveCount(0);
    await draft.fill('Non assume Zeprova 5 mg.');
    await elaborate.click();
    await expect(rows).toContainText('Sospensione o mancata assunzione');
});

test('la risposta di una bozza superata non mostra i vecchi farmaci nel testo corretto', async ({ page, baseURL }) => {
    const { post } = await unlockSyntheticSheet(page, baseURL);
    const lastName = `Sintetico ${randomUUID().slice(0, 8)}`;
    const id = await post('patients', { firstName: 'Demo', lastName, identifierType: 'none', taxCode: '',
        birthDatePrecision: 'estimated', birthYear: 1960 });
    await openSyntheticPatient(page, lastName, `${lastName} Demo`, id);
    await startEntry(page);
    await page.getByText('Bozza locale e sessione', { exact: true }).click();
    const draft = page.locator('#dictated-draft');
    const arrived = Promise.withResolvers<APIResponse>(), release = Promise.withResolvers<void>();
    await page.route('**/api/visit-session/draft', async route => {
        const response = await fetchInterceptedRequest(route);
        arrived.resolve(response);
        await release.promise;
        await route.fulfill({ response });
    }, { times: 1 });
    const next = 'Riferisce tosse.';
    const elaborate = page.getByRole('button', { name: 'Elabora bozza', exact: true });
    await draft.fill('Assume Zeprova 5 mg.');
    await elaborate.click();
    const reply = await arrived.promise;
    try {
        expect(reply.status()).toBe(200);
        expect((await reply.json()).medications).toMatchObject([{ drugQuery: 'Zeprova', dosage: '5 mg' }]);
        await expect(elaborate).toBeDisabled();
        await draft.fill(next);
    } finally { release.resolve(); }
    await expect(elaborate).toBeEnabled();
    await expect(draft).toHaveValue(next);
    await expect(page.getByText('Da avviare', { exact: true })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: 'Elaborazione non riuscita' })).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Farmaci rilevati' })).toHaveCount(0);
    await elaborate.click();
    await expect(draft).toHaveValue(/^S: Riferisce tosse\./u);
});

for (const answer of ['valida', 'divisa', 'errore', 'non-json'] as const) {
    test('una risposta superata non cambia la bozza riscritta, risposta ' + answer, async ({ page, baseURL }) => {
        const { post } = await unlockSyntheticSheet(page, baseURL);
        const lastName = `Sintetico ${randomUUID().slice(0, 8)}`;
        const id = await post('patients', { firstName: 'Demo', lastName, identifierType: 'none', taxCode: '',
            birthDatePrecision: 'estimated', birthYear: 1960 });
        await openSyntheticPatient(page, lastName, `${lastName} Demo`, id);
        await startEntry(page);
        await page.getByText('Bozza locale e sessione', { exact: true }).click();
        const draft = page.locator('#dictated-draft');
        const elaborate = page.getByRole('button', { name: 'Elabora bozza', exact: true });
        const arrived = Promise.withResolvers<APIResponse>(), release = Promise.withResolvers<void>();
        const original = answer === 'divisa' ? 'P: Controllo\nnota aggiunta' : 'Assume Zeprova 5 mg.';
        const corrected = 'Testo modificato a mano.';
        const returned = answer === 'divisa' || answer === 'valida';
        await page.route('**/api/visit-session/draft', async route => {
            const response = await fetchInterceptedRequest(route);
            arrived.resolve(response);
            await release.promise;
            if (answer === 'non-json') await route.fulfill({ status: 500, contentType: 'text/plain', body: 'errore sintetico' });
            else if (answer === 'errore') await route.fulfill({ status: 500, json: { error: 'Errore sintetico' } });
            else await route.fulfill({ response });
        }, { times: 1 });
        await draft.fill(original);
        await elaborate.click();
        const response = await arrived.promise;
        try {
            expect(response.status()).toBe(answer === 'divisa' ? 400 : 200);
            if (answer === 'valida') expect((await response.json()).medications).toMatchObject([{ drugQuery: 'Zeprova' }]);
            await expect(elaborate).toBeDisabled();
            await draft.fill(corrected);
            if (returned) await draft.fill(original);
        } finally { release.resolve(); }
        await expect(elaborate).toBeEnabled();
        await expect(draft).toHaveValue(returned ? original : corrected);
        await expect(page.getByRole('alert').filter({ hasText: /La bozza è già divisa|Elaborazione non riuscita/ })).toHaveCount(0);
        await expect(page.getByRole('list', { name: 'Farmaci rilevati' })).toHaveCount(0);
        await expect(page.getByText('Da avviare', { exact: true })).toBeVisible();
        await expect(page.getByRole('checkbox', { name: /Ho rivisto questa proposta/ })).not.toBeChecked();
        if (returned) {
            await elaborate.click();
            if (answer === 'valida') await expect(page.getByRole('list', { name: 'Farmaci rilevati' })).toContainText('Zeprova');
            else await expect(page.getByRole('alert').filter({ hasText: 'La bozza è già divisa' })).toBeVisible();
        }
    });
}
