import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from '@/lib/db';
import { LEGACY_LOCKED_DATA_PLACEHOLDER } from '@/lib/locked-field-guard';
import { encryptData, generateMasterKey } from '@/lib/security/security';
import { permessoAttese } from './attese';

test('la lettura non segue un permesso collegato da un’altra cartella', { skip: process.platform === 'win32' }, t => {
    const folder = mkdtempSync(join(tmpdir(), 'attese-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const other = join(folder, 'altra-concessione.json');
    writeFileSync(other, JSON.stringify({ ambito: 'altra sede', nonce: randomUUID() }));
    symlinkSync(other, join(folder, 'attese.json'));
    const permission = permessoAttese(folder);
    assert.equal(permission.presente, false);
    permission.revoca();
    assert.match(readFileSync(other, 'utf8'), /altra sede/u);
});

test('il consenso alla lettura si limita alla stessa persona, generazione e sede, anche dopo una revoca', async t => {
    const folder = mkdtempSync(join(tmpdir(), 'attese-'));
    const key = await generateMasterKey(), grant = () => permessoAttese(folder);
    db.setKey(key);
    t.after(() => { db.setKey(null); rmSync(folder, { recursive: true, force: true }); });
    const session = { utente: { id: 'operatore', role: 'admin' }, archivio: randomUUID(), agentiRinnovati: false };
    const read = (options = session) => grant().usa(options, site => assert.equal(site, 'autorizzata'));
    const seal = async (value: string) => {
        const { iv, data } = await encryptData(value, key);
        return 'ENC:' + iv + ':' + data;
    };
    const permit = () => grant().usa(session, () => assert.fail(), true);
    const row = { wait_ref: 'wt_' + 'a'.repeat(64), exam: await seal('Esame A'), since: '2026-01-01',
        firstName: await seal('Alfa'), lastName: await seal('Prova') };
    const report = { site: 'autorizzata', generation: session.archivio, complete: true,
        threshold_days: 14, read_at: '2026-12-20T20:30:00.000Z', recent: 1, waits: [row] };
    let selected = report.site, answer: unknown = [report], calls = 0, regrant = false, switchSite = false;
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        if (input === '/api/patients/create-context') return Response.json({ version: 1, nonce: 'nonce', ambulatoryId: selected, expiresAt: Date.now() + 1000 });
        assert.equal(input, '/api/patients?view=awaiting-reports&limit=0');
        calls++;
        if (regrant) { grant().revoca(); await permit(); }
        if (switchSite) selected = 'altra';
        return Response.json(answer);
    });
    assert.equal(grant().presente, false);
    await permit();
    assert.equal(grant().presente, true);
    const file = join(folder, 'attese.json');
    assert.doesNotMatch(readFileSync(file, 'utf8'), /autorizzata|operatore|Esame|Prova/u);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await read({ ...session, archivio: randomUUID() }))?.status, 'denied');
    assert.equal((await read({ ...session, utente: { ...session.utente, id: 'altro' } }))?.status, 'denied');
    selected = 'altra';
    assert.equal((await read())?.status, 'denied');
    assert.equal(calls, 0);
    selected = report.site;
    assert.deepEqual(await read(), { schema: 'mediflow-operatore-attese/1', op: 'waits', status: 'ok', complete: true,
        threshold_days: 14, read_at: report.read_at, recent: 1,
        waits: [{ wait_ref: row.wait_ref, patient: 'Prova Alfa', exam: 'Esame A', since: row.since }] });
    const lungo = 'Risonanza magnetica '.repeat(15).trim();
    answer = [{ ...report, waits: [{ ...row, exam: await seal(lungo) }] }];
    const esito = await read();
    assert.ok(esito && 'waits' in esito);
    assert.equal(esito.waits[0]?.exam, lungo);
    for (const response of [[], [{ ...report, waits: [{ ...row, exam: 'ENC2:nonvalido' }] }], [{ ...report, site: 'altra' }], [{ ...report, generation: randomUUID() }], [{ ...report, complete: false }],
        [{ ...report, waits: [{ ...row, altro: 'privato' }] }], [{ ...report, waits: [{ ...row, exam: 'ENC:nonvalido' }] }],
        [{ ...report, waits: [{ ...row, firstName: LEGACY_LOCKED_DATA_PLACEHOLDER }] }], [{ ...report, waits: [{ ...row, exam: 'Esame\nseconda riga' }] }]]) {
        answer = response;
        await assert.rejects(read());
    }
    answer = [{ ...report, waits: [row, row] }];
    assert.equal((await read())?.status, 'unavailable');
    answer = [report];
    switchSite = true;
    assert.deepEqual(await read(), { schema: 'mediflow-operatore-attese/1', op: 'waits', status: 'denied' });
    switchSite = false;
    selected = report.site;
    regrant = true;
    assert.deepEqual(await read(), { schema: 'mediflow-operatore-attese/1', op: 'waits', status: 'denied' });
    grant().revoca();
    assert.equal(grant().presente, false);
});
