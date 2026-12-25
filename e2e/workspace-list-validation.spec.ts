import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures/isolated-runtime';
import { localClientProofHeaders, trustedWebRequestHeaders } from './fixtures/trusted-web-request';

const routes = ['/api/patients', '/api/checkups', '/api/entries'];
const pin = process.env.E2E_PIN || '1234';
test.use({ existingPin: pin });

async function login(client: APIRequestContext, url: string) {
    const transport = { ...localClientProofHeaders(), ...trustedWebRequestHeaders(url) };
    const check = await client.get('/api/auth/check', { headers: transport });
    const result = await client.post('/api/auth/login', {
        headers: { ...transport, 'If-Match': check.headers().etag, 'Idempotency-Key': randomUUID() },
        data: { username: process.env.E2E_USERNAME || 'admin', password: pin },
    });
    expect(result.status()).toBe(200);
    return { transport, control: result.headers().etag, generation: (await result.json()).archiveGeneration as string };
}

async function lists(client: APIRequestContext, transport: Record<string, string>, tags: string[] = []) {
    return Promise.all(routes.map((route, i) => client.get(route, {
        headers: { ...transport, ...(tags[i] && { 'If-None-Match': tags[i] }) },
    })));
}

test('the three Web lists revalidate only within the authenticated read scope', async ({ request, isolatedRuntime }) => {
    const auth = await login(request, isolatedRuntime.url);
    const id = randomUUID();
    const patient = await request.post('/api/patients', { headers: { ...auth.transport, 'x-mediflow-archive-generation': auth.generation },
        data: { id, firstName: 'Persona', lastName: 'Sintetica', taxCode: 'SYN-' + id } });
    expect(patient.status()).toBe(201);
    const first = await lists(request, auth.transport);
    expect(first.map(r => r.status())).toEqual([200, 200, 200]);
    const tags = first.map(r => r.headers().etag ?? '"absent"');
    const hits = await lists(request, auth.transport, tags);
    expect(hits.map(r => r.status())).toEqual([304, 304, 304]);
    for (const [i, hit] of hits.entries()) {
        expect(await hit.body()).toHaveLength(0);
        expect(hit.headers().etag).toBe(tags[i]);
        expect(hit.headers()['cache-control']).toContain('no-store');
    }
    const unconditional = await lists(request, auth.transport);
    expect(unconditional.map(r => r.status())).toEqual([200, 200, 200]);
    for (const [i, response] of unconditional.entries()) {
        expect(response.headers()['content-type']).toContain('application/json');
        expect(await response.body()).toEqual(await first[i].body());
    }
    expect(await first[0].json()).toMatchObject([{ id }]);
    const changeScope = await request.post('/api/context', {
        headers: { ...auth.transport, 'x-mediflow-archive-generation': auth.generation },
        data: { ambulatoryId: 'other-synthetic-scope' },
    });
    expect(changeScope.status()).toBe(200);
    const otherScope = await lists(request, auth.transport, tags);
    expect(otherScope.map(r => r.status())).toEqual([200, 200, 200]);
    const otherTags = otherScope.map(r => r.headers().etag);
    for (const [i, r] of otherScope.entries()) {
        expect(await r.json()).toEqual([]);
        expect(otherTags[i]).not.toBe(tags[i]);
    }
    const lock = await request.post('/api/auth/lock', {
        headers: { ...auth.transport, 'If-Match': auth.control, 'Idempotency-Key': randomUUID() },
    });
    expect(lock.status()).toBe(200);
    expect((await lists(request, auth.transport, otherTags)).map(r => r.status())).toEqual([401, 401, 401]);
    const next = await login(request, isolatedRuntime.url);
    const unlocked = await lists(request, next.transport, otherTags);
    expect(unlocked.map(r => r.status())).toEqual([200, 200, 200]);
    const unlockedTags = unlocked.map(r => r.headers().etag);
    const sql = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { fileMustExist: true });
    try {
        expect(sql.prepare('UPDATE archive_generation SET generation=? WHERE id=1').run(randomUUID()).changes).toBe(1);
    } finally { sql.close(); }
    expect((await lists(request, next.transport, unlockedTags)).map(r => r.status())).toEqual([401, 401, 401]);
    const replaced = await login(request, isolatedRuntime.url);
    expect(replaced.generation).not.toBe(next.generation);
    const newArchive = await lists(request, replaced.transport, unlockedTags);
    expect(newArchive.map(r => r.status())).toEqual([200, 200, 200]);
    const logout = await request.post('/api/auth/logout', { headers: replaced.transport });
    expect(logout.status()).toBe(204);
    expect((await lists(request, replaced.transport, newArchive.map(r => r.headers().etag))).map(r => r.status()))
        .toEqual([401, 401, 401]);
});

