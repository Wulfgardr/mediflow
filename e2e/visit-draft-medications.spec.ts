import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { expect, test } from '@playwright/test';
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
