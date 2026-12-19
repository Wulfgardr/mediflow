import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { PackagePrescriptionDraft } from './territorial/lombardia/service-packages';

const seams = mkdtempSync(join(tmpdir(), 'mediflow-set-client-'));
const dbSeam = join(seams, 'db.cjs');
writeFileSync(dbSeam, `const seal=async p=>({...p,serviceName:'ENC:'+Math.random()});
exports.db={servicePrescriptions:{prepareWritePayload:seal},servicePrescriptionItems:{prepareWritePayload:seal}};`, { mode: 0o600 });
const liveSeam = join(seams, 'live-query.cjs');
writeFileSync(liveSeam, 'exports.notifyDbChange=()=>{};', { mode: 0o600 });
const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/service-prescription-set-client.ts')) {
        if (specifier === './db') return { url: pathToFileURL(dbSeam).href, shortCircuit: true };
        if (specifier === './live-query') return { url: pathToFileURL(liveSeam).href, shortCircuit: true };
    }
    return next(specifier, context);
} });
const client = await import('./service-prescription-set-client.ts');
test.after(() => { hooks.deregister(); rmSync(seams, { recursive: true, force: true }); });

function recorder() {
    const bodies: string[] = [];
    const lost: typeof fetch = async (_url, init) => { bodies.push(String(init?.body)); throw new Error('synthetic lost answer'); };
    return { bodies, lost };
}

test('a retried gesture resends the same sealed body and a new gesture seals again', async () => {
    const draft = { prescription: { id: 'p', patientId: 'x', serviceName: 'synthetic' },
        items: [{ id: 'i0', prescriptionId: 'p', serviceName: 'synthetic' }, { id: 'i1', prescriptionId: 'p', serviceName: 'synthetic' }] };
    const one = recorder();
    assert.deepEqual(await client.submitServicePrescriptionWithItems(draft, one.lost), { kind: 'unconfirmed' });
    assert.deepEqual(await client.submitServicePrescriptionWithItems(draft, one.lost), { kind: 'unconfirmed' });
    await client.submitServicePrescriptionWithItems(structuredClone(draft), one.lost);
    assert.equal(one.bodies[1], one.bodies[0]);
    assert.notEqual(one.bodies[2], one.bodies[0]);

    const common = { patientId: 'x', status: 'prescribed', category: 'lab', codeSystem: 'REGIONAL_PRESTAZIONI', serviceCode: '95.11', serviceName: 'synthetic' } as const;
    const drafts: PackagePrescriptionDraft[] = [{ prescription: { ...common, id: 'q', prescribedAt: new Date(0), priority: 'P', clinicalQuestion: 'synthetic', source: 'manual', notes: '' },
        item: { ...common, id: 'q0', prescriptionId: 'q', ordinal: 0, matchStatus: 'manual' } }];
    const set = recorder();
    await client.submitServicePrescriptionSet(drafts, set.lost);
    await client.submitServicePrescriptionSet(drafts, set.lost);
    assert.equal(set.bodies[1], set.bodies[0]);
});
