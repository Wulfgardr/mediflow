import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Il controllo delle fonti accetta JSON e JSONL e non espone valori non validi', t => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-source-'));
    t.after(() => rmSync(dir, { recursive: true }));
    const input = join(dir, 'input');
    const row = { id: 'synthetic-secret', patientId: 'patient', fileName: 'name.pdf', archiveCandidates: [{ matchKind: 'hash', patientScoped: true }] };
    const run = (raw: string) => {
        writeFileSync(input, raw);
        const result = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', 'scripts/document-source-provenance-audit.ts', '--input', input], { encoding: 'utf8' });
        assert.doesNotMatch(result.stdout + result.stderr, /synthetic-secret/);
        return result;
    };
    for (const data of [row, [row]]) assert.equal(JSON.parse(run(JSON.stringify(data)).stdout).totals.archiveMatchCandidate, 1);
    for (const patch of [{ id: '  ' }, { mimeType: 5 }, { storedBinaryBytes: false }, { hasStoredBinary: 1 }, { archiveCandidates: {} },
        { archiveCandidates: [{ matchKind: 'synthetic-secret', patientScoped: true }] }, { archiveCandidates: [{ matchKind: 'hash' }] }]) {
        assert.equal(run(JSON.stringify({ ...row, ...patch })).status, 1);
    }
});
