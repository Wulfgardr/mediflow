import { expect, test, type Page, type Request } from '@playwright/test';
import Database from 'better-sqlite3';
import path from 'node:path';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';

const PIN = process.env.E2E_PIN || '1234';
const AIFA_CSV = [
    '"CODICE_AIC";"COD_FARMACO";"COD_CONFEZIONE";"DENOMINAZIONE";"DESCRIZIONE";"CODICE_DITTA";"RAGIONE_SOCIALE";"STATO_AMMINISTRATIVO";"TIPO_PROCEDURA";"FORMA";"CODICE_ATC";"PA_ASSOCIATI";"FORNITURA";"LINK_FI";"LINK_RCP"',
    '"000000101";"SYN01";"001";"ACIDO SINTETICO";"20 compresse da 100 mg; uso orale";"SYN-A";"AZIENDA SINTETICA UNO";"Autorizzato";"Nazionale";"Compresse";"B01AC06";"Acido acetilsalicilico";"RR";"";""',
    '"000000102";"SYN02";"001";"FARMACO CITTÀ";"30 compresse da 500 mg";"SYN-B";"AZIENDA SINTETICA DUE";"Autorizzato";"Nazionale";"Compresse";"A10BA02";"Metformina cloridrato";"RR";"";""',
    '"000000103";"SYN03";"001";"SOLUZIONE ""TEST""";"1 flacone";"SYN-C";"AZIENDA SINTETICA TRE";"Autorizzato";"Nazionale";"Soluzione";"J01CA04";"Amoxicillina";"RR";"";""',
    '"000000201";"SYN11";"001";"INALATORE SINTETICO";"30 capsule da 18 mcg";"SYN-E";"AZIENDA SINTETICA CINQUE";"Autorizzato";"Nazionale";"Polvere per inalazione";"R03BB04";"Tiotropio bromuro monoidrato";"RR";"";""',
    '"000000202";"SYN12";"001";"COMPRESSA SINTETICA";"28 compresse da 5 mg";"SYN-F";"AZIENDA SINTETICA SEI";"Autorizzato";"Nazionale";"Compresse";"C09AA05";"Ramipril";"RR";"";""',
].join('\n') + '\n';
const NOTE = 'Visita di controllo. BPCO stabile, inizia tiotropio. Rinnovata esenzione 024. Barthel non disponibile.';

async function seedCatalogs(page: Page) {
    const outcome = await page.evaluate(async csv => {
        const status = await (await fetch('/api/drugs?count=1')).json() as { snapshot: string };
        const send = async (confirmation?: string) => {
            const form = new FormData();
            form.set('file', new File([csv], 'aifa-superficie-sintetica.csv', { type: 'text/csv' }));
            form.set('sourceUrl', 'https://www.aifa.gov.it/open-data');
            form.set('downloadedAt', '2026-11-01');
            form.set('version', 'superficie-sintetica');
            form.set('expectedSnapshot', status.snapshot);
            if (confirmation) form.set('reductionConfirmation', confirmation);
            const response = await fetch('/api/drugs', { method: 'POST', body: form });
            return { status: response.status, body: await response.json() as { code?: string; confirmation?: string } };
        };
        let drugs = await send();
        if (drugs.body.code === 'AIFA_REDUCTION_CONFIRMATION_REQUIRED') drugs = await send(drugs.body.confirmation);
        const exemption = await fetch('/api/exemptions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: '024', description: 'Insufficienza respiratoria cronica sintetica', source: 'synthetic' }) });
        return [drugs.status, exemption.status];
    }, AIFA_CSV);
    expect(outcome).toEqual([200, 200]);
}

async function createPatient(page: Page, lastName: string) {
    return page.evaluate(async name => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Superficie', lastName: name, birthDate: '1950-03-12', taxCode: crypto.randomUUID() }) });
        if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
        return (await response.json() as { id: string }).id;
    }, lastName);
}

function archive() {
    const directory = process.env.MEDIFLOW_DATA_DIR;
    if (!directory) throw new Error('MEDIFLOW_DATA_DIR richiesto per rileggere l’archivio sintetico');
    return new Database(path.join(directory, 'medical.db'), { readonly: true, fileMustExist: true });
}

