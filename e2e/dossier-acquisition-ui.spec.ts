import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { degrees, PDFDocument } from 'pdf-lib';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument, unlockIfNeeded } from './utils';
import { CDA_CF, CDA_XML } from '../lib/domain/documents/fixtures/pdf-cda-fixture';
import { prescriptionSheet, syntheticPrescriptionPdf } from '../lib/domain/documents/fixtures/dossier-prescription-fixture';
import { syntheticTaxCode } from '../lib/patient-identity.test-support';

const PIN = '314159';

async function createSyntheticPatient(page: Page, taxCode: string) {
    return page.evaluate(async code => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Ada', lastName: 'Sintetica', birthDate: '1980-01-01', taxCode: code }) });
        if (!response.ok) throw new Error(`Synthetic patient: HTTP ${response.status}`);
        return (await response.json() as { id: string }).id;
    }, taxCode);
}

async function acquire(page: Page, patientId: string, files: { name: string; bytes: Uint8Array; type?: string }[]) {
    await openUnlockedDocument(page, `/patients/import/dossier?patientId=${encodeURIComponent(patientId)}`, PIN);
    const panel = page.getByTestId('dossier-import');
    await panel.getByTestId('dossier-files').setInputFiles(files.map(({ name, bytes, type }) => ({
        name, buffer: Buffer.from(bytes), mimeType: type ?? 'application/pdf',
    })));
    const group = panel.getByTestId('dossier-group');
    await expect(group.getByLabel('Scheda di destinazione')).toHaveValue(patientId, { timeout: 60_000 });
    const skipBackup = panel.getByRole('button', { name: 'Continua senza backup' });
    if (await skipBackup.isVisible()) await skipBackup.click();
    await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
    await group.getByRole('button', { name: /Salva .* original[ei] nella scheda/u }).click();
    for (const { name } of files) {
        await expect(panel.getByTestId('dossier-document').filter({ hasText: name })).toBeVisible({ timeout: 60_000 });
    }
    return panel;
}

async function openDiary(page: Page, patientId: string) {
    await openUnlockedDocument(page, `/patients/${encodeURIComponent(patientId)}/modules`, PIN);
    await openPatientSection(page, 'diario');
    return page.locator('#diario article');
}

async function assertHighlightedInk(viewer: Locator, field: string, kind: 'pdf' | 'image' = 'pdf') {
    const preview = viewer.getByTestId(`document-preview-${kind}`);
    await expect(preview).toHaveAttribute('data-state', 'ready', { timeout: 30_000 });
    const highlight = preview.locator(`[data-testid="document-passage-highlight"][data-selected="true"][data-field="${field}"]`);
    await expect(highlight).toBeVisible();
    const ink = await highlight.evaluate(element => {
        const canvas = element.parentElement?.querySelector('canvas');
        if (!canvas) throw new Error('Highlighted page has no canvas');
        const page = canvas.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        const left = Math.max(0, Math.round((box.left - page.left) * canvas.width / page.width));
        const top = Math.max(0, Math.round((box.top - page.top) * canvas.height / page.height));
        const width = Math.min(canvas.width - left, Math.round(box.width * canvas.width / page.width));
        const height = Math.min(canvas.height - top, Math.round(box.height * canvas.height / page.height));
        const pixels = canvas.getContext('2d')!.getImageData(left, top, width, height).data;
        let dark = 0;
        for (let index = 0; index < pixels.length; index += 4) {
            if (pixels[index + 3] > 128 && pixels[index] < 100 && pixels[index + 1] < 100 && pixels[index + 2] < 100) dark += 1;
        }
        return dark;
    });
    expect(ink).toBeGreaterThan(0);
}

