import { demoIdentifier, expandDemoIdentifiers } from '../../../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openAgentVisit } from '../../../lib/agent-cassette-client';
import { readAgentCassetteIndex } from '../../../lib/agent-cassette-store';
import { db } from '../../../lib/db';
import { syntheticTaxCode } from '../../../lib/patient-identity.test-support.ts';
import { ambulatorioFixture, cf, syntheticPdf } from './ambulatorio.test-support.ts';

const syntheticSheet = (plan: string) =>
    '## Nota clinica\nS: Motivo della visita sintetico.\nO: Rilievi non riportati.\nA: Valutazione non esplicitata.\nP: ' + plan;

function preSevenTimeZone() {
    let offset = new Date().getUTCHours() - 3;
    if (offset > 12) offset -= 24;
    if (offset < -12) offset += 24;
    return offset >= 0 ? `SYN+${offset}` : `SYN${offset}`;
}

function readVisitId(result: { visitId?: unknown }) {
    assert.ok(typeof result.visitId === 'string');
    return result.visitId;
}

const openVisit = async (f: Awaited<ReturnType<typeof ambulatorioFixture>>, dettato: string) => {
    const result = await f.send('mediflow_acquisisci_visita', { dettato: `Visita sintetica. CF paziente ${cf}. ${dettato}` });
    assert.equal(result.stato, 'CF stabilito');
    return readVisitId(result);
};