function rows(patientId: string) {
    const db = archive();
    try {
        const entries = db.prepare('SELECT id FROM entries WHERE patient_id = ?').all(patientId) as { id: string }[];
        const therapies = db.prepare('SELECT id, source_entry_id AS sourceEntryId, atc FROM therapies WHERE patient_id = ?').all(patientId) as { id: string; sourceEntryId: string; atc: string }[];
        const audits = entries.length ? db.prepare(`SELECT event_id FROM audit_events WHERE event_type = 'visit.committed' AND subject_ref = ?`).all(entries[0].id) : [];
        const version = (db.prepare('SELECT version FROM patients WHERE id = ?').get(patientId) as { version: number }).version;
        return { entries, therapies, audits, version };
    } finally { db.close(); }
}

async function openSurface(page: Page, patientId: string) {
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await expect(page.getByTestId('lume-scheda-header').getByRole('link', { name: 'Nuova voce', exact: true })).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(editor).toBeFocused();
    return editor;
}

const chip = (page: Page, name: RegExp) => page.getByTestId('entry-chip').getByRole('button', { name });

async function acceptElements(page: Page) {
    await chip(page, /^Proposta: Broncopneumopatia cronica ostruttiva, ICD-11 CA22/u).click();
    await chip(page, /^Proposta: Tiotropio/u).click();
    const finder = page.getByTestId('entry-finder');
    await expect(finder.getByRole('heading', { name: 'Aggiungi un farmaco' })).toBeVisible();
    await finder.getByRole('button', { name: /INALATORE SINTETICO/u }).click();
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();
    await expect(finder.getByRole('alert')).toHaveText('Scrivi la posologia.');
    await finder.getByLabel('Posologia (obbligatoria)').fill('1 inalazione al mattino');
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();
    await chip(page, /^Proposta: Insufficienza respiratoria cronica sintetica/u).click();
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(3);
}

test.beforeEach(async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
    await seedCatalogs(page);
});

test('nota, diagnosi, terapia ed esenzione: chip, bozza conservata, deselezione e una sola scrittura anche dopo una risposta persa', async ({ page }) => {
    test.setTimeout(150_000);
    const patientId = await createPatient(page, 'Prova unica');
    const editor = await openSurface(page, patientId);
    await editor.fill(NOTE);
    await expect(page.getByTestId('entry-chip').filter({ hasText: 'Barthel' })).toContainText('non nel catalogo delle scale');
    await expect(chip(page, /^Barthel: non nel catalogo delle scale$/u)).toHaveAttribute('aria-disabled', 'true');
    const chipColor = (state: string) => page.locator(`[data-testid="entry-chip"][data-state="${state}"]`).first().evaluate(element => getComputedStyle(element).color);
    expect(await chipColor('missing')).not.toBe(await chipColor('proposal'));
    await acceptElements(page);
    await expect(chip(page, /^Proposta: Broncopneumopatia cronica ostruttiva, ICD-11 CA22, nella bozza$/u)).toBeVisible();

    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('mediflow:entry-draft:v1:')).length)).toBe(1);
    await page.reload();
    await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText('BPCO stabile, inizia tiotropio');
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(3);

    await page.getByLabel('Tipo di voce', { exact: true }).selectOption('per_atti', { timeout: 4000 });
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    const review = page.getByRole('region', { name: 'Riepilogo della voce' });
    await expect(review.getByRole('heading', { name: 'Che cosa verrà registrato' })).toBeVisible();
    await review.getByRole('checkbox', { name: /Esenzione · Insufficienza respiratoria cronica sintetica/u }).uncheck();
    await expect(review.getByRole('listitem').filter({ hasText: 'Insufficienza respiratoria' })).toHaveAttribute('data-included', 'false');

    const problem = review.getByRole('listitem').filter({ hasText: 'CA22' });
    await problem.getByLabel('Portale').selectOption('FSE');
    await problem.getByLabel('Data consultazione').fill('2026-01-01');
    await problem.getByLabel('Riferimento').fill('riferimento-sintetico');
    const bodies: string[] = [];
    let lose = true;
    await page.route('**/api/patients/*/visit-commit', async route => {
        bodies.push(route.request().postData() ?? '');
        if (!lose) return route.continue();
        lose = false;
        const written = await fetchInterceptedRequest(route);
        expect(written.status()).toBe(200);
        await route.abort('connectionreset');
    });
    await page.getByRole('button', { name: 'Conferma e registra 3 elementi', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Esito non confermato.' })).toBeVisible();
    expect(rows(patientId).entries).toHaveLength(1);
    await page.getByRole('button', { name: 'Riprova', exact: true }).click();
    const receipt = page.getByRole('region', { name: 'Esito della registrazione' });
    await expect(receipt).toContainText('Registrata alle');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(bodies[0]).not.toMatch(/per_atti|riferimento-sintetico/);
    await expect(receipt.getByTestId('entry-receipt-item')).toHaveCount(2);
    await expect(receipt.getByTestId('entry-receipt-item').filter({ hasText: 'CA22' })).toContainText('In Problemi');
    await expect(receipt.getByTestId('entry-receipt-item').filter({ hasText: 'R03BB04' })).toContainText('In Terapie');

    const saved = rows(patientId);
    expect(saved.entries).toHaveLength(1);
    expect(saved.audits).toHaveLength(1);
    expect(saved.therapies).toEqual([expect.objectContaining({ sourceEntryId: saved.entries[0].id, atc: 'R03BB04' })]);
    expect(saved.version).toBe(2);
    await page.unroute('**/api/patients/*/visit-commit');

    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await expect(page.locator('#diario article')).toContainText('BPCO stabile, inizia tiotropio');
    const problems = page.getByRole('table', { name: 'Problemi' });
    await expect(problems).toContainText('CA22');
    await expect(page.getByRole('table', { name: 'Terapie attive' })).toContainText('INALATORE SINTETICO');
    await expect(problems.getByRole('button', { name: 'Valutazione per atti · FSE' })).toBeVisible();
    await expect(page.getByTestId('lume-scheda-header')).not.toContainText('024');
});

