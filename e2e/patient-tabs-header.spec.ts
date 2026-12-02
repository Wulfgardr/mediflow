import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createConceptPatient } from './fixtures/concept-patient';
import { openSyntheticPatient, unlockSyntheticSheet } from './fixtures/synthetic-sheet';
import { assertNoHorizontalOverflow, openPatientSection } from './utils';

const runTag = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
const extraPatients = ['Arturo', 'Carla', 'Dario', 'Elena', 'Franco'].map((firstName, index) => ({
    firstName, lastName: 'Sintetico', taxCode: `TAB${index}${runTag()}`, birthDate: `19${50 + index}-03-1${index}`,
}));

const viewports = [
    { name: '1440', width: 1440, height: 900 },
    { name: '1280', width: 1280, height: 720 },
    { name: '768', width: 768, height: 1024 },
    { name: '390', width: 390, height: 844 },
] as const;

type Box = { top: number; bottom: number; left: number; right: number };
const box = (page: Page, selector: string) => page.locator(selector).first().evaluate((element): Box => {
    const { top, bottom, left, right } = element.getBoundingClientRect();
    return { top, bottom, left, right };
});
const overlaps = (a: Box, b: Box) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;

async function textCollisions(page: Page, scope: string) {
    return page.locator(scope).evaluateAll(roots => {
        const found: string[] = [];
        for (const root of roots) {
            if (!(root as HTMLElement).offsetParent) continue;
            for (const row of root.querySelectorAll<HTMLElement>('li, article, [role="row"], tr, details > summary, [data-entry-row]')) {
                if (!row.offsetParent) continue;
                const leaves = [...row.querySelectorAll<HTMLElement>('time, h3, h4, strong, small, span, p')]
                    .filter(el => el.offsetParent && el.children.length === 0 && el.textContent?.trim())
                    .map(el => ({ el, rect: el.getBoundingClientRect() }))
                    .filter(({ rect }) => rect.width > 0 && rect.height > 0);
                for (let i = 0; i < leaves.length; i += 1) for (let j = i + 1; j < leaves.length; j += 1) {
                    const a = leaves[i], b = leaves[j];
                    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
                    const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
                    const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
                    if (x > 2 && y > 2) found.push(`${a.el.textContent!.trim().slice(0, 30)} ↔ ${b.el.textContent!.trim().slice(0, 30)}`);
                }
            }
        }
        return found;
    });
}

