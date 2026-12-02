import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { diaryEntrySealer } from './fixtures/sealed-diary-entry';

const THEMES = ['giorno', 'grafite'] as const;
const WIDTHS = [390, 768, 1440] as const;
const shots = process.env.WEB_GRAPHIC_CLEANUP_SCREENSHOTS;

async function setTheme(page: Page, theme: (typeof THEMES)[number]) {
    await page.evaluate(value => {
        document.documentElement.classList.toggle('light', value === 'giorno');
        document.documentElement.classList.toggle('dark', value === 'grafite');
    }, theme);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function shot(page: Page, name: string) {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
}

function focusRings(input: Locator) {
    return input.evaluate(field => {
        const container = field.closest('.mf-composite-field') ?? field.parentElement!;
        return [container, ...container.querySelectorAll('*')].filter(element => {
            const style = getComputedStyle(element);
            return (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none';
        }).map(element => element === container ? 'campo' : element.tagName);
    });
}

test.beforeEach(async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
});

test('ricerca impostazioni: un solo anello di focus attorno al campo', async ({ page }) => {
    await openUnlockedDocument(page, '/settings');
    for (const theme of THEMES) for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await setTheme(page, theme);
        await page.keyboard.press('ControlOrMeta+k');
        const input = page.getByTestId('settings-search-input');
        await expect(input).toBeFocused();
        const rings = await focusRings(input);
        await shot(page, `ricerca-${theme}-${width}`);
        expect.soft(rings, `${theme} ${width}: anelli di focus nella ricerca`).toEqual(['campo']);
        expect.soft(await input.evaluate(field => getComputedStyle(field.parentElement!).outlineWidth), `${theme} ${width}: anello netto`).toBe('2px');
        await page.keyboard.press('Escape');
        await expect(input).toHaveCount(0);
    }
});

test('ricerca pazienti e comandi: il campo composto disegna l’unico anello', async ({ page }) => {
    await openUnlockedDocument(page, '/?area=incarico');
    for (const theme of THEMES) for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await setTheme(page, theme);
        const patients = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
        await patients.focus();
        const patientRings = await focusRings(patients);
        await shot(page, `pazienti-${theme}-${width}`);
        expect.soft(patientRings, `${theme} ${width}: anelli nella ricerca pazienti`).toEqual(['campo']);
        if (width !== 1440) continue;
        await patients.blur();
        await page.keyboard.press('ControlOrMeta+k');
        const commands = page.getByRole('combobox', { name: 'Cerca un comando', exact: true });
        await expect(commands).toBeFocused();
        const commandRings = await focusRings(commands);
        await shot(page, `comandi-${theme}-${width}`);
        expect.soft(commandRings, `${theme} ${width}: anelli nella ricerca comandi`).toEqual(['campo']);
        await page.keyboard.press('Escape');
        await expect(commands).toHaveCount(0);
    }
});

test('diario nella scheda: la data non invade il tipo di voce', async ({ page }) => {
    const patientId = await page.evaluate(async ({ seal }) => {
        async function post(entity: string, body: Record<string, unknown>) {
            const response = await fetch(`/api/${entity}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entity === 'entries' ? await seal(body) : body) });
            if (!response.ok) throw new Error(`Fixture ${entity}: ${response.status}`);
            return response.json() as Promise<{ id: string }>;
        }
        const patient = await post('patients', { firstName: 'Diario', lastName: `Pulito ${crypto.randomUUID().slice(0, 4)}`, identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated', birthYear: 1950, diagnoses: [] });
        await post('entries', { patientId: patient.id, type: 'exam', date: '2025-09-24T10:00:00Z', title: 'Ecografia addome sintetica', content: 'Referto sintetico senza dati reali.' });
        await post('entries', { patientId: patient.id, type: 'visit', date: new Date().toISOString(), title: 'Visita sintetica', content: 'Controllo sintetico.' });
        return patient.id;
    }, { seal: await diaryEntrySealer(page) });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    const feed = page.locator('#quadro').getByRole('feed');
    await expect(feed.locator(':scope > article')).toHaveCount(2);
    for (const theme of THEMES) for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await setTheme(page, theme);
        await feed.scrollIntoViewIfNeeded();
        const rows = await feed.locator(':scope > article').evaluateAll(articles => articles.map(article => {
            const time = article.querySelector(':scope > time')!, label = article.querySelector(':scope > div span')!;
            const date = time.getBoundingClientRect(), type = label.getBoundingClientRect();
            return { date: time.textContent, overflow: time.scrollWidth - time.clientWidth, gap: Math.round(type.left - date.right), typeLeft: Math.round(type.left) };
        }));
        await shot(page, `diario-${theme}-${width}`);
        for (const row of rows) {
            expect.soft(row.overflow, `${theme} ${width} ${row.date}: data entro la colonna`).toBeLessThanOrEqual(0);
            expect.soft(row.gap, `${theme} ${width} ${row.date}: spazio fra data e tipo`).toBeGreaterThanOrEqual(8);
        }
        expect.soft(new Set(rows.map(row => row.typeLeft)).size, `${theme} ${width}: tipi allineati`).toBe(1);
    }
});