test('Ambulatorio non propone il CF di un PDF già assegnato alla visita precedente e non lo conta come escluso', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const previous = demoIdentifier(11);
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
            visitId: second.visitId, conferma: demoIdentifier(40),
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
        const visitId = readVisitId(acquired);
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
        const { ricevuta, ...frozen } = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        assert.deepEqual(frozen, JSON.parse(frozenSnapshot));
        assert.equal(ricevuta.revisione, receipt.revision);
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

test('Ambulatorio aggiorna suffisso e conteggio alla ripresa di una visita se un altro acquisisce il PDF, senza marcare nuovi PDF né rimuovere file', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const cfB = demoIdentifier(11);
        const cfC = demoIdentifier(40);
        const overlapStart = new Date(Date.now() - 60_000).toISOString();
        await syntheticPdf(f.files, 'referto-conteso-b.pdf', [
            'Codice fiscale paziente: ' + cfB, 'Referto sintetico del paziente B',
        ]);
        const dettatoA = 'Visita sintetica A senza codice fiscale.';
        const acquiredA = await f.send('mediflow_acquisisci_visita', { dettato: dettatoA });
        const visitA = readVisitId(acquiredA);
        assert.equal(acquiredA.stato, 'CF da confermare');
        assert.equal(acquiredA.cf_proposto_suffisso, cfB.slice(-4));
        assert.deepEqual(acquiredA.pdf_accettati, []);
        const manifestPathA = path.join(f.home, 'visite', visitA, 'manifest.json');
        const beforeClaimA = JSON.parse(fs.readFileSync(manifestPathA, 'utf8'));
        const [digestB] = Object.keys(beforeClaimA.pdf);
        assert.ok(digestB);
        assert.equal(beforeClaimA.pdf_esclusi, 1);
        assert.ok(fs.existsSync(path.join(f.home, 'visite', visitA, digestB + '.pdf')));

        const acquiredB = await f.send('mediflow_acquisisci_visita', {
            dettato: `Visita sintetica B. CF paziente ${cfB}.`,
            inizio: overlapStart,
        });
        assert.equal(acquiredB.stato, 'CF stabilito');
        assert.equal(acquiredB.pdf_accettati.length, 1);

        const resumedA = await f.send('mediflow_acquisisci_visita', { dettato: dettatoA });
        assert.equal(resumedA.visitId, visitA);
        assert.equal(resumedA.stato, 'CF da confermare');
        assert.equal(resumedA.cf_proposto_suffisso, null);
        assert.equal(resumedA.pdf_esclusi, 0);
        const afterClaimA = JSON.parse(fs.readFileSync(manifestPathA, 'utf8'));
        assert.equal(afterClaimA.cf_proposto, null);
        assert.equal(afterClaimA.pdf_esclusi, 0);
        assert.ok(fs.existsSync(path.join(f.home, 'visite', visitA, digestB + '.pdf')));

        await syntheticPdf(f.files, 'referto-conteso-c.pdf', [
            'Codice fiscale paziente: ' + cfC, 'Referto sintetico del paziente C',
        ]);
        const confirmedA = await f.send('mediflow_aggiorna_visita', { visitId: visitA, conferma: cf });
        assert.deepEqual(confirmedA.pdf_accettati, []);
        assert.equal(confirmedA.pdf_esclusi, 1);
        const withExcludedC = JSON.parse(fs.readFileSync(manifestPathA, 'utf8'));
        const digestC = Object.keys(withExcludedC.pdf).find(digest => digest !== digestB);
        assert.ok(digestC);

        const acquiredC = await f.send('mediflow_acquisisci_visita', {
            dettato: `Visita sintetica C. CF paziente ${cfC}.`,
            inizio: overlapStart,
        });
        assert.equal(acquiredC.pdf_accettati.length, 1);

        const resumedCountA = await f.send('mediflow_acquisisci_visita', { dettato: dettatoA });
        assert.equal(resumedCountA.visitId, visitA);
        assert.equal(resumedCountA.pdf_esclusi, 0);
        assert.ok(fs.existsSync(path.join(f.home, 'visite', visitA, digestC + '.pdf')));

        const prepareA = () => f.send('mediflow_prepara_dossier', {
            visitId: visitA, scheda: syntheticSheet('Controllo A.'), fatti: [],
        });
        assert.equal((await prepareA()).stato, 'verificato');

        await syntheticPdf(f.files, 'referto-tardivo-a.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto tardivo per visita A',
        ]);
        const resumedLateA = await f.send('mediflow_acquisisci_visita', { dettato: dettatoA });
        assert.equal(resumedLateA.visitId, visitA);
        assert.deepEqual(resumedLateA.pdf_accettati, []);
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId: visitA }), { error: 'PDF_NUOVI_DA_LEGGERE' });
        assert.deepEqual(await prepareA(), { error: 'PDF_NUOVI_DA_LEGGERE' });

        const rereadA = await f.send('mediflow_aggiorna_visita', { visitId: visitA });
        assert.equal(rereadA.pdf_accettati.length, 1);
        assert.equal((await prepareA()).stato, 'verificato');
        f.drop();
        assert.equal((await f.send('mediflow_deposita_visita', { visitId: visitA })).error, 'AGENT_HTTP_UNAVAILABLE');
        const frozenSnapshot = fs.readFileSync(manifestPathA, 'utf8');
        const resumedFrozenA = await f.send('mediflow_acquisisci_visita', { dettato: dettatoA });
        assert.equal(resumedFrozenA.visitId, visitA);
        assert.equal(resumedFrozenA.pdf_accettati.length, 1);
        assert.equal(fs.readFileSync(manifestPathA, 'utf8'), frozenSnapshot);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio non scrive il manifest se la lettura in view fallisce', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        await syntheticPdf(f.files, 'referto-integro.pdf', [
            'Codice fiscale paziente: ' + cf, 'Referto sintetico valido',
        ]);
        const dettato = `Visita sintetica con verifica view. CF paziente ${cf}.`;
        const acquired = await f.send('mediflow_acquisisci_visita', { dettato });
        const visitId = readVisitId(acquired);
        assert.equal(acquired.pdf_accettati.length, 1);
        assert.equal((await f.send('mediflow_prepara_dossier', {
            visitId, scheda: syntheticSheet('Controllo view.'), fatti: [],
        })).stato, 'verificato');
        const manifestPath = path.join(f.home, 'visite', visitId, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        const [digest] = manifest.pdf_accettati;
        assert.equal(typeof digest, 'string');
        fs.writeFileSync(path.join(f.home, 'visite', visitId, digest + '.pdf'), 'corrupted', { mode: 0o600 });
        await syntheticPdf(f.files, 'referto-extra.pdf', [
            expandDemoIdentifiers('Codice fiscale paziente: CF_TEST_00000011'), 'Referto estraneo durante errore view',
        ]);
        const beforeError = fs.readFileSync(manifestPath, 'utf8');
        assert.deepEqual(await f.send('mediflow_aggiorna_visita', { visitId }), { error: 'PDF_IDENTITA_O_HASH' });
        assert.equal(fs.readFileSync(manifestPath, 'utf8'), beforeError);
        assert.deepEqual(await f.send('mediflow_acquisisci_visita', { dettato }), { error: 'PDF_IDENTITA_O_HASH' });
        assert.equal(fs.readFileSync(manifestPath, 'utf8'), beforeError);
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio blocca il CF che compare anche come prescrittore nello stesso documento', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        await syntheticPdf(f.files, 'conflitto-prescrittore.pdf', [
            'Codice fiscale paziente: ' + cf,
            'Codice fiscale del medico: ' + cf,
        ]);
        const acquired = await f.send('mediflow_acquisisci_visita', {
            dettato: `Visita sintetica con conflitto prescrittore. CF paziente ${cf}.`,
        });
        assert.equal(acquired.stato, 'CF da confermare');
        assert.equal(acquired.ultime_4, null);
        assert.equal(acquired.cf_proposto_suffisso, null);
        assert.deepEqual(acquired.pdf_accettati, []);
        assert.ok(acquired.avvisi.includes('Il CF indicato compare come CF del medico. Verifica il CF del paziente.'));
        assert.deepEqual(await f.send('mediflow_prepara_dossier', {
            visitId: acquired.visitId, scheda: syntheticSheet('Controllo prescrittore.'), fatti: [],
        }), { error: 'CF_DA_CONFERMARE' });
        assert.deepEqual(await f.send('mediflow_aggiorna_visita', {
            visitId: acquired.visitId, conferma: cf,
        }), { error: 'CF_CONFERMATO_NON_VALIDO_O_DISCORDANTE' });
    } finally {
        await f.dispose();
    }
});