test('un elemento aggiunto prima di scrivere resta nella bozza dopo il ricaricamento', async ({ page }) => {
    const patientId = await createPatient(page, 'Prova elemento');
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await page.getByRole('button', { name: 'Aggiungi un’esenzione', exact: true }).click();
    const finder = page.getByTestId('entry-finder');
    await finder.getByRole('button', { name: /Insufficienza respiratoria cronica sintetica/u }).click();
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('mediflow:entry-draft:v1:')).length)).toBe(1);
    await page.reload();
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(1);
    await expect(page.getByTestId('entry-draft-item')).toContainText('Insufficienza respiratoria cronica sintetica');
});

test('conflitto, rifiuto ed errore del server lasciano la bozza intatta e nessuna scrittura', async ({ page }) => {
    test.setTimeout(120_000);
    const patientId = await createPatient(page, 'Prova rifiuti');
    const editor = await openSurface(page, patientId);
    await editor.fill(NOTE);
    await acceptElements(page);
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    for (const [status, code, title, detail] of [
        [409, 'VERSION_CONFLICT', 'Non registrata. Nulla è stato scritto.', 'La scheda è stata modificata da un’altra postazione.'],
        [422, 'VISIT_DRUG_UNKNOWN', 'Non registrata. Nulla è stato scritto.', 'La bozza è intatta: controlla gli elementi e riprova.'],
        [500, 'INTERNAL', 'Esito non confermato.', 'La bozza è intatta.'],
    ] as const) {
        await page.route('**/api/patients/*/visit-commit', route => route.fulfill({ status, json: { code } }));
        await page.getByRole('button', { name: /^(Conferma e registra 4 elementi|Riprova)$/u }).first().click();
        const alert = page.getByRole('alert').filter({ hasText: title });
        await expect(alert).toContainText(detail);
        await page.unroute('**/api/patients/*/visit-commit');
        expect(rows(patientId)).toMatchObject({ entries: [], therapies: [], audits: [], version: 1 });
    }
    await page.getByRole('button', { name: 'Torna alla bozza', exact: true }).click();
    await expect(editor).toContainText('BPCO stabile, inizia tiotropio');
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(3);
});

