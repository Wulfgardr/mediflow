import Database from 'better-sqlite3';
import path from 'node:path';
import { test, expect } from './fixtures/isolated-runtime';
import { syntheticArchiveSealer } from './fixtures/synthetic-sheet';
import { encryptData, generateMasterKey } from '../lib/security/security';
import { documentRequests } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

const pin = '314159';
const endpoint = '/api/system/icd11-reference-count';
const heading = 'Diagnosi ICD-11 senza riferimenti al catalogo';
const diagnosis = { system: 'ICD-11', code: 'BA00', description: 'Descrizione di prova', date: '2025-01-03' };
const uri = { canonicalUri: 'http://id.who.int/icd/release/11/mms/12345' };
const version = { reference: { releaseId: '2025-01' } };
const linked = { ...diagnosis, ...uri, ...version };

test.use({ existingPin: pin });

for (const expected of [0, 3]) {
    test(`Diagnostica mostra ${expected} diagnosi ICD-11 senza riferimenti`, async ({ page, isolatedRuntime }) => {
        test.setTimeout(90_000);
        await bootstrapUnlockedSession(page, pin);
        const archive = path.join(isolatedRuntime.dataDirectory, 'medical.db');
        const db = new Database(archive, { fileMustExist: true });
        try {
            const { id } = db.prepare<[], { id: string }>('SELECT id FROM users').get()!;
            const seal = await syntheticArchiveSealer(archive, id, pin);
            const encrypted = await seal([linked, ...(expected ? [diagnosis, diagnosis] : [])]);
            const legacy = [{ ...diagnosis, system: 'ICD-10' }, { ...diagnosis, ...uri }, { ...diagnosis, ...version }];
            const insert = db.prepare('INSERT INTO patients (id, first_name, last_name, tax_code, diagnoses, is_archived, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
            insert.run('synthetic-a', 'Nome', 'Sintetico', 'A', encrypted, 0, null);
            insert.run('synthetic-b', 'Nome', 'Sintetico', 'B', JSON.stringify(expected ? [...legacy, diagnosis] : legacy), 1, null);
            insert.run('synthetic-c', 'Nome', 'Sintetico', 'C', JSON.stringify([diagnosis]), 0, 1);
            const snapshot = () => db.prepare('SELECT * FROM patients ORDER BY id').all();
            const before = snapshot();
            await openUnlockedDocument(page, '/settings/diagnostica', pin);
            const panel = page.getByRole('region', { name: heading, exact: true });
            await expect(panel.getByRole('status')).toHaveText(String(expected));
            const wire = await documentRequests(page).get(endpoint);
            expect(wire.status()).toBe(200);
            expect(await wire.json()).toEqual({ plainCount: expected ? 1 : 0, encryptedLists: [encrypted] });
            expect(snapshot()).toEqual(before);
            await test.info().attach('conteggio', { body: await panel.screenshot(), contentType: 'image/png' });

            if (expected) {
                const update = db.prepare("UPDATE patients SET diagnoses = ? WHERE id = 'synthetic-a'");
                const foreign = await encryptData([diagnosis], await generateMasterKey());
                update.run(`ENC:${foreign.iv}:${foreign.data}`);
                await openUnlockedDocument(page, '/settings/diagnostica', pin);
                await expect(panel.getByRole('alert')).toBeVisible();
                await expect(panel.getByRole('status')).toHaveCount(0);

                update.run('ENC:lista illeggibile');
                const unreadable = await documentRequests(page).get(endpoint);
                expect(unreadable.status()).toBe(503);
                expect(await unreadable.json()).toEqual({ error: 'icd11_count_unavailable' });
                update.run(encrypted);
                await panel.getByRole('button', { name: 'Riprova' }).click();
                await expect(panel.getByRole('status')).toHaveText(String(expected));
                expect(snapshot()).toEqual(before);
            }
        } finally { db.close(); }
    });
}
