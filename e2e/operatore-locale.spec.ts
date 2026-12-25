import { CDA_XML, CDA_SIGNED_FIRST_VERSION, CDA_CF, syntheticCdaPdf } from '../lib/domain/documents/fixtures/pdf-cda-fixture';
import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Page } from '@playwright/test';

import { bootstrapUnlockedSession, onboardingPassphrase, openUnlockedDocument } from './utils';
import { expect, test } from './fixtures/isolated-runtime';
import { isValidItalianTaxCode } from '../lib/patient-identity.ts';

const PIN = '271828';
const OPERATORE = path.resolve(__dirname, '..', 'scripts', 'mediflow-operatore.mjs');

function syntheticPerson(initials?: string) {
    const letters = initials ?? Array.from({ length: 6 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('');
    const day = 1 + Math.floor(Math.random() * 28);
    const prefix = `${letters}80A${String(day).padStart(2, '0')}Z${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
    const check = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(letter => isValidItalianTaxCode(prefix + letter));
    if (!check) throw new Error('Synthetic tax code unavailable');
    const dd = String(day).padStart(2, '0');
    return { code: prefix + check, birth: `${dd}/01/1980`, iso: `1980-01-${dd}` };
}

async function textPdf(lines: string[]): Promise<Uint8Array> {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([595, 842]);
    lines.forEach((line, index) => page.drawText(line, { x: 40, y: 800 - index * 18, size: 11, font }));
    return document.save();
}

function operatore(url: string, stato: string, args: string[], credenziali: object | null, preload: string[] = []) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env, MEDIFLOW_OPERATORE_STATO: stato, MEDIFLOW_OPERATORE_DIAGNOSI: '1' };
        delete env.PORT;
        const child = spawn(process.execPath, [...preload, OPERATORE, ...args, '--url', url, ...(credenziali ? ['--credenziali-stdin'] : [])],
            { env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += String(chunk); });
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        child.on('error', reject);
        child.on('close', code => resolve({ code, stdout, stderr }));
        child.stdin.end(credenziali ? JSON.stringify(credenziali) : '');
    });
}

async function rows(page: Page, resource: string, patientId?: string) {
    return page.evaluate(async ([name, id]) => {
        const query = id ? `?patientId=${encodeURIComponent(id)}` : '';
        return await (await fetch(`/api/${name}${query}`, { cache: 'no-store' })).json() as Array<Record<string, unknown>>;
    }, [resource, patientId] as const);
}

test('Operatore locale: crea le schede di un lotto con un PIN dal Portachiavi, salva gli originali e applica il verificato senza browser', async ({ page, isolatedRuntime }) => {
    test.setTimeout(300_000);
    await bootstrapUnlockedSession(page, PIN);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-operatore-e2e-'));
    const stato = path.join(root, 'stato');
    try {
        const credenziali = { segreto: onboardingPassphrase(PIN), pin: PIN };
        const personP = syntheticPerson();
        let personQ = syntheticPerson();
        while (personQ.code === personP.code) personQ = syntheticPerson();
        const P = personP.code;
        const Q = personQ.code;
        const inbox = path.join(root, 'Settimana');
        mkdirSync(inbox, { recursive: true });
        const today = new Date();
        const day = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
        const iso = today.toISOString().slice(0, 10);
        const diagnosisQuote = (code: string) => `Diagnosi: ${code === P ? 'I10 ' : ''}Ipertensione arteriosa essenziale`;
        const letter = (person: { code: string; birth: string }, name: string, drug: string) => textPdf(['Lettera di dimissione sintetica',
            `Paziente: ${name}`, `Nato il ${person.birth}`, `Codice fiscale paziente: ${person.code}`, `Data referto: ${day}`,
            diagnosisQuote(person.code), `Terapia: ${drug} inizio 01/09/2026`, 'Il paziente riferisce dispnea da sforzo da circa due mesi.']);
        const a = await letter(personP, 'Inventata Prima', 'Ramipril 5 mg 1 cp al mattino');
        const b = await letter(personQ, 'Inventato Secondo', 'Bisoprololo 2,5 mg 1 cp');
        writeFileSync(path.join(inbox, 'lettera-a.pdf'), a);
        writeFileSync(path.join(inbox, 'lettera-b.pdf'), b);
        const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
        const entry = (bytes: Uint8Array, person: { code: string; iso: string }, lastName: string, firstName: string, drug: string, dosage: string, quote: string) => ({
            sha256: sha(bytes), fileName: 'lettera.pdf', documentDate: iso, documentType: 'lettera_dimissione',
            patient: { taxCode: person.code, lastName, firstName, birthDate: person.iso },
            summary: { title: 'Dimissione sintetica', text: 'Ricovero per ipertensione; dispnea da sforzo da circa due mesi.' },
            coverage: { pages: 1, unreadablePages: [], complete: true },
            facts: [
                { kind: 'diagnosis', values: { description: 'Ipertensione arteriosa essenziale',
                    ...(person.code === P ? { code: 'I10', system: 'ICD-10', proposedCode: 'BA00', proposedSystem: 'ICD-11', codeStatus: 'proposto' } : {}) },
                    quote: diagnosisQuote(person.code) },
                { kind: 'therapy', values: { drugName: drug, activePrinciple: drug.toLowerCase(), dosage, status: 'active', startDate: '2026-09-01' }, quote },
                { kind: 'therapy', values: { drugName: 'Metformina', dosage: '500 mg' }, quote: 'Metformina 500 mg due volte al giorno' },
            ],
        });
        const estrazione = path.join(root, 'estrazione.json');
        writeFileSync(estrazione, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: today.toISOString(), preparedBy: 'e2e', sources: [
            entry(a, personP, 'Inventata', 'Prima', 'Ramipril', '5 mg 1 cp al mattino', 'Terapia: Ramipril 5 mg 1 cp al mattino'),
            entry(b, personQ, 'Inventato', 'Secondo', 'Bisoprololo', '2,5 mg 1 cp', 'Terapia: Bisoprololo 2,5 mg 1 cp'),
        ] }));
        const ricevuta = path.join(root, 'ricevuta.json');

        const run = await operatore(isolatedRuntime.url, stato, ['dossier', '--lotto', '--applica-verificate', '--cartella', inbox, '--estrazione', estrazione, '--ricevuta', ricevuta], credenziali);
        expect(run.code, run.stderr).toBe(0);
        const riepilogo = JSON.parse(run.stdout) as Record<string, number>;
        expect(riepilogo, readFileSync(ricevuta, 'utf8')).toMatchObject({ documenti: 2, gruppi: 2, schedeCreate: 2, schedeNonCreate: 0, gruppiBloccati: 0, gruppiDaConfermare: 0 });
        expect(run.stdout).not.toContain(P);
        expect(run.stderr).not.toContain(P);
        const esiti = (JSON.parse(readFileSync(ricevuta, 'utf8')) as { esiti: Array<{ cf4: string; scheda: string; originaliGiaPresenti: number; vociDaDecidere: number }> }).esiti;
        expect(esiti.map(esito => esito.cf4).sort()).toEqual([P.slice(-4), Q.slice(-4)].sort());
        expect(esiti.map(esito => [esito.scheda, esito.originaliGiaPresenti])).toEqual([['creata', 1], ['creata', 1]]);
        expect(esiti.every(esito => esito.vociDaDecidere > 0)).toBe(true);
        expect(readFileSync(ricevuta, 'utf8')).not.toContain(P);

        const patients = await rows(page, 'patients');
        const created = (code: string) => patients.find(patient => patient.taxCode === code);
        expect(created(P)).toBeTruthy();
        expect(created(Q)).toBeTruthy();
        for (const code of [P, Q]) {
            const id = String(created(code)!.id);
            const attachments = (await rows(page, 'attachments', id)).filter(row => row.patientId === id);
            expect(attachments).toHaveLength(1);
            const therapies = (await rows(page, 'therapies', id)).filter(row => row.patientId === id && !row.deletedAt);
            expect(therapies).toEqual([]);
            const entries = (await rows(page, 'entries', id)).filter(row => row.patientId === id && !row.deletedAt);
            expect(entries.map(row => row.type)).toEqual(['exam']);
        }

        const again = await operatore(isolatedRuntime.url, stato, ['dossier', '--lotto', '--applica-verificate', '--cartella', inbox, '--estrazione', estrazione], credenziali);
        expect(again.code, again.stderr).toBe(0);
        expect(JSON.parse(again.stdout)).toMatchObject({ schedeCreate: 0, originaliSalvati: 0, fattiScritti: 0 });
        expect((await rows(page, 'patients')).length).toBe(patients.length);

        const guasto = path.join(root, 'guasto.mjs');
        writeFileSync(guasto, `const original = globalThis.fetch;
            let letture = 0;
            globalThis.fetch = async (url, init) => {
                if (url.pathname === '/api/documents/dossier-acquisition' && JSON.parse(init.body).action === 'load'
                    && ++letture === 2) return new Response(null, { status: 503 });
                return original(url, init);
            };`);
        const ricevutaParziale = path.join(root, 'ricevutaParziale.json');
        const interrotto = await operatore(isolatedRuntime.url, stato, ['dossier', '--lotto', '--applica-verificate',
            '--cartella', inbox, '--estrazione', estrazione, '--ricevuta', ricevutaParziale], credenziali, ['--import', guasto]);
        expect(interrotto.code, interrotto.stderr).toBe(5);
        expect(JSON.parse(readFileSync(ricevutaParziale, 'utf8')).esiti).toMatchObject([{ scheda: 'incerta' }, { scheda: 'esistente' }]);

        const id = String(created(P)!.id);
        await openUnlockedDocument(page, '/patients/import/dossier', PIN);
        const panel = page.getByTestId('dossier-import');
        await panel.getByLabel('Scheda', { exact: true }).selectOption(id);
        const proposed = panel.locator('[data-testid="dossier-fact"][data-kind="diagnosis"][data-origin="prepared"]')
            .filter({ has: page.getByRole('radio', { name: /^Proposta ICD-11 · BA00/u }) });
        await expect(proposed).toHaveAttribute('data-decision', 'pending');
        await expect(proposed.getByRole('radio', { name: 'Codice del documento · I10 · ICD-10' })).toBeVisible();
        await expect(proposed.getByLabel('Codice ICD-11 da registrare')).toHaveValue('');
        await openUnlockedDocument(page, `/patients/${id}/edit`, PIN);
        await expect(page.locator('input[name="lastName"]')).toHaveValue(/^inventata$/iu);
        const codes = page.locator('input[name^="diagnoses."][name$=".code"]');
        await expect(codes).toHaveCount(0);

        const incerti = path.join(root, 'Da-verificare');
        const prepara = (gruppo: string, nome: string, bytes: Uint8Array) => {
            const directory = path.join(incerti, gruppo);
            mkdirSync(directory, { recursive: true });
            writeFileSync(path.join(directory, nome), bytes);
        };
        prepara('delegato', 'delega.pdf', await textPdf(['Delega per il ritiro.', `Riferimento: ${P}`]));
        prepara('misto', 'identificato.pdf', await letter(personQ, 'Inventato Secondo', 'Bisoprololo'));
        prepara('misto', 'senza-identita.pdf', await textPdf(['Allegato con intestazione mancante.']));
        const senzaCodice = await textPdf(['Promemoria di controllo senza anagrafica.']);
        prepara('estrazione', 'promemoria.pdf', senzaCodice);
        const proposta = syntheticPerson();
        const parziale = syntheticPerson();
        const senzaNome = await textPdf([`Codice fiscale paziente: ${parziale.code}`, `Nato il ${parziale.birth}`]);
        prepara('nome-mancante', 'fonte.pdf', senzaNome);
        writeFileSync(estrazione, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources: [
            entry(senzaCodice, proposta, 'Proposta', 'Terza', 'Ramipril', '5 mg', 'Ramipril'),
            entry(senzaNome, parziale, 'Proposta', 'Quarta', 'Ramipril', '5 mg', 'Ramipril'),
        ] }));
        const incerto = await operatore(isolatedRuntime.url, stato, ['dossier', '--lotto', '--cartella', incerti, '--estrazione', estrazione, '--ricevuta', ricevuta], credenziali);
        expect(incerto.code, incerto.stderr).toBe(4);
        expect.soft(JSON.parse(incerto.stdout), readFileSync(ricevuta, 'utf8')).toMatchObject({
            gruppiDaConfermare: 4, schedeCreate: 0, schedeAggiornate: 0, originaliSalvati: 0, fattiScritti: 0,
        });
        expect.soft((await rows(page, 'patients')).length).toBe(patients.length);
        for (const persona of [created(P)!, created(Q)!]) {
            const originali = await rows(page, 'attachments', String(persona.id));
            expect.soft(originali.filter(row => row.patientId === persona.id)).toHaveLength(1);
        }

        const audit = await page.evaluate(async () =>
            await (await fetch('/api/system/audit?eventType=auth.login.succeeded&limit=50', { cache: 'no-store' })).json() as Array<{ requestId?: string | null }>);
        expect(audit.filter(row => row.requestId?.startsWith('mfop-')).length).toBeGreaterThanOrEqual(2);

        const wrong = await operatore(isolatedRuntime.url, stato, ['accedi'], { segreto: 'Passphrase sintetica sbagliata 000', pin: PIN });
        expect(wrong.code).toBe(3);
        expect(existsSync(path.join(stato, 'credenziali-rifiutate'))).toBe(true);
        const stopped = await operatore(isolatedRuntime.url, stato, ['accedi'], credenziali);
        expect(stopped.code).toBe(3);
        expect(stopped.stderr).toContain('Operatore fermo');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('anagrafica-singola: verifica, crea una volta, rilegge e blocca identità discordanti', async ({ page, isolatedRuntime }) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const stato = mkdtempSync(path.join(tmpdir(), 'mf-anagrafica-'));
    try {
        const person = syntheticPerson('NVNPRM');
        const paziente = { nome: 'Prima', cognome: 'Inventata', cf: person.code, nascita: person.iso,
            fonti: [{ portale: 'FSE', riferimento: 'Visita sintetica', data: '2025-02-01', consultazione: '2025-02-02', lettura: 'estratto' },
                { portale: 'SGDT', riferimento: 'Progetto sintetico', data: '2025-01-01', consultazione: '2025-02-02', lettura: 'scheda' }] };
        const run = async (crea: boolean, dati = paziente) => {
            const result = await operatore(isolatedRuntime.url, stato, ['anagrafica', ...(crea ? ['--crea'] : [])],
                { segreto: onboardingPassphrase(PIN), paziente: dati });
            for (const value of Object.values(dati).filter(v => typeof v === 'string')) expect(result.stdout + result.stderr).not.toContain(value);
            return result;
        };
        const before = await rows(page, 'patients');
        const preview = await run(false);
        expect(preview.code, preview.stderr).toBe(0);
        expect(JSON.parse(preview.stdout).scheda).toBe('assente');
        expect((await run(true, { ...paziente, nascita: '1981-02-02' })).code).not.toBe(0);
        expect((await run(true, { ...paziente, fonti: [] })).code).not.toBe(0);
        expect(await rows(page, 'patients')).toHaveLength(before.length);
        const saved = await run(true);
        expect(saved.code, saved.stderr + saved.stdout).toBe(0);
        expect(JSON.parse(saved.stdout).scheda).toBe('creata');
        expect(JSON.parse((await run(true)).stdout).scheda).toBe('esistente');
        expect((await run(true, { ...paziente, nome: 'Primia' })).code).not.toBe(0);
        const after = await rows(page, 'patients');
        expect(after).toHaveLength(before.length + 1);
        const patient = after.find(row => row.taxCode === person.code);
        expect(patient?.notes).not.toContain('Visita sintetica');
        await openUnlockedDocument(page, `/patients/${patient?.id}/edit`, PIN);
        await expect(page.locator('#patient-notes')).toHaveValue([
            'Fonti dell’anagrafica · documenti non allegati in questo inserimento',
            'FSE · Visita sintetica del 2025-02-01 (estratto, consultazione del 2025-02-02)',
            'SGDT · Progetto sintetico del 2025-01-01 (scheda, consultazione del 2025-02-02)',
        ].join('\n'));
    } finally { rmSync(stato, { recursive: true, force: true }); }
});

for (const caso of ['sede', 'nota', 'pin']) test(`anagrafica rifiuta la conferma con ${caso} discordante`, async ({ page, isolatedRuntime }) => {
    await bootstrapUnlockedSession(page, PIN);
    const stato = mkdtempSync(path.join(tmpdir(), 'mf-anagrafica-'));
    const file = path.join(isolatedRuntime.dataDirectory, 'medical.db');
    const db = new Database(file, { fileMustExist: true });
    try {
        const person = syntheticPerson('NVNPRM');
        const paziente = { nome: 'Prima', cognome: 'Inventata', cf: person.code, nascita: person.iso,
            fonti: [{ portale: 'FSE', riferimento: 'Sintesi', data: '2025-02-01', consultazione: '2025-02-02', lettura: 'estratto' }] };
        const preload = path.join(stato, 'cambio.mjs');
        writeFileSync(preload, `
            import { DatabaseSync } from 'node:sqlite';
            const fetchOriginale = globalThis.fetch;
            let letture = 0;
            globalThis.fetch = async (url, init) => {
                const response = await fetchOriginale(url, init);
                if (url.pathname !== '/api/patients') return response;
                if (init.method === 'POST') {
                    if (init.headers.get('X-MediFlow-Patient-Create-Mode') === 'fixed-preview-v1') {
                        const { writeFileSync } = await import('node:fs');
                        writeFileSync(${JSON.stringify(path.join(stato, 'destinazione'))}, init.headers.get('X-MediFlow-Patient-Create-Target'));
                    }
                    return response;
                }
                letture++;
                if (letture === 1 && '${caso}' === 'sede') {
                    const db = new DatabaseSync(${JSON.stringify(file)});
                    db.exec("BEGIN IMMEDIATE; UPDATE ambulatories SET is_default=0; INSERT INTO ambulatories(id,name,is_default) VALUES ('B','Seconda',1); COMMIT");
                    db.close();
                }
                if (letture === 2 && '${caso}' === 'nota') {
                    const rows = await response.json();
                    for (const row of rows) row.notes = null;
                    return Response.json(rows);
                }
                return response;
            };
        `);
        const result = await operatore(isolatedRuntime.url, stato, ['anagrafica', '--crea'],
            { segreto: onboardingPassphrase(PIN), ...(caso === 'pin' ? { pin: '123456' } : {}), paziente }, ['--import', preload]);
        const records = db.prepare('SELECT ambulatory_id FROM patients WHERE tax_code = ?').all(person.code);
        if (caso === 'sede') expect(db.prepare("SELECT id FROM ambulatories WHERE is_default=1").get()).toEqual({ id: 'B' });
        expect.soft(records).toHaveLength(caso === 'nota' ? 1 : 0);
        expect(result.code, result.stdout + result.stderr).toBe(caso === 'pin' ? 1 : 4);
        if (caso === 'nota') {
            expect(JSON.parse(result.stdout).scheda).toBe('incerta');
            expect(records).toEqual([{ ambulatory_id: readFileSync(path.join(stato, 'destinazione'), 'utf8') }]);
        }
        if (caso === 'pin') expect(result.stderr).toContain('PIN');
    } finally {
        db.close();
        rmSync(stato, { recursive: true, force: true });
    }
});

test('recapiti: anteprima, vincolo alla fonte e scrittura unica dei tre campi vuoti', async ({ page, isolatedRuntime }) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const stato = mkdtempSync(path.join(tmpdir(), 'mf-recapiti-'));
    try {
        const person = syntheticPerson('NVNPRM');
        const segreto = onboardingPassphrase(PIN);
        const identita = { nome: 'Prima', cognome: 'Inventata', cf: person.code, nascita: person.iso };
        const cartella = path.join(stato, 'docs');
        mkdirSync(cartella);
        const telefono = '0001234567', indirizzo = 'Via Esempio 4', caregiver = 'Persona Sintetica 0005551212';
        const text = `Telefono personale: ${telefono} | Residenza: ${indirizzo} | Caregiver: ${caregiver}`;
        const pdf = await textPdf(['Visita sintetica', 'Paziente: Inventata Prima', 'Nato il ' + person.birth,
            'Codice fiscale paziente: ' + person.code, 'Data referto: 01/02/2025', text]);
        writeFileSync(path.join(cartella, 'visita.pdf'), pdf);
        const sha256 = createHash('sha256').update(pdf).digest('hex');
        const estrazione = path.join(stato, 'fonte.json');
        writeFileSync(estrazione, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources: [{
            sha256, fileName: 'visita.pdf', documentDate: '2025-02-01', documentType: 'altro',
            patient: { taxCode: person.code, firstName: identita.nome, lastName: identita.cognome, birthDate: person.iso },
            coverage: { pages: 1, complete: true, unreadablePages: [] },
            facts: [{ kind: 'care_context', values: { text }, quote: text }],
        }] }));
        const args = ['dossier', '--cartella', cartella, '--estrazione', estrazione];
        const rifiuto = await operatore(isolatedRuntime.url, stato, ['scheda', '--rif', 'rc_123'], { segreto, paziente: identita });
        expect.soft(rifiuto.code).toBe(2);
        const rif = 'rc_aea123456789';
        const altro = syntheticPerson('NVNPRM');
        const bloccato = await operatore(isolatedRuntime.url, stato, args, { segreto, pin: PIN, paziente: { ...identita, cf: altro.code, nascita: altro.iso } });
        expect.soft(bloccato.code, bloccato.stderr).toBe(4);
        expect.soft((await rows(page, 'patients')).some(r => r.taxCode === person.code)).toBe(false);
        const richiesta = { segreto, pin: PIN, paziente: identita };
        const automatico = await operatore(isolatedRuntime.url, stato, [...args, '--rif', rif], richiesta);
        expect.soft(JSON.parse(automatico.stdout), automatico.stderr).toMatchObject({ schedeCreate: 1, fattiScritti: 0, vociDaDecidere: 3 });
        const lettura = { segreto, paziente: { ...identita, sha256: [sha256, '0'.repeat(64)] } };
        const preload = path.join(stato, 'fetch.mjs');
        writeFileSync(preload, `const original = globalThis.fetch; globalThis.fetch = async (input, init) => {
            const url = String(input.url ?? input);
            if (url.includes('/agent-mandates/unlock')) process.stderr.write('RINNOVO');
            const res = await original(input, init);
            if (!url.includes('/api/auth/login') || !res.ok) return res;
            return Response.json({ ...await res.json(), agentUnlockTicket: 'sintetico' }, { headers: res.headers });
        };`);
        const controllo = await operatore(isolatedRuntime.url, stato, ['accedi'], { segreto, pin: PIN }, ['--import', preload]);
        expect(controllo.stderr).toContain('RINNOVO');
        const leggi = async () => {
            const res = await operatore(isolatedRuntime.url, stato, ['documenti', '--rif', rif], lettura, ['--import', preload]);
            expect(res.code, res.stderr).toBe(0);
            expect(res.stderr).not.toContain('RINNOVO');
            return JSON.parse(res.stdout);
        };
        const prima = await leggi();
        expect(prima.documenti).toMatchObject([{ originale_verificato: true, revisione_completa: false, esiti: { pending: 3 } }, { presente: false }]);
        expect(await leggi()).toEqual(prima);
        const registro = await operatore(isolatedRuntime.url, stato, ['registro', '--rif', rif], { segreto });
        expect(JSON.parse(registro.stdout).righe, registro.stderr).toHaveLength(3);
        expect(JSON.parse(registro.stdout).righe).toContainEqual(expect.objectContaining({ comando: 'dossier', esito: 0, impronte: [sha256] }));
        expect(JSON.parse(registro.stdout).righe).toContainEqual(expect.objectContaining({ comando: 'documenti', esito: 0, impronte: lettura.paziente.sha256 }));
        for (const valore of [text, person.code, telefono, identita.nome, segreto]) expect(registro.stdout).not.toContain(valore);
        const scheda = await operatore(isolatedRuntime.url, stato, ['scheda'], { segreto, paziente: identita });
        expect(JSON.parse(scheda.stdout), scheda.stderr).toMatchObject({ diagnosi: [], terapie: [], allergie: [], invalidita: [] });
        const archivio = await operatore(isolatedRuntime.url, stato, ['stato'], { segreto });
        expect(JSON.parse(archivio.stdout).archivio, archivio.stderr).toMatchObject({ allegati: 1, integrita: 'ok', byteAllegati: pdf.length });
        const imported = await operatore(isolatedRuntime.url, stato, [...args, '--applica-verificate'], richiesta);
        expect(JSON.parse(imported.stdout), imported.stderr).toMatchObject({ schedeCreate: 0, fattiScritti: 2, vociDaDecidere: 0 });
        const input = { ...identita, sha256, telefono, indirizzo, caregiver };
        const run = async (extra: object = {}) => {
            const result = await operatore(isolatedRuntime.url, stato, ['recapiti'], { segreto, paziente: { ...input, ...extra } });
            for (const value of [person.code, telefono, indirizzo, caregiver, sha256]) expect(result.stdout + result.stderr).not.toContain(value);
            return result;
        };
        const patient = async () => (await rows(page, 'patients')).find(row => row.taxCode === person.code)!;
        const before = await patient();
        const preview = await run();
        expect(preview.code, preview.stderr + preview.stdout).toBe(0);
        expect(JSON.parse(preview.stdout)).toMatchObject({ esito: 'anteprima', campi: ['telefono', 'indirizzo', 'caregiver'] });
        const { conferma } = JSON.parse(preview.stdout);
        expect(conferma).toMatch(/^[a-f0-9]{64}$/);
        for (const change of [{ telefono: '0005551212' }, { sha256: '0'.repeat(64) }, { nome: 'Primia' }, { conferma: 'a'.repeat(64) }]) {
            expect((await run(change)).code).toBe(4);
        }
        expect((await run({ conferma, telefono: '0005551212' })).code).toBe(4);
        expect((await patient()).version).toBe(before.version);
        const audit = () => {
            const db = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true });
            try {
                return db.prepare("SELECT event_id FROM audit_events WHERE event_type = 'patient.updated' AND subject_ref = ? AND outcome = 'success' AND request_id LIKE 'mfop-%'").all(String(before.id)).length;
            } finally { db.close(); }
        };
        const iniziale = audit();
        const saved = await run({ conferma });
        expect(JSON.parse(saved.stdout), saved.stderr).toMatchObject({ esito: 'verificato', compilati: 3 });
        expect(JSON.parse((await run({ conferma })).stdout)).toMatchObject({ esito: 'invariato' });
        expect(audit()).toBe(iniziale + 1);
        const after = await patient();
        expect(after.version).toBe(Number(before.version) + 1);
        for (const value of [telefono, indirizzo, caregiver]) expect(JSON.stringify(after)).not.toContain(value);
        await openUnlockedDocument(page, `/patients/${before.id}/edit`, PIN);
        for (const [field, value] of Object.entries({ phone: telefono, address: indirizzo, caregiver })) {
            await expect(page.locator('#patient-' + field)).toHaveValue(value);
        }
        const db = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'));
        try { db.prepare('UPDATE attachments SET document_source_ref = ? WHERE patient_id = ?').run('a'.repeat(64), before.id); }
        finally { db.close(); }
        expect((await leggi()).documenti[0].originale_verificato).toBe(false);
        const leggiScheda = () => operatore(isolatedRuntime.url, stato, ['scheda'], { segreto, paziente: identita });
        expect((await leggiScheda()).code).toBe(0);
        const diario = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'));
        try { expect(diario.prepare("UPDATE entries SET metadata = 'ENC:00:00' WHERE patient_id = ?").run(before.id).changes).toBeGreaterThan(0); }
        finally { diario.close(); }
        expect((await leggiScheda()).code).toBe(4);
    } finally { rmSync(stato, { recursive: true, force: true }); }
});

test('riconcilia codici e verifica recapiti in prosa senza trasferire dati tra schede', async ({ page, isolatedRuntime }) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const stato = mkdtempSync(path.join(tmpdir(), 'mf-confronto-'));
    const segreto = onboardingPassphrase(PIN);
    const diagnosi = [{ descrizione: 'Emicrania', codice: '8A80.Z', titolo: 'Migraine, unspecified' }];
    const telefono = '000111222', indirizzo = 'Via Fittizia 7', caregiver = 'Esempio 000333444';
    const canonico = `Telefono personale: ${telefono} | Residenza: ${indirizzo} | Caregiver: ${caregiver}`;
    const narrativo = `${indirizzo}, ingresso A. Telefono in cartella ${telefono}, da verificare. Caregiver ${caregiver}.`;
    const terapia = { farmaco: 'Preparato A', principio: 'Prova', atc: 'Z99XX00', posologia: '7 mg al giorno', fonte: 'Riferito al controllo.' };
    const dichiarazione = 'Assunzione da verificare. Preparato A, 7 mg al giorno. Riferito al controllo. Prova (ATC Z99XX00).';
    const chiama = async (comando: string, paziente: object) => {
        const result = await operatore(isolatedRuntime.url, stato, [comando], { segreto, paziente });
        for (const value of [telefono, caregiver, indirizzo, 'Emicrania', '8A80.Z', 'Preparato A', 'Z99XX00', ...Object.values(paziente).filter(x => typeof x === 'string' && x.length === 16)]) {
            expect(result.stdout + result.stderr).not.toContain(value);
        }
        return JSON.parse(result.stdout || '{}');
    };
    const carica = async (nome: string, prefisso: string) => {
        const person = syntheticPerson(prefisso);
        const identita = { nome, cognome: 'Inventata', cf: person.code, nascita: person.iso };
        const cartella = path.join(stato, nome);
        mkdirSync(cartella);
        const sources = [];
        for (const [index, text] of [canonico, narrativo].entries()) {
            const fileName = 'esempio-' + index + '.pdf';
            const pdf = await textPdf(['Visita sintetica', 'Paziente: Inventata ' + nome, 'Nato il ' + person.birth,
                'Codice fiscale paziente: ' + person.code, 'Data referto: 01/02/2025', text, ...(index ? ['Emicrania documentata al controllo del 01/02/2025.', dichiarazione] : [])]);
            writeFileSync(path.join(cartella, fileName), pdf);
            sources.push({
                sha256: createHash('sha256').update(pdf).digest('hex'), fileName, documentDate: '2025-02-01', documentType: 'altro',
                patient: { taxCode: person.code, firstName: nome, lastName: identita.cognome, birthDate: person.iso },
                coverage: { pages: 1, complete: true, unreadablePages: [] },
                facts: [{ kind: 'care_context', values: { text }, quote: index ? text.slice(0, -1) : text },
                    ...(index ? [{ kind: 'diagnosis', values: { description: 'Emicrania', date: '2025-02-01' }, quote: 'Emicrania documentata al controllo del 01/02/2025.' },
                        { kind: 'anamnesis', values: { title: 'Riferito', date: '2025-02-01', text: dichiarazione }, quote: dichiarazione }] : [])],
            });
        }
        const estrazione = path.join(stato, nome + '.json');
        writeFileSync(estrazione, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources }));
        const imported = await operatore(isolatedRuntime.url, stato, ['dossier', '--applica-verificate', '--cartella', cartella, '--estrazione', estrazione], { segreto, pin: PIN, paziente: identita });
        expect(JSON.parse(imported.stdout), imported.stderr).toMatchObject({ schedeCreate: 1, schedeAggiornate: 1 });
        const [fonte, referto] = sources;
        if (!fonte || !referto) throw new Error('Mancano i documenti sintetici');
        const recapiti = { ...identita, telefono, indirizzo, caregiver };
        const tipico = { ...recapiti, sha256: fonte.sha256 };
        const prosa = { ...recapiti, sha256: referto.sha256 };
        const richiesta = { ...identita, sha256: prosa.sha256, diagnosi };
        const riga = async () => (await rows(page, 'patients')).find(row => row.taxCode === person.code)!;
        return { tipico, prosa, richiesta, riga };
    };
    try {
        const a = await carica('Prima', 'NVNPRM');
        const b = await carica('Seconda', 'NVNSND');
        const iniziale = await b.riga();
        expect(await chiama('recapiti', a.prosa)).toEqual({ esito: 'da verificare' });
        const anteprima = await chiama('recapiti', a.tipico);
        expect(await chiama('recapiti', { ...a.tipico, conferma: anteprima.conferma })).toMatchObject({ esito: 'verificato' });
        const prima = await a.riga();
        expect.soft(await chiama('recapiti', a.prosa)).toMatchObject({ esito: 'invariato', riscontro: 'testo libero' });
        const { diagnosi: elenco, ...base } = a.richiesta;
        const farmaco = { ...base, terapia };
        const lettura = { ...base, riepilogo: true };
        const riepilogo = (atteso: object) => chiama('riconcilia', { ...atteso, riepilogo: true });
        expect.soft(await riepilogo(base)).toMatchObject({ esito: 'riepilogo', fonte: { diagnosis: { already_present: 1 } },
            scheda: { diagnoses: 1, therapies: 0 }, senzaCodice: { diagnosi: 1 }, terapieDaVerificare: 0 });
        expect(await riepilogo({ ...base, sha256: b.prosa.sha256 })).toEqual({ esito: 'da verificare' });
        expect(await chiama('riconcilia', { ...lettura, conferma: 'a'.repeat(64) })).toEqual({});
        const attesa = await chiama('riconcilia', farmaco);
        expect.soft(attesa).toMatchObject({ esito: 'anteprima', campi: ['terapia da verificare'] });
        const proposta = await chiama('riconcilia', { ...base, diagnosi: elenco });
        expect(proposta).toMatchObject({ esito: 'anteprima', campi: ['diagnosi'] });
        expect(proposta.conferma).toMatch(/^[a-f0-9]{64}$/);
        for (const diff of [{ sha256: a.tipico.sha256 }, { sha256: b.prosa.sha256 }, { conferma: '0'.repeat(64) },
            { diagnosi: [...diagnosi, ...diagnosi] }, ...[{ codice: 'ZZ00.Z' }, { titolo: 'Altro' }, { descrizione: 'Altro' }].map(d => ({ diagnosi: [{ ...diagnosi[0], ...d }] }))]) {
            expect((await chiama('riconcilia', { ...a.richiesta, ...diff })).esito).toBe('da verificare');
        }
        expect((await chiama('riconcilia', { ...b.richiesta, conferma: proposta.conferma })).esito).toBe('da verificare');
        expect((await a.riga()).version).toBe(prima.version);
        expect((await b.riga()).version).toBe(iniziale.version);
        expect(await chiama('riconcilia', { ...a.richiesta, conferma: proposta.conferma })).toEqual({ esito: 'verificato', compilati: 1 });
        expect(await chiama('riconcilia', a.richiesta)).toEqual({ esito: 'invariato' });
        expect((await a.riga()).version).toBe(Number(prima.version) + 1);
        expect((await b.riga()).version).toBe(iniziale.version);
        const trattamenti = (id: unknown) => rows(page, 'therapies', String(id));
        expect((await chiama('riconcilia', { ...farmaco, conferma: attesa.conferma })).esito).toBe('da verificare');
        const nuovo = await chiama('riconcilia', farmaco);
        for (const diff of [{ posologia: '70 mg al giorno' }, { atc: 'Z99XX01' }, { farmaco: 'Preparato B' }, { fonte: 'Altro.' }]) {
            expect((await chiama('riconcilia', { ...base, terapia: { ...terapia, ...diff }, conferma: nuovo.conferma })).esito).toBe('da verificare');
        }
        expect(await trattamenti(prima.id)).toHaveLength(0);
        expect(await chiama('riconcilia', { ...farmaco, conferma: nuovo.conferma })).toEqual({ esito: 'verificato', compilati: 1 });
        expect(await chiama('riconcilia', { ...farmaco, conferma: nuovo.conferma })).toEqual({ esito: 'invariato' });
        expect(await trattamenti(prima.id)).toMatchObject([{ patientId: prima.id, status: 'unverified', startDate: null, endDate: null }]);
        expect(await trattamenti(iniziale.id)).toHaveLength(0);
        expect(await riepilogo(base)).toMatchObject({ esito: 'riepilogo', fonte: { diagnosis: { already_present: 1 } },
            scheda: { diagnoses: 1, therapies: 1 }, senzaCodice: { diagnosi: 0, terapie: 0 }, terapieDaVerificare: 1 });
        expect((await a.riga()).version).toBe(Number(prima.version) + 1);
        expect(await trattamenti(prima.id)).toHaveLength(1);
        const persona = ({ nome, cognome, cf, nascita }: typeof base) => ({ nome, cognome, cf, nascita });
        const leggi = async (paziente: object) => operatore(isolatedRuntime.url, stato, ['scheda'], { segreto, paziente });
        const letta = await leggi(persona(base));
        expect(letta.code, letta.stderr).toBe(0);
        expect(JSON.parse(letta.stdout)).toMatchObject({ diagnosi: [{ code: '8A80.Z' }],
            terapie: [{ drugName: terapia.farmaco, status: 'unverified', motivation: expect.stringContaining(terapia.fonte) }] });
        const estranea = await leggi(persona(b.richiesta));
        expect(JSON.parse(estranea.stdout)).toMatchObject({ terapie: [] });
        const discordante = await leggi({ ...persona(base), nome: 'Primo' });
        expect(discordante.code).toBe(4);
        expect(discordante.stdout).not.toContain(terapia.farmaco);
        const altra = await chiama('riconcilia', b.richiesta);
        expect(altra.conferma).not.toBe(proposta.conferma);
        expect((await chiama('riconcilia', { ...b.richiesta, conferma: altra.conferma })).esito).toBe('verificato');
        expect((await b.riga()).version).toBe(Number(iniziale.version) + 1);
    } finally { rmSync(stato, { recursive: true, force: true }); }
});

test('il conteggio per impronta include le due voci CDA una sola volta', async ({ page, isolatedRuntime }) => {
    test.setTimeout(150_000);
    await bootstrapUnlockedSession(page, PIN);
    const root = mkdtempSync(path.join(tmpdir(), 'mf-cda-'));
    try {
        const { code, iso } = syntheticPerson('SNTDAA');
        const paziente = { nome: 'Ada', cognome: 'Sintetica', cf: code, nascita: iso };
        await page.evaluate(async p => {
            const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName: p.nome, lastName: p.cognome, birthDate: p.nascita, taxCode: p.cf }) });
            if (!response.ok) throw new Error('Scheda sintetica non creata');
        }, paziente);
        const primo = 'Conclusione sintetica da conservare.';
        const secondo = 'Passo interno sintetico.';
        const xml = CDA_XML.replace(CDA_CF, code).replace('  <title>', '  ' + CDA_SIGNED_FIRST_VERSION + '<effectiveTime value="20240229"/><title>')
            .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', primo).replace('Passo interno &amp; prova.', secondo);
        const bytes = await syntheticCdaPdf([xml], ['Sezione principale', primo, 'Data del referto: 29/02/2024', 'Sezione interna', secondo]);
        const cartella = path.join(root, 'docs');
        mkdirSync(cartella);
        writeFileSync(path.join(cartella, 'prova.pdf'), bytes);
        const ricevuta = path.join(root, 'esito.json');
        writeFileSync(ricevuta, 'precedente');
        chmodSync(ricevuta, 0o644);
        for (const fattiScritti of [2, 0]) {
            const run = await operatore(isolatedRuntime.url, root, ['dossier', '--cartella', cartella, '--ricevuta', ricevuta],
                { segreto: onboardingPassphrase(PIN), pin: PIN, paziente });
            expect(run.code, run.stderr + run.stdout).toBe(0);
            if (process.platform !== 'win32') expect(statSync(ricevuta).mode & 0o777).toBe(0o600);
            expect(JSON.parse(readFileSync(ricevuta, 'utf8'))).toMatchObject({ fattiScritti, esiti: [{ fonti: [{
                sha256: createHash('sha256').update(bytes).digest('hex'), fattiScritti, esiti: { acquired: 2 }, originale_verificato: true,
            }] }] });
        }
    } finally { rmSync(root, { recursive: true, force: true }); }
});