test('a indice caricato i chip compaiono anche con la rete interrotta', async ({ page }) => {
    const patientId = await createPatient(page, 'Prova rete');
    const editor = await openSurface(page, patientId);
    await editor.fill('BPCO');
    await expect(chip(page, /^Proposta: Broncopneumopatia cronica ostruttiva/u)).toBeVisible();
    const requests: Request[] = [];
    await page.route('**/*', route => { requests.push(route.request()); return route.abort(); });
    await editor.pressSequentially(' e tiotropio, prosegue ramipril.');
    await expect(chip(page, /^Proposta: Tiotropio/u)).toBeVisible();
    await expect(chip(page, /^Proposta: Ramipril/u)).toBeVisible();
    expect(requests.filter(request => request.url().includes('/api/clinical-entry/catalogs'))).toHaveLength(0);
    await page.unroute('**/*');
});

test('la scheda aperta non legge cataloghi: li legge la bozza attivata, e ICD-11 solo alla prima diagnosi scritta', async ({ page }) => {
    const patientId = await createPatient(page, 'Prova letture');
    const reads: string[] = [];
    page.on('request', request => {
        const address = new URL(request.url());
        if (address.pathname === '/api/clinical-entry/catalogs') reads.push(address.search);
    });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await page.getByTestId('entry-surface-rest').hover();
    await page.getByRole('button', { name: 'Aggiungi un farmaco', exact: true }).focus();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(reads).toEqual([]);

    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(editor).toBeFocused();
    await editor.fill('Inizia tiotropio.');
    await expect(chip(page, /^Proposta: Tiotropio/u)).toBeVisible();
    expect(reads).toEqual(['']);

    await editor.pressSequentially(' BPCO stabile.');
    await expect(chip(page, /^Proposta: Broncopneumopatia cronica ostruttiva/u)).toBeVisible();
    expect(reads).toEqual(['', '?part=diagnoses']);
});

test('il vecchio indirizzo della nuova voce apre la superficie in cima alla scheda dello stesso paziente', async ({ page }) => {
    const patientId = await createPatient(page, 'Prova indirizzo');
    await openUnlockedDocument(page, `/patients/${patientId}/entries/new`, PIN);
    await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules\\?voce=nuova$`, 'u'));
    await expect(page.getByTestId('entry-surface').getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toBeVisible();
    await expect(page.getByTestId('lume-scheda-header')).toContainText('Prova indirizzo');
});

test('Valutazione diagnostica, originale distinto, revoca e rimozione confermata', async ({ page }) => {
    const patientId = await createPatient(page, 'Decisione sintetica');
    const editor = await openSurface(page, patientId);
    await editor.fill(NOTE);
    await chip(page, /^Proposta: Broncopneumopatia cronica ostruttiva, ICD-11 CA22/u).click();
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    await click('Rivedi');
    await click('Conferma e registra 2 elementi');
    await expect(page.getByRole('region', { name: 'Esito della registrazione' })).toContainText('Registrata alle');
    const edit = () => openUnlockedDocument(page, '/patients/' + patientId + '/edit', PIN);
    await edit();
    await click('Valuta la diagnosi');
    await page.getByRole('combobox', { name: 'Modalità', exact: true }).selectOption('per_atti');
    await page.getByLabel('Interpretazione facoltativa').fill('Lettura sintetica');
    await page.getByLabel('Codifica ICD-11 dal catalogo incorporato').fill('CA23');
    await page.getByRole('option').filter({ hasText: 'CA23' }).first().click();
    await click('Adotta ICD-11');
    expect(rows(patientId).entries).toHaveLength(1);
    await click('Adotta');
    await expect.poll(() => rows(patientId).entries.length).toBe(2);
    await openUnlockedDocument(page, '/patients/' + patientId + '/modules', PIN);
    await expect(page.getByRole('table', { name: 'Problemi' })).toContainText('Fonte CA22 · Adottato ICD-11 CA23');
    await edit();
    await click('Valuta la diagnosi');
    await expect(page.getByText(/Lettura sintetica/u)).toBeVisible();
    await page.getByRole('combobox', { name: 'Modalità', exact: true }).selectOption('per_atti');
    await click('Revoca codifica');
    await click('Revoca');
    await expect.poll(() => rows(patientId).entries.length).toBe(3);
    await edit();
    await click('Rimuovi diagnosi');
    await expect(page.getByText('Le eventuali valutazioni resteranno nel diario.')).toBeVisible();
    await click('Togli diagnosi');
    await click('Aggiorna scheda');
    await expect.poll(() => rows(patientId).version).toBe(5);
    expect(rows(patientId).entries).toHaveLength(3);
});
