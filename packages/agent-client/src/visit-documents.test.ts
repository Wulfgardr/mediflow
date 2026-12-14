import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { configureAmbulatorio } from './ambulatorio.ts';
import { agentCassetteFixture } from '../../../lib/test-fixtures/agent-cassette';
import { saveAgentCredential } from './credentials';

const cf = 'CF_TEST_00000001';
const syntheticSheet = (plan: string) =>
    '## Nota clinica\nS: Motivo della visita sintetico.\nO: Rilievi non riportati.\nA: Valutazione non esplicitata.\nP: ' + plan;

async function syntheticPdf(directory: string, name: string, lines: string[]) {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage();
    lines.forEach((text, index) => page.drawText(text, { x: 50, y: 780 - 22 * index, font, size: 11 }));
    fs.writeFileSync(path.join(directory, name), await document.save());
}

function preSevenTimeZone() {
    let offset = new Date().getUTCHours() - 3;
    if (offset > 12) offset -= 24;
    if (offset < -12) offset += 24;
    return offset >= 0 ? `SYN+${offset}` : `SYN${offset}`;
}

async function ambulatorioFixture(environment: Partial<NodeJS.ProcessEnv> = {}) {
    const f = await agentCassetteFixture(undefined, 'openai');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-visit-documents-'));
    const files = path.join(root, 'input');
    const home = path.join(root, 'ambulatorio');
    fs.mkdirSync(files);
    let drop = false;
    const server = http.createServer(async (request, response) => {
        if (request.headers.authorization !== 'Bearer ' + f.token) {
            response.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
            return;
        }
        if (request.url === '/api/agent/v1/context') {
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(
                JSON.stringify({ ...f.principal, actorRef: undefined, wrappedPrivateKey: undefined }),
            );
            return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        try {
            const receipt = f.run(() => body.operation === 'visita.apri'
                ? f.store.open(f.principal, body.visitId, body.anchor, body.replaces)
                : body.operation === 'visita.chiudi'
                    ? f.store.close(f.principal, body.visitId, body.expectedRevision)
                    : f.store.add(f.principal, body.visitId, body.expectedRevision, body.item));
            if (drop && body.operation === 'visita.nota') {
                drop = false;
                response.destroy();
                return;
            }
            response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ receipt }));
        } catch {
            response.writeHead(409, { 'Content-Type': 'application/json' }).end('{}');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    configureAmbulatorio(home, path.join(home, 'config.json'), {
        repository: process.cwd(), origin, downloads: files, physicianCodes: [],
    });
    const credentials = path.join(home, 'credenziali');
    saveAgentCredential(credentials, {
        agentRef: f.principal.agentRef, mandateRef: f.mandate.id, token: f.token, expiresAt: f.mandate.expiresAt, origin,
    });
    const start = path.resolve('plugins/mediflow-ambulatorio/start.mjs');
    const launch = () => {
        const child = spawn(process.execPath, [start], {
            env: { ...process.env, ...environment, MEDIFLOW_AMBULATORIO_HOME: home },
        });
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        const replies = createInterface(child.stdout)[Symbol.asyncIterator]();
        let sequence = 0;
        const send = async (name: string, args: Record<string, unknown>) => {
            const id = ++sequence;
            child.stdin.write(JSON.stringify({
                jsonrpc: '2.0', id, method: 'tools/call',
                params: {
                    name, arguments: args,
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientCapabilities': {},
                        'io.modelcontextprotocol/clientInfo': { name: 'synthetic-visit-documents-test', version: '1' },
                    },
                },
            }) + '\n');
            const reply = await replies.next();
            if (reply.done) throw new Error(`Ambulatorio closed before replying to ${name}`);
            const response = JSON.parse(reply.value);
            assert.equal(response.id, id);
            assert.ok(response.result, reply.value);
            return response.result.isError
                ? JSON.parse(response.result.content[0].text)
                : response.result.structuredContent;
        };
        const stop = async () => {
            child.stdin.end();
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            await closed;
        };
        return { send, stop };
    };
    let session = launch();
    const deadline = setTimeout(() => { void session.stop(); }, 60000);
    return {
        ...f, root, files, home, credentials,
        drop: () => { drop = true; },
        send: (name: string, args: Record<string, unknown>) => session.send(name, args),
        async restart() {
            await session.stop();
            session = launch();
        },
        async dispose() {
            clearTimeout(deadline);
            await session.stop();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
            f.database.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

const openVisit = async (f: Awaited<ReturnType<typeof ambulatorioFixture>>, dettato: string) => {
    const result = await f.send('mediflow_acquisisci_visita', { dettato: `Visita sintetica. CF paziente ${cf}. ${dettato}` });
    assert.equal(result.stato, 'CF stabilito');
    return result.visitId as string;
};

test('Ambulatorio non propone il CF di un PDF già assegnato alla visita precedente e non lo conta come escluso', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const previous = 'CF_TEST_00000011';
        const first = await f.send('mediflow_acquisisci_visita', {
            dettato: `Visita sintetica. CF paziente ${previous}. Controllo.`,
        });
        await syntheticPdf(f.files, 'referto-primo.pdf', [
            'Codice fiscale paziente: ' + previous, 'Referto sintetico del primo paziente',
        ]);
        const collected = await f.send('mediflow_aggiorna_visita', { visitId: first.visitId });
        assert.equal(collected.pdf_accettati.length, 1);
        const second = await f.send('mediflow_acquisisci_visita', {
            dettato: 'Visita sintetica di una seconda persona senza codice fiscale.',
        });
        assert.equal(second.stato, 'CF da confermare');
        assert.equal(second.cf_proposto_suffisso, null);
        const confirmed = await f.send('mediflow_aggiorna_visita', {
            visitId: second.visitId, conferma: 'CF_TEST_00000040',
        });
        assert.deepEqual([confirmed.pdf_accettati, confirmed.pdf_esclusi], [[], 0]);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio prima delle 7 non fa partire la finestra PDF nel futuro e corregge manifest già aperti', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture({ TZ: preSevenTimeZone() });
    try {
        await syntheticPdf(f.files, 'referto-mattino.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto sintetico scaricato prima delle sette',
        ]);
        const acquired = await f.send('mediflow_acquisisci_visita', {
            dettato: `Visita sintetica prima delle sette. CF paziente ${cf}.`,
        });
        assert.equal(acquired.pdf_accettati.length, 1);
        const manifestPath = path.join(f.home, 'visite', acquired.visitId, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.ok(manifest.from <= manifest.closed);
        manifest.from = manifest.closed + 3600;
        manifest.pdf = {};
        manifest.pdf_accettati = [];
        manifest.pdf_letti = [];
        fs.writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
        const healed = await f.send('mediflow_aggiorna_visita', { visitId: acquired.visitId });
        assert.equal(healed.pdf_accettati.length, 1);
        const reloaded = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.ok(reloaded.from <= reloaded.closed);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio blocca la preparazione su referto arrivato dopo il dettato anche su retry e riapertura', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const dettato = `Visita sintetica. CF paziente ${cf}. Porta un referto che sto scaricando.`;
        const acquired = await f.send('mediflow_acquisisci_visita', { dettato });
        const visitId = acquired.visitId as string;
        await syntheticPdf(f.files, 'referto-durante.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto sintetico scaricato durante la visita',
        ]);
        const scheda = syntheticSheet('Controllo.');
        const premature = await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] });
        assert.deepEqual(premature, { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.deepEqual(await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] }), premature);
        const reopened = await f.send('mediflow_acquisisci_visita', { dettato });
        assert.equal(reopened.visitId, visitId);
        assert.deepEqual(await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] }), premature);
        await f.restart();
        assert.deepEqual(await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] }), premature);
        const reread = await f.send('mediflow_aggiorna_visita', { visitId });
        assert.match(reread.pdf_accettati[0].testo, /Referto sintetico scaricato durante la visita/);
        assert.equal((await f.send('mediflow_prepara_dossier', { visitId, scheda, fatti: [] })).stato, 'verificato');
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.deepEqual(receipt.proposteInArrivo.elementi, [{ tipo: 'nota', fonte: 'nota-visita.pdf' }]);
        assert.equal(receipt.itemCount, 4);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio ricontrolla prima del primo deposito, invalida il dossier su nuovi referti o CF del medico e regge la riapertura', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const visitId = await openVisit(f, 'Controllo.');
        const prepare = () => f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet('Controllo.'), fatti: [],
        });
        assert.equal((await prepare()).stato, 'verificato');
        await syntheticPdf(f.files, 'referto-tardivo.pdf', ['Codice fiscale paziente: ' + cf]);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        await f.restart();
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.equal((await f.send('mediflow_aggiorna_visita', { visitId })).pdf_accettati.length, 1);
        assert.equal((await prepare()).stato, 'verificato');
        await syntheticPdf(f.files, 'prescrittore.pdf', ['Codice fiscale del medico: ' + cf]);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'CF_DA_CONFERMARE' });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        await f.restart();
        assert.deepEqual(await prepare(), { error: 'CF_DA_CONFERMARE' });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio invalida il dossier e chiede la rilettura se cambia il set di referti pertinenti già mostrati', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        await syntheticPdf(f.files, 'referto-conteso.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto sintetico condiviso per verifica',
        ]);
        const visitId = await openVisit(f, 'Controllo con referto.');
        const manifestPath = path.join(f.home, 'visite', visitId, 'manifest.json');
        const firstManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.equal(firstManifest.pdf_accettati.length, 1);
        const claimedDigest = firstManifest.pdf_accettati[0];
        const prepare = () => f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet('Controllo.'), fatti: [],
        });
        assert.equal((await prepare()).stato, 'verificato');
        const otherId = randomUUID();
        const otherDir = path.join(f.home, 'visite', otherId);
        fs.mkdirSync(otherDir, { mode: 0o700 });
        fs.writeFileSync(path.join(otherDir, 'manifest.json'), JSON.stringify({
            id: otherId, date: firstManifest.date, from: firstManifest.from,
            closed: firstManifest.closed, until: firstManifest.until,
            cf, cf_origine: 'confermato dal medico', cf_proposto: null,
            pdf: {}, pdf_accettati: [claimedDigest], frozen: true,
            dossier: null, dettatoSha256: '0'.repeat(64), avvisi: [],
        }), { mode: 0o600 });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'DOSSIER_NON_VERIFICATO' });
        assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
        await f.restart();
        assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
        const reread = await f.send('mediflow_aggiorna_visita', { visitId });
        assert.deepEqual(reread.pdf_accettati, []);
        assert.equal((await prepare()).stato, 'verificato');
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio conserva identica una ripresa congelata anche se arrivano nuovi PDF o CF del medico', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const visitId = await openVisit(f, 'Controllo congelato.');
        assert.equal((await f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet('Controllo congelato.'), fatti: [],
        })).stato, 'verificato');
        f.drop();
        const interrupted = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(interrupted.error, 'AGENT_HTTP_UNAVAILABLE');
        const manifestPath = path.join(f.home, 'visite', visitId, 'manifest.json');
        const frozenSnapshot = fs.readFileSync(manifestPath, 'utf8');
        assert.equal(JSON.parse(frozenSnapshot).frozen, true);
        await syntheticPdf(f.files, 'referto-dopo-congelamento.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto arrivato dopo congelamento',
        ]);
        await syntheticPdf(f.files, 'prescrittore-dopo-congelamento.pdf', [
            'Codice fiscale del medico: ' + cf,
        ]);
        const receipt = await f.send('mediflow_riprendi_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.equal(receipt.itemCount, 3);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), receipt);
        assert.equal(fs.readFileSync(manifestPath, 'utf8'), frozenSnapshot);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio preserva manifest esistenti senza pdf_letti o pdf_esclusi', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const visitId = await openVisit(f, 'Controllo manifest precedente.');
        const prepare = () => f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet('Controllo manifest precedente.'), fatti: [],
        });
        assert.equal((await prepare()).stato, 'verificato');
        const manifestPath = path.join(f.home, 'visite', visitId, 'manifest.json');
        const legacy = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        delete legacy.pdf_letti;
        delete legacy.pdf_esclusi;
        fs.writeFileSync(manifestPath, JSON.stringify(legacy), { mode: 0o600 });
        await syntheticPdf(f.files, 'referto-legacy.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto tardivo su manifest precedente',
        ]);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId }), { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
        const reread = await f.send('mediflow_aggiorna_visita', { visitId });
        assert.equal(reread.pdf_accettati.length, 1);
        assert.equal((await prepare()).stato, 'verificato');
        const receipt = await f.send('mediflow_deposita_visita', { visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
    } finally {
        await f.dispose();
    }
});
