import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { db, type Attachment } from './db.ts';
import { generateMasterKey } from './security/security.ts';

test('property: an attachment creation leaves any client date out of the request', async (t) => {
    const key = await generateMasterKey();
    db.setKey(key);
    t.after(() => db.setKey(null));
    t.mock.method(globalThis, 'fetch', async (url: unknown, request: RequestInit) => {
        assert.equal(url, '/api/attachments');
        assert.equal(request.method, 'POST');
        const body = JSON.parse(request.body as string);
        assert.equal(Object.hasOwn(body, 'createdAt'), false);
        return Response.json({ id: body.id }, { status: 201 });
    });
    const instant = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2050, 0, 1) });
    await fc.assert(fc.asyncProperty(instant, async (milliseconds) => {
        const attachment: Attachment = {
            id: 'synthetic-attachment', patientId: 'synthetic-patient', name: 'synthetic.txt',
            type: 'text/plain', size: 4, data: 'data:text/plain;base64,dGVzdA==',
            path: 'uploads/synthetic.txt', createdAt: new Date(milliseconds),
        };
        assert.equal(await db.attachments.add(attachment), attachment.id);
        assert.equal(attachment.createdAt.getTime(), milliseconds);
    }), { seed: 2026113005, numRuns: 20 });
});
