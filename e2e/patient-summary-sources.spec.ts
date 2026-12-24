import { diaryEntrySealer } from './fixtures/sealed-diary-entry';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { assertSummaryLabelColumn, bootstrapUnlockedSession, unlockIfNeeded } from './utils';

test.describe.configure({ retries: 0 });

test.beforeEach(({ baseURL }) => {
    const url = baseURL ? new URL(baseURL) : null;
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR ||
        !url || url.hostname !== '127.0.0.1' || url.port === '3000') throw new Error('Serve il banco sintetico su una porta dedicata.');
});

const original = 'Referto sintetico S. Terapia e valori di prova.';
const sourceName = 'referto-sintetico-s.txt';
const derivedDrug = 'Farmaco dal referto sintetico';
const derivedValue = 'Valore dal referto sintetico';

function updateSyntheticArchive(update: (database: Database.Database) => void) {
    const database = new Database(join(process.env.MEDIFLOW_DATA_DIR!, 'medical.db'), { fileMustExist: true });
    try { database.transaction(update)(database); }
    finally { database.close(); }
}

function dossierSnapshot(therapyId: string, observationId: string) {
    const sha = createHash('sha256').update(original).digest('hex');
    const fact = (factId: string, kind: string, recordId: string | null, values: Record<string, string>, extra: Record<string, unknown> = {}) => ({
        factId, kind, origin: 'prepared', evidence: { unit: 1, start: 0, end: 8, excerpt: 'Referto' }, negated: false, values,
        decision: recordId ? 'accepted' : 'pending', ...(recordId ? { recordId } : {}), ...extra,
    });
    return JSON.stringify({ dossier: {
        schemaVersion: 'mediflow.document_dossier.v1', importId: 'import-sintetico-s',
        source: { sha256: sha, byteLength: original.length, mediaType: 'text/plain', kind: 'text', relativePath: sourceName, fileName: sourceName },
        preservation: { state: 'verified', reusedExisting: false },
        extraction: { state: 'extracted', engine: 'anydoc', pageCount: 1, ocrPageCount: 0, unitBasis: 'pages', units: [{ index: 1, kind: 'page', start: 0, end: original.length }],
            text: { location: 'inline', sha256: sha, chars: original.length, inline: original } },
        identity: { taxCodes: [], status: 'matched', confirmedAt: '2026-02-20T00:00:00.000Z' },
        documentDate: null, classification: {}, residualReview: { state: 'acknowledged' }, applied: [], updatedAt: '2026-02-20T00:00:00.000Z',
        facts: [
            fact('f-terapia', 'therapy', therapyId, { drugName: derivedDrug }),
            fact('f-valore', 'observation', observationId, { display: derivedValue }),
            fact('f-dubbio', 'diagnosis', null, { description: 'Voce sintetica da decidere' }),
            fact('f-dose', 'therapy', null, { drugName: 'Terapia sintetica di lungo corso', atc: 'C09AA05', dosage: '2 al mattino' }),
        ],
    } });
}

