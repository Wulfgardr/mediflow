import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('durable therapy command survives a lost reply and archive reopen', t => {
    const data = mkdtempSync(join(tmpdir(), 'mediflow-ledger-proof-'));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    function run(...args: string[]) {
        const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
        const child = spawnSync(process.execPath, [file('../scripts/run-strip-types.mjs'), file('./therapy-status-durable-model.test-support.ts'), ...args], {
            encoding: 'utf8', timeout: 30000, env: { ...process.env, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
        });
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr + child.stdout);
        const result = child.stdout.split('\n').find(line => line.startsWith('LEDGER '));
        assert.ok(result);
        return JSON.parse(result.slice(7));
    }
    const { command, initial, observed } = run('commit');
    assert.deepEqual(initial, { therapy: { status: 'active', version: 1 }, audits: [], receipts: [] });
    const result = run('reopen', JSON.stringify(command));
    const { found, view } = result;
    assert.equal(found.outcome, 'terminal');
    assert.equal(found.origin, 'local');
    assert.equal(found.historical, false);
    const { receipt } = found;
    assert.equal(receipt.outcome, 'applied');
    assert.equal(receipt.resultVersion, 2);
    assert.equal(receipt.target, command.target);
    assert.ok(receipt.auditEventId);
    assert.deepEqual(observed, { therapy: { status: command.target, version: 2 }, audits: [{ event_id: receipt.auditEventId, subject_ref: command.therapyId }],
        receipts: [{ outcome: 'applied', audit_event_id: receipt.auditEventId }] });
    assert.deepEqual(result.before, observed);
    assert.deepEqual(result.replay, receipt);
    assert.deepEqual(result.closed, receipt);
    assert.equal(result.collision, 'collision', 'a reused identifier must reject a different target');
    assert.deepEqual(result.reread, found);
    assert.equal(view.initial, 'uncertain');
    assert.deepEqual(view.operations, ['receipt']);
    assert.equal(view.marker, null);
    assert.equal(view.state.phase, 'registered');
    assert.deepEqual(view.state.receipt, receipt);
    assert.equal(view.state.current.status, command.target);
    assert.equal(view.state.current.version, 2);
    assert.deepEqual(result.after, observed);
});