test('Linguette dei pazienti aperti e testata con il codice fiscale in evidenza', async ({ page, baseURL, context }) => {
    test.setTimeout(240_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL });
    await page.setViewportSize({ width: 1440, height: 900 });
    const fixture = await unlockSyntheticSheet(page, baseURL);
    const concept = await createConceptPatient(fixture, `TABC${runTag()}`);
    const others: { id: string; name: string; taxCode: string }[] = [];
    for (const patient of extraPatients) {
        const id = await fixture.post('patients', patient);
        others.push({ id, name: `${patient.lastName} ${patient.firstName}`, taxCode: patient.taxCode });
    }
    const out = process.env.MEDIFLOW_TABS_HEADER_SCREENSHOTS;
    const prefix = process.env.MEDIFLOW_TABS_HEADER_PREFIX ?? 'dopo';
    const shot = async (name: string) => {
        if (!out) return;
        mkdirSync(out, { recursive: true });
        await page.screenshot({ path: join(out, `${prefix}-${name}.png`), animations: 'disabled' });
    };
    const tabs = page.getByRole('navigation', { name: 'Cartelle aperte', exact: true });
    const header = page.getByTestId('lume-scheda-header');
    const title = header.getByRole('heading', { level: 1 });

    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Bianca', concept.id);
    await expect(title).toHaveText('Sintetica Bianca');
    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await shot(`testata-${viewport.name}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    const taxCode = header.getByRole('button', { name: `Copia codice fiscale ${concept.taxCode}`, exact: true });
    await expect(taxCode).toBeVisible();
    await expect(taxCode.locator('.type-code')).toHaveCSS('font-family', /mono|registro/i);
    await taxCode.click();
    await expect(header.getByRole('status')).toHaveText('Copiato');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(concept.taxCode);
    await shot('cf-copiato-1440');

    await page.setViewportSize({ width: 1440, height: 900 });
    for (const patient of others.slice(0, 3)) await openSyntheticPatient(page, patient.taxCode, patient.name, patient.id);
    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Bianca', concept.id);
    await expect(tabs.getByRole('link', { name: /^Sintetic[oa] / })).toHaveCount(4);
    await expect(tabs).not.toContainText('Scheda paziente');

    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await expect(title).toHaveText('Sintetica Bianca');
        await shot(`multi-tab-${viewport.name}`);
        await assertNoHorizontalOverflow(page, [{ label: 'Pagina', selector: 'document' }]);
        const bar = await box(page, 'nav[aria-label="Cartelle aperte"]');
        const heading = await box(page, '[data-testid="lume-scheda-header"] h1');
        expect(heading.top - bar.bottom, `Respiro fra linguette e titolo a ${viewport.name}`).toBeGreaterThanOrEqual(8);
        const toolbar = await box(page, '[data-testid="lume-scheda-header"] [role="toolbar"]');
        expect(overlaps(bar, toolbar), `Linguette sopra i comandi a ${viewport.name}`).toBe(false);
        const active = tabs.locator('[data-active="true"]');
        const inactive = tabs.locator('[data-active="false"]').first();
        const [activeStyle, inactiveStyle] = await Promise.all([active, inactive].map(tab => tab.evaluate(el => {
            const style = getComputedStyle(el);
            const label = getComputedStyle(el.querySelector('a')!);
            return { background: style.backgroundColor, border: style.borderTopColor, weight: label.fontWeight, color: label.color };
        })));
        expect(activeStyle.background).not.toBe(inactiveStyle.background);
        expect(Number(activeStyle.weight)).toBeGreaterThan(Number(inactiveStyle.weight));
        const tabBoxes = await tabs.locator('[data-active]').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()).map(({ left, right }) => ({ left, right })));
        for (let index = 1; index < tabBoxes.length; index += 1) {
            expect(tabBoxes[index].left - tabBoxes[index - 1].right, `Spazio fra linguette a ${viewport.name}`).toBeGreaterThanOrEqual(4);
        }
        const directory = await box(page, 'nav[aria-label="Cartelle aperte"] > a:first-child');
        expect(tabBoxes[0].left - directory.right, `Spazio dopo Pazienti a ${viewport.name}`).toBeGreaterThanOrEqual(8);
        const close = active.getByRole('link', { name: /^Chiudi cartella/ }).or(active.getByRole('button', { name: /^Chiudi cartella/ }));
        const closeBox = await close.boundingBox();
        expect(closeBox!.width).toBeGreaterThanOrEqual(24);
        const name = await active.locator('a').first().evaluate(el => el.getBoundingClientRect().right);
        expect(closeBox!.x - name, `Separazione fra nome e chiusura a ${viewport.name}`).toBeGreaterThanOrEqual(2);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    for (const patient of others.slice(3)) await openSyntheticPatient(page, patient.taxCode, patient.name, patient.id);
    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Bianca', concept.id);
    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await expect(tabs.locator('[data-active="true"]')).toBeInViewport();
        await shot(`sei-tab-${viewport.name}`);
        await assertNoHorizontalOverflow(page, [{ label: 'Pagina', selector: 'document' }]);
    }

    for (const viewport of viewports.slice(0, 2)) {
        await page.setViewportSize(viewport);
        await openPatientSection(page, 'quadro');
        const measures = page.locator('#quadro table[aria-label="Parametri recenti"] tbody tr');
        await expect(measures).toHaveCount(3);
        const lines = await measures.evaluateAll(rows => rows.flatMap(row => [...row.querySelectorAll('td:nth-child(2), td:nth-child(3)')].map(cell => {
            const tops = new Set<number>();
            const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                if (getComputedStyle(node.parentElement!).position === 'absolute') continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                for (const rect of range.getClientRects()) if (rect.width > 1) tops.add(Math.round(rect.bottom));
            }
            return { text: cell.textContent ?? '', lines: tops.size };
        })));
        for (const cell of lines) expect(cell.lines, `«${cell.text}» spezzato su più righe a ${viewport.name}`).toBe(1);
    }

    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        for (const section of ['diario', 'terapie', 'parametri', 'timeline']) {
            await page.evaluate(hash => { window.location.hash = hash; }, `#${section}`);
            await expect(page.locator(`#${section}`)).toBeVisible();
            await shot(`${section}-${viewport.name}`);
            expect(await textCollisions(page, `#${section}`), `Testi sovrapposti in ${section} a ${viewport.name}`).toEqual([]);
        }
    }
});
