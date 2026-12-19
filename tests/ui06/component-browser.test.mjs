/* @Codex UI06: actual React component interactions, outer boundaries explicitly doubled.
   NOT Next routing, a live Fabric generation, privacy/auth qualification, or DB integration. */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './browser-harness.mjs';
let harness;
before(async () => { harness = await createHarness(); });
after(async () => { await harness?.close(); });

async function pageFor(t, route, viewport = { width: 1280, height: 900 }, expectedConsole = null) {
    const context = await harness.browser.newContext({ viewport });
    const errors = [];
    await context.route('**/*', async interception => {
        const request = interception.request(); const url = new URL(request.url());
        if (url.origin !== harness.origin || request.method() !== 'GET' || url.pathname.startsWith('/api/')) {
            errors.push(`Unexpected transport ${request.method()} ${url.pathname}`); await interception.abort(); return;
        }
        await interception.continue();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if (message.type() !== 'error' && message.type() !== 'warning') return;
        if (expectedConsole?.test(message.text())) return;
        errors.push(message.text());
    });
    t.after(async () => { try { assert.deepEqual(errors, [], 'No React/DOM errors or unexpected transports'); } finally { await context.close(); } });
    await page.goto(harness.origin + route);
    await harness.expect(page).toHaveTitle('MediFlow UI06 — component fixture');
    await harness.expect(page.locator('#root')).not.toBeEmpty();
    await harness.expect(page.locator('nextjs-portal')).toHaveCount(0);
    return page;
}
async function reachNumeric(page) {
    await page.getByRole('radio', { name: 'Opzione zero', exact: true }).check();
    await page.getByRole('button', { name: 'Avanti', exact: true }).click();
    await page.getByRole('radio', { name: 'No / non corretto', exact: true }).check();
    await page.getByRole('button', { name: 'Avanti', exact: true }).click();
}
async function completeDraft(page) {
    await reachNumeric(page); await page.getByRole('spinbutton').fill('0');
    await page.getByRole('button', { name: 'Avanti', exact: true }).click();
}
async function confirmSynthesis(page) {
    const action = page.getByRole('button', { name: 'Conferma e genera proposta', exact: true });
    await page.getByRole('button', { name: 'Genera proposta', exact: true }).click();
    await harness.expect(action).toBeDisabled();
    await page.getByRole('combobox').selectOption('ui06-ambulatory');
    await harness.expect(action).toBeDisabled();
    await page.getByRole('checkbox').check();
    await harness.expect(action).toBeEnabled();
    await action.click();
}
async function noHorizontalOverflow(page) {
    const size = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
    assert.ok(size.scroll <= size.viewport + 1, `Horizontal overflow: ${JSON.stringify(size)}`);
}

