import { expect, test, type Request } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { openBrowserZoomFixture } from './fixtures/browser-zoom';
import { closureGallery, registerClosureZoom } from './fixtures/patient-closure-gallery';
import { installWorklistTodoFixture } from './fixtures/worklist-todo';
import { assertNoHorizontalOverflow, bootstrapUnlockedSession } from './utils';

const directoryCommandSelector = '[data-patient-directory] > :is(header, [data-patient-directory-tools]) :is(a, button):not(.mf-composite-field .mf-button-icon)';

function assertOwnedWorklistArchive(baseURL: string | undefined): asserts baseURL is string {
  if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL
    || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw Error('Owned synthetic archive required');
}

test('Da fare: controlli confermati, letture negative, filtri e ritorno alla riga', async ({ baseURL }, info) => {
  test.setTimeout(300_000);
  assertOwnedWorklistArchive(baseURL);
  const baseline = process.env.WORKLIST_TODO_BASELINE === '1';
  const directory = process.env.WORKLIST_TODO_SCREENSHOTS ? `${process.env.WORKLIST_TODO_SCREENSHOTS}/attempt-${info.retry}` : undefined;
  const zoom = await openBrowserZoomFixture(baseURL), page = zoom.page;
  registerClosureZoom(page, zoom);
  const fixture = await installWorklistTodoFixture(page, baseURL);
  fixture.state.patients[2].lastName = 'Inventata C con cognome composto eccezionalmente lungo per verificare la riga';
  fixture.state.checkups = [
    { id: 'b1', patientId: 'B', title: 'Controllo pressorio confermato', date: '2026-10-20T09:00:00Z', status: 'pending' },
    { id: 'c2', patientId: 'C', title: 'Secondo controllo', date: '2026-11-02T09:00:00Z', status: 'pending' },
    { id: 'c1', patientId: 'C', title: 'Rivalutazione concordata con titolo lungo per verificare il testo senza tagli', date: '2026-10-21T09:00:00Z', status: 'pending' },
    { id: 'c3', patientId: 'C', title: 'Terzo controllo', date: '2026-11-03T09:00:00Z', status: 'pending' },
    { id: 'a-done', patientId: 'A', title: 'Già concluso', date: '2026-10-20T09:00:00Z', status: 'completed' },
    { id: 'a-cancel', patientId: 'A', title: 'Annullato', date: '2026-10-20T09:00:00Z', status: 'cancelled' },
    { id: 'a-deleted', patientId: 'A', title: 'Eliminato', date: '2026-10-20T09:00:00Z', status: 'pending', deletedAt: '2026-10-20T10:00:00Z' },
  ];
  const worklist = page.getByTestId('lume-worklist'), rows = page.getByTestId('lume-patient-row');
  const row = (id: string) => rows.filter({ has: page.locator('strong', { hasText: `Inventata ${id}` }) });
  const frames: unknown[] = [], errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let release = () => {};
  try {
    await page.context().addCookies([{ name: 'ambulatory_id', value: 'w21c-synthetic-a', url: baseURL }]);
    await bootstrapUnlockedSession(page, '1234');
    await page.goto('/?area=incarico');
    await expect(rows).toHaveCount(3);
    for (const theme of ['giorno', 'grafite']) for (const size of (process.env.PATIENT_CLOSURE_EVIDENCE ? ['320', 'zoom-400'] : ['1440', '768', '390', 'zoom-200'])) {
      await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(1);
      if (size.startsWith('zoom-')) await zoom.setZoom(size === 'zoom-400' ? 4 : 2);
      else await page.setViewportSize({ width: Number(size), height: 1000 });
      await page.evaluate(value => {
        localStorage.setItem('mediflow-theme', value);
        document.documentElement.classList.remove('light', 'dark');
        document.documentElement.classList.add(value);
        document.documentElement.style.colorScheme = value;
      }, theme === 'giorno' ? 'light' : 'dark');
      await row('A').scrollIntoViewIfNeeded();
      const frame = await worklist.evaluate((element, commandSelector) => {
        const visible = (node: Element) => getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 0;
        return { cssWidth: innerWidth, containerWidth: element.clientWidth,
          columns: [...element.querySelectorAll('[data-worklist-column]')].filter(visible).map(node => node.textContent),
          columnOverflow: [...element.querySelectorAll('[data-worklist-column]')].filter(visible).map(node => node.scrollWidth - node.clientWidth),
          rows: [...element.querySelectorAll('[data-testid=lume-patient-row]')].map(node => {
            const box = node.getBoundingClientRect(), css = getComputedStyle(node);
            return { text: node.textContent, height: box.height, gap: css.columnGap, padding: css.padding,
              radius: css.borderRadius, overflow: node.scrollWidth - node.clientWidth };
          }), commands: [...document.querySelectorAll(commandSelector)].filter(visible).map(node => {
            const r = node.getBoundingClientRect(), css = getComputedStyle(node);
            return { text: node.textContent, header: !!node.closest('[data-command-bar]'), segment: !!node.closest('[role=group]'), recipe: node.className, accessibleName: node.getAttribute('aria-label'), insideCompositeField: !!node.closest('.mf-composite-field'), visibility: css.visibility, width: r.width, height: r.height, padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft], gap: css.gap };
          }), primaryCount: document.querySelectorAll('[data-patient-directory] [data-lume-action=primary]').length,
          emptyTodos: [...document.querySelectorAll('[data-worklist-todo]')].filter(node => node.textContent === 'Nessun controllo aperto').map(node => {
            const css = getComputedStyle(node);
            return { color: css.color, weight: css.fontWeight, supportColor: getComputedStyle(document.querySelector('[class*=todoDetail]')!).color };
          }), age: [...element.querySelectorAll('[class*=recordAge]')].filter(visible).map(node => {
            const range = document.createRange(); range.selectNodeContents(node);
            return { lines: range.getClientRects().length, overflow: node.scrollWidth - node.clientWidth };
          }), palette: getComputedStyle(element).color };
      }, directoryCommandSelector);
      frames.push({ theme, size, zoom: size === 'zoom-200' ? 2 : 1, ...frame });
      if (directory) {
        await mkdir(directory, { recursive: true });
        await page.screenshot({ path: `${directory}/ready-${theme}-${size}.png`, animations: 'disabled' });
      }
      if (baseline) {
        expect.soft(await row('B').getByText('Controllo pressorio confermato', { exact: true }).isVisible()).toBe(true);
      } else {
        await expect(row('A')).toContainText('Nessun controllo aperto');
        await expect(row('B')).toContainText('Controllo pressorio confermato');
        await expect(row('C')).toHaveAccessibleName(/Altri 2 controlli/u);
        await expect(row('C')).toContainText('Rivalutazione concordata');
        if (frame.containerWidth < 700) expect(frame.columns).toEqual(['Paziente', 'Da fare']);
        expect(frame.primaryCount).toBe(1);
        expect(frame.emptyTodos.length).toBeGreaterThanOrEqual(1);
        for (const empty of frame.emptyTodos) {
          expect(empty.weight).toBe('400'); expect(empty.color).toBe(empty.supportColor);
        }
        for (const age of frame.age) {
          expect(age.lines).toBe(1); expect(age.overflow).toBeLessThanOrEqual(1);
        }
        for (const overflow of frame.columnOverflow) expect(overflow).toBeLessThanOrEqual(1);
        expect(frame.commands.map(command => command.text)).toEqual(['Scale', 'Importa', 'Nuova scheda', 'Attivi', 'Archivio']);
        for (const command of frame.commands) {
          expect(command.height, command.text ?? '').toBeGreaterThanOrEqual(frame.cssWidth <= 700 ? 44 : command.segment ? 34 : command.header ? 36 : 40);
          expect(command.width).toBeGreaterThanOrEqual(36);
          expect(command.padding, command.text || command.accessibleName || command.recipe).toEqual(command.header ? ['0px', '14px', '0px', '14px'] : ['6px', '14px', '6px', '14px']);
        }
        for (const measured of frame.rows) {
          expect(measured.height).toBeGreaterThanOrEqual(frame.cssWidth <= 700 ? 44 : 40);
          expect(measured.gap).toBe('12px'); expect(measured.radius).toBe('0px'); expect(measured.overflow).toBeLessThanOrEqual(1);
        }
        await assertNoHorizontalOverflow(page, [{ label: 'document', selector: 'document' }, { label: 'worklist', selector: '[data-testid=lume-worklist]' }]);
      }
    }
    await closureGallery(page, 'worklist-todo', 'ready', worklist);
    if (baseline) return;
    await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(1);
    expect(new Set((frames as { palette: string }[]).map(frame => frame.palette)).size).toBe(2);
    const allControls = fixture.state.checkups;
    fixture.state.checkups = allControls.filter(control => control.id !== 'c3');
    await page.reload(); await expect(row('C')).toHaveAccessibleName(/Un altro controllo/u);
    fixture.state.checkups = allControls;
    fixture.state.checkupStatus = 503;
    fixture.state.checkupHold = new Promise<void>(resolve => { release = resolve; });
    await page.reload(); await expect(rows).toHaveCount(3);
    await expect(row('A')).toContainText('Lettura controlli');
    await expect(worklist.getByText('Nessun controllo aperto', { exact: true })).toHaveCount(0);
    const search = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti' });
    await search.fill('Inventata B'); await expect(rows).toHaveCount(1); await expect(search).toBeFocused();
    await expect(search.locator('..').locator('.mf-button-icon')).toBeVisible();
    await expect(page.locator(directoryCommandSelector)).toHaveCount(5);
    await closureGallery(page, 'worklist-todo', 'loading-filtered', worklist);
    fixture.state.checkupHold = null; release();
    await expect(worklist.getByRole('alert')).toContainText('Impossibile leggere i controlli');
    await expect(search).toBeFocused(); await expect(rows).toHaveCount(1);
    await expect(row('B')).toContainText('Controlli non disponibili');
    await closureGallery(page, 'worklist-todo', 'error-filtered', worklist);
    const batchBefore = fixture.calls.filter(call => call.path === '/api/checkups').length;
    fixture.state.checkupStatus = 200;
    await worklist.getByRole('button', { name: 'Riprova controlli', exact: true }).click();
    await expect(row('B')).toContainText('Controllo pressorio confermato');
    expect(fixture.calls.filter(call => call.path === '/api/checkups').length).toBe(batchBefore + 1);
    expect(fixture.calls.filter(call => call.path === '/api/checkups').every(call => !/patientId|limit|offset/.test(call.search))).toBe(true);
    await page.getByRole('button', { name: 'Archivio', exact: true }).click(); await expect(rows).toHaveCount(0);
    await closureGallery(page, 'worklist-todo', 'empty-filtered', worklist);
    await search.fill('Inventata'); await expect(rows).toHaveCount(1); await expect(row('Z')).toContainText('Nessun controllo aperto');
    await page.getByRole('button', { name: 'Attivi', exact: true }).click();
    await search.fill('Inventata C'); await expect(rows).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 1000 });
    await row('C').click();
    await expect(page).toHaveURL(/\/patients\/C\/modules$/);
    await expect(page.getByTestId('lume-scheda-header')).toContainText('Inventata C');
    await page.goBack();
    await expect(search).toHaveValue('Inventata C');
    await expect(row('C')).toBeFocused(); await expect(row('C')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: 'Attivi', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(row('C')).toHaveAccessibleName(/Altri 2 controlli/u);
    expect(errors).toEqual([]); expect(fixture.blocked).toEqual([]);
  } finally {
    release();
    const receipt = JSON.stringify({ revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), baseline, frames, calls: fixture.calls, blocked: fixture.blocked, errors }, null, 2);
    await info.attach('worklist-todo-receipt', { contentType: 'application/json', body: receipt });
    if (directory) await writeFile(`${directory}/receipt.json`, receipt);
    await zoom.close();
  }
});

