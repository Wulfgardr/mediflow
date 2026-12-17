import type { Page, Request } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, unlockIfNeeded } from './utils';
import { sealDiaryEntry } from './fixtures/sealed-diary-entry';
import { addCatalogTherapy, readCatalogTherapy, seedCatalogDrug } from './fixtures/clinical-gestures';
import { syntheticTaxCode } from '../lib/patient-identity.test-support';
import { measuredRevision } from './fixtures/gesture-ratchet';

const pin = process.env.E2E_PIN || '1234';
test.describe.configure({ retries: 0 });
test.use({ existingPin: pin, screenshot: 'off', video: 'off', trace: 'off' });

type Mode = 'strict' | 'observe' | 'baseline';
type Check = { id: string; sonda: string; ok: boolean; observed: unknown; expected?: unknown };
type Probe = { kind: string; arg: string; t0: number | null; result?: { ms: number; domMs: number } };
type Seeded = { id: string; firstName: string; lastName: string };

const mode: Mode = process.env.UX_AUDIT_MODE === 'observe' || process.env.UX_AUDIT_MODE === 'baseline' ? process.env.UX_AUDIT_MODE : 'strict';
const expectedWave2Checks = [
  'omonimi-interi', 'comandi-unici', 'barra-senza-tagli', 'revisione-paziente-corretto',
  'diario-vuoto', 'diario-privacy', 'diario-riga-apre-voce',
  'terapia-testo-cambiato', 'terapia-rapida', 'toast-errore',
] as const;

function currentHeadRevision(): string | null {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const sha = result.status === 0 ? result.stdout.trim() : '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

function installUxProbe() {
  const key = 'mediflow-ux-probe';
  const now = () => performance.timeOrigin + performance.now();
  let pending: Probe | null = JSON.parse(sessionStorage.getItem(key) || 'null');
  let settling = false;
  const save = () => sessionStorage.setItem(key, JSON.stringify(pending));
  const start = () => { if (pending && pending.t0 === null && !pending.result) { pending.t0 = now(); save(); } };
  addEventListener('pointerdown', start, true);
  addEventListener('keydown', start, true);
  const visible = (element: Element | null): element is HTMLElement => {
    if (!element) return false;
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const ready = (probe: Probe) => {
    const active = document.activeElement;
    if (probe.kind === 'ricerca') {
      const rows = [...document.querySelectorAll('[role="option"]')].filter(visible);
      return rows.length > 0 && rows.every(row => (row.textContent ?? '').includes(probe.arg));
    }
    if (probe.kind === 'scheda') {
      const heading = document.querySelector('h1'), surface = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Scrivi la visita"]');
      return Boolean(heading?.textContent?.includes(probe.arg)) && visible(surface) && !surface.disabled;
    }
    if (probe.kind === 'sezione') {
      const section = document.getElementById(probe.arg);
      if (!visible(section)) return false;
      const box = section.getBoundingClientRect();
      return box.top < innerHeight && box.bottom > 0;
    }
    if (probe.kind === 'comandi') return active?.getAttribute('aria-label') === 'Cerca un comando';
    if (probe.kind === 'composer') return active?.getAttribute('aria-label') === 'Resoconto clinico'
      && (active instanceof HTMLTextAreaElement ? active.value : active instanceof HTMLElement ? active.innerText : '').trim().length > 0;
    return false;
  };
  const tick = () => {
    if (pending && pending.t0 !== null && !pending.result && !settling && document.body && ready(pending)) {
      settling = true;
      const dom = now();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (pending && pending.t0 !== null) { pending.result = { ms: Math.round(now() - pending.t0), domMs: Math.round(dom - pending.t0) }; save(); }
        settling = false;
      }));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  Object.assign(window, { uxProbe: {
    arm(kind: string, arg: string) { pending = { kind, arg, t0: null }; settling = false; save(); },
    take() { const value = pending; pending = null; save(); return value; },
    peek() { return pending; },
  } });
}

declare global {
  interface Window { uxProbe: { arm(kind: string, arg: string): void; take(): Probe | null; peek(): Probe | null } }
}

async function audit(page: Page, names: string[]) {
  return page.evaluate(lowered => {
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && element.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })
        && !element.closest('[aria-hidden="true"], [hidden], [inert]') && !(element.closest('details:not([open])') && !element.closest('summary'));
    };
    const describe = (element: Element) => `${element.tagName.toLowerCase()}${element.id ? '#' + element.id : ''}${element.getAttribute('role') ? '[role=' + element.getAttribute('role') + ']' : ''} ${element.outerHTML.slice(0, 140)}`;
    const accessibleName = (element: Element) => {
      const labelled = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent ?? '').join(' ');
      const forLabel = element.id ? document.querySelector(`label[for="${CSS.escape(element.id)}"]`)?.textContent : '';
      return (element.getAttribute('aria-label') || labelled || forLabel || element.closest('label')?.textContent || (element instanceof HTMLElement ? element.innerText : element.textContent ?? '')
        || element.getAttribute('title') || element.querySelector('img[alt]')?.getAttribute('alt') || element.getAttribute('placeholder') || '').trim();
    };
    const controls = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=switch], [role=combobox], [contenteditable="true"]')].filter(visible);
    const unnamed = controls.filter(control => !accessibleName(control)).map((control, index) => { control.setAttribute('data-ux-unnamed', String(index)); return describe(control); });
    const titled = [...document.querySelectorAll('[title]')].filter(visible);
    const redundantTitles = titled.filter(element => {
      const title = (element.getAttribute('title') ?? '').trim();
      return title === (element instanceof HTMLElement ? element.innerText : element.textContent ?? '').trim();
    }).map(element => `${element.tagName.toLowerCase()} title="${element.getAttribute('title')}"`);
    const tooltips = [...document.querySelectorAll('[data-tooltip]')].filter(visible).length;
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    type Color = [number, number, number, number];
    const rgba = (color: string): Color => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = 'rgba(0,0,0,0)'; context.fillStyle = color; context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    };
    const linear = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: Color) => linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722;
    const blend = (top: Color, bottom: Color): Color => {
      const channel = (i: 0 | 1 | 2) => top[i] * top[3] + bottom[i] * (1 - top[3]);
      return [channel(0), channel(1), channel(2), 1];
    };
    const background = (element: Element): Color | null => {
      const layers: Color[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== 'none' && !style.backgroundImage.startsWith('url(')) return null;
        const color = rgba(style.backgroundColor);
        if (color[3] > 0) { layers.push(color); if (color[3] >= 1) break; }
      }
      return layers.reduceRight((under, layer) => blend(layer, under), [255, 255, 255, 1]);
    };
    const texts = [...document.querySelectorAll('body *')].filter(element => [...element.childNodes].some(node => node.nodeType === 3 && (node.textContent ?? '').trim().length > 1) && visible(element));
    const contrastFails: string[] = [], smallText: string[] = [];
    for (const element of texts) {
      const style = getComputedStyle(element);
      if (element.closest('[disabled], [aria-disabled="true"]')) continue;
      const size = parseFloat(style.fontSize);
      if (size < 12) smallText.push(`${size}px «${(element instanceof HTMLElement ? element.innerText : element.textContent ?? '').trim().slice(0, 40)}»`);
      let blurred = false;
      for (let node: Element | null = element; node; node = node.parentElement) if (getComputedStyle(node).filter.includes('blur')) { blurred = true; break; }
      if (blurred) continue;
      const under = background(element);
      if (!under) continue;
      const fg = blend(rgba(style.color), under);
      const front = luminance(fg), back = luminance(under);
      const ratio = (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) contrastFails.push(`${ratio.toFixed(2)} ${size}px «${(element instanceof HTMLElement ? element.innerText : element.textContent ?? '').trim().slice(0, 40)}»`);
    }
    const privacyText: string[] = [], privacyAttributes: string[] = [], privacyA11y: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = (node.textContent ?? '').toLowerCase();
      const hit = lowered.find(name => text.includes(name));
      const parent = node.parentElement;
      if (!hit || !parent || !visible(parent)) continue;
      let blurred = false;
      for (let element: Element | null = parent; element; element = element.parentElement) if (getComputedStyle(element).filter.includes('blur')) { blurred = true; break; }
      if (!blurred) privacyText.push(`${hit} in ${parent.tagName.toLowerCase()} «${(node.textContent ?? '').trim().slice(0, 60)}» @${parent.closest('[aria-label]')?.getAttribute('aria-label')?.slice(0, 50) ?? '-'}`);
    }
    for (const element of document.querySelectorAll('*')) for (const attribute of ['title', 'data-tooltip', 'placeholder', 'alt', 'aria-label', 'aria-description', 'value']) {
      const value = (attribute === 'value' && element instanceof HTMLInputElement ? element.value : element.getAttribute(attribute)) ?? '';
      const hit = lowered.find(name => value.toLowerCase().includes(name));
      if (!hit) continue;
      const entry = `${element.tagName.toLowerCase()}[${attribute}]="${value.slice(0, 60)}"`;
      if (attribute.startsWith('aria-')) privacyA11y.push(entry); else privacyAttributes.push(entry);
    }
    const titleLeak = lowered.some(name => document.title.toLowerCase().includes(name));
    return {
      controls: controls.length, unnamed, titled: titled.length, redundantTitles, tooltips,
      contrastFails, smallText, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      privacy: { visibleText: privacyText, tooltipAttributes: privacyAttributes, a11yAttributes: privacyA11y, documentTitle: titleLeak ? document.title : null },
    };
  }, names.map(name => name.toLowerCase()));
}

