import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createConceptPatient } from './fixtures/concept-patient';
import { openSyntheticPatient, unlockSyntheticSheet } from './fixtures/synthetic-sheet';
import { assertNoHorizontalOverflow, openPatientSection } from './utils';

const runTag = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
const extraPatients = ['Nomepp', 'Xloga', 'Nomel', 'Enote', 'Nomevv'].map((firstName, index) => ({
    firstName, lastName: 'Sintetico', taxCode: `TAB${index}${runTag()}`, birthDate: `19${50 + index}-03-1${index}`,
}));

const viewports = [
    { name: '1440', width: 1440, height: 900 },
    { name: '1280', width: 1280, height: 720 },
    { name: '768', width: 768, height: 1024 },
    { name: '1024', width: 1024, height: 768 },
    { name: '390', width: 390, height: 844 },
    { name: '320', width: 320, height: 720 },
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

    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Nomett', concept.id);
    await expect(title).toHaveText('Sintetica Nomett');
    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await shot(`testata-${viewport.name}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    const current = tabs.locator('[data-active="true"]');
    for (const width of [320, 390, 700, 701, 768, 1001, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(current.locator('a').first()).toHaveAttribute('aria-current', 'page');
        const geometry = await current.evaluate(tab => {
            const border = getComputedStyle(tab, '::before');
            const bounds = tab.getBoundingClientRect();
            const close = tab.lastElementChild!.getBoundingClientRect();
            const label = tab.querySelector('a > span')!.getBoundingClientRect();
            const icon = tab.querySelector('svg')!.getBoundingClientRect();
            return { frame: parseFloat(border.height), target: close.width, height: close.height,
                start: label.left - bounds.left, end: icon.left - label.right, clipped: label.top < bounds.top || label.bottom > bounds.bottom };
        });
        expect.soft(geometry.clipped).toBe(false);
        if (width <= 700) {
            expect.soft(Math.min(geometry.target, geometry.height), 'Conserva il bersaglio della chiusura').toBeGreaterThanOrEqual(44);
            expect.soft(geometry.frame, 'Linguetta distinta dal bersaglio').toBeLessThanOrEqual(36);
            expect.soft(geometry.start, 'Respiro prima del nome').toBeGreaterThanOrEqual(12);
            expect.soft(Math.abs(geometry.start - geometry.end), 'Margini del nome').toBeLessThanOrEqual(5);
            const navigation = page.getByRole('navigation', { name: 'Navigazione principale' });
            const checkLabels = async () => {
                const positions = await navigation.locator(':scope > a > span:visible, summary > span:visible')
                    .evaluateAll(labels => labels.map(el => el.getBoundingClientRect().top));
                expect.soft(positions).toHaveLength(4);
                expect.soft(Math.max(...positions) - Math.min(...positions), `Allineamento di Altro a ${width} px`).toBeLessThanOrEqual(0.5);
            };
            await checkLabels();
            if (width === 320) {
                const style = await page.addStyleTag({ content: 'nav[aria-label="Navigazione principale"] span { letter-spacing: 0.12em; }' });
                const pending = navigation.getByRole('link', { name: 'Da decidere', exact: true }).locator('span');
                const lines = () => pending.evaluate(node => {
                    const words = document.createRange();
                    words.selectNodeContents(node);
                    return words.getClientRects().length;
                });
                await checkLabels();
                expect.soft(await lines(), 'Da decidere resta su una riga con caratteri larghi').toBe(1);
                expect.soft(await navigation.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
                const narrow = await page.addStyleTag({ content: 'nav[aria-label="Navigazione principale"] > a[aria-label="Da decidere"] > span { max-inline-size: 7ch; }' });
                expect.soft(await lines(), 'La prova forza realmente due righe').toBe(2);
                await checkLabels();
                await narrow.evaluate(node => { node.parentNode?.removeChild(node); });
                await style.evaluate(node => { node.parentNode?.removeChild(node); });
            }
        }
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
    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Nomett', concept.id);
    await expect(tabs.getByRole('link', { name: /^Sintetic[oa] / })).toHaveCount(4);
    await expect(tabs).not.toContainText('Scheda paziente');

    for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        await expect(title).toHaveText('Sintetica Nomett');
        await shot(`multi-tab-${viewport.name}`);
        await assertNoHorizontalOverflow(page, [{ label: 'Pagina', selector: 'document' }]);
        const bar = await box(page, 'nav[aria-label="Cartelle aperte"]');
        const heading = await box(page, '[data-testid="lume-scheda-header"] h1');
        expect(heading.top - bar.bottom, `Respiro fra linguette e titolo a ${viewport.name}`).toBeGreaterThanOrEqual(8);
        const toolbar = await box(page, '[data-testid="lume-scheda-header"] [role="toolbar"]');
        expect(overlaps(bar, toolbar), `Linguette sopra i comandi a ${viewport.name}`).toBe(false);
        const active = tabs.locator('[data-active="true"]');
        const inactive = tabs.locator('[data-active="false"]').first();
        const tabStyle = (tab: Locator) => tab.evaluate(el => {
            const style = getComputedStyle(el, '::before');
            const label = getComputedStyle(el.querySelector('a')!);
            return { background: style.backgroundColor, line: style.borderBottomWidth, weight: label.fontWeight };
        });
        const [activeStyle, inactiveStyle] = await Promise.all([tabStyle(active), tabStyle(inactive)]);
        expect(activeStyle.background).not.toBe(inactiveStyle.background);
        expect(activeStyle.weight).toBe(inactiveStyle.weight);
        expect(parseFloat(activeStyle.line)).toBeGreaterThan(parseFloat(inactiveStyle.line));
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
    await openSyntheticPatient(page, concept.taxCode, 'Sintetica Nomett', concept.id);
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

test.describe('Cartelle al tocco', () => {
    test.use({ hasTouch: true });
    test('nome lungo, scelta da tastiera, riservatezza, chiusura e annullamento', async ({ page, baseURL }) => {
        const fixture = await unlockSyntheticSheet(page, baseURL);
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        const first = { lastName: 'Fantasia Esempio Prova', firstName: 'Esempio', taxCode: 'TABN' + runTag(), birthDate: '1965-03-14' };
        const id = await fixture.post('patients', first);
        const name = first.lastName + ' ' + first.firstName;
        const other = await createConceptPatient(fixture, 'TABL' + runTag());
        const bar = page.getByRole('navigation', { name: 'Cartelle aperte', exact: true });
        const link = bar.getByRole('link', { name, exact: true });
        await openSyntheticPatient(page, first.taxCode, name, id);
        for (const size of ['100%', '200%']) {
            const style = await page.addStyleTag({ content: 'html { font-size: ' + size + ' !important; }' });
            for (const width of [320, 390, 600, 700]) {
                await page.setViewportSize({ width, height: 844 });
                const label = link.locator('span').first();
                await expect(bar.getByRole('link', { name: 'Pazienti', exact: true })).toBeVisible();
                const code = page.getByRole('button', { name: 'Copia codice fiscale ' + first.taxCode });
                expect(await code.locator('abbr').evaluate(node => {
                    const words = document.createRange();
                    words.selectNodeContents(node);
                    return words.getClientRects().length;
                })).toBe(1);
                await expect(label).toBeInViewport({ ratio: 1 });
                expect(await label.evaluate(node => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth)).toBe(true);
                await expect(bar.getByRole('link', { name: /^Chiudi cartella/ })).toBeInViewport({ ratio: 1 });
                const dock = page.getByRole('navigation', { name: 'Navigazione principale' });
                const alignment = () => dock.evaluate(nav => {
                    const more = nav.querySelector('summary > span')?.getBoundingClientRect();
                    const previous = nav.querySelector(':scope > a[aria-label="Da decidere"] > span')?.getBoundingClientRect();
                    if (!more || !previous) throw new Error('Manca una delle due voci della barra');
                    return Math.abs(more.y + more.height / 2 - previous.y - previous.height / 2);
                });
                expect.soft(await alignment(), 'Centro delle voci nell’ultima riga').toBeLessThanOrEqual(1);
                const pending = dock.getByRole('link', { name: 'Da decidere', exact: true });
                const initial = await pending.evaluate(link => {
                    const counter = link.querySelector('small');
                    if (!counter) link.appendChild(document.createElement('small'));
                    return counter?.textContent ?? null;
                });
                const counter = pending.locator('small');
                for (const value of ['12', '100']) {
                    await counter.evaluate((node, text) => { node.textContent = text; }, value);
                    expect.soft(await alignment(), `Centro con ${value} a ${width} px e testo ${size}`).toBeLessThanOrEqual(1);
                    const layout = await pending.evaluate(link => {
                        const number = link.querySelector('small'), icon = link.querySelector('svg'), title = link.querySelector('span');
                        if (!number || !icon || !title) throw new Error('Barra incompleta');
                        const text = document.createRange();
                        text.selectNodeContents(number);
                        const box = number.getBoundingClientRect();
                        const clear = [icon, title].every(node => {
                            const rect = node.getBoundingClientRect();
                            return box.right <= rect.left || box.left >= rect.right || box.bottom <= rect.top || box.top >= rect.bottom;
                        });
                        return { lines: text.getClientRects().length, clear, fits: link.scrollWidth <= link.clientWidth && link.scrollHeight <= link.clientHeight };
                    });
                    expect.soft(layout, `Contatore ${value} a ${width} px e testo ${size}`).toEqual({ lines: 1, clear: true, fits: true });
                }
                await counter.evaluate((node, text) => {
                    if (text === null) node.parentNode?.removeChild(node);
                    else node.textContent = text;
                }, initial);
            }
            await style.evaluate(node => { node.parentNode?.removeChild(node); });
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        await openSyntheticPatient(page, other.taxCode, 'Sintetica Nomett', other.id);
        const before = await link.evaluate(node => node.parentElement!.getBoundingClientRect().width);
        await link.press('Enter');
        await expect(link).toHaveAttribute('aria-current', 'page');
        expect(await link.evaluate(node => node.parentElement!.getBoundingClientRect().width)).toBe(before);
        const large = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
        await page.setViewportSize({ width: 320, height: 844 });
        await expect(link).toBeInViewport({ ratio: 1 });
        await expect(bar.getByRole('link', { name: /^Chiudi cartella/ })).toBeInViewport({ ratio: 1 });
        await large.evaluate(node => { node.parentNode?.removeChild(node); });
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.getByRole('button', { name: 'Attiva modalità riservata', exact: true }).click();
        await expect(bar.getByRole('link', { name: /Dato nascosto/ })).toHaveCount(2);
        await expect(link).toHaveCount(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await bar.getByRole('link', { name: /^Chiudi cartella/ }).tap();
        await expect(bar.getByRole('link', { name: /Dato nascosto/ })).toHaveCount(1);
        await page.getByRole('link', { name: 'Annulla', exact: true }).tap();
        await expect(bar.getByRole('link', { name: /Dato nascosto/ })).toHaveCount(2);
        await expect(page).toHaveURL(new RegExp('/patients/' + id + '/modules$'));
        await page.getByRole('button', { name: 'Disattiva modalità riservata', exact: true }).click();
        await expect(link).toHaveAttribute('aria-current', 'page');
    });
});
