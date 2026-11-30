import { test, expect } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';
import { webcrypto } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { encryptData } from '../lib/security/security';

test('a chart whose diagnoses this session cannot read opens and shows them as protected', async ({ page, isolatedRuntime }) => {
    test.setTimeout(90_000);
    const pin = '314159';
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await bootstrapUnlockedSession(page, pin);
    const patientId = await page.evaluate(async () => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ firstName: 'Scheda', lastName: 'Protetta', taxCode: 'SCHPRT80A01H501Z', birthDate: '1980-01-01T00:00:00.000Z', diagnoses: [] }) });
        if (!response.ok) throw new Error(`Synthetic patient: HTTP ${response.status}`);
        return (await response.json() as { id: string }).id;
    });
    const file = path.join(isolatedRuntime.dataDirectory, 'medical.db');
    const otherKey = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
    const sealed = await encryptData([{ code: '1A00', description: 'Diagnosi sintetica', system: 'ICD-11', date: '2026-01-01T00:00:00.000Z' }], otherKey);
    const foreign = `ENC:${sealed.iv}:${sealed.data}`;
    const writer = new Database(file, { fileMustExist: true });
    try { writer.prepare('UPDATE patients SET diagnoses = ? WHERE id = ?').run(foreign, patientId); } finally { writer.close(); }

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
    await openPatientSection(page, 'terapie');
    const pane = page.locator('#terapie');
    await pane.getByRole('button', { name: 'Nuova terapia', exact: true }).click();
    await expect(pane.getByTestId('protected-value')).toHaveText('Dato protetto');
    expect(errors).toEqual([]);

    const reader = new Database(file, { readonly: true, fileMustExist: true });
    try {
        expect(reader.prepare('SELECT version, diagnoses FROM patients WHERE id = ?').get(patientId)).toEqual({ version: 1, diagnoses: foreign });
    } finally { reader.close(); }
});