async function auditVerified(page: Page, names: string[]) {
  const result = await audit(page, names);
  const confirmed: string[] = [];
  for (const [index, entry] of result.unnamed.entries()) {
    const snapshot = await page.locator(`[data-ux-unnamed="${index}"]`).first().ariaSnapshot().catch(() => '');
    if (!/"[^"]+"/u.test(snapshot.split('\n')[0] ?? '')) confirmed.push(`${snapshot.split('\n')[0] || '(non esposto)'} · ${entry}`);
  }
  await page.evaluate(() => { for (const element of document.querySelectorAll('[data-ux-unnamed]')) element.removeAttribute('data-ux-unnamed'); });
  return { ...result, unnamedCandidates: result.unnamed.length, unnamed: confirmed };
}

async function open(page: Page, url: string) {
  await page.goto(url);
  const locked = page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true });
  const workspace = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
  await expect(locked.or(workspace).first()).toBeVisible({ timeout: 30_000 });
  if (await locked.isVisible()) await unlockIfNeeded(page, pin);
  await expect(workspace).toBeVisible({ timeout: 30_000 });
}

async function setTheme(page: Page, theme: 'giorno' | 'grafite') {
  await page.evaluate(value => {
    const name = value === 'giorno' ? 'light' : 'dark';
    localStorage.setItem('mediflow-theme', name);
    document.documentElement.classList.remove('light', 'dark');
    document.documentElement.classList.add(name);
    document.documentElement.style.colorScheme = name;
  }, theme);
}

async function timed(page: Page, kind: string, arg: string, act: () => Promise<void>) {
  await page.evaluate(({ k, a }) => window.uxProbe.arm(k, a), { k: kind, a: arg });
  await act();
  await expect.poll(() => page.evaluate(() => Boolean(window.uxProbe.peek()?.result)), { timeout: 20_000, intervals: [25] }).toBe(true);
  const probe = await page.evaluate(() => window.uxProbe.take());
  return probe!.result!;
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { samples, medianMs: sorted[Math.floor(sorted.length / 2)], maxMs: sorted[sorted.length - 1] };
}