test('Ambulatorio deposita tre visite in arrivo e conserva solo i due PDF della seconda persona, anche dopo un riavvio', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    const expected = new Map<string, { patient: string; documents: string[] }>();
    const first = syntheticTaxCode('prima'), second = syntheticTaxCode('seconda'), third = syntheticTaxCode('terza');
    const attach = async (name: string, owner: string) => {
        await syntheticPdf(f.files, name, ['Documento sintetico ' + name, 'Codice fiscale paziente: ' + owner]);
        return createHash('sha256').update(fs.readFileSync(path.join(f.files, name))).digest('hex');
    };
    db.setKey(f.masterKey);
    try {
        for (const patient of [first, second, third]) {
            const visitId = readVisitId(await f.send('mediflow_acquisisci_visita', { dettato: 'Visita sintetica. CF paziente ' + patient + '. Controllo.' }));
            const prepare = () => f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet('Controllo.'), fatti: [] });
            const documents = [];
            if (patient === second) {
                documents.push(await attach('promemoria.pdf', second), await attach('referto.pdf', second));
                assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
                await f.restart();
                assert.deepEqual(await prepare(), { error: 'PDF_NUOVI_DA_LEGGERE' });
            }
            if (patient === third) await attach('familiare.pdf', syntheticTaxCode('familiare'));
            const shown = await f.send('mediflow_aggiorna_visita', { visitId });
            assert.equal(shown.pdf_accettati.length, documents.length);
            assert.equal(shown.pdf_esclusi, patient === third ? 1 : 0);
            assert.equal((await prepare()).stato, 'verificato');
            const receipt = await f.send('mediflow_deposita_visita', { visitId });
            assert.equal(receipt.status, 'closed');
            assert.equal(receipt.visitId, visitId);
            assert.deepEqual(await f.send('mediflow_riprendi_visita', { visitId }), receipt);
            expected.set(visitId, { patient, documents: documents.sort() });
        }
        const incoming = readAgentCassetteIndex(f.database, f.actorRef, null).visits;
        assert.deepEqual(incoming.map(visit => visit.id).sort(), [...expected.keys()].sort());
        assert.equal(f.rows().length, 3);
        for (const cassette of f.rows()) {
            const { anchor, items } = await openAgentVisit(cassette);
            const visit = expected.get(cassette.id);
            assert.ok(visit);
            assert.equal(anchor.fiscalCode, visit.patient);
            const pdfs = items.filter(item => item.kind === 'pdf');
            assert.equal(pdfs.filter(item => item.value.name === 'nota-visita.pdf').length, 1);
            const files = pdfs.filter(item => item.value.name !== 'nota-visita.pdf').map(({ value }) => {
                assert.ok(typeof value.base64 === 'string');
                return createHash('sha256').update(Buffer.from(value.base64, 'base64')).digest('hex');
            });
            assert.deepEqual(files.sort(), visit.documents);
            expected.delete(cassette.id);
        }
        assert.equal(expected.size, 0);
    } finally { db.setKey(null); await f.dispose(); }
});

