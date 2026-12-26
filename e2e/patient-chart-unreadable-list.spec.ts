import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { test, expect } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { encryptData } from '../lib/security/security';
import { createWhoCatalogStore } from '../lib/reference-data/icd11-embedded-store';

test('saving a therapy from the ICD catalog preserves the chart’s unreadable diagnoses', async ({ page, isolatedRuntime }) => {
    test.setTimeout(90_000);
    const pin = '314159';
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await bootstrapUnlockedSession(page, pin);
    const patientId = await page.evaluate(async taxCode => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ firstName: 'Scheda', lastName: 'Protetta', taxCode, birthDate: '1980-01-01T00:00:00.000Z', diagnoses: [] }) });
        if (!response.ok) throw new Error(`Synthetic patient: HTTP ${response.status}`);
        return (await response.json() as { id: string }).id;
    }, demoIdentifier(130));
    const file = path.join(isolatedRuntime.dataDirectory, 'medical.db');
    const otherKey = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
    const sealed = await encryptData([{ code: '1A00', description: 'Diagnosi sintetica', system: 'ICD-11', date: '2026-01-01T00:00:00.000Z' }], otherKey);
    const foreign = `ENC:${sealed.iv}:${sealed.data}`;
    const writer = new Database(file, { fileMustExist: true });
    try { writer.prepare('UPDATE patients SET diagnoses = ? WHERE id = ?').run(foreign, patientId); } finally { writer.close(); }

    const catalog = createWhoCatalogStore(path.join(isolatedRuntime.dataDirectory, 'icd11-catalog.sqlite'));
    try {
        const input = readFileSync(path.resolve(__dirname, '../lib/reference-data/fixtures/icd11-simple-tabulation.synthetic.tsv'));
        const revision = catalog.status().revision;
        const assertCurrent = () => undefined;
        const preview = catalog.stage(input, revision, assertCurrent, 'synthetic-e2e');
        catalog.activate(preview.previewId, revision, assertCurrent, 'synthetic-e2e');
    } finally { catalog.close(); }

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    await openPatientSection(page, 'terapie');
    const pane = page.locator('#terapie');
    await pane.getByRole('button', { name: 'Nuova terapia', exact: true }).click();
    await expect(pane.getByTestId('protected-value')).toHaveText('Dato protetto');
    await pane.getByLabel('Farmaco manuale o galenico').check();
    await pane.locator('input[name="drugName"]').fill('Preparazione sintetica');
    await pane.getByRole('textbox', { name: 'Posologia', exact: true }).fill('Dose sintetica');
    const diagnosis = pane.locator(`#therapy-diagnosis-${patientId}`);
    await diagnosis.fill('Synthetic amber');
    const code = pane.getByRole('option', { name: 'Synthetic amber condition ICD-11 AA00', exact: true });
    await expect(code).toBeVisible();
    await code.click();
    await expect(diagnosis).toHaveValue('AA00 - Synthetic amber condition');
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/therapies'
        && response.request().method() === 'POST');
    const [response] = await Promise.all([saved, pane.getByRole('button', { name: 'Salva terapia', exact: true }).click()]);
    expect(response.status()).toBe(201);
    await expect(pane.getByRole('button', { name: 'Salva terapia', exact: true })).toHaveCount(0);
    await expect(pane.getByRole('row').filter({ hasText: 'Preparazione sintetica' })).toContainText('Dose sintetica');
    expect(errors).toEqual([]);

    const reader = new Database(file, { readonly: true, fileMustExist: true });
    try {
        expect(reader.prepare('SELECT status FROM therapies WHERE patient_id = ?').all(patientId)).toEqual([{ status: 'active' }]);
        expect(reader.prepare('SELECT version, diagnoses FROM patients WHERE id = ?').get(patientId)).toEqual({ version: 1, diagnoses: foreign });
    } finally { reader.close(); }
});
