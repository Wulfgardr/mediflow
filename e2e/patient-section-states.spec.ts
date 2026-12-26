import { sealDiaryEntry } from './fixtures/sealed-diary-entry';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { bootstrapUnlockedSession, openPatientSection, assertNoHorizontalOverflow, openUnlockedDocument } from './utils';

async function patient(page: Page) {
    page.on('pageerror', error => console.log(`HC6_PAGE_ERROR ${error.stack ?? error.message}`));
    page.on('console', message => { if (message.type() === 'error') console.log(`HC6_CONSOLE_ERROR ${message.text()}`); });
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    return page.evaluate(async () => {
        const response = await fetch('/api/patients', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ firstName: 'Sezioni', lastName: 'Sintetiche', taxCode: `HC6${crypto.randomUUID()}`, birthDate: '1980-01-01', diagnoses: [] }),
        });
        if (!response.ok) throw new Error(`Synthetic patient: ${response.status}`);
        return (await response.json()).id as string;
    });
}

async function alignedHeader(pane: Locator) {
    const heading = pane.getByRole('heading', { level: 3 }).first();
    await expect(heading).toBeVisible();
    const boxes = await heading.evaluate(element => {
        const headerElement = element.closest('[data-section-header]') ?? element;
        const header = headerElement.getBoundingClientRect(), paneElement = headerElement.parentElement!, pane = paneElement.getBoundingClientRect();
        const style = getComputedStyle(headerElement), frame = getComputedStyle(paneElement);
        const inset = (side: 'Left' | 'Right') => parseFloat(frame[`border${side}Width`]) + parseFloat(frame[`padding${side}`]);
        return { left: header.left - pane.left - inset('Left'), right: pane.right - header.right - inset('Right'), rule: style.borderBottomWidth };
    });
    expect(Math.abs(boxes.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes.right)).toBeLessThanOrEqual(1);
    expect(boxes.rule).toBe('0px');
    await expect(heading).toHaveCSS('font-size', '15px');
}

for (const section of ['diario', 'prestazioni'] as const) for (const populated of [false, true]) {
    test(`${section}: il caricamento conserva intestazione e focus fino al risultato ${populated ? 'pieno' : 'vuoto'}`, async ({ page }) => {
        test.setTimeout(90_000);
        const id = await patient(page);
        const endpoint = section === 'diario' ? 'entries' : 'service-prescriptions';
        const title = 'Voce sintetica per continuità del focus';
        if (populated) {
            const body = endpoint === 'entries'
                ? await sealDiaryEntry(page, { patientId: id, type: 'visit', date: '2026-10-01T09:00:00Z', title, content: 'Contenuto sintetico.' })
                : { id: crypto.randomUUID(), patientId: id, serviceName: title, prescribedAt: '2026-10-01T09:00:00Z', status: 'cancelled' };
            await page.evaluate(async ({ endpoint, body }) => {
                const response = await fetch(`/api/${endpoint}`, {
                    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
                });
                if (!response.ok) throw new Error(`Synthetic ${endpoint}: ${response.status}`);
            }, { endpoint, body });
        }
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        await page.route(new RegExp(`/api/${endpoint}(?:\\?.*)?$`), async route => {
            const patientId = new URL(route.request().url()).searchParams.get('patientId');
            if (patientId !== null && patientId !== id) return route.continue();
            await pending;
            await route.continue();
        });
        try {
            await openUnlockedDocument(page, `/patients/${id}/modules`);
            await openPatientSection(page, section);
            const pane = page.locator(`#${section}`);
            await expect(pane.locator('[data-view-state=loading]')).toBeVisible();
            await expect(pane.locator('[data-view-state=empty]')).toHaveCount(0);
            const heading = pane.getByRole('heading', { level: 3 });
            const originalHeading = await heading.elementHandle();
            expect(originalHeading).not.toBeNull();
            await expect(heading).toBeFocused();
            release();
            await expect(pane.locator('[data-view-state=loading]')).toHaveCount(0);
            if (populated) await expect(pane).toContainText(title);
            else await expect(pane.locator('[data-view-state=empty]')).toBeVisible();
            expect(await originalHeading!.evaluate(element => element.isConnected && document.activeElement === element)).toBe(true);
            await expect(heading).toBeFocused();
        } finally { release(); }
    });
}