async function seed(page: Page) {
    const fixture = await page.evaluate(async ({ original, sourceName, derivedDrug, derivedValue, seal }) => {
        async function post(entity: string, body: Record<string, unknown>) {
            const response = await fetch(`/api/${entity}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entity === 'entries' ? await seal(body) : body) });
            if (!response.ok) throw new Error(`Fixture ${entity}: ${response.status}`);
            return response.json() as Promise<{ id: string }>;
        }
        const suffix = crypto.randomUUID().slice(0, 6);
        const sourceEntryId = crypto.randomUUID(), diagnosisId = crypto.randomUUID();
        const person = { firstName: 'Sintesi', lastName: `Sintetica S ${suffix}`, identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated', birthYear: 1950,
            diagnoses: [{ id: diagnosisId, sourceEntryId, code: 'I10', description: 'Problema sintetico noto', system: 'ICD-10', date: '2025-06-01' }], exemptions: ['048'] };
        const patient = await post('patients', person);
        const visit = await post('entries', { id: sourceEntryId, metadata: {
            visitItems: [{ kind: 'diagnosis', id: diagnosisId, sourceEntryId }],
            assessment: { mode: 'per_atti', portals: [{ itemId: diagnosisId, portale: 'FSE', consultazione: '2026-02-05', riferimento: 'riferimento sintetico' }] },
        }, patientId: patient.id, type: 'visit', date: '2026-02-05T10:00:00Z', title: 'Visita sintetica di riferimento', content: 'Resoconto sintetico.' });
        const older = await post('therapies', { patientId: patient.id, drugName: 'Terapia sintetica di lungo corso', atc: 'C09AA05', dosage: '1 al mattino', status: 'active', startDate: '2025-06-01T12:00:00Z' });
        await post('prosthetic-prescriptions', { id: crypto.randomUUID(), patientId: patient.id, prescribedAt: '2026-02-10T12:00:00Z', status: 'delivered', description: 'Deambulatore sintetico' });
        const derived = await post('therapies', { patientId: patient.id, drugName: derivedDrug, dosage: '1 la sera', status: 'active', startDate: '2026-02-18T12:00:00Z' });
        const fromDocument = await post('observations', { patientId: patient.id, codeSystem: 'LOINC', code: '99990-1', display: derivedValue,
            unitSystem: 'UCUM', unitCode: 'mg/dL', value: 4, refLow: '1', refHigh: '6', observedAt: '2026-02-18T12:00:00Z', source: 'manual' });
        const high = await post('observations', { patientId: patient.id, codeSystem: 'LOINC', code: '99990-2', display: 'Valore sintetico alto',
            unitSystem: 'UCUM', unitCode: 'mmol/L', value: 7.2, refHigh: '5', observedAt: '2026-02-19T12:00:00Z', source: 'manual' });
        const document = { id: crypto.randomUUID(), patientId: patient.id, name: sourceName, type: 'text/plain', size: original.length,
            path: `uploads/${sourceName}`, data: `data:text/plain;base64,${btoa(original)}` };
        await post('attachments', document);
        await post('service-prescriptions', { patientId: patient.id, prescribedAt: '2026-02-18T12:00:00Z', status: 'booked', category: 'lab',
            serviceName: 'Esame sintetico in attesa', source: 'document_review', documentRefs: JSON.stringify([{ attachmentId: document.id, factId: 'f-esame', unit: 1 }]) });
        await post('service-prescriptions', { patientId: patient.id, prescribedAt: '2026-02-01T12:00:00Z', performedAt: '2026-02-12T12:00:00Z', reportReceivedAt: '2026-02-22T12:00:00Z',
            status: 'report_received', category: 'imaging', serviceName: 'Esame sintetico refertato', outcomeNote: 'Esito sintetico da ricontrollare', source: 'manual' });
        const partial = await post('service-prescriptions', { patientId: patient.id, prescribedAt: '2026-02-01T12:00:00Z', status: 'performed', category: 'imaging', serviceName: 'Esami sintetici in parte', source: 'manual' });
        for (const [ordinal, item] of [{ serviceName: 'Voce sintetica refertata', status: 'report_received', reportReceivedAt: '2026-02-06T09:00:00Z' }, { serviceName: 'Voce sintetica in attesa', status: 'performed' }].entries()) {
            await post('service-prescription-items', { patientId: patient.id, prescriptionId: partial.id, ordinal, matchStatus: 'manual', ...item });
        }
        return { patient, person, visit, older, derived, fromDocument, high, documentId: document.id };
    }, { original, sourceName, derivedDrug, derivedValue, seal: await diaryEntrySealer(page) });
    const at = (day: number) => Date.UTC(2026, 1, day, 12) / 1000;
    updateSyntheticArchive(database => {
        database.prepare('UPDATE entries SET created_at = ? WHERE id = ?').run(at(6), fixture.visit.id);
        database.prepare('UPDATE therapies SET created_at = ?, updated_at = ? WHERE id = ?').run(at(1) - 86_400 * 200, at(1) - 86_400 * 200, fixture.older.id);
        database.prepare('UPDATE therapies SET created_at = ?, updated_at = ? WHERE id = ?').run(at(20), at(20), fixture.derived.id);
        database.prepare('UPDATE observations SET created_at = ? WHERE id = ?').run(at(20), fixture.fromDocument.id);
        database.prepare('UPDATE observations SET created_at = ? WHERE id = ?').run(at(21), fixture.high.id);
        database.prepare('UPDATE attachments SET created_at = ?, parse_evidence_artifact_snapshot = ? WHERE id = ?')
            .run(at(20), dossierSnapshot(fixture.derived.id, fixture.fromDocument.id), fixture.documentId);
    });
    return fixture;
}

async function openSheet(page: Page, lastName: string, firstName: string, id: string) {
    await page.getByRole('link', { name: 'Pazienti', exact: true }).first().click();
    await page.getByRole('option', { name: new RegExp(`${lastName}.*${firstName}|${firstName}.*${lastName}`) }).click();
    await page.getByRole('link', { name: 'Apri scheda paziente', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/patients/${id}/modules$`));
}

async function shot(page: Page, name: string) {
    const directory = process.env.MEDIFLOW_SUMMARY_SCREENSHOTS;
    if (directory) await page.screenshot({ path: `${directory}/${name}.png`, animations: 'disabled', fullPage: true });
}

test('S: riepilogo con fonti, documento arrivato dopo la visita e visita nuova che azzera i cambiamenti', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const { patient, person, documentId } = await seed(page);
    await page.reload();
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await openSheet(page, person.lastName, person.firstName, patient.id);
    const sheet = page.getByRole('region', { name: 'Riepilogo clinico', exact: true });
    await expect(sheet).toContainText('Problema sintetico noto');
    await expect(sheet.getByRole('table', { name: 'Problemi', exact: true }).getByRole('button', { name: 'Valutazione per atti · FSE' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await shot(page, `${process.env.MEDIFLOW_SUMMARY_PHASE ?? 'dopo'}-apertura-1440`);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(page, `${process.env.MEDIFLOW_SUMMARY_PHASE ?? 'dopo'}-apertura-390`);
    await page.setViewportSize({ width: 1440, height: 900 });

    const line = (name: string) => sheet.getByRole('group', { name, exact: true });
    for (const name of ['Da chiarire', 'Da sapere subito', 'Cambiato dall’ultima visita', 'Ultimi risultati', 'In sospeso e dati mancanti']) await expect(line(name)).toHaveCount(1);
    const unclear = line('Da chiarire'), known = line('Da sapere subito'), latest = line('Ultimi risultati'), pending = line('In sospeso e dati mancanti');
    await expect(known.getByRole('listitem').first()).toContainText('Allergie non registrate');
    await expect(known.locator('summary')).toHaveText('+4');
    await expect(sheet).not.toContainText('Nessuna allergia');
    await expect(latest.getByRole('listitem').first()).toContainText('Esito sintetico da ricontrollare');
    await expect(latest.getByRole('listitem').nth(1)).toContainText('Valore sintetico alto');
    const changed = line('Cambiato dall’ultima visita').getByRole('listitem').first();
    await expect(changed).toContainText('Esito sintetico da ricontrollare');
    await expect(changed.getByRole('link')).toHaveAttribute('href', '#prestazioni');
    await expect(line('Cambiato dall’ultima visita')).not.toContainText('dal 06/02/2026');

    const changes = page.getByRole('region', { name: 'Variazioni dall’ultima visita', exact: true });
    await expect(changes.getByRole('checkbox', { name: 'Mostra anche documenti e proposte' })).toHaveCount(0);
    const document = changes.locator('[data-change-item]').filter({ hasText: sourceName });
    await expect(document).toContainText(derivedDrug);
    await expect(document).toContainText(derivedValue);
    await expect(changes.locator('[data-change-item]').filter({ hasText: 'Valore sintetico alto' })).toContainText('Fuori intervallo');
    await expect(changes.locator('[data-change-item]').filter({ hasText: derivedValue })).toHaveCount(1);
    await expect(changes.locator('[data-change-item]').filter({ hasText: 'Esame sintetico refertato' })).toContainText('refertata il 22/02/2026');
    await expect(changes.locator('[data-change-item]').filter({ hasText: 'Voce sintetica refertata' })).toContainText('refertata il 06/02/2026');
    for (const results of [line('Cambiato dall’ultima visita'), latest]) await expect(results).toContainText('Voce sintetica refertata');
    await expect(pending).toContainText('1 referto su 2');

    await expect(pending).toContainText('Esame sintetico in attesa');
    await expect(pending).toContainText('2 voci');
    await expect(pending).toContainText('prescritta il 18/02/2026');

    await expect(unclear).toContainText('Terapia sintetica di lungo corso');
    await expect(unclear).toContainText('in scheda: 1 al mattino, in corso');
    await expect(unclear).toContainText(`nel documento «${sourceName}»: 2 al mattino`);
    await expect(sheet.getByRole('region', { name: 'Esenzioni', exact: true })).toContainText('scadenza non registrata');
    const aids = sheet.getByRole('region', { name: 'Ausili', exact: true });
    await expect(aids).toContainText('Deambulatore sintetico');
    await expect(aids).toContainText('prescritta il 10/02/2026');
    await expect(aids).toContainText('collaudo non registrato');
    const top = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!.y;
    const problems = await top(page.getByRole('table', { name: 'Problemi', exact: true }));
    expect(problems).toBeLessThan(await top(page.getByRole('table', { name: 'Terapie attive', exact: true })));
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(unclear).toBeInViewport();
        await expect(known).toBeInViewport();
        await assertSummaryLabelColumn(page, unclear.locator('xpath=..'));
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const [name, section, content] of [[/Allergie non registrate/u, '#clinica', 'Allergie non registrate.'], [/Problema sintetico noto/u, '#clinica', 'Problema sintetico noto'], [/048/u, '#amministrazione', '048']] as const) {
        const row = known.getByRole('link', { name });
        if (!await row.isVisible()) await known.locator('summary').click();
        await row.click();
        await expect(page.locator(section)).toContainText(content);
        await page.goBack();
        await expect(known).toBeInViewport();
    }
    await shot(page, 'dopo-registri-1440');
    await aids.scrollIntoViewIfNeeded();
    await shot(page, 'dopo-esenzioni-ausili-1440');

    await document.getByRole('button', { name: new RegExp(`${derivedDrug}.*pagina 1`) }).click();
    await expect(page.getByTestId('document-preview-text')).toHaveText(original);
    await shot(page, 'dopo-fonte-aperta-1440');
    await page.getByTestId('document-viewer').getByRole('button', { name: 'Chiudi', exact: true }).click();

    const therapyRow = page.getByRole('table', { name: 'Terapie attive', exact: true }).getByRole('row').filter({ hasText: derivedDrug });
    await expect(therapyRow.getByRole('button', { name: /pagina 1/ })).toBeVisible();

    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await editor.fill('Visita sintetica di controllo.');
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/entries' && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    expect((await saved).status()).toBe(201);
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await page.reload();
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await expect(page.getByText(/nessuna variazione registrata/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Variazioni dall’ultima visita', exact: true })).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Terapie attive', exact: true })).toContainText(derivedDrug);
    await shot(page, 'dopo-visita-nuova-1440');

    const attachments = Promise.withResolvers<void>(), services = Promise.withResolvers<void>();
    await page.route(url => url.pathname === '/api/service-prescriptions', async route => { await services.promise; await route.fulfill({ status: 500, json: {} }); });
    await page.route(url => url.pathname === '/api/attachments', async route => { await attachments.promise; await route.fallback(); });
    await page.goto(`/patients/${patient.id}/modules?documento=${documentId}`);
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    const documents = sheet.getByRole('region', { name: 'Documenti recenti', exact: true });
    await expect(documents).toContainText('Caricamento del documento…');
    await expect(documents).not.toContainText('Fonte non disponibile');
    attachments.resolve();
    await expect(page.getByTestId('document-preview-text')).toHaveText(original);
    await expect(sheet).toContainText('Lettura della cartella…');
    await expect(sheet).not.toContainText('nessuna variazione registrata');
    services.resolve();
    await expect(sheet).toContainText('Confronto incompleto. Alcuni dati non sono disponibili.');
    for (const unread of [line('Cambiato dall’ultima visita'), latest, pending]) await expect(unread).toContainText('Prestazioni non lette');
    await expect(unclear).toContainText('Terapia sintetica di lungo corso');
    await page.getByTestId('document-viewer').getByRole('button', { name: 'Chiudi', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/patients/${patient.id}/modules$`, 'u'));
    await page.reload();
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await expect(unclear).toContainText('Terapia sintetica di lungo corso');
    await expect(page.getByTestId('document-viewer')).toHaveCount(0);
});
