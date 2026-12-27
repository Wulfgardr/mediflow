import { expect, test } from './fixtures/isolated-runtime';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import type { Page } from '@playwright/test';
import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { agentVisitPassphrase, createSyntheticAgentMandate } from './agent-visit-utils';
import { switchPreset } from './fixtures/territorial-preset';

const captures = process.env.MEDIFLOW_RICERCA_NOME_CAPTURES;
const code = demoIdentifier(7), namesakeCode = demoIdentifier(11);
const FSE = 'Fascicolo Sanitario (FSE)', MANUAL = 'No, lo scrivo io', steps = /con il tuo accesso, cerca questo codice fiscale/u;
test.describe.configure({ retries: 0 });

function visitOf(page: Page, id: string) {
    const visit = page.getByRole('region', { name: 'Visita ' + id }), form = visit.getByRole('region', { name: 'Nuova scheda', exact: true });
    const question = form.getByRole('group', { name: 'Vuoi cercare nome e cognome fuori da MediFlow?', exact: true });
    return { visit, form, question, steps: form.getByText(steps), given: form.getByLabel('Nome', { exact: true }), family: form.getByLabel('Cognome', { exact: true }),
        option: (name: string) => question.getByRole('radio', { name, exact: true }),
        confirm: form.getByRole('button', { name: 'Confermo: mostra come cercare', exact: true }),
        own: visit.getByRole('radio', { name: 'È del paziente', exact: true }),
        create: visit.getByRole('button', { name: 'Crea scheda e applica la visita', exact: true }) };
}

test('la conferma per cercare un nome fuori da MediFlow vale per una sola visita e non apre nulla', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(300_000);
    const outside: string[] = [];
    page.on('request', request => { if (/^https?:/u.test(request.url()) && new URL(request.url()).hostname !== '127.0.0.1') outside.push(request.url()); });
    page.on('popup', popup => outside.push('finestra ' + popup.url()));
    await page.exposeFunction('syntheticClipboard', () => { outside.push('appunti'); });
    await page.addInitScript(() => {
        const copied: unknown = Reflect.get(globalThis, 'syntheticClipboard');
        const writeText = async () => { if (typeof copied === 'function') await copied(); };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    });

    const credentials = info.outputPath('private-agent'), directory = info.outputPath('visita');
    for (const created of [credentials, directory]) mkdirSync(created, { mode: 0o700 });
    const agent = async (...args: string[]) => {
        const { stdout } = await promisify(execFile)(process.execPath, ['scripts/run-strip-types.mjs', 'packages/agent-client/src/cli.ts', ...args, '--credenziali', credentials],
            { env: { ...process.env, MEDIFLOW_DATA_DIR: info.outputPath('unused-clinical') } });
        return JSON.parse(stdout);
    };
    await createSyntheticAgentMandate(page);
    const pairing = await agent('collega', '--origine', isolatedRuntime.url, '--nome', 'Riga di comando sintetica');
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const { agentRef } = await agent('completa', '--richiesta', pairing.requestId);
    await switchPreset(page, 'core+it+lom');

    const first = randomUUID(), second = randomUUID();
    for (const [id, taxCode] of [[first, code], [second, namesakeCode]] as const) {
        const file = path.join(directory, id + '.txt');
        writeFileSync(file, `Il suo codice fiscale è ${taxCode}. Tosse da tre giorni.`);
        await agent('deposita-senza-codice', '--agente', agentRef, '--visita', id, '--data', '2026-12-07', '--trascrizione', file);
    }
    outside.length = 0;

    const enter = async () => {
        await page.goto(isolatedRuntime.url + '/da-decidere');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    };
    const filters = page.getByRole('navigation', { name: 'Filtri', exact: true });
    const one = visitOf(page, first), other = visitOf(page, second);
    const unanswered = async (target: typeof one) => {
        await expect(target.option(MANUAL)).toBeChecked();
        await expect(target.steps).toHaveCount(0);
        await expect(target.confirm).toHaveCount(0);
    };
    const confirmFirst = async () => {
        await one.option(FSE).check();
        await one.confirm.click();
        await expect(one.steps).toBeFocused();
        await unanswered(other);
    };

    await enter();
    for (const target of [one, other]) {
        await expect(target.own).toBeVisible({ timeout: 30_000 });
        await expect(target.question).toHaveCount(0);
        await target.own.check();
        await unanswered(target);
        await expect(target.form.getByText('Trascrizione', { exact: true })).toBeVisible();
    }
    await confirmFirst();
    for (const width of [1440, 390]) for (const colorScheme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 1600 });
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await one.form.screenshot({ path: path.join(captures ?? info.outputPath(), `ricerca-nome-${width}-${colorScheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: null });
    await page.setViewportSize({ width: 1440, height: 1600 });

    await page.waitForResponse(response => response.url().endsWith('/incoming?visit=' + first));
    await expect(one.steps).toBeVisible();
    await filters.getByRole('link', { name: 'Documenti', exact: true }).click();
    await expect(one.visit).toHaveCount(0);
    await filters.getByRole('link', { name: /^Visite/u }).click();
    await unanswered(one);
    await unanswered(other);

    await confirmFirst();
    await enter();
    for (const target of [one, other]) {
        await target.own.check();
        await unanswered(target);
    }

    await confirmFirst();
    await one.given.fill('Xdemo');
    await one.family.fill('Zcase');
    await expect(one.form.getByText('Il nome corrisponde al codice: verifica che sia il paziente.', { exact: true })).toBeVisible();
    await expect(other.given).toHaveValue('');
    await expect(other.create).toBeDisabled();
    await one.create.click();
    await expect(one.visit).toHaveCount(0);
    await expect(other.form.getByRole('group', { name: 'Schede con un nome simile', exact: true })).toBeVisible();
    await expect(other.question).toHaveCount(0);
    await other.form.getByRole('checkbox', { name: 'È un’altra persona', exact: true }).check();
    await unanswered(other);

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        expect(database.prepare('SELECT id, first_name, last_name, tax_code FROM patients').all()).toEqual([{ id: first, first_name: 'Xdemo', last_name: 'Zcase', tax_code: code }]);
        expect(database.prepare('SELECT DISTINCT patient_id FROM entries').pluck().all()).toEqual([first]);
    } finally { database.close(); }
    expect(outside).toEqual([]);
});
