import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type Page } from '@playwright/test';
import { bootstrapUnlockedSession } from './utils';

const BENCH_FLAG = 'MEDIFLOW_E2E_SYNTHETIC_RECOGNIZER';
const dataDir = process.env.MEDIFLOW_DATA_DIR ?? '';
const benchReady = (baseURL: string | undefined) => process.env[BENCH_FLAG] === '1' && !!baseURL && new URL(baseURL).hostname === '127.0.0.1'
    && new URL(baseURL).port === '3100' && path.isAbsolute(dataDir) && fs.existsSync(path.join(dataDir, 'SYNTHETIC_ONLY'))
    && !process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY;

async function shot(page: Page, name: string) {
    const directory = process.env.E2E_SCREENSHOT_DIR;
    if (directory) await page.screenshot({ path: path.join(directory, `${name}.png`), fullPage: true });
}

test('il medico vede l’anteprima, conferma e legge perché nulla è partito; una riga scritta a mano vale come spenta finché non la riconferma', async ({ page, baseURL }) => {
    test.skip(!benchReady(baseURL), 'Richiede il banco e2e sintetico con il riconoscitore di prova, porta 3100 e nessuna chiave API');
    const origin = new URL(baseURL!).origin;
    const outside: string[] = [];
    await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : (outside.push(route.request().url()), route.abort()));
    await page.setViewportSize({ width: 1280, height: 1000 });
    await bootstrapUnlockedSession(page, '1234');

    await page.goto('/settings/ai/provider-esterni');
    const anthropic = page.getByTestId('provider-egress-anthropic');
    await expect(anthropic).toContainText('spento');
    await expect(anthropic).toContainText('chiave API assente');
    await expect(page.getByText('Oggi esce solo un documento di prova: i documenti dei pazienti restano sul Mac.')).toBeVisible();
    await shot(page, '01-stato-iniziale');

    await anthropic.getByRole('button', { name: 'Accendi' }).click();
    await expect(anthropic).toContainText('acceso');
    await expect(page.getByTestId('provider-egress-restart')).toHaveText('Acceso fino al prossimo riavvio di MediFlow: poi va riconfermato una volta.');
    await page.getByRole('button', { name: 'Mostra il testo in uscita' }).click();
    const preview = page.getByTestId('provider-egress-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('[[MF_GG');
    await expect(page.getByRole('button', { name: 'Conferma l’invio' })).toBeVisible();
    await shot(page, '02-anteprima');

    await page.getByRole('button', { name: 'Conferma l’invio' }).click();
    const result = page.getByTestId('provider-egress-result');
    await expect(result).toContainText('Nulla è stato inviato. Su questo Mac manca la chiave API del provider. Aggiungila e prepara una nuova anteprima.');
    await shot(page, '03-esito-senza-chiave');

    await page.goto('/settings/intelligenza');
    await expect(page.getByTestId('provider-egress-trial')).toHaveText('OpenAI o Anthropic sono accesi: oggi può uscire solo un documento di prova.');
    await expect(page.getByText('Quasi tutto resta sul Mac.')).toBeVisible();
    await expect(page.locator('[data-answer="no"]')).toBeVisible();
    await shot(page, '04-panoramica');

    const db = new Database(path.join(dataDir, 'medical.db'));
    try {
        const content = { schema: 'mediflow.provider-egress-settings.v2', functions: { dossier_step_entries: { openai: true, anthropic: true } },
            controllerDeclaration: { legalBasis: 'Inventata', processorAgreement: 'Inventato', retention: 'Inventata', declaredAt: '2026-12-06T10:00:00.000Z' } };
        const revision = `sha256_${createHash('sha256').update(JSON.stringify(content)).digest('hex')}`;
        db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('ai.providerEgress', JSON.stringify(content));
        db.prepare(`INSERT INTO audit_events(event_id, event_type, occurred_at, outcome, actor_type, actor_ref, subject_type, source_surface, redacted_metadata)
            VALUES (?, 'ai.provider_egress.settings_changed', ?, 'success', 'user', 'x', 'settings', 'web', ?)`)
            .run(randomUUID(), Math.floor(Date.now() / 1000), JSON.stringify({ reasonCode: 'settings_updated', flags: [revision] }));
    } finally { db.close(); }
    await page.goto('/settings/ai/provider-esterni');
    await expect(page.getByTestId('provider-egress-origin')).toHaveText('Da riconfermare: dopo un riavvio o un ripristino di MediFlow l’invio resta spento finché non lo riconfermi.');
    await expect(page.getByTestId('provider-egress-openai')).toContainText('spento');
    await expect(anthropic).toContainText('spento');
    const pending = page.getByTestId('provider-egress-pending');
    await expect(pending).toContainText('Scelta salvata: OpenAI e Anthropic acceso.');
    await expect(pending).toContainText('Base giuridica: Inventata. Accordo con il fornitore: Inventato. Ritenzione: Inventata.');
    await shot(page, '05-da-riconfermare');

    await page.goto('/settings/intelligenza');
    await expect(page.getByTestId('provider-egress-trial')).toHaveCount(0);
    await expect(page.locator('[data-answer="no"]')).toBeVisible();
    await shot(page, '06-panoramica-da-riconfermare');

    await page.goto('/settings/ai/provider-esterni');
    await pending.getByRole('button', { name: 'Riconferma' }).click();
    await expect(page.getByTestId('provider-egress-origin')).toHaveCount(0);
    await expect(anthropic).toContainText('acceso');
    await expect(page.getByTestId('provider-egress-openai')).toContainText('acceso');
    await expect(page.getByText('Base giuridica: Inventata. Accordo con il fornitore: Inventato. Ritenzione: Inventata.')).toBeVisible();
    await page.getByRole('button', { name: 'Mostra il testo in uscita' }).click();
    await page.getByRole('button', { name: 'Conferma l’invio' }).click();
    await expect(result).toContainText('Nulla è stato inviato. Su questo Mac manca la chiave API del provider.');
    await shot(page, '07-riconfermata');

    expect(outside).toEqual([]);
});