test('Dossier e diario mostrano la fonte e conservano la rettifica durante il ritiro', async ({ page }, info) => {
    test.setTimeout(150_000);
    const subject = syntheticTaxCode(604);
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await createSyntheticPatient(page, subject);
    const rows = prescriptionSheet('medication', { subject });
    const prescription = await syntheticPrescriptionPdf([[...rows,
        { text: 'Prodotto fittizio Gamma AIC: 000000033', x: 0.116, y: 0.522, size: 5 },
        { text: '1', x: 0.382, y: 0.522, size: 5 },
        { text: 'Prodotto fittizio Delta AIC: 000000044', x: 0.116, y: 0.535, size: 5 },
    ]]);
    const noRows = await syntheticPrescriptionPdf([rows.filter(line => line.y < 0.486 || line.y > 0.538)]);
    const panel = await acquire(page, patientId, [
        { name: 'prescrizione-sintetica.pdf', bytes: prescription }, { name: 'promemoria-senza-righe.pdf', bytes: noRows },
    ]);
    const review = panel.getByTestId('dossier-document').filter({ hasText: 'prescrizione-sintetica.pdf' });
    const cases = review.getByTestId('dossier-acquisition-item');
    await expect(cases.filter({ hasText: 'Farmaco prescritto' }).locator('strong', { hasText: /^Acquisita$/u })).toHaveCount(3);
    const doubt = cases.filter({ hasText: 'Prodotto fittizio Delta' });
    await expect(doubt).toHaveAttribute('data-status', 'review');
    await expect(doubt).toContainText('Manca la quantità prescritta.');
    await expect(review.getByTestId('dossier-fact')).toHaveCount(0);
    await doubt.getByRole('button', { name: 'Apri fonte' }).click();
    const viewer = page.getByRole('dialog', { name: 'prescrizione-sintetica.pdf' });
    await expect(viewer).toContainText('Manca la quantità prescritta.');
    await assertHighlightedInk(viewer, 'description');
    await viewer.getByRole('button', { name: 'Chiudi', exact: true }).click();

    const empty = panel.getByTestId('dossier-document').filter({ hasText: 'promemoria-senza-righe.pdf' });
    await expect(empty.getByTestId('dossier-acquisition-item')).toContainText('Nessuna riga di prescrizione leggibile.');
    await empty.getByRole('button', { name: 'Apri fonte' }).click();
    const header = page.getByRole('dialog', { name: 'promemoria-senza-righe.pdf' });
    await expect(header.getByLabel('Passo nel documento')).toBeVisible();
    await header.getByRole('button', { name: 'Chiudi', exact: true }).click();

    const copy = await PDFDocument.load(prescription);
    copy.setTitle('Seconda copia sintetica');
    await acquire(page, patientId, [{ name: 'seconda-copia.pdf', bytes: await copy.save() }]);
    const duplicate = panel.getByTestId('dossier-document').filter({ hasText: 'seconda-copia.pdf' });
    await expect(duplicate.locator('[data-status="already_present"]')).toHaveCount(3);
    await expect(duplicate.getByRole('button', { name: /Ritira/u })).toHaveCount(0);

    let diary = await openDiary(page, patientId);
    await expect(diary.getByRole('button', { name: 'Acquisita dal documento' })).toHaveCount(3);
    await page.reload();
    await unlockIfNeeded(page, PIN);
    await openPatientSection(page, 'diario');
    const beta = diary.filter({ hasText: 'Prodotto fittizio Beta' });
    await beta.getByRole('button', { name: 'Acquisita dal documento' }).click();
    await assertHighlightedInk(viewer, 'description');
    await expect.poll(() => viewer.getByTestId('document-passage-highlight').count()).toBeGreaterThan(1);
    await viewer.getByLabel('Passo nel documento').selectOption({ label: 'Quantità · pagina 1' });
    await viewer.getByLabel('Zoom PDF').selectOption('150');
    await assertHighlightedInk(viewer, 'quantity');
    await viewer.getByLabel('Zoom PDF').selectOption('100');
    await viewer.screenshot({ path: info.outputPath('fonte-nel-diario.png') });
    await viewer.getByRole('button', { name: 'Salva originale', exact: true }).click();
    const download = page.waitForEvent('download');
    await viewer.getByRole('button', { name: 'Salva copia decifrata', exact: true }).click();
    expect(createHash('sha256').update(await readFile(await (await download).path())).digest('hex'))
        .toBe(createHash('sha256').update(prescription).digest('hex'));
    await viewer.getByRole('button', { name: 'Chiudi', exact: true }).click();

    await beta.getByRole('button', { name: 'Rettifica', exact: true }).click();
    await beta.getByRole('textbox', { name: 'Testo della rettifica' }).fill('Rettifica sintetica successiva.');
    await beta.getByRole('button', { name: 'Salva rettifica', exact: true }).click();
    await expect(beta).toContainText('Rettifica sintetica successiva.');

    await openUnlockedDocument(page, `/patients/import/dossier?patientId=${encodeURIComponent(patientId)}`, PIN);
    const alfa = cases.filter({ hasText: 'Prodotto fittizio Alfa' });
    await alfa.getByRole('button', { name: 'Ritira voce', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Ritira', exact: true }).click();
    await expect(alfa).toHaveAttribute('data-status', 'withdrawn');
    await expect(cases.locator('strong', { hasText: /^Acquisita$/u })).toHaveCount(2);
    await review.getByRole('button', { name: 'Ritira acquisizione del documento', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Ritira', exact: true }).click();
    await expect(cases.filter({ hasText: 'Prodotto fittizio Gamma' })).toHaveAttribute('data-status', 'withdrawn');
    const blocked = cases.filter({ hasText: 'Prodotto fittizio Beta' });
    await expect(blocked).toHaveAttribute('data-status', 'withdrawal_blocked');
    await expect(blocked).toContainText('La voce è stata modificata dopo l’acquisizione');
    await expect(doubt).toHaveAttribute('data-status', 'review');
    await review.screenshot({ path: info.outputPath('esiti-ritiro-dossier.png') });

    await page.reload();
    await unlockIfNeeded(page, PIN);
    await expect(alfa).toHaveAttribute('data-status', 'withdrawn');
    await expect(blocked).toHaveAttribute('data-status', 'withdrawal_blocked');
    diary = await openDiary(page, patientId);
    await expect(diary).toHaveCount(1);
    await expect(diary).toContainText('Rettifica sintetica successiva.');
});

test('Il diario apre il passo del CDA2 sulla pagina ruotata e la data sulla prima pagina', async ({ page }, info) => {
    test.setTimeout(120_000);
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await createSyntheticPatient(page, CDA_CF);
    const narrative = 'Riscontro sintetico su pagina ruotata.';
    const xml = CDA_XML.replace(' Data referto: 10/01/2025.', '')
        .replace('Passo <content>sintetico</content>. Valore XQ-17.', narrative)
        .replace('</title>', '</title><statusCode code="completed"/><effectiveTime value="20250110"/>');
    const pdf = await PDFDocument.create({ updateMetadata: false });
    pdf.addPage([595, 842]).drawText('Data del referto: 10/01/2025', { x: 30, y: 760, size: 12 });
    const rotated = pdf.addPage([595, 842]);
    rotated.setRotation(degrees(90));
    rotated.drawText('Sezione principale', { x: 60, y: 30, size: 12, rotate: degrees(90) });
    rotated.drawText(narrative, { x: 84, y: 30, size: 12, rotate: degrees(90) });
    await pdf.attach(new TextEncoder().encode(xml), 'parte.bin');
    const panel = await acquire(page, patientId, [{ name: 'relazione-sintetica.pdf', bytes: await pdf.save() }]);
    const result = panel.getByTestId('dossier-acquisition-item');
    await expect(result.locator('strong', { hasText: /^Acquisita$/u })).toHaveCount(1);
    await expect(result.locator('strong', { hasText: /^Da verificare$/u })).toHaveCount(1);
    await expect(panel.getByTestId('dossier-fact').filter({ hasText: narrative })).toHaveCount(0);
    await expect(panel.getByTestId('dossier-document')).not.toContainText('Fatti da decidere');
    const diary = await openDiary(page, patientId);
    await diary.getByRole('button', { name: 'Acquisita dal documento' }).click();
    const viewer = page.getByRole('dialog', { name: 'relazione-sintetica.pdf' });
    await expect(viewer.getByTestId('document-preview-page-number')).toHaveText('Pagina 2 di 2');
    await assertHighlightedInk(viewer, 'title');
    await expect(viewer.getByTestId('document-passage-highlight')).toHaveCount(2);
    await viewer.screenshot({ path: info.outputPath('fonte-pagina-ruotata.png') });
    await viewer.getByLabel('Passo nel documento').selectOption({ label: 'Data di creazione · pagina 1' });
    await expect(viewer.getByTestId('document-preview-page-number')).toHaveText('Pagina 1 di 2');
    await assertHighlightedInk(viewer, 'date');
});

test('La fonte raster in revisione evidenzia il testo OCR sulla scansione originale', async ({ page }, info) => {
    test.skip(process.platform !== 'darwin', 'Verifica i riquadri emessi dal lettore OCR Apple Vision.');
    test.setTimeout(150_000);
    await bootstrapUnlockedSession(page, PIN);
    const subject = syntheticTaxCode(605);
    const patientId = await createSyntheticPatient(page, subject);
    const source = await page.context().newPage();
    let bytes: Buffer;
    try {
        await source.setViewportSize({ width: 1100, height: 800 });
        await source.setContent(`<body style="margin:64px;color:#000;background:#fff;font:42px/1.8 Arial,sans-serif">
            <p>Relazione di prova</p><p>Codice fiscale del paziente: ${subject}</p><p>Riscontro sintetico.</p></body>`);
        bytes = await source.screenshot({ type: 'png' });
    } finally { await source.close(); }
    const panel = await acquire(page, patientId, [{ name: 'scansione-sintetica.png', bytes, type: 'image/png' }]);
    const pending = panel.getByTestId('dossier-acquisition-item');
    await expect(pending).toHaveAttribute('data-status', 'review');
    await expect(pending).toContainText('Lettura OCR da verificare sull’immagine.');
    await pending.getByRole('button', { name: 'Apri fonte' }).click();
    const viewer = page.getByRole('dialog', { name: 'scansione-sintetica.png' });
    await assertHighlightedInk(viewer, 'text', 'image');
    await expect(viewer.getByTestId('document-passage-highlight')).toHaveCount(3);
    await viewer.screenshot({ path: info.outputPath('fonte-immagine.png') });
});