test('sezioni vuote: ricetta unica, creazione presso il titolo e Nuova voce stabile fra destinazioni', async ({ page }) => {
    test.setTimeout(180_000);
    const id = await patient(page);
    await openUnlockedDocument(page, `/patients/${id}/modules`);
    for (const width of [1440, 768, 390]) for (const theme of ['light', 'dark']) {
        await page.evaluate(theme => {
            document.documentElement.classList.toggle('light', theme === 'light');
            document.documentElement.classList.toggle('dark', theme === 'dark');
        }, theme);
        await page.setViewportSize({ width, height: 960 });
        for (const [section, title, creation] of [
            ['terapie', 'Nessuna terapia registrata.', 'Nuova terapia'],
            ['parametri', 'Nessuna misura registrata.', 'Nuova misura'],
            ['clinica', 'Nessuna diagnosi registrata.', ''],
            ['scale', 'Nessuna valutazione registrata.', ''],
            ['diario', 'Nessuna voce visibile nel diario clinico.', ''],
            ['follow-up', 'Nessun follow-up pianificato.', 'Aggiungi follow-up'],
            ['prestazioni', 'Nessuna prestazione prescritta registrata.', 'Nuova prestazione'],
            ['protesica', 'Nessuna prescrizione protesica registrata per questo paziente.', 'Nuova voce protesica'],
        ]) {
            await openPatientSection(page, section);
            const pane = page.locator(`#${section}`), state = pane.locator('[data-view-state=empty]');
            await expect(state).toHaveAttribute('role', 'status');
            await expect(state).toHaveText(title);
            const message = state.getByText(title, { exact: true });
            await expect(message).toHaveCSS('font-weight', '400');
            await expect(message).toHaveCSS('font-style', 'normal');
            const muted = await message.evaluate(element => {
                const sample = document.createElement('span');
                sample.style.color = 'var(--lume-ink-muted)';
                element.after(sample);
                try { return getComputedStyle(sample).color; } finally { sample.remove(); }
            });
            await expect(message).toHaveCSS('color', muted);
            expect(await message.evaluate(element => {
                const pane = element.closest('[data-folder-pane]')!, frame = getComputedStyle(pane);
                return Math.abs(element.getBoundingClientRect().left - pane.getBoundingClientRect().left - parseFloat(frame.borderLeftWidth) - parseFloat(frame.paddingLeft));
            })).toBeLessThanOrEqual(1);
            await expect(state.locator('button,a')).toHaveCount(0);
            if (creation) {
                const control = pane.getByRole(section === 'follow-up' ? 'link' : 'button', { name: creation, exact: true });
                await expect(control).toHaveCount(1);
                await expect(pane.locator(':scope > [data-section-header]').getByRole(section === 'follow-up' ? 'link' : 'button', { name: creation, exact: true })).toHaveCount(1);
                await expect(control).toHaveClass(/mf-button-text/u);
                await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
            }
            await alignedHeader(pane);
            const start = page.getByRole('region', { name: 'Nuova voce clinica', exact: true });
            await expect(start.getByRole('heading', { name: 'Nuova voce', exact: true })).toBeVisible();
            await expect(start.getByRole('textbox', { name: 'Scrivi la visita', exact: true })).toBeVisible();
            await expect(page.getByTestId('lume-scheda-header').getByRole('link', { name: 'Nuova voce', exact: true })).toHaveCount(0);
            if (section === 'diario') await expect(pane.locator(':scope > [data-section-header]').getByRole('button', { name: 'Mostra voci eliminate', exact: true })).toBeVisible();
            if (section === 'scale') await expect(pane.locator('header').filter({ has: page.getByRole('heading', { name: 'Valutazioni registrate', exact: true }) }).getByRole('button', { name: 'Mostra cestino / audit', exact: true })).toBeVisible();
            await assertNoHorizontalOverflow(page, [{ label: 'pagina', selector: 'document' }, { label: section, selector: `#${section}` }]);
        }
    }
});

