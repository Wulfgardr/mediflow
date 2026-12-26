import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from './fixtures/isolated-runtime';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pairSyntheticVisitAgent, agentVisitPassphrase } from './agent-visit-utils';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';

test.describe.configure({ retries: 0 });
test('a cookie-free agent deposits encrypted text while the doctor is idle-locked and reopens it after process restart', async ({ page, isolatedRuntime, playwright }, testInfo) => {
    test.setTimeout(150000);
    const agent = await playwright.request.newContext({ baseURL: isolatedRuntime.url });
    try {
        await page.clock.install();
        const { mandate, token } = await pairSyntheticVisitAgent(page, agent, ['visita.apri', 'visita.nota', 'visita.chiudi']);
        await page.clock.fastForward(16 * 60 * 1000);
        await expect(page.getByLabel('Passphrase', { exact: true })).toBeVisible();
        const visitId = randomUUID(), itemId = randomUUID();
        const sentinel = 'SYNTHETIC_AGENT_CASSETTE_REOPEN_6742';
        const context = { mandateRef: mandate.id, visitId };
        const anchor = sealAgentItemNode(mandate.publicKey, { ...context, itemId: visitId, kind: 'anchor' }, new TextEncoder().encode(JSON.stringify({ fiscalCode: 'SYNTHETIC_CF_6742' })));
        const headers = { Authorization: 'Bearer ' + token };
        expect((await agent.get('/api/agent/v1/context', { headers })).status()).toBe(200);
        const open = await agent.post('/api/agent/v1/visits', { headers, data: { operation: 'visita.apri', visitId, anchor } });
        expect(open.status()).toBe(201);
        const bytes = new TextEncoder().encode(JSON.stringify({ text: sentinel }));
        const item = { id: itemId, kind: 'note', envelope: sealAgentItemNode(mandate.publicKey, { ...context, itemId, kind: 'note' }, bytes), byteLength: bytes.length, documentHash: null };
        const add = await agent.post('/api/agent/v1/visits', { headers, data: { operation: 'visita.nota', visitId, expectedRevision: 1, item } });
        expect(add.status()).toBe(201);
        const therapyId = randomUUID();
        const therapy = { id: therapyId, kind: 'therapy', envelope: sealAgentItemNode(mandate.publicKey, { ...context, itemId: therapyId, kind: 'therapy' }, bytes), byteLength: bytes.length, documentHash: null };
        const denied = await agent.post('/api/agent/v1/visits', { headers, data: { operation: 'visita.proponi.terapia', visitId, expectedRevision: 2, item: therapy } });
        expect(denied.status()).toBe(403);
        const close = await agent.post('/api/agent/v1/visits', { headers, data: { operation: 'visita.chiudi', visitId, expectedRevision: 2 } });
        expect(close.status()).toBe(201);
        const closed = await close.json();
        expect(closed.receipt.itemCount).toBe(1);
        expect(JSON.stringify(closed)).not.toContain(token);
        for (const file of ['medical.db', 'medical.db-wal']) {
            try { expect(readFileSync(path.join(isolatedRuntime.dataDirectory, file)).includes(Buffer.from(sentinel))).toBe(false); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
        await isolatedRuntime.restart();
        await page.clock.resume();
        await page.goto(isolatedRuntime.url + '/in-arrivo');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
        await expect(page.getByText(sentinel, { exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'SYNTHETIC_CF_6742', exact: true })).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('cassetta-riaperta.png'), fullPage: true });
        expect(readFileSync(path.join(isolatedRuntime.dataDirectory, '..', 'server.log'), 'utf8')).not.toContain(token);
        expect((await agent.storageState()).cookies).toEqual([]);
    } finally { await agent.dispose(); }
});

test('a background reread keeps the batch available and preserves a new chart choice', async ({ page, isolatedRuntime, playwright }) => {
    test.setTimeout(120000);
    const agent = await playwright.request.newContext({ baseURL: isolatedRuntime.url });
    const rereadStarted = Promise.withResolvers<void>();
    const resumeReread = Promise.withResolvers<void>();
    try {
        const { mandate, token } = await pairSyntheticVisitAgent(page, agent, ['visita.apri', 'visita.nota', 'visita.chiudi']);
        const knownCode = demoIdentifier(1);
        const created = await page.evaluate(async taxCode => {
            const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName: 'Persona', lastName: 'Sintetica', taxCode, address: '', phone: '', diagnoses: [] }) });
            return response.status;
        }, knownCode);
        expect(created).toBe(201);
        const deposit = async (fiscalCode: string, text: string) => {
            const visitId = randomUUID(), itemId = randomUUID();
            const seal = (id: string, kind: 'anchor' | 'note', value: object) => {
                const bytes = new TextEncoder().encode(JSON.stringify(value));
                return { envelope: sealAgentItemNode(mandate.publicKey, { mandateRef: mandate.id, visitId, itemId: id, kind }, bytes), byteLength: bytes.length };
            };
            const send = async (data: object) => {
                const response = await agent.post('/api/agent/v1/visits', { headers: { Authorization: 'Bearer ' + token }, data: { visitId, ...data } });
                expect(response.status()).toBe(201);
            };
            await send({ operation: 'visita.apri', anchor: seal(visitId, 'anchor', { fiscalCode }).envelope });
            await send({ operation: 'visita.nota', expectedRevision: 1, item: { id: itemId, kind: 'note', ...seal(itemId, 'note', { text }), documentHash: null } });
            await send({ operation: 'visita.chiudi', expectedRevision: 2 });
            return visitId;
        };
        for (let index = 1; index <= 20; index++) await deposit(knownCode, 'Visita sintetica ' + index);
        const newVisit = await deposit(demoIdentifier(11), 'Nota sintetica per una nuova scheda');
        await page.getByRole('complementary', { name: 'MediFlow', exact: true }).getByRole('link', { name: 'Da decidere' }).click();
        await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
        await expect(page.getByText('20 visite pronte', { exact: false })).toBeVisible();
        const batch = page.getByRole('button', { name: 'Applica le 20 visite pronte', exact: true });
        const chart = page.getByRole('region', { name: 'Visita ' + newVisit, exact: true });
        const keep = chart.getByRole('button', { name: 'Tieni', exact: true });
        await expect(batch).toBeEnabled();
        await expect(keep).toBeEnabled();
        await page.route(url => url.pathname === '/api/agent-mandates/incoming' && url.search === '', async route => {
            if (route.request().method() === 'GET') {
                rereadStarted.resolve();
                await resumeReread.promise;
            }
            await route.continue();
        });
        await rereadStarted.promise;
        const canApply = await batch.isEnabled();
        expect.soft(canApply, 'the batch stays enabled while the automatic read is held').toBe(true);
        if (await keep.isEnabled()) await keep.click();
        const staged = chart.getByText('Da tenere', { exact: true });
        expect.soft(await staged.isVisible(), 'the new chart choice is visible before the read finishes').toBe(true);
        if (canApply) await batch.click();
        resumeReread.resolve();
        if (canApply) await expect(page.getByText('20 applicate, 1 resta', { exact: true })).toBeVisible();
        await expect.soft(staged).toBeVisible({ timeout: 2000 });
    } finally {
        resumeReread.resolve();
        await agent.dispose();
    }
});