for (const width of [1280, 1440]) {
  test(`Worklist: selezione a ${width}px conserva il link dell’anteprima fino all’apertura esplicita`, async ({ page, baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL
      || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw Error('Owned synthetic archive required');
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installWorklistTodoFixture(page, baseURL);
    try {
      await bootstrapUnlockedSession(page, '1234');
      await page.goto('/?area=incarico');
      const rows = page.getByRole('listbox', { name: 'Elenco pazienti in carico', exact: true }).getByRole('option');
      await expect(rows).toHaveCount(3);
      if (width === 1280) expect(await rows.first().evaluate(element => element.clientWidth)).toBeLessThan(700);
      const link = page.getByRole('link', { name: 'Apri scheda paziente', exact: true });
      await expect(link).toBeVisible();
      const requestsRecord = (request: Request) => new URL(request.url()).pathname === '/patients/B/modules'
        && request.headers()['next-router-prefetch'] !== '1';
      const fullPrefetch = page.waitForRequest(requestsRecord);
      await page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true }).fill('Inventata B');
      await expect(rows).toHaveCount(1);
      await expect(link).toHaveAttribute('href', '/patients/B/modules');
      await fullPrefetch;
      const node = await link.elementHandle();
      expect(node).not.toBeNull();
      const navigations: string[] = [];
      const recordNavigation = (request: Request) => {
        if (requestsRecord(request)) navigations.push(request.url());
      };
      page.on('request', recordNavigation);
      await rows.click();
      const retained = await node!.evaluate(async element => {
        for (let frame = 0; frame < 30; frame += 1) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          if (!element.isConnected) return false;
        }
        return true;
      });
      page.off('request', recordNavigation);
      expect(navigations).toEqual([]);
      expect(retained).toBe(true);
      await link.click();
      await expect(page).toHaveURL(/\/patients\/B\/modules$/);
      await expect(page.getByTestId('lume-scheda-header')).toContainText('Inventata B');
      expect(fixture.blocked).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
}

test('il ritorno all’elenco riusa il formattatore delle date fra i pazienti', async ({ page, baseURL }) => {
  assertOwnedWorklistArchive(baseURL);
  const fixture = await installWorklistTodoFixture(page, baseURL);
  fixture.state.patients.push(...Array.from({ length: 120 }, (_, index) => ({
    ...fixture.known,
    id: `sintetico-${index}`,
    lastName: `Inventata ${index}`,
    taxCode: `SINTETICO${index}`,
  })));
  await page.addInitScript(() => {
    let constructions = 0;
    Object.defineProperty(window, 'patientDateFormatterConstructions', { get: () => constructions });
    Intl.DateTimeFormat = new Proxy(Intl.DateTimeFormat, {
      construct(target, args, newTarget) {
        const [locale, options] = args;
        if (locale === 'it-IT' && options?.day === '2-digit' && options?.month === 'short' && Object.keys(options).length === 2) {
          constructions++;
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
  });
  const formatterCount = () => page.evaluate(() => Number(Reflect.get(window, 'patientDateFormatterConstructions')));

  try {
    await page.setViewportSize({ width: 1440, height: 960 });
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    await page.goto('/?area=incarico');
    const results = page.getByTestId('lume-worklist').getByText('123 risultati', { exact: true });
    await expect(results).toBeVisible();
    await page.getByTestId('lume-patient-row').filter({ hasText: 'Inventata A' }).dblclick();
    await expect(page.getByTestId('lume-scheda-header')).toContainText('Inventata A');
    const before = await formatterCount();
    await page.getByRole('navigation', { name: 'Cartelle aperte' }).getByRole('link', { name: 'Pazienti', exact: true }).click();
    await expect(results).toBeVisible();
    await expect(page.getByTestId('lume-patient-when').first()).toHaveText('20 ott');
    expect(await formatterCount() - before).toBeLessThanOrEqual(8);
  } finally {
    await fixture.close();
  }
});