test('prestazione annullata: totale, stato e dettaglio nominano ciò che contano; menu Clinica coerente', async ({ page }) => {
    const id = await patient(page);
    await page.evaluate(async patientId => {
        const response = await fetch('/api/service-prescriptions', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: crypto.randomUUID(), patientId, serviceName: 'Prestazione sintetica HC6', prescribedAt: '2026-10-01T09:00:00Z', status: 'cancelled' }),
        });
        if (!response.ok) throw new Error(`Synthetic prescription: ${response.status}`);
    }, id);
    await openUnlockedDocument(page, `/patients/${id}/modules`);
    await openPatientSection(page, 'prestazioni');
    const pane = page.locator('#prestazioni');
    await expect(pane.getByRole('heading')).toContainText('1 prestazione totale · 1 annullata');
    await expect(pane).toContainText('0 voci di dettaglio · 0 prestazioni aperte · 0 referti ricevuti');
    await expect(pane.getByRole('row').filter({ hasText: 'Prestazione sintetica HC6' })).toContainText('Annullata');
    await alignedHeader(pane);
    await page.getByRole('navigation', { name: 'Sezioni della vista', exact: true }).getByRole('button', { name: 'Altro', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Altre sezioni della cartella', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Clinica 0 diagnosi', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Amministrazione 0 esenzioni', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Prestazioni 1 prestazione totale', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Scale 0 valutazioni', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    const sections = page.getByRole('navigation', { name: 'Sezioni della vista' });
    await expect(sections.getByRole('link', { name: 'Diario', exact: true })).toHaveAccessibleDescription('0 voci');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(sections.getByRole('link', { name: 'Diario', exact: true })).toHaveAccessibleDescription('0 voci');
    await sections.getByRole('button', { name: 'Altro', exact: true }).click();
    await expect(menu.getByRole('menuitem', { name: 'Parametri 0', exact: true })).toBeVisible();
});

async function expectSectionItems(page: Page, names: string[]) {
    await page.getByRole('navigation', { name: 'Sezioni della vista', exact: true }).getByRole('button', { name: /^Altro/u }).click();
    const menu = page.getByRole('menu', { name: 'Altre sezioni della cartella', exact: true });
    for (const name of names) await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
}

test('attenzione: le prestazioni in lettura o non lette non diventano zero attese', async ({ page }) => {
    test.setTimeout(90_000);
    const id = await patient(page);
    let release!: () => void, failing = true;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/api\/service-prescriptions(?:\?.*)?$/u, async route => {
        await pending;
        return failing ? route.fulfill({ status: 500, json: { error: 'SYNTHETIC_READ_FAILURE' } }) : route.continue();
    });
    try {
        for (const width of [1440, 1024]) {
            await page.setViewportSize({ width, height: 800 });
            await openUnlockedDocument(page, `/patients/${id}/modules`);
            await openPatientSection(page, 'attenzione');
            const pane = page.locator('#attenzione');
            const absent = pane.getByText('Nessuna decisione o attesa aperta al momento.', { exact: true });
            if (width === 1440) {
                await expect(pane.getByText('Lettura in corso…', { exact: true })).toBeVisible();
                await expect(absent).toHaveCount(0);
                await expect(pane).not.toContainText('0 elementi');
                release();
            }
            await expect(pane.getByText('Elenco incompleto: prestazioni non lette.')).toBeVisible();
            await expect(absent).toHaveCount(0);
            await expect(pane).not.toContainText('0 elementi');
            await expectSectionItems(page, ['Attenzione']);
            await expect(pane.getByRole('button', { name: 'Riprova', exact: true })).toHaveCount(1);
            await assertNoHorizontalOverflow(page, [{ label: 'attenzione', selector: '#attenzione' }]);
        }
        failing = false;
        const pane = page.locator('#attenzione');
        await pane.getByRole('button', { name: 'Riprova', exact: true }).click();
        await expect(pane.getByText('Nessuna decisione o attesa aperta al momento.', { exact: true })).toBeVisible();
        await expect(pane).toContainText('0 elementi');
    } finally { release(); }
});

test('SISS e navigazione: esenzioni e diagnosi non decifrate non risultano assenti', async ({ page }) => {
    test.setTimeout(90_000);
    const id = await patient(page);
    await page.route(new RegExp(`/api/patients/${id}(?:\\?.*)?$`, 'u'), async route => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        return route.fulfill({ response, json: { ...await response.json(), diagnoses: 'ENC:AAAA:AAAA', exemptions: 'ENC:AAAA:AAAA' } });
    });
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 800 });
        await openUnlockedDocument(page, `/patients/${id}/modules`);
        await openPatientSection(page, 'siss');
        const pane = page.locator('#siss');
        await expect(pane.getByText('Esenzioni non leggibili.', { exact: true })).toBeVisible();
        await expect(pane.getByText('Diagnosi non leggibili.', { exact: true })).toBeVisible();
        await expect(pane.getByText(/Nessuna (esenzione|diagnosi) registrata/u)).toHaveCount(0);
        await expectSectionItems(page, ['Amministrazione', 'Clinica']);
    }
});