test('native radio group: no preselection, Tab/Space/arrows select exact values', async t => {
    const page = await pageFor(t, '/scale'); const expect = harness.expect;
    await expect(page.getByRole('group', { name: 'Scelta sintetica' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Avanti', exact: true })).toBeDisabled();
    assert.equal(await page.locator('input[type=radio]:checked').count(), 0);
    await expect(page.getByRole('heading', { name: 'Scelta sintetica' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('radio', { name: 'Opzione zero', exact: true })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.getByRole('radio', { name: 'Opzione zero', exact: true })).toBeChecked();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('radio', { name: 'Opzione uno', exact: true })).toBeChecked();
    await page.keyboard.press('ArrowUp');
    await page.getByRole('button', { name: 'Avanti', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Conferma sintetica' })).toBeFocused();
    assert.equal(await page.locator('input[type=radio]:checked').count(), 0);
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Opzione zero', exact: true })).toBeChecked();
});

test('numeric blank/clear never turns into zero; back preserves an explicit zero', async t => {
    const page = await pageFor(t, '/scale'); const expect = harness.expect;
    await reachNumeric(page);
    await expect(page.getByRole('button', { name: 'Avanti', exact: true })).toBeDisabled();
    const input = page.getByRole('spinbutton');
    await page.keyboard.press('Tab');
    await expect(input).toBeFocused();
    await page.keyboard.press('0');
    await expect(input).toHaveValue('0');
    await expect(page.getByRole('button', { name: 'Avanti', exact: true })).toBeEnabled();
    await input.fill(''); await expect(page.getByRole('button', { name: 'Avanti', exact: true })).toBeDisabled();
    await input.fill('0'); await page.getByRole('button', { name: 'Avanti', exact: true }).click();
    await page.keyboard.press('Tab');
    const note = page.getByRole('textbox', { name: 'Nota sintetica facoltativa' });
    await expect(note).toBeFocused();
    await page.keyboard.type('Nota 0 1 2');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Space');
    await expect(note).toHaveValue('Nota 0 1  2');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.ui06.scale.calls), 0);
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await expect(input).toHaveValue('0');
});

test('pending submission freezes answers and navigation; failed write retains a retryable draft', async t => {
    const page = await pageFor(t, '/scale?mode=deferred'); const expect = harness.expect;
    await completeDraft(page);
    // Two ordinary click events in one task exercise the synchronous write guard.
    await page.getByRole('button', { name: 'Completa', exact: true }).evaluate(button => { button.click(); button.click(); });
    await expect(page.locator('[aria-busy=true]')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Nota sintetica facoltativa' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Indietro', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Annulla', exact: true })).toBeDisabled();
    assert.equal(await page.evaluate(() => window.ui06.scale.calls), 1);
    await page.evaluate(() => window.ui06.scale.settle(true));
    await expect(page.getByRole('alert')).toContainText('Valutazione non inviata');
    await expect(page.getByRole('button', { name: 'Completa', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Indietro', exact: true }).click();
    await expect(page.getByRole('spinbutton')).toHaveValue('0');
    await page.getByRole('button', { name: 'Avanti', exact: true }).click();
    await page.getByRole('button', { name: 'Completa', exact: true }).click();
    assert.equal(await page.evaluate(() => window.ui06.scale.calls), 2);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.evaluate(() => window.ui06.scale.settle(false));
    await expect(page.locator('[aria-busy=true]')).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => window.ui06.scale.results[1].answers), { choice: 0, boolean: 0, number: 0 });
});

test('cancel dialog retains draft and focus on continue/Escape; exits only after explicit confirmation', async t => {
    const page = await pageFor(t, '/scale'); const expect = harness.expect;
    await page.getByRole('radio', { name: 'Opzione zero', exact: true }).check();
    const cancel = page.getByRole('button', { name: 'Annulla', exact: true });
    await cancel.click(); await expect(page.getByRole('dialog')).toBeVisible();
    const keep = page.getByRole('button', { name: 'Continua la compilazione', exact: true });
    await expect(keep).toHaveClass(/mf-button-primary/);
    await expect(keep).toBeFocused();
    const discard = page.getByRole('button', { name: 'Esci senza salvare', exact: true });
    await expect(discard).toHaveClass(/mf-button-destructive/);
    await expect(discard).not.toHaveAttribute('data-command-confirmation', 'true');
    await keep.click();
    await expect(page.getByRole('radio', { name: 'Opzione zero', exact: true })).toBeChecked();
    await expect(cancel).toBeFocused();
    await cancel.click(); await expect(keep).toBeFocused(); await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0); await expect(cancel).toBeFocused();
    assert.equal(await page.evaluate(() => window.ui06.scale.cancelled), 0);
    await cancel.click(); await page.getByRole('button', { name: 'Esci senza salvare', exact: true }).click();
    await expect(page.getByText('Compilazione chiusa', { exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => window.ui06.scale.cancelled), 1);
});

test('composition changes do not remount the pending scale or clear selected answers', async t => {
    const page = await pageFor(t, '/scale'); const expect = harness.expect;
    await page.getByRole('radio', { name: 'Opzione uno', exact: true }).check();
    await expect(page.getByLabel('Bozza pendente')).toHaveText('true');
    await page.getByRole('button', { name: 'Cambia composizione fixture' }).click();
    await expect(page.getByRole('radio', { name: 'Opzione uno', exact: true })).toBeChecked();
    assert.equal(await page.evaluate(() => window.ui06.scale.calls), 0);
});

for (const width of [1280, 390, 320]) {
    test(`scale and complete counters reflow at ${width}px`, async t => {
        const page = await pageFor(t, '/scale', { width, height: 900 });
        await noHorizontalOverflow(page);
        const field = await page.getByRole('group', { name: 'Scelta sintetica' }).evaluate(element => getComputedStyle(element).borderTopWidth);
        assert.equal(field, '0px', 'no native duplicate fieldset frame');
        const choice = await page.locator('label').first().boundingBox(); assert.ok(choice && choice.height >= 44);
        await page.goto(harness.origin + '/signals'); await harness.expect(page.getByText('123456789', { exact: true })).toBeVisible();
        await harness.expect(page.getByText('0', { exact: true })).toBeVisible();
        const hint = page.getByText('Contesto completo inventato che deve restare leggibile anche nella colonna stretta senza essere troncato.', { exact: true });
        await harness.expect(hint).toBeVisible();
        assert.equal(await hint.evaluate(element => getComputedStyle(element).textOverflow), 'clip');
        assert.ok(await hint.evaluate(element => element.scrollHeight <= element.clientHeight + 1));
        await noHorizontalOverflow(page);
    });
}

test('200% CSS text size proxy retains labels, counters and full context (not browser-menu zoom)', async t => {
    const page = await pageFor(t, '/signals', { width: 640, height: 900 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await noHorizontalOverflow(page);
    await harness.expect(page.getByText('123456789', { exact: true })).toBeVisible();
    await page.goto(harness.origin + '/scale');
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px'; });
    await noHorizontalOverflow(page);
});

for (const width of [390, 1023, 1024, 1280]) {
    test(`settings subroute navigation and child state at ${width}px`, async t => {
        const page = await pageFor(t, '/settings/intelligenza', { width, height: 900 });
        const expect = harness.expect;
        const back = page.getByRole('link', { name: 'Torna alle impostazioni', exact: true });
        const sidebar = page.getByTestId('settings-nav-sidebar');
        const current = sidebar.locator('[aria-current="page"]:visible');
        await expect(current).toHaveCount(1);
        await expect(current).toBeVisible();
        await expect(current).toHaveAttribute('href', '/settings/intelligenza');
        if (width < 1024) {
            await expect(back).toBeVisible();
            await expect(back).toHaveAttribute('href', '/settings');
            await expect(page.getByTestId('settings-nav-mobile-ai-chatgpt')).toBeVisible();
        } else {
            await expect(back).toHaveCount(0);
            await expect(page.getByTestId('settings-nav-ai-chatgpt')).toBeVisible();
        }
        await page.getByRole('textbox', { name: 'Campo locale fixture' }).fill('Bozza locale');
        await sidebar.getByRole('button', { name: /Cerca impostazione/ }).click();
        await expect(page.getByRole('textbox', { name: 'Campo locale fixture' })).toHaveValue('Bozza locale');
        await page.getByRole('button', { name: 'Chiudi ricerca' }).click();
        if (width < 1024) {
            await back.click();
        } else {
            await sidebar.getByTestId('settings-nav-panoramica').click();
        }
        await expect(page).toHaveURL(harness.origin + '/settings');
        await expect(page.getByRole('link', { name: 'Torna alle impostazioni', exact: true })).toHaveCount(0);
    });
}

for (const [domain, present, absent] of [
    ['anagrafica', 'NomeSintetico CognomeSintetico', ['Diagnosi inventata UI06', 'Esenzione inventata UI06']],
    ['clinica', 'Diagnosi inventata UI06', ['NomeSintetico CognomeSintetico', 'Esenzione inventata UI06']],
    ['amministrazione', 'Esenzione inventata UI06', ['NomeSintetico CognomeSintetico', 'Diagnosi inventata UI06']],
]) {
    test(`identity reader domain ${domain} stays separate`, async t => {
        const page = await pageFor(t, `/identity?domain=${domain}`);
        await harness.expect(page.getByText(present, { exact: true })).toBeVisible();
        for (const text of absent) await harness.expect(page.getByText(text, { exact: true })).toHaveCount(0);
    });
}

test('disabled synthesis is truthful and does not read context or execute', async t => {
    const page = await pageFor(t, '/synthesis?disabled');
    await harness.expect(page.getByRole('button', { name: 'Genera proposta', exact: true })).toBeDisabled();
    await harness.expect(page.getByRole('status')).toHaveText('La funzione di sintesi è disabilitata localmente.');
    assert.deepEqual(await page.evaluate(() => [window.ui06.document.reads, window.ui06.document.runs]), [0, 0]);
});

test('synthesis requires explicit context, leaves summary readable and disclosures keyboard-accessible', async t => {
    const page = await pageFor(t, '/synthesis'); const expect = harness.expect;
    await confirmSynthesis(page);
    const result = page.getByTestId('document-synthesis-fabric-result');
    await expect(result).toBeVisible();
    assert.deepEqual(await page.evaluate(() => [window.ui06.document.runs, window.ui06.document.runConfirmed, window.ui06.document.selectedAmbulatory]), [1, true, 'ui06-ambulatory']);
    await expect(page.getByText('Riepilogo interamente inventato UI06.', { exact: true })).toBeVisible();
    const notice = result.getByText('Questa proposta non aggiunge né modifica informazioni nella cartella.', { exact: true });
    await expect(notice).toBeVisible();
    const citations = page.getByRole('button', { name: /^Citazioni dal documento/ });
    const source = page.getByText('Passaggio interamente inventato UI06.', { exact: true });
    await expect(citations).toHaveAttribute('aria-expanded', 'false');
    await expect(source).toBeHidden(); await citations.focus(); await citations.press('Enter');
    await expect(citations).toHaveAttribute('aria-expanded', 'true');
    await expect(source).toBeVisible();
    const verification = result.getByRole('button', { name: 'Dettagli di verifica', exact: true });
    const unchanged = result.getByText('La proposta non è stata inserita in scheda.', { exact: true });
    const limit = result.getByText('Le citazioni da sole non dimostrano come il modello sia arrivato alla sintesi.', { exact: true });
    await expect(unchanged).toBeHidden();
    await expect(limit).toBeHidden();
    await expect(verification).toHaveAttribute('aria-expanded', 'false');
    await verification.focus(); await verification.press('Space');
    await expect(verification).toHaveAttribute('aria-expanded', 'true');
    await expect(unchanged).toBeVisible();
    await expect(limit).toBeVisible();
    await expect(result).not.toContainText('not_established');
    await verification.press('Enter');
    await expect(unchanged).toBeHidden();
    await expect(notice).toBeVisible();
});

test('choosing the ambulatory keeps the model chosen for this proposal', async t => {
    const page = await pageFor(t, '/synthesis');
    const picker = page.getByText(/^Selettore sostituito solo nel test/);
    await harness.expect(picker).toContainText('Modello: synthetic-model-choice');
    await page.getByRole('button', { name: 'Genera proposta', exact: true }).click();
    await page.getByRole('combobox').selectOption('ui06-ambulatory');
    await harness.expect(page.getByRole('checkbox')).toBeEnabled();
    await harness.expect(picker).toContainText('Modello: synthetic-model-choice');
});

test('unavailable context exposes a readable status and retains the full technical outcome in disclosure', async t => {
    const page = await pageFor(t, '/synthesis?mode=unavailable');
    await page.getByRole('button', { name: 'Genera proposta', exact: true }).click();
    await harness.expect(page.getByRole('status')).toHaveText('Sintesi non disponibile. La cartella rimane invariata.');
    const technical = page.getByText('unavailable · context_unavailable — la proposta non è utilizzabile.', { exact: true });
    await harness.expect(technical).toBeHidden();
    const outcome = page.getByRole('button', { name: 'Dettagli dell’esito', exact: true });
    await harness.expect(outcome).toHaveAttribute('aria-expanded', 'false');
    await outcome.focus(); await outcome.press('Enter');
    await harness.expect(outcome).toHaveAttribute('aria-expanded', 'true');
    await harness.expect(technical).toBeVisible();
    assert.equal(await page.evaluate(() => window.ui06.document.runs), 0);
});

test('unsupported extraction keeps manual review visible, not hidden with diagnostic detail', async t => {
    const page = await pageFor(t, '/synthesis?mode=unsupported');
    await confirmSynthesis(page);
    await harness.expect(page.getByRole('status')).toHaveText('Testo locale non disponibile. È necessaria la revisione manuale del documento.');
    await harness.expect(page.getByTestId('document-synthesis-fabric-result')).toHaveCount(0);
});

test('closing a running synthesis discards its later presentation result', async t => {
    const page = await pageFor(t, '/synthesis?mode=deferred');
    await confirmSynthesis(page);
    await harness.expect.poll(() => page.evaluate(() => window.ui06.document.runs)).toBe(1);
    await page.getByRole('button', { name: 'Annulla', exact: true }).click();
    await page.evaluate(() => window.ui06.document.publish());
    await harness.expect(page.getByRole('button', { name: 'Genera proposta', exact: true })).toBeVisible();
    await harness.expect(page.getByTestId('document-synthesis-fabric-result')).toHaveCount(0);
});

test('security lock unmounts the presentation and does not resurrect a late preview after unlock', async t => {
    const page = await pageFor(t, '/synthesis?mode=deferred');
    await confirmSynthesis(page);
    await harness.expect.poll(() => page.evaluate(() => window.ui06.document.runs)).toBe(1);
    await page.evaluate(() => window.ui06.document.lock(true));
    await harness.expect(page.getByTestId('document-synthesis-fabric-review-ui06-attachment')).toHaveCount(0);
    await page.evaluate(() => { window.ui06.document.publish(); window.ui06.document.lock(false); });
    await harness.expect(page.getByRole('button', { name: 'Genera proposta', exact: true })).toBeVisible();
    await harness.expect(page.getByTestId('document-synthesis-fabric-result')).toHaveCount(0);
});


test('shared destructive confirmation keeps the reason guard and cancels through every return', async t => {
    const page = await pageFor(t, '/confirm'); const expect = harness.expect;
    const trigger = page.getByRole('button', { name: 'Apri conferma sintetica' });
    const result = page.getByRole('status', { name: 'Decisione' });
    for (const exit of ['Annulla', 'Chiudi', 'Escape', 'Chiudi sfondo']) {
        await trigger.click();
        const dialog = page.getByRole('dialog', { name: 'Eliminare la terapia «Farmaco sintetico»?' });
        const submit = dialog.getByRole('button', { name: 'Elimina', exact: true });
        await expect(dialog.getByRole('textbox')).toBeFocused();
        await expect(dialog).toContainText('La terapia verrà spostata nel cestino.');
        await expect(dialog.getByRole('button', { name: 'Annulla', exact: true })).toHaveClass(/mf-button-primary/);
        await expect(submit).toHaveClass(/mf-button-destructive/);
        await expect(submit).not.toHaveAttribute('data-command-confirmation', 'true');
        await expect(submit).toBeDisabled();
        await dialog.getByRole('textbox').fill('   '); await expect(submit).toBeDisabled();
        if (exit === 'Escape') await page.keyboard.press('Escape');
        else await page.getByRole('button', { name: exit, exact: true }).click({ position: exit === 'Chiudi sfondo' ? { x: 2, y: 2 } : undefined });
        await expect(dialog).toHaveCount(0); await expect(trigger).toBeFocused();
        await expect(result).toHaveText('Annullata');
    }
    await trigger.click(); await expect(page.getByRole('textbox')).toHaveValue('');
    await expect(page.getByRole('textbox')).toBeFocused();
    await page.getByRole('textbox').fill('  Duplicato sintetico  ');
    await expect(page.getByRole('textbox')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(result).toHaveText('Annullata');
    await page.getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect(result).toHaveText('Eliminazione: Duplicato sintetico');
});

for (const width of [1440, 768, 390]) test(`section header, unique creation and distinct read states at ${width}px`, async t => {
    const page = await pageFor(t, '/sections', { width, height: 960 });
    const expect = harness.expect;
    const section = page.locator('#parametri');
    const header = section.locator('[data-section-header]');
    await expect(header.getByRole('heading', { name: 'Misure 0 misure', exact: true })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Nuova misura', exact: true })).toBeVisible();
    await expect(section.getByRole('button', { name: 'Nuova misura', exact: true })).toHaveCount(1);
    await expect(section.getByRole('status')).toHaveText('Nessuna misura registrata.');
    await expect(section.locator('[data-view-state=empty] button')).toHaveCount(0);
    const state = page.locator('[data-view-state=empty]').filter({ hasText: 'Nessuna terapia registrata.' });
    const inline = state.getByText('Nessuna terapia registrata.', { exact: true }).locator('..');
    await expect(inline.getByRole('button', { name: 'Nuova terapia', exact: true })).toBeVisible();
    await expect(state.getByRole('button')).toHaveClass(/mf-button-text/u);
    await expect(page.locator('[data-view-state=loading]')).toHaveAttribute('role', 'status');
    await expect(page.locator('[data-view-state=loading] button')).toHaveCount(0);
    await expect(page.locator('[data-view-state=error]')).toHaveAttribute('role', 'alert');
    await expect(page.locator('[data-view-state=error]')).toContainText('✕ Impossibile leggere le misure.');
    await expect(page.locator('[data-view-state=unavailable]')).toHaveAttribute('role', 'alert');
    await expect(page.locator('[data-view-state=unavailable]')).toContainText('▲');
    await header.getByRole('button').click();
    await expect(section.getByLabel('Bozza sintetica')).toHaveValue('');
    await state.getByRole('button').click();
    await expect(section.getByLabel('Bozza sintetica')).toHaveValue('terapia sintetica');
    await noHorizontalOverflow(page);
});

const diaryReadFailure = /^useLiveQueryState failed Error: (?:Authenticated list unavailable\.|Failed to fetch \/api\/entries)(?:\s|$)/u;
async function diaryPage(t, reads) {
    return pageFor(t, `/diary?reads=${reads}`, { width: 1280, height: 900 }, diaryReadFailure);
}
const diaryCalls = page => page.evaluate(() => window.ui06.diary.calls);

const diaryEmpty = 'Nessuna voce visibile nel diario clinico.';

test('patient diary shows a successful read and distinguishes a successful empty list', async t => {
    const page = await diaryPage(t, 'ok,empty');
    const expect = harness.expect;
    const section = page.locator('#diario');
    await expect(section.getByRole('feed', { name: 'Diario clinico del paziente' })).toContainText('Visita sintetica UI06');
    await expect(section.getByText('Valutazione sintetica UI06')).toHaveCount(0);
    await page.getByRole('button', { name: 'Rileggi il diario fixture', exact: true }).click();
    await expect(section.locator('[data-view-state=empty]')).toHaveText(diaryEmpty);
    await expect(section.getByRole('alert')).toHaveCount(0);
    assert.equal(await diaryCalls(page), 2);
});

for (const failure of ['denied', 'fail']) test(`patient diary shows an initial ${failure} as an error and Riprova loads the entries`, async t => {
    const page = await diaryPage(t, `${failure},ok`);
    const expect = harness.expect;
    const section = page.locator('#diario');
    const error = section.getByRole('alert');
    const retry = section.getByRole('button', { name: 'Riprova', exact: true });
    await expect(error).toContainText('Impossibile leggere il diario.');
    await expect(section.getByText(diaryEmpty, { exact: true })).toHaveCount(0);
    await expect(section.getByText('Diario in caricamento.', { exact: true })).toHaveCount(0);
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(section.getByText('Visita sintetica UI06')).toBeVisible();
    await expect(error).toHaveCount(0);
    assert.equal(await diaryCalls(page), 2);
});

test('patient diary keeps the error after a failed Riprova', async t => {
    const page = await diaryPage(t, 'fail,fail');
    const expect = harness.expect;
    const section = page.locator('#diario');
    await section.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect.poll(() => diaryCalls(page)).toBe(2);
    await expect(section.locator('[data-view-state=error]')).toContainText('Impossibile leggere il diario.');
    await expect(section.getByRole('button', { name: 'Riprova', exact: true })).toBeVisible();
    await expect(section.getByText('Diario in caricamento.')).toHaveCount(0);
    await expect(section.getByText(diaryEmpty, { exact: true })).toHaveCount(0);
});

test('patient diary keeps the entries after a failed refresh and Riprova recovers', async t => {
    const page = await diaryPage(t, 'ok,fail,ok');
    const expect = harness.expect;
    const section = page.locator('#diario');
    await expect(section.getByText('Visita sintetica UI06')).toBeVisible();
    await page.getByRole('button', { name: 'Rileggi il diario fixture', exact: true }).click();
    await expect(section.locator('[data-view-state=error]')).toContainText('Impossibile aggiornare il diario.');
    await expect(section.getByText('Visita sintetica UI06')).toBeVisible();
    await expect(section.getByText(diaryEmpty, { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Mostra timeline fixture', exact: true }).click();
    await expect(page.locator('#timeline').getByText('Visita sintetica UI06')).toBeVisible();
    await page.getByRole('button', { name: 'Mostra scale fixture', exact: true }).click();
    const scales = page.locator('#scale');
    await expect(scales.getByRole('alert')).toContainText('Impossibile aggiornare il diario.');
    await expect(scales.getByText('Valutazione sintetica UI06')).toBeVisible();
    await section.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(section.locator('[data-view-state=error]')).toHaveCount(0);
    await expect(scales.getByRole('alert')).toHaveCount(0);
    await expect(section.getByText('Visita sintetica UI06')).toBeVisible();
    assert.equal(await diaryCalls(page), 3);
});

test('patient diary read also drives the scale history retry and the clinical timeline', async t => {
    const page = await diaryPage(t, 'fail,ok,fail,ok');
    const expect = harness.expect;
    const timeline = page.locator('#timeline');
    await page.getByRole('button', { name: 'Mostra timeline fixture', exact: true }).click();
    await expect(timeline.getByRole('alert')).toHaveText('Impossibile leggere il diario: timeline non disponibile.');
    await page.getByRole('button', { name: 'Mostra scale fixture', exact: true }).click();
    const scales = page.locator('#scale');
    await expect(scales.getByRole('alert')).toContainText('Impossibile leggere le valutazioni.');
    await scales.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(scales.getByText('Valutazione sintetica UI06')).toBeVisible();
    await expect(scales.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Rileggi il diario fixture', exact: true }).click();
    await expect(scales.getByRole('alert')).toContainText('Impossibile aggiornare il diario.');
    await scales.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(scales.getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Mostra timeline fixture', exact: true }).click();
    await expect(timeline.getByRole('alert')).toHaveCount(0);
    await expect(timeline.getByText('Visita sintetica UI06')).toBeVisible();
    assert.equal(await diaryCalls(page), 4);
});

/* Same defect in the panels with their own read: a failed read must not stay on the loading state forever. */
const panelReadFailure = /^useLiveQueryState failed/u;
const panels = [
    { route: '/panel/service', loading: 'Caricamento prescrizioni…', row: 'Ecografia sintetica UI06',
        readError: 'Impossibile leggere le prestazioni prescritte.', refreshError: 'Impossibile aggiornare le prestazioni prescritte.' },
    { route: '/panel/prosthetic', loading: 'Caricamento prescrizioni…', row: 'Deambulatore sintetico UI06',
        readError: 'Impossibile leggere le prescrizioni protesiche.', refreshError: 'Impossibile aggiornare le prescrizioni protesiche.' },
    { route: '/panel/siss', loading: 'Caricamento del diario locale…', row: 'Passaggio sintetico UI06',
        readError: 'Impossibile leggere i passaggi SISS.', refreshError: 'Impossibile aggiornare i passaggi SISS.' },
    { route: '/panel/therapy', loading: 'Caricamento terapie…', row: 'Farmaco sintetico UI06',
        readError: 'Impossibile leggere le terapie.', refreshError: 'Impossibile aggiornare le terapie.' },
];
async function panelPage(t, route, reads) {
    const page = await pageFor(t, `${route}?reads=${reads}`, { width: 1280, height: 900 }, panelReadFailure);
    t.after(async () => { if (!page.isClosed()) assert.deepEqual(await page.evaluate(() => window.ui06.panel.unexpected), []); });
    return page;
}
const panelCalls = page => page.evaluate(() => window.ui06.panel.calls);

for (const panel of panels) {
    test(`${panel.route}: read failure shows an error with Riprova, never a permanent loading state`, async t => {
        const page = await panelPage(t, panel.route, 'fail');
        const expect = harness.expect;
        const section = page.getByRole('region', { name: 'Pannello fixture' });
        await expect(section.locator('[data-view-state=error]')).toHaveAttribute('role', 'alert');
        await expect(section.locator('[data-view-state=error]')).toContainText(panel.readError);
        await expect(section.getByText(panel.loading)).toHaveCount(0);
        await expect(section.getByRole('button', { name: 'Riprova', exact: true })).toBeVisible();
    });

    test(`${panel.route}: Riprova with a successful second read shows the data`, async t => {
        const page = await panelPage(t, panel.route, 'fail,ok');
        const expect = harness.expect;
        const section = page.getByRole('region', { name: 'Pannello fixture' });
        await section.getByRole('button', { name: 'Riprova', exact: true }).click();
        await expect(section.getByText(panel.row).first()).toBeVisible();
        await expect(section.locator('[data-view-state=error]')).toHaveCount(0);
        assert.equal(await panelCalls(page), 2);
    });

    test(`${panel.route}: Riprova with a failed second read keeps the error`, async t => {
        const page = await panelPage(t, panel.route, 'fail,fail');
        const expect = harness.expect;
        const section = page.getByRole('region', { name: 'Pannello fixture' });
        await section.getByRole('button', { name: 'Riprova', exact: true }).click();
        await expect.poll(() => panelCalls(page)).toBe(2);
        await expect(section.locator('[data-view-state=error]')).toContainText(panel.readError);
        await expect(section.getByRole('button', { name: 'Riprova', exact: true })).toBeVisible();
        await expect(section.getByText(panel.loading)).toHaveCount(0);
    });

    test(`${panel.route}: a failed refresh keeps the rows already shown and offers Riprova`, async t => {
        const page = await panelPage(t, panel.route, 'ok,fail,ok');
        const expect = harness.expect;
        const section = page.getByRole('region', { name: 'Pannello fixture' });
        await expect(section.getByText(panel.row).first()).toBeVisible();
        await page.getByRole('button', { name: 'Rileggi il pannello fixture', exact: true }).click();
        await expect(section.locator('[data-view-state=error]')).toContainText(panel.refreshError);
        await expect(section.getByText(panel.row).first()).toBeVisible();
        await section.getByRole('button', { name: 'Riprova', exact: true }).click();
        await expect(section.locator('[data-view-state=error]')).toHaveCount(0);
        await expect(section.getByText(panel.row).first()).toBeVisible();
        assert.equal(await panelCalls(page), 3);
    });
}