test('each committed clinical change invalidates exactly the lists it changes', async ({ request, isolatedRuntime }) => {
    const { transport, generation } = await login(request, isolatedRuntime.url);
    const sql = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { fileMustExist: true });
    const id = randomUUID();
    const initial = await lists(request, transport);
    let tags = initial.map(r => r.headers().etag);
    let bodies = await Promise.all(initial.map(r => r.text()));
    const verify = async (counts: number[]) => {
        const responses = await lists(request, transport, tags);
        const complete = await lists(request, transport);
        expect(complete.map(r => r.status())).toEqual([200, 200, 200]);
        const current = await Promise.all(complete.map(r => r.text()));
        const rows = await Promise.all(complete.map(r => r.json()));
        expect(rows.map(list => list.length)).toEqual(counts);
        expect(responses.map(r => r.status())).toEqual(current.map((body, i) => body === bodies[i] ? 304 : 200));
        expect(current).not.toEqual(bodies);
        for (const [i, response] of responses.entries()) {
            expect(await response.text()).toBe(current[i] === bodies[i] ? '' : current[i]);
            expect(response.headers().etag === tags[i]).toBe(current[i] === bodies[i]);
        }
        tags = complete.map(r => r.headers().etag);
        expect(responses.map(r => r.headers().etag)).toEqual(tags);
        bodies = current;
        expect((await lists(request, transport, tags)).map(r => r.status())).toEqual([304, 304, 304]);
        return rows;
    };
    try {
        const created = await request.post('/api/patients', { headers: { ...transport, 'x-mediflow-archive-generation': generation },
            data: { id, firstName: 'Persona', lastName: 'Sintetica', taxCode: 'SYN-' + id } });
        expect(created.status()).toBe(201);
        await verify([1, 0, 0]);
        sql.exec('BEGIN IMMEDIATE');
        try {
            sql.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES (?, ?, 1, 'Controllo', 'pending')").run(id, id);
            const beforeCommit = await lists(request, transport, tags);
            expect(beforeCommit.map(r => r.status())).toEqual([304, 304, 304]);
            sql.exec('COMMIT');
        } finally {
            if (sql.inTransaction) sql.exec('ROLLBACK');
        }
        const full = await verify([1, 1, 0]);
        expect(full[1][0]).toHaveProperty('notes');
        const agenda = await request.get('/api/checkups?metadata=true', { headers: { ...transport, 'If-None-Match': tags[1] ?? '' } });
        expect(agenda.status()).toBe(200);
        expect(agenda.headers().etag).not.toBe(tags[1]);
        expect(await agenda.json()).toEqual([{ id, patientId: id, date: full[1][0].date, title: 'Controllo', status: 'pending', deletedAt: null }]);
        sql.prepare("INSERT INTO entries(id,patient_id,type,date,title,content) VALUES (?, ?, 'note', 1, 'Nota', 'Sintetica')").run(id, id);
        const saved = await verify([1, 1, 1]);
        for (const [patientId, entryId, expected] of [[id, id, saved[2]], [id, 'other', []], ['other', id, []]] as const) {
            const receipt = await request.get(`/api/entries?patientId=${patientId}&entryId=${entryId}`, { headers: transport });
            expect(receipt.status()).toBe(200);
            expect(await receipt.json()).toEqual(expected);
        }
        for (const [index, table] of ['patients', 'checkups', 'entries'].entries()) {
            const field = table === 'patients' ? 'first_name' : 'title';
            sql.prepare(`UPDATE ${table} SET ${field} = 'Correzione' WHERE id=?`).run(id);
            const rows = await verify([1, 1, 1]);
            expect(rows[index][0][table === 'patients' ? 'firstName' : 'title']).toBe('Correzione');
            sql.prepare(`UPDATE ${table} SET deleted_at=1 WHERE id=?`).run(id);
            await verify(table === 'patients' ? [0, 0, 0] : table === 'checkups' ? [1, 0, 1] : [1, 1, 0]);
            sql.prepare(`UPDATE ${table} SET deleted_at=NULL WHERE id=?`).run(id);
            await verify([1, 1, 1]);
        }
    } finally { sql.close(); }
});

test.describe('expiry', () => {
    test.use({ sessionTtlMs: 1500 });
    test('an expired session receives 401 with its original list validators', async ({ request, isolatedRuntime }) => {
        const { transport } = await login(request, isolatedRuntime.url);
        const first = await lists(request, transport);
        const tags = first.map(r => r.headers().etag);
        expect((await lists(request, transport, tags)).map(r => r.status())).toEqual([304, 304, 304]);
        await expect.poll(async () => (await lists(request, transport, tags)).map(r => r.status())).toEqual([401, 401, 401]);
    });
});
