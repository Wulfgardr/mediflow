import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { bootstrapUnlockedSession, unlockIfNeeded } from './utils';

test.beforeEach(({ baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw new Error('Owned synthetic archive and non-3000 loopback required');
});

async function seed(page: Page) {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const marker = (await page.evaluate(() => crypto.randomUUID())).slice(0, 8);
    const ids = await page.evaluate(async (marker) => {
        const created: Record<string, string> = {};
        for (const owner of ['Attiva', 'Cestinata']) {
            const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName: owner, lastName: 'Sintetica', taxCode: `SYN${owner.toUpperCase()}${marker}`, birthDate: '1970-03-04T00:00:00.000Z' }) });
            if (!response.ok) throw new Error(`patient ${response.status} ${await response.text()}`);
            created[owner] = (await response.json()).id;
        }
        return created;
    }, marker);
    const db = new Database(join(process.env.MEDIFLOW_DATA_DIR!, 'medical.db'), { fileMustExist: true });
    try {
        const now = Math.floor(Date.now() / 1000), later = new Date(); later.setHours(Math.min(later.getHours() + 1, 23), 0, 0, 0);
        for (const [owner, patientId] of Object.entries(ids)) {
            db.prepare("INSERT INTO entries(id,patient_id,type,date,title,content) VALUES (?,?,'note',?,?,?)").run(`voce-${owner}-${marker}`, patientId, now, `Nota ${owner} ${marker}`, `Testo sintetico ${owner}`);
            db.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES (?,?,?,?,'pending')").run(`controllo-${owner}-${marker}`, patientId, Math.floor(later.getTime() / 1000), `Controllo ${owner} ${marker}`);
        }
    } finally { db.close(); }
    await page.evaluate(async (id) => {
        const trashed = await (await fetch(`/api/patients/${id}`)).json() as { version: number };
        const response = await fetch(`/api/patients/${id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: trashed.version, deletionReason: 'Prova sintetica del cestino' }) });
        if (!response.ok) throw new Error(`delete ${response.status} ${await response.text()}`);
    }, ids.Cestinata);
    return { marker };
}

test('a patient in the trash leaves no trace in the global diary and the agenda', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const { marker } = await seed(page);
    const directory = process.env.TRASH_SCREENSHOT_DIR || test.info().outputPath('captures');
    const suffix = process.env.TRASH_SCREENSHOT_SUFFIX || '';
    await mkdir(directory, { recursive: true });
    for (const [area, surfaceId, kind] of [['diario', 'lume-diario', 'Nota'], ['turno', 'agenda-area', 'Controllo']] as const) {
        await page.goto(`/?area=${area}`);
        await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
        const surface = page.getByTestId(surfaceId);
        await expect(surface.getByText(`${kind} Attiva ${marker}`).first()).toBeVisible();
        await page.screenshot({ path: `${directory}/${area}${suffix}.png`, animations: 'disabled' });
        await expect.soft(surface.getByText(`${kind} Cestinata ${marker}`)).toHaveCount(0);
        await expect.soft(surface.getByText('Paziente non trovato')).toHaveCount(0);
    }
});
