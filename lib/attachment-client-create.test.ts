import { expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
/* encrypted browser payload against the authoritative creation schema. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { captureAttachmentWritePrecondition, db, type Attachment } from './db';
import { attachmentCreateSchema, attachmentDeleteSchema } from './api-schemas/attachments';
import { ReportWaitChangedError } from './attachment-collection-client';
import { createDossierPorts } from './document-dossier-ports';
import { subscribeDbChange } from './live-query';
import { generateMasterKey, decryptData } from './security/security';

test('attachment creation sends encrypted input and leaves timestamps to the host', async t => {
    const key = await generateMasterKey();
    db.setKey(key);
    t.after(() => db.setKey(null));
    const input: Attachment = {
        id: 'synthetic-attachment', patientId: 'synthetic-patient', name: 'synthetic.txt',
        type: 'text/plain', size: 4, data: 'data:text/plain;base64,dGVzdA==',
        path: 'uploads/synthetic.txt', createdAt: new Date('2020-01-01T00:00:00.000Z'),
    };
    t.mock.method(globalThis, 'fetch', async (url: unknown, options: RequestInit) => {
        assert.equal(url, '/api/attachments');
        assert.equal(options.method, 'POST');
        const body = JSON.parse(options.body as string);
        assert.equal(Object.hasOwn(body, 'createdAt'), false);
        assert.equal(attachmentCreateSchema.safeParse(body).success, true);
        for (const field of ['name', 'path', 'data'] as const) {
            assert.match(body[field], /^ENC:/);
            const [, iv, data] = body[field].split(':');
            assert.equal(await decryptData(data, iv, key), input[field]);
        }
        return Response.json({ id: input.id }, { status: 201 });
    });
    assert.equal(await db.attachments.add(input), input.id);
    assert.equal(input.createdAt.toISOString(), '2020-01-01T00:00:00.000Z');
});

test('il salvataggio porta le attese scelte e dice se sono cambiate', async t => {
    db.setKey(await generateMasterKey());
    t.after(() => db.setKey(null));
    const ports = createDossierPorts();
    const input = { id: 'synthetic-report', patientId: 'synthetic-patient', name: 'referto.pdf', type: 'application/pdf', size: 1,
        bytes: new Uint8Array([1]), parseEvidenceArtifactSnapshot: '{}' };
    const currentness = { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 };
    const sent: unknown[] = [];
    let changed = false;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        const body = JSON.parse(String(options.body));
        assert.equal(attachmentCreateSchema.safeParse(body).success, true);
        sent.push(body.closes);
        return changed ? Response.json({ code: 'report_changed', error: 'x' }, { status: 409 }) : Response.json({ id: input.id, currentness }, { status: 201 });
    });
    let refreshed = 0;
    t.after(subscribeDbChange(() => { refreshed += 1; }, ['service_prescription_items']));
    const closes = [{ id: 'synthetic-item', version: 3 }];
    const shown = closes.map(wait => ({ ...wait, name: 'Esame in chiaro', requestedAt: '2026-11-30', reference: expandDemoIdentifiers('NRE_TEST_000001') }));
    await ports.createAttachment(input, []);
    assert.equal(refreshed, 0);
    await ports.createAttachment(input, [], shown);
    changed = true;
    await assert.rejects(ports.createAttachment(input, [], shown), ReportWaitChangedError);
    assert.deepEqual(sent, [[], closes, closes]);
    assert.equal(refreshed, 2);
});

test('l’eliminazione porta le attese confermate e riconosce se sono cambiate', async t => {
    const sent: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        const body = JSON.parse(String(options.body));
        assert.equal(attachmentDeleteSchema.safeParse(body).success, true);
        sent.push(body.reopens);
        return Response.json({ code: 'report_changed', error: 'x' }, { status: 409 });
    });
    const attachmentPrecondition = captureAttachmentWritePrecondition({ id: 'synthetic-report', patientId: 'synthetic-patient',
        currentness: { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 } });
    const reopens = [{ id: 'synthetic-item', version: 2 }];
    await assert.rejects(db.attachments.delete('synthetic-report', { attachmentPrecondition, reopens: reopens.map(wait => ({ ...wait, serviceName: 'Esame in chiaro' })) }), ReportWaitChangedError);
    assert.deepEqual(sent, [reopens]);
});