test('Ambulatorio rimuove le copie locali 24 ore dopo una ricevuta chiusa e senza ricevuta valida le lascia senza scadenza', {
    skip: process.platform === 'win32',
}, async () => {
    const f = await ambulatorioFixture();
    try {
        const prepare = async (dettato: string) => {
            const visitId = await openVisit(f, dettato);
            assert.equal((await f.send('mediflow_prepara_dossier', { visitId, scheda: syntheticSheet(dettato), fatti: [] })).stato, 'verificato');
            return { visitId, folder: path.join(f.home, 'visite', visitId) };
        };
        const manifest = (folder: string) => JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
        const rewrite = (folder: string, value: Record<string, unknown>) => fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(value), { mode: 0o600 });
        const copies = (folder: string) => fs.readdirSync(folder).filter(name => name !== 'manifest.json').sort();

        const closed = await prepare('Controllo con ricevuta.');
        const receipt = await f.send('mediflow_deposita_visita', { visitId: closed.visitId });
        assert.equal(receipt.status, 'closed', JSON.stringify(receipt));
        assert.equal('copieLocali' in receipt, false);
        const ricevuta = manifest(closed.folder).ricevuta;
        assert.deepEqual([ricevuta.visitId, ricevuta.revisione, ricevuta.scadenza - ricevuta.chiusa], [closed.visitId, receipt.revision, 24 * 3600]);
        const kept = copies(closed.folder);
        assert.ok(kept.includes('trascrizione.txt') && kept.some(name => name.startsWith('dossier-')), kept.join());

        const tampered = await prepare('Controllo con manifesto alterato.');
        f.drop();
        assert.equal((await f.send('mediflow_deposita_visita', { visitId: tampered.visitId })).error, 'AGENT_HTTP_UNAVAILABLE');
        const withoutId = manifest(tampered.folder);
        delete withoutId.id;
        rewrite(tampered.folder, withoutId);
        const unrecorded = await f.send('mediflow_riprendi_visita', { visitId: tampered.visitId });
        assert.equal(unrecorded.status, 'closed', JSON.stringify(unrecorded));
        assert.deepEqual(unrecorded.copieLocali, { stato: 'senza_scadenza', motivo: 'PROMEMORIA_NON_REGISTRATO' });
        rewrite(tampered.folder, { ...withoutId, id: randomUUID() });
        const unverified = await f.send('mediflow_riprendi_visita', { visitId: tampered.visitId });
        assert.equal(unverified.status, 'closed', JSON.stringify(unverified));
        assert.deepEqual(unverified.copieLocali, { stato: 'senza_scadenza', motivo: 'RICEVUTA_NON_VALIDA' });
        assert.equal(manifest(tampered.folder).ricevuta, undefined);
        const tamperedCopies = copies(tampered.folder);

        const aged = { ...ricevuta, chiusa: ricevuta.chiusa - 24 * 3600 - 60, scadenza: ricevuta.scadenza - 24 * 3600 - 60 };
        rewrite(closed.folder, { ...manifest(closed.folder), ricevuta: aged });
        rewrite(tampered.folder, { ...manifest(tampered.folder), ricevuta: { ...aged, visitId: tampered.visitId, revisione: 0 } });
        assert.deepEqual(await f.send('mediflow_deposita_visita', { visitId: closed.visitId }), { error: 'COPIE_LOCALI_RIMOSSE' });
        assert.deepEqual(copies(closed.folder), []);
        const residual = manifest(closed.folder);
        assert.deepEqual(residual.ricevuta, aged);
        for (const field of ['cf', 'pdf', 'dossier', 'avvisi', 'cf_origine']) assert.equal(field in residual, false, field);
        assert.doesNotMatch(fs.readFileSync(path.join(closed.folder, 'manifest.json'), 'utf8'), new RegExp(cf));
        assert.deepEqual(copies(tampered.folder), tamperedCopies);
        assert.equal(manifest(tampered.folder).cf, cf);
        assert.deepEqual(await f.send('mediflow_acquisisci_visita', { dettato: `Visita sintetica. CF paziente ${cf}. Controllo con ricevuta.` }),
            { visitId: closed.visitId, stato: 'depositata, copie locali rimosse' });
    } finally {
        await f.dispose();
    }
});