test('sonda UX unificata: verità, riservatezza, controlli e tempistiche', async ({ page, isolatedRuntime }, testInfo) => {
  test.setTimeout(300_000);
  const started = performance.now();
  const reportPath = process.env.UX_HILLCLIMB_REPORT || testInfo.outputPath('audit-ux-hillclimb.json');
  const shotsDir = process.env.UX_HILLCLIMB_SHOTS || path.join(path.dirname(reportPath), 'shots');
  const checks: Check[] = [];
  const timings: Record<string, ReturnType<typeof stats> & { domMs: number[]; note?: string }> = {};
  const shots: string[] = [];
  const views = ['lista1440', 'agenda1440', 'scheda1440', 'scheda1440grafite', 'scheda390'] as const;
  const surfaces: Partial<Record<typeof views[number], Awaited<ReturnType<typeof auditVerified>>>> & Record<string, unknown> = {};
  const seed: Record<string, unknown> = {};
  const check = (sonda: string, id: string, ok: boolean, observed: unknown, expected?: unknown) => checks.push({ sonda, id, ok, observed, expected });
  const soft = async <T>(label: string, action: () => Promise<T>): Promise<T | undefined> => {
    try { return await action(); } catch (error) {
      check('esecuzione', label, false, error instanceof Error ? error.message.slice(0, 1200) : String(error));
      return undefined;
    }
  };
  mkdirSync(shotsDir, { recursive: true });
  const shot = async (name: string) => { const file = path.join(shotsDir, `${name}.png`); await page.screenshot({ path: file, animations: 'disabled' }); shots.push(file); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(installUxProbe);
  writeFileSync(path.join(isolatedRuntime.dataDirectory, 'SYNTHETIC_ONLY'), 'Synthetic UX hillclimb fixture.\n');
  seedCatalogDrug(isolatedRuntime.dataDirectory);
  await bootstrapUnlockedSession(page, pin);
  const suffix = Array.from({ length: 5 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
  const people = ([
    ['Ada', 'Ventura'], ['Bruno', 'Galli'], ['Carla', 'Ferri'], ['Dario', 'Moretti'], ['Elisa', 'Conti'], ['Fabio', 'Riva'],
    ['Giulia', 'Serra'], ['Ivo', 'Fontana'], ['Lia', 'Barbieri'], ['Marco', 'Rinaldi'], ['Nadia', 'Caruso'], ['Oscar', 'Testa'],
    ['Paola', 'Grasso'], ['Remo', 'Villa'], ['Sara', 'Pellegrini'], ['Tito', 'Marchi'], ['Ugo', 'Sala'], ['Vera', 'Longo'],
    ['Zeno', 'Bellini'], ['Alba', 'Gentile'], ['Enzo', 'Farina'], ['Irma', 'Basile'],
  ] satisfies [string, string][]).map(([firstName, lastName], index) => ({ firstName, lastName: lastName + suffix, birthDate: `${1940 + index * 2}-0${1 + (index % 9)}-1${index % 9}T00:00:00.000Z` }));
  const focusDiagnoses = [
    { system: '', code: '', description: 'Documentato 29/10/2026; data del documento 29/10/2026', date: null },
    { system: '', code: '', description: 'Linfoma MALT gastrico già trattato (anamnestico)', date: null },
    { system: '', code: '', description: 'Cardiopatia ischemica · Documentato 03/07/2025; data del documento 03/07/2025', date: null },
  ];
  const focusPerson = { taxCode: syntheticTaxCode(suffix), firstName: 'Teresa', lastName: 'Agenda' + suffix, birthDate: '1949-06-15T00:00:00.000Z', diagnoses: focusDiagnoses };
  const twins: [typeof people[number], typeof people[number]] = [{ firstName: 'Clelia', lastName: 'Omonima' + suffix, birthDate: '1958-03-02T00:00:00.000Z' }, { firstName: 'Clelia', lastName: 'Omonima' + suffix, birthDate: '1987-09-20T00:00:00.000Z' }];
  const archivedPerson = { firstName: 'Ottavia', lastName: 'Archiviata' + suffix, birthDate: '1966-11-05T00:00:00.000Z' };
  const created = await page.evaluate(async list => {
    const out: Seeded[] = [];
    for (const person of list) {
      const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...person, identifierType: 'taxCode' in person ? 'cf' : 'none' }) });
      if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
      out.push({ id: (await response.json()).id, firstName: person.firstName, lastName: person.lastName });
    }
    return out;
  }, [...people, focusPerson, ...twins, archivedPerson]);
  const focus = created[people.length], archived = created[created.length - 1];
  if (!focus || !archived) throw new Error('Pazienti sintetici mancanti');
  const names = [...new Set(created.map(person => person.lastName))];
  seed.pazienti = { visibili: created.length - 1, omonimi: 2, archiviati: 1, suffisso: suffix };
  seed.archiviazione = await page.evaluate(async id => {
    const read = await fetch(`/api/patients/${id}`);
    const current = await read.json();
    const response = await fetch(`/api/patients/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ isArchived: true, version: current.version }) });
    const after = await (await fetch(`/api/patients/${id}`)).json();
    return { status: response.status, isArchived: after.isArchived ?? null };
  }, archived.id);
  seed.controlli = await page.evaluate(async patientId => {
    const at = (days: number, hour: number) => { const date = new Date(); date.setDate(date.getDate() + days); date.setHours(hour, 0, 0, 0); return date.toISOString(); };
    const plan = [
      ...Array.from({ length: 9 }, (_, index) => ({ title: `Controllo oggi ${index + 1}`, date: at(0, 8 + index) })),
      { title: 'Controllo scaduto A', date: at(-2, 10) }, { title: 'Controllo scaduto B', date: at(-9, 11) },
      { title: 'Controllo futuro A', date: at(1, 9) }, { title: 'Controllo futuro B', date: at(4, 9) }, { title: 'Controllo futuro C', date: at(15, 9) },
    ];
    const statuses: number[] = [];
    for (const item of plan) {
      const response = await fetch('/api/checkups', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), patientId, ...item, notes: 'Fixture sintetica', status: 'pending', source: 'manual' }) });
      statuses.push(response.status);
    }
    return { oggi: 9, scaduti: 2, futuri: 3, statuses };
  }, focus.id);
  seed.terapie = await page.evaluate(async patientId => {
    const statuses: number[] = [];
    for (const [drugName, dosage] of [['UXSTATINA 20 mg', '1 compressa la sera'], ['UXPRIL 5 mg', '1 compressa al mattino']]) {
      const response = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: crypto.randomUUID(), patientId, drugName, activePrinciple: 'Principio sintetico', dosage, status: 'active', startDate: '2026-10-01T08:00:00.000Z' }) });
      statuses.push(response.status);
    }
    return statuses;
  }, focus.id);
  let entryId = '';
  const entryStatuses: number[] = [];
  for (const [date, title] of [['2026-11-20', 'Visita sintetica di controllo'], ['2026-12-01', 'Telefonata sintetica']] satisfies [string, string][]) {
    const sealed = await sealDiaryEntry(page, { patientId: focus.id, type: 'note', date, title, metadata: { authorName: 'Autore sintetico' }, content: `${title}: testo inventato per la sonda.` });
    const result = await page.evaluate(async body => {
      const response = await fetch('/api/entries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, id: (await response.json()).id };
    }, sealed);
    entryStatuses.push(result.status);
    entryId = result.id;
  }
  seed.diario = entryStatuses;
  const scheda = `/patients/${focus.id}/modules`;

  try {
    await soft('da-decidere', async () => {
      await open(page, '/da-decidere');
      const heading = await page.getByRole('heading', { level: 1 }).first().innerText({ timeout: 10_000 }).catch(() => null);
      seed.daDecidere = { url: new URL(page.url()).pathname, titolo: heading, nota: 'Visita non seminata: richiede un kit agente appaiato (runtime isolato).' };
    });

    await soft('agenda', async () => {
      await open(page, '/?area=turno');
      const area = page.getByTestId('agenda-area');
      await expect(area.locator('[data-record-tray="appuntamenti"][aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
      const meta = await area.locator('header').first().innerText();
      const declared = Number(/(\d+)\s+appuntament[oi]\s+oggi/u.exec(meta)?.[1] ?? NaN);
      const count = async (group: string) => (await area.getByRole('region', { name: group, exact: true }).count()) ? area.getByRole('region', { name: group, exact: true }).locator('li').count() : 0;
      const today = await count('Oggi'), overdue = await count('Scaduti'), next = await count('Prossimi');
      check('agenda', 'oggi-dichiarati-in-testata', declared === 9, declared, 9);
      const inCharge = Number(/(\d+)\s+pazienti\s+in\s+carico/u.exec(meta)?.[1] ?? NaN);
      check('agenda', 'pazienti-in-carico-esclude-archiviati', inCharge === 25, inCharge, 25);
      check('agenda', 'oggi-mostrati-uguale-dichiarati', today === declared, { mostrati: today, dichiarati: declared });
      check('agenda', 'scaduti-visibili', overdue === 2, overdue, 2);
      check('agenda', 'prossimi-visibili', next === 3, next, 3);
      const nextTimes = next ? await area.getByRole('region', { name: 'Prossimi', exact: true }).locator('li > span:first-child').allInnerTexts() : [];
      check('agenda', 'prossimi-mostrano-la-data', nextTimes.length > 0 && nextTimes.every(text => /\d{1,2}\s*(gen|feb|mar|apr|mag|giu|lug|ago|set|ott|nov|dic)|\d{1,2}\/\d{1,2}|domani|lun|mar|mer|gio|ven|sab|dom/iu.test(text)), nextTimes);
      const rows = area.locator('[data-record-tray="appuntamenti"] li');
      const interactive = await rows.evaluateAll(items => items.map(item => Boolean(item.querySelector('a[href], button, [role=button], [role=link]')) || item.matches('[role=button], [role=link], [tabindex]')));
      const before = page.url();
      if (await rows.count()) await rows.first().locator('strong').click();
      await page.waitForURL(url => url.href !== before, { timeout: 15_000 }).catch(() => undefined);
      check('agenda', 'righe-cliccabili-verso-paziente', interactive.some(Boolean) && page.url() !== before, { righeInterattive: interactive.filter(Boolean).length, righe: interactive.length, urlDopoClic: new URL(page.url()).pathname + new URL(page.url()).search });
      await open(page, '/?area=turno');
      await expect(area.locator('[data-record-tray="appuntamenti"][aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
      await shot('agenda__1440__giorno');
      surfaces.agenda1440 = await auditVerified(page, names);
    });

    await soft('ricerca', async () => {
      await open(page, '/?area=incarico');
      const search = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
      await expect(search).toBeVisible();
      const options = page.getByRole('option');
      await expect(options.first()).toBeVisible({ timeout: 20_000 });
      const declaredResults = async () => Number(/(\d+)\s+risultat/u.exec(await page.getByText(/\d+\s+risultat/u).first().innerText().catch(() => ''))?.[1] ?? NaN);
      const total = await declaredResults();
      check('ricerca', 'lista-iniziale-completa', total === 25, { dichiarati: total, righeNelDom: await options.count() }, 25);
      const matches = async (query: string, text: string) => { await search.fill(query); await page.waitForTimeout(600); return options.filter({ hasText: text }).count(); };
      const straight = await matches(`${focusPerson.firstName} ${focusPerson.lastName}`, focusPerson.lastName);
      const reversed = await matches(`${focusPerson.lastName} ${focusPerson.firstName}`, focusPerson.lastName);
      check('ricerca', 'multi-parola-nome-cognome', straight === 1, straight, 1);
      check('ricerca', 'multi-parola-cognome-nome', reversed === 1, reversed, 1);
      const twinsFound = await matches(twins[0].lastName, twins[0].lastName);
      check('ricerca', 'omonimi-distinti', twinsFound === 2, twinsFound, 2);
      const geometry = await options.filter({ hasText: twins[0].lastName }).evaluateAll(rows => rows.map(row => {
        const rect = row.getBoundingClientRect();
        const name = row.querySelector('[data-open-record]');
        const birth = name?.nextElementSibling;
        return { top: rect.top, bottom: rect.bottom, name: name?.textContent, birth: birth?.textContent,
          fits: [name, birth, name?.parentElement].every(el => el && el.scrollHeight <= el.clientHeight + 2 &&
            el.getBoundingClientRect().top >= rect.top - 1 && el.getBoundingClientRect().bottom <= rect.bottom + 1) };
      }));
      check('ondata2', 'omonimi-interi', geometry.length === 2 && !!geometry[0] && !!geometry[1] && geometry[0].bottom <= geometry[1].top + 1 &&
        geometry.every(item => item.fits && item.name?.includes('Clelia')) &&
        twins.every(twin => geometry.some(item => item.birth === new Date(twin.birthDate).toLocaleDateString('it-IT'))), geometry);
      const help = await page.getByRole('button', { name: /Aiuto e scorciatoie|Apri comandi e aiuto tastiera/i }).filter({ visible: true }).count();
      const clear = await page.getByRole('button', { name: 'Cancella la ricerca' }).filter({ visible: true }).count();
      check('ondata2', 'comandi-unici', help <= 1 && clear <= 1, { help, clear });
      const archivedFound = await matches(archived.lastName, archived.lastName);
      check('ricerca', 'archiviato-escluso-dalla-lista-attiva', archivedFound === 0, archivedFound, 0);
      await search.fill(twins[0].lastName);
      await page.waitForTimeout(600);
      await search.focus();
      await page.keyboard.press('ArrowDown');
      const afterArrow = await page.evaluate(() => {
        const active = document.activeElement;
        const selected = [...document.querySelectorAll('[role="option"][aria-selected="true"]')].map(row => (row.textContent ?? '').trim().slice(0, 40));
        return { attivo: active ? `${active.tagName.toLowerCase()}[role=${active.getAttribute('role')}] ${active.getAttribute('aria-label') ?? (active.textContent ?? '').trim().slice(0, 30)}` : null,
          activedescendant: active?.getAttribute('aria-activedescendant') ?? null, selezionate: selected, focusInLista: Boolean(active?.closest('[role="listbox"]')) };
      });
      check('ricerca', 'freccia-giu-dal-campo-raggiunge-la-lista', afterArrow.focusInLista || Boolean(afterArrow.activedescendant), afterArrow);
      const beforeEnter = page.url();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(800);
      const lens = await page.getByRole('complementary', { name: new RegExp(`Anteprima paziente: ${twins[0].lastName}`) }).count();
      check('ricerca', 'invio-dopo-freccia-apre-la-scheda', new URL(page.url()).pathname.startsWith('/patients/') && page.url() !== beforeEnter, { url: new URL(page.url()).pathname + new URL(page.url()).search, lente: lens });
      await open(page, '/?area=incarico');
      await search.fill('');
      await page.waitForTimeout(600);
      const emptyCount = await declaredResults();
      check('ricerca', 'ricerca-vuota-mostra-tutti', emptyCount === 25, { dichiarati: emptyCount, righeNelDom: await options.count() }, 25);
      await setTheme(page, 'giorno');
      await shot('lista__1440__giorno');
      surfaces.lista1440 = await auditVerified(page, names);
      await setTheme(page, 'grafite');
      await page.waitForTimeout(200);
      await shot('lista__1440__grafite');
      surfaces.lista1440grafite = await audit(page, names);
      await setTheme(page, 'giorno');
    });

    await soft('problema-principale', async () => {
      await open(page, '/?area=incarico');
      const cell = page.locator(`[data-testid="lume-patient-row"][data-patient-id="${focus.id}"] [data-testid="lume-principal-problem"]`);
      const text = (await cell.innerText()).replace(/\s+/gu, ' ').trim();
      check('problema-principale', 'nome-clinico-senza-provenienza', text === 'Cardiopatia ischemica +1', text, 'Cardiopatia ischemica +1');
      check('problema-principale', 'nessuna-voce-di-soli-metadati', !/documentat|data del doc/iu.test(text), text);
      const tooltip = await cell.getAttribute('data-tooltip');
      check('problema-principale', 'tooltip-elenca-tutti-i-problemi', tooltip === 'Cardiopatia ischemica; Linfoma MALT gastrico già trattato (anamnestico)', tooltip);
    });

    await soft('riservatezza', async () => {
      await open(page, `/?area=incarico&paziente=${focus.id}`);
      const toggle = page.getByTestId('privacy-mode-header-toggle').first();
      const toggles = await page.getByTestId('privacy-mode-header-toggle').count();
      check('riservatezza', 'interruttore-in-testata', toggles > 0, toggles);
      if (!toggles) return;
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await page.waitForTimeout(400);
      const lista = await audit(page, names);
      check('riservatezza', 'lista-e-lente-nomi-non-leggibili', lista.privacy.visibleText.length === 0, lista.privacy.visibleText.slice(0, 15), 0);
      check('riservatezza', 'lista-e-lente-nessun-nome-in-title-tooltip', lista.privacy.tooltipAttributes.length === 0, lista.privacy.tooltipAttributes.slice(0, 15), 0);
      check('riservatezza', 'titolo-documento', lista.privacy.documentTitle === null, lista.privacy.documentTitle);
      const clinicalTooltips = await page.locator('[data-tooltip*="Cardiopatia"], [data-tooltip*="Linfoma"]').count();
      check('riservatezza', 'problema-principale-senza-tooltip-clinico', clinicalTooltips === 0, clinicalTooltips, 0);
      const blurTitles = await page.locator('[title="Privacy Mode Attiva"]').count();
      check('riservatezza', 'tooltip-privacy-ridondanti', blurTitles === 0, blurTitles, 0);
      await shot('privacy__1440__giorno');
      await shot('lista__1440__privacy');
      await open(page, '/?area=turno');
      await expect(page.getByTestId('agenda-area').locator('[data-record-tray="appuntamenti"][aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
      const agenda = await audit(page, names);
      check('riservatezza', 'agenda-nomi-non-leggibili', agenda.privacy.visibleText.length === 0, agenda.privacy.visibleText.slice(0, 15), 0);
      check('riservatezza', 'agenda-nessun-nome-in-title-tooltip', agenda.privacy.tooltipAttributes.length === 0, agenda.privacy.tooltipAttributes.slice(0, 15), 0);
      await open(page, scheda);
      const sheet = await audit(page, names);
      check('riservatezza', 'scheda-nomi-non-leggibili', sheet.privacy.visibleText.length === 0, sheet.privacy.visibleText.slice(0, 15), 0);
      check('riservatezza', 'scheda-nessun-nome-in-title-tooltip', sheet.privacy.tooltipAttributes.length === 0, sheet.privacy.tooltipAttributes.slice(0, 15), 0);
      surfaces.privacy = { lista, agenda, scheda: sheet };
      const again = page.getByTestId('privacy-mode-header-toggle').first();
      if (await again.count() && await again.getAttribute('aria-pressed') === 'true') await again.click();
      else await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (/privacy/i.test(key)) localStorage.removeItem(key); });
    });

    await soft('comandi', async () => {
      await open(page, '/?area=turno');
      const origin = page.getByRole('group', { name: 'Filtri agenda' }).getByRole('button').first();
      await origin.focus();
      const originName = await origin.innerText();
      const input = page.getByRole('combobox', { name: 'Cerca un comando' });
      const coldStart = performance.now();
      await page.keyboard.press('ControlOrMeta+k');
      const opened = await expect(input).toBeFocused({ timeout: 5000 }).then(() => true, () => false);
      check('comandi', 'cmdk-apre-e-mette-a-fuoco', opened, { aperto: opened, primaAperturaMsLatoTest: Math.round(performance.now() - coldStart) });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      const restored = await page.evaluate(() => { const active = document.activeElement; return active instanceof HTMLElement ? `${active.tagName.toLowerCase()} ${(active.innerText ?? '').trim().slice(0, 30)}` : null; });
      check('comandi', 'escape-ripristina-il-fuoco', restored === `button ${originName.trim()}`, restored, `button ${originName.trim()}`);
      await page.keyboard.press('ControlOrMeta+k');
      await input.fill('Impostazioni');
      const option = page.getByRole('option', { name: /Apri Impostazioni/ });
      const visibleOption = await option.isVisible().catch(() => false);
      if (visibleOption) await option.click(); else await page.keyboard.press('Enter');
      await page.waitForTimeout(1000);
      const heading = await page.getByRole('heading', { level: 1 }).first().innerText().catch(() => null);
      check('comandi', 'apri-impostazioni-destinazione', /impostazion/iu.test(`${heading} ${page.url()}`), { url: new URL(page.url()).pathname + new URL(page.url()).search, titolo: heading });
    });

    await soft('tooltip', async () => {
      await open(page, '/?area=incarico');
      const toggle = page.getByTestId('privacy-mode-header-toggle').first();
      await expect(toggle).toBeVisible();
      await page.locator('body').click({ position: { x: 1, y: 1 } });
      let reached = false;
      for (let step = 0; step < 60 && !reached; step++) {
        await page.keyboard.press('Tab');
        reached = await toggle.evaluate(element => document.activeElement === element);
      }
      const tip = page.locator('#mf-global-tooltip[role="tooltip"]');
      const shown = reached && await expect(tip).toBeVisible({ timeout: 2000 }).then(() => true, () => false);
      const info = shown ? await tip.evaluate(element => {
        const box = element.getBoundingClientRect();
        return { testo: (element.textContent ?? '').trim(), dentroViewport: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight };
      }) : null;
      const described = (await toggle.getAttribute('aria-describedby') ?? '').split(/\s+/u).includes('mf-global-tooltip');
      await page.keyboard.press('Escape');
      const closed = await tip.count() === 0;
      const focusKept = await toggle.evaluate(element => document.activeElement === element);
      check('ondata1', 'tooltip-tastiera-visibile-e-esc-chiude', Boolean(reached && info?.dentroViewport && info.testo && described && closed && focusKept),
        { raggiuntoConTab: reached, tooltip: info, ariaDescribedby: described, chiusoConEsc: closed, fuocoRestaSulPulsante: focusKept });
    });

    await soft('cmdk-scheda', async () => {
      await open(page, scheda);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(focus.lastName);
      const before = new URL(page.url()).pathname;
      await page.keyboard.press('ControlOrMeta+k');
      const dialog = page.getByRole('dialog', { name: 'Comandi MediFlow' });
      const input = page.getByRole('combobox', { name: 'Cerca un comando' });
      const opened = await expect(input).toBeFocused({ timeout: 5000 }).then(() => true, () => false);
      const sections = opened ? await dialog.getByRole('option', { name: /^Sezione:/u }).count() : 0;
      const stayed = new URL(page.url()).pathname === before;
      await input.fill(twins[0].firstName);
      const twinOptions = dialog.getByRole('option', { name: new RegExp(twins[0].lastName, 'u') });
      const found = await expect(twinOptions).toHaveCount(2, { timeout: 10_000 }).then(() => 2, () => twinOptions.count());
      await page.keyboard.press('Escape');
      const closed = await expect(dialog).toHaveCount(0, { timeout: 3000 }).then(() => true, () => false);
      const stillOnSheet = new URL(page.url()).pathname === before;
      check('ondata1', 'cmdk-in-scheda-sezioni-paziente-esc', opened && sections >= 6 && stayed && found === 2 && closed && stillOnSheet,
        { aperto: opened, sezioni: sections, restaSullaScheda: stayed, pazientiTrovati: found, chiusoConEsc: closed, urlDopoEsc: new URL(page.url()).pathname === before });
    });

    await soft('scheda', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, scheda);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(focus.lastName);
      const nav = page.getByRole('navigation', { name: 'Sezioni della vista', exact: true });
      const more = nav.getByRole('button', { name: /^(Altro|Altre sezioni)/u });
      const moreInfo = await more.count() ? await more.first().evaluate(element => {
        const box = element.getBoundingClientRect();
        const label = element.querySelector('span');
        const labelBox = label?.getBoundingClientRect();
        const labelVisibile = Boolean(labelBox && labelBox.width > 8 && labelBox.height > 8);
        const text = labelVisibile ? (element instanceof HTMLElement ? element.innerText : element.textContent ?? '').trim() : '';
        return { testo: text, nomeAccessibile: element.getAttribute('aria-label') ?? (element instanceof HTMLElement ? element.innerText : element.textContent ?? '').trim(), larghezza: Math.round(box.width), labelVisibile, dentroViewport: box.right <= innerWidth && box.left >= 0, tagliato: element.scrollWidth > element.clientWidth };
      }) : null;
      check('controlli', 'altre-sezioni-etichetta-visibile-1440', Boolean(moreInfo && moreInfo.testo.length > 0 && moreInfo.dentroViewport && !moreInfo.tagliato), moreInfo);
      const sectionLinks = await nav.locator('a[href^="#"]').evaluateAll(links => links.map(link => ({ href: link.getAttribute('href'), visibile: link.getBoundingClientRect().width > 0 })));
      surfaces.sezioniScheda = sectionLinks;
      await setTheme(page, 'giorno');
      await shot('scheda__1440__giorno');
      surfaces.scheda1440 = await auditVerified(page, names);
      await setTheme(page, 'grafite');
      await page.waitForTimeout(200);
      await shot('scheda__1440__grafite');
      surfaces.scheda1440grafite = await auditVerified(page, names);
      await setTheme(page, 'giorno');
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, scheda);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(focus.lastName);
      await shot('scheda__390__giorno');
      surfaces.scheda390 = await auditVerified(page, names);
      await page.setViewportSize({ width: 320, height: 760 });
      const overflow320: Record<string, number> = {};
      for (const [label, url] of [['lista', '/?area=incarico'], ['agenda', '/?area=turno'], ['scheda', scheda]] satisfies [string, string][]) {
        await open(page, url);
        await page.waitForTimeout(500);
        overflow320[label] = (await audit(page, names)).overflowX;
      }
      check('leggibilita', 'nessun-overflow-orizzontale-320', Object.values(overflow320).every(delta => delta <= 1), overflow320);
      await page.setViewportSize({ width: 1440, height: 900 });
    });

    for (const view of views) {
      const result = surfaces[view];
      if (!result) continue;
      check('controlli', `${view}-controlli-senza-nome`, result.unnamed.length === 0, { conteggio: result.unnamed.length, candidatiEuristici: result.unnamedCandidates, esempi: result.unnamed.slice(0, 6) }, 0);
      check('controlli', `${view}-title-ridondanti`, result.redundantTitles.length === 0, { conteggio: result.redundantTitles.length, titoliTotali: result.titled, dataTooltip: result.tooltips, esempi: result.redundantTitles.slice(0, 6) }, 0);
      check('leggibilita', `${view}-contrasto`, result.contrastFails.length === 0, { conteggio: result.contrastFails.length, esempi: result.contrastFails.slice(0, 8) }, 0);
      check('leggibilita', `${view}-testo-sotto-12px`, result.smallText.length === 0, { conteggio: result.smallText.length, esempi: result.smallText.slice(0, 6) }, 0);
      if (view.includes('1440')) check('leggibilita', `${view}-overflow-orizzontale`, result.overflowX <= 1, result.overflowX, '<= 1');
    }

    const record = (name: string, results: Array<{ ms: number; domMs: number }>, note?: string) => {
      timings[name] = { ...stats(results.map(item => item.ms)), domMs: results.map(item => item.domMs), ...(note ? { note } : {}) };
    };

    await soft('tempo-ricerca', async () => {
      await open(page, '/?area=incarico');
      const search = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
      await expect(page.getByRole('option').first()).toBeVisible({ timeout: 20_000 });
      const results = [];
      const active: boolean[] = [];
      for (let index = 0; index < 4; index++) {
        await search.fill('');
        await page.waitForTimeout(500);
        await search.focus();
        const result = await timed(page, 'ricerca', focusPerson.lastName, () => page.keyboard.type(focusPerson.lastName));
        active.push(await page.getByRole('option').filter({ hasText: focusPerson.lastName }).first().evaluate(row => row.getAttribute('aria-selected') === 'true'
          || document.activeElement === row || document.activeElement?.getAttribute('aria-activedescendant') === row.id));
        if (index) results.push(result);
      }
      record('a_ricerca_riga_visibile', results);
      check('tempi', 'ricerca-riga-attiva-al-risultato', active.slice(1).every(Boolean), active.slice(1));
    });

    await soft('tempo-scheda', async () => {
      const results = [];
      for (let index = 0; index < 4; index++) {
        await open(page, `/?area=incarico&paziente=${focus.id}`);
        const link = page.getByRole('link', { name: 'Apri scheda paziente', exact: true });
        await expect(link).toBeVisible({ timeout: 20_000 });
        await page.waitForLoadState('networkidle');
        const result = await timed(page, 'scheda', focus.lastName, () => link.click());
        if (index) results.push(result);
      }
      record('b_apertura_scheda', results);
    });

    await soft('tempo-sezioni', async () => {
      await open(page, scheda);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(focus.lastName);
      await page.waitForLoadState('networkidle');
      const nav = page.getByRole('navigation', { name: 'Sezioni della vista', exact: true });
      const sections: ('terapie' | 'documenti' | 'quadro')[] = ['terapie', 'documenti', 'quadro'];
      const per: Record<typeof sections[number], Array<{ ms: number; domMs: number }>> = { terapie: [], documenti: [], quadro: [] };
      const focusable: Record<string, boolean> = {};
      for (let round = 0; round < 4; round++) for (const section of sections) {
        const link = nav.locator(`a[href="#${section}"]`).first();
        if (!(await link.isVisible())) {
          const more = nav.getByRole('button', { name: /^(Altro|Altre sezioni)/u });
          if (await more.count()) await more.first().click();
        }
        await expect(link).toBeVisible();
        const result = await timed(page, 'sezione', section, () => link.click());
        focusable[section] = await page.locator(`#${section}`).evaluate(element => element.matches('[tabindex]') || Boolean(element.querySelector('[tabindex="-1"], h2[tabindex], h3[tabindex]')) || element.contains(document.activeElement));
        if (round) per[section].push(result);
      }
      for (const section of sections) record(`c_sezione_${section}`, per[section]);
      check('tempi', 'sezioni-focalizzabili', Object.values(focusable).every(Boolean), focusable);
    });

    await soft('tempo-comandi', async () => {
      await open(page, '/?area=turno');
      await page.waitForLoadState('networkidle');
      const origin = page.getByRole('group', { name: 'Filtri agenda' }).getByRole('button').first();
      const results = [];
      for (let index = 0; index < 4; index++) {
        await origin.focus();
        const result = await timed(page, 'comandi', '', () => page.keyboard.press('ControlOrMeta+k'));
        await page.keyboard.press('Escape');
        await expect(page.getByRole('combobox', { name: 'Cerca un comando' })).toHaveCount(0);
        if (index) results.push(result);
      }
      record('d_apertura_cmdk', results);
    });

    await soft('tempo-composer', async () => {
      const results = [];
      const preserved: string[] = [];
      for (let index = 0; index < 4; index++) {
        await open(page, scheda);
        const start = page.getByRole('textbox', { name: 'Scrivi la visita', exact: true });
        await expect(start).toBeVisible({ timeout: 20_000 });
        await page.waitForLoadState('networkidle');
        const result = await timed(page, 'composer', '', async () => { await start.click(); await page.keyboard.type('Visita'); });
        await page.waitForTimeout(300);
        const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
        const text = (await editor.evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element instanceof HTMLElement ? element.innerText : '')).trim();
        preserved.push(text);
        await editor.press('ControlOrMeta+a');
        await editor.press('Backspace');
        const close = page.getByRole('link', { name: 'Chiudi la voce', exact: true });
        if (await close.isVisible()) await close.click();
        if (index) results.push(result);
      }
      record('e_apertura_composer', results);
      check('tempi', 'composer-conserva-il-primo-carattere', preserved.every(text => text.startsWith('Visita')), preserved);
    });

    await soft('segna-fatto', async () => {
      await open(page, '/?area=turno');
      const area = page.getByTestId('agenda-area');
      await expect(area.locator('[data-record-tray="appuntamenti"][aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
      const declared = async () => Number(/(\d+)\s+appuntament[oi]\s+oggi/u.exec(await area.locator('header').first().innerText())?.[1] ?? NaN);
      const todayRows = () => area.getByRole('region', { name: 'Oggi', exact: true }).locator('li');
      const before = { dichiarati: await declared(), righe: await todayRows().count() };
      await todayRows().first().getByRole('button', { name: /^Segna come fatto/u }).click();
      const dialog = page.getByRole('dialog', { name: 'Segnare il controllo come fatto?' });
      const asked = await expect(dialog).toBeVisible({ timeout: 10_000 }).then(() => true, () => false);
      const unchangedWhileAsking = await page.evaluate(async id => {
        const body = await (await fetch(`/api/checkups?patientId=${id}`)).json();
        const list: Array<{ status?: string }> | null = Array.isArray(body) ? body : body?.items ?? body?.data ?? body?.rows ?? null;
        return list ? list.filter(item => item.status === 'completed').length : -1;
      }, focus.id).catch(() => -1);
      if (asked) await dialog.getByRole('button', { name: 'Segna come fatto', exact: true }).click();
      await expect(page.getByText('Controllo segnato come fatto.')).toBeVisible({ timeout: 10_000 }).catch(() => undefined);
      await open(page, '/?area=turno');
      await expect(area.locator('[data-record-tray="appuntamenti"][aria-busy="false"]')).toBeVisible({ timeout: 20_000 });
      const after = { dichiarati: await declared(), righe: await todayRows().count() };
      check('ondata1', 'agenda-segna-fatto-conferma-e-conteggio-scende', asked && unchangedWhileAsking === 0 && after.dichiarati === before.dichiarati - 1 && after.righe === before.righe - 1,
        { conferma: asked, completatiPrimaDellaConferma: unchangedWhileAsking, prima: before, dopoRilettura: after });
    });
    const wave = (id: string, run: () => Promise<unknown>) => soft(id, async () => {
      const observed = await run();
      check('ondata2', id, true, observed);
    });
    const readySheet = async () => {
      await open(page, scheda);
      await expect(page.getByRole('heading', { level: 1 })).toContainText(focus.lastName);
      await expect(page.getByRole('textbox', { name: 'Scrivi la visita', exact: true })).toBeVisible();
    };
    await wave('barra-senza-tagli', async () => {
      await readySheet();
      await expect(page.locator('nextjs-portal').filter({ hasText: /Runtime Error|Build Error|Unhandled Runtime/u })).toHaveCount(0);
      await page.addStyleTag({ content: 'nextjs-portal { display: none !important; }' });
      const rail = page.locator('aside[aria-label="MediFlow"]');
      const counts = [];
      for (const height of [900, 700]) {
        await page.setViewportSize({ width: 1440, height });
        for (const expanded of [true, false]) {
          const toggle = rail.getByRole('button', { name: expanded ? 'Riduci navigazione' : 'Espandi navigazione' });
          await page.mouse.move(1000, 300);
          await expect(toggle).toBeVisible();
          await page.waitForTimeout(400);
          if (height === 700 && expanded) await shot('barra__1440x700');
          const controls = await rail.evaluate(root => {
            const rail = root.getBoundingClientRect();
            return [...root.querySelectorAll('button,a,summary,[role="button"]')].filter(el => el.checkVisibility({ visibilityProperty: true })).map(el => {
              const b = el.getBoundingClientRect();
              const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
              return { name: el.getAttribute('aria-label') || el.textContent, hit: hit?.outerHTML.slice(0, 180), x: b.left, y: b.top, right: b.right, bottom: b.bottom, railRight: rail.right, ok: b.left >= Math.max(0, rail.left) - 1 &&
                b.right <= Math.min(innerWidth, rail.right + 1) && b.top >= Math.max(0, rail.top) - 1 &&
                b.bottom <= Math.min(innerHeight, rail.bottom + 1) && el.contains(hit) };
            });
          });
          expect(controls.length).toBeGreaterThan(6);
          counts.push({ height, expanded, controls: controls.length, failed: controls.filter(control => !control.ok) });
          await toggle.click();
        }
      }
      expect(counts.flatMap(item => item.failed ?? [])).toEqual([]);
      return counts;
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await wave('revisione-paziente-corretto', async () => {
      for (const url of ['/?area=turno', '/?area=incarico', scheda]) {
        await open(page, url);
        await page.getByRole('button', { name: 'Cerca pazienti e comandi' }).focus();
        await page.keyboard.press('ControlOrMeta+k');
        const input = page.getByRole('combobox', { name: 'Cerca un comando' });
        await expect(input).toBeFocused();
        await input.fill('Revisione documenti');
        const option = page.getByRole('option', { name: /Revisione documenti/ });
        if (url === scheda) {
          await expect(option).toHaveAttribute('href', '/?area=revisione&paziente=' + focus.id);
          await option.click({ timeout: 5000 });
          await expect(page).toHaveURL('/?area=revisione&paziente=' + focus.id);
        } else {
          await expect(option).toHaveCount(0);
          await page.keyboard.press('Escape');
        }
      }
      return page.url();
    });
    const diary = page.getByTestId('lume-diario');
    const rows = diary.getByTestId('lume-diario-entry');
    const title = 'Telefonata sintetica';
    const row = rows.filter({ hasText: title });
    await wave('diario-vuoto', async () => {
      await open(page, '/?area=diario');
      await expect(row).toBeVisible();
      const count = await rows.count();
      expect(count).toBeLessThan(50);
      await shot('diario__1440__giorno');
      await diary.getByRole('searchbox', { name: 'Cerca nel diario' }).fill('mai-esistito-' + suffix);
      await expect(diary).toContainText('Nessun risultato nelle voci recenti.');
      await expect(diary).not.toContainText('50');
      return count;
    });
    await wave('diario-privacy', async () => {
      await open(page, '/?area=diario');
      await expect(row).toBeVisible();
      const toggle = page.getByTestId('privacy-mode-header-toggle').first();
      await toggle.click();
      try {
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        await shot('diario__1440__privacy');
        const fields = await row.locator('strong, .lume-code, h4, p, [data-lume-entry-part="provenance"] span:has-text("Autore:")').evaluateAll(nodes =>
          nodes.map(node => {
            const mask = node.querySelector('[data-privacy-masked]');
            return mask && getComputedStyle(mask).filter.includes('blur') ? mask.textContent?.trim() || '' : '';
          }));
        expect(fields).toHaveLength(5);
        expect(fields).not.toContain('');
        const result = (await audit(page, [...fields, focus.lastName, 'testo inventato', 'Autore sintetico'])).privacy;
        expect(result).toEqual({ visibleText: [], tooltipAttributes: [], a11yAttributes: [], documentTitle: null });
        return fields;
      } finally {
        await toggle.click();
      }
    });
    await wave('diario-riga-apre-voce', async () => {
      await open(page, '/?area=diario');
      await expect(row).toBeVisible();
      const pattern = '**/api/entries**';
      await page.route(pattern, async route => {
        await new Promise(resolve => setTimeout(resolve, 650));
        await route.continue();
      });
      try {
        await page.evaluate(() => {
          const watch = new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes) {
              if (node.textContent?.includes('Fonte non disponibile.')) sessionStorage.setItem('ux-source-missing', '1');
            }
          });
          watch.observe(document.body, { subtree: true, childList: true });
        });
        await row.getByRole('link', { name: title }).click();
        await expect(page).toHaveURL(scheda + '?voce=' + entryId);
        await expect(page.getByRole('region', { name: 'Voce del diario' })).toContainText(title + ': testo inventato');
        expect(await page.evaluate(() => sessionStorage.getItem('ux-source-missing'))).toBeNull();
        return page.url();
      } finally {
        await page.unroute(pattern);
      }
    });
    await wave('terapia-testo-cambiato', async () => {
      await open(page, scheda + '#terapie');
      await page.locator('#nuova-terapia').click({ timeout: 10000 });
      const drug = page.getByRole('combobox', { name: /Farmaco/ });
      await drug.fill('Misurastatina');
      await page.getByRole('option', { name: /MISURASTATINA/ }).click({ timeout: 8000 });
      await expect(drug).toHaveValue('MISURASTATINA 20 mg');
      let writes = 0;
      const count = (request: Request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/therapies') writes++;
      };
      page.on('request', count);
      try {
        await expect(page.getByRole('textbox', { name: 'Posologia', exact: true })).toBeFocused();
        await drug.fill('FARMACO DIVERSO');
        await expect(drug).toHaveValue('FARMACO DIVERSO');
        await page.getByRole('textbox', { name: 'Posologia', exact: true }).fill('1 compressa la sera');
        await page.getByRole('button', { name: 'Salva terapia' }).click();
        await expect(drug).toHaveAttribute('aria-invalid', 'true');
        await expect(drug).toHaveAccessibleDescription('Scegli un farmaco dall’elenco oppure attiva Farmaco manuale o galenico.');
        await page.waitForLoadState('networkidle');
        expect(writes).toBe(0);
        return { writes };
      } finally {
        page.off('request', count);
      }
    });
    await wave('terapia-rapida', async () => {
      await readySheet();
      await page.getByRole('button', { name: 'Cerca pazienti e comandi' }).focus();
      await addCatalogTherapy(page, 'tastiera');
      await readCatalogTherapy(page, focus.id);
      await expect(page.getByRole('row').filter({ hasText: 'MISURASTATINA' })).toContainText('1 compressa la sera');
      await shot('scheda__terapie__1440');
      return focus.id;
    });
    await wave('toast-errore', async () => {
      await open(page, '/patients/new?senzaId=1');
      await page.getByRole('textbox', { name: /^Nome\b/u }).fill('Caso');
      await page.getByRole('textbox', { name: 'Cognome' }).fill('Errore');
      await page.getByRole('checkbox', { name: 'Conosco solo l’anno' }).check();
      await page.getByRole('spinbutton', { name: 'Anno di nascita stimato' }).fill('1994');
      const pattern = '**/api/patients';
      await page.route(pattern, route => route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'Errore sintetico' } }) : route.continue());
      try {
        const save = page.getByRole('button', { name: 'Crea scheda', exact: true });
        await save.click();
        const toast = page.getByRole('alert').filter({ hasText: 'Errore durante il salvataggio' });
        await expect(toast).toBeVisible();
        await page.waitForTimeout(7800);
        await expect(toast).toBeVisible();
        const box = await toast.boundingBox(), primary = await save.boundingBox();
        expect(box && primary && box.y < 140 && box.y + box.height <= primary.y).toBeTruthy();
        await toast.getByRole('button', { name: 'Chiudi notifica' }).press('Enter');
        await expect(toast).toHaveCount(0);
        return box;
      } finally {
        await page.unroute(pattern);
      }
    });
  } finally {
    const failures = checks.filter(item => !item.ok);
    const report = {
      schemaVersion: 1, mode, baseSHA: measuredRevision(), headSHA: currentHeadRevision(), generatoIl: new Date().toISOString(), durationMs: Math.round(performance.now() - started),
      condizioni: { viewport: '1440x900', node: process.versions.node, baseURL: isolatedRuntime.url, sintetico: true, isolato: true },
      seed, riepilogo: { controlli: checks.length, superati: checks.length - failures.length, difetti: failures.length },
      difetti: failures.map(item => `${item.sonda}/${item.id}`), checks, timings, surfaces, shots,
    };
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`Rapporto UX: ${reportPath}`);
    console.log(JSON.stringify({ riepilogo: report.riepilogo, difetti: report.difetti, timings: Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, { mediana: value.medianMs, max: value.maxMs }])) }, null, 2));
  }
  if (mode === 'strict') {
    expect(checks.filter(item => !item.ok).map(item => `${item.sonda}/${item.id}`)).toEqual([]);
    expect(checks.length).toBeGreaterThanOrEqual(69);
    const seen = new Set(checks.map(item => item.id));
    expect(expectedWave2Checks.filter(id => !seen.has(id))).toEqual([]);
  }
});
