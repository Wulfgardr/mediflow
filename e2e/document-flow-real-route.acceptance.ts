import { scopedNotesOpenInput } from './fixtures/scoped-profile-notes-query';
import { randomUUID } from 'node:crypto';
import { expect, type Page, type Request, type TestInfo } from '@playwright/test';
import { openDocumentActions, openPatientSection } from './utils';

type Options = Readonly<{
    confirmedSyntheticSandbox: true;
    patientUrl: string;
    expectedPageTitle: RegExp;
}>;
type ObservedRequest = Readonly<{ method: string; path: string; metadataOnly?: boolean; patientId?: string | null; collectionRows?: number | null }>;
const PREFIX = '/api/ai/document-synthesis/';

export async function assertDocumentFlowRealRoutes(page: Page, info: TestInfo, options: Options): Promise<void> {
    const url = new URL(options.patientUrl);
    if (options.confirmedSyntheticSandbox !== true || url.protocol !== 'http:'
        || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || !/^\/patients\/[^/]+\/modules$/u.test(url.pathname) || url.username || url.password) {
        throw new Error('A loopback synthetic patient route and explicit sandbox confirmation are required');
    }
    const requests: ObservedRequest[] = [];
    const unexpectedWrites: string[] = [];
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];
    const consoleProblems: string[] = [];
    const observe = (request: Request) => {
        const requestUrl = new URL(request.url());
        if (!['http:', 'https:'].includes(requestUrl.protocol)) return;
        if (requestUrl.origin !== url.origin) { externalRequests.push(requestUrl.origin); return; }
        const method = request.method(); const path = requestUrl.pathname;
        if (!path.startsWith('/api/')) return;
        const collection = (method === 'POST' && path === '/api/attachments') || (method === 'DELETE' && /^\/api\/attachments\/[^/]+$/u.test(path))
            ? (request.postDataJSON() as { expectedCollection?: unknown } | null)?.expectedCollection : undefined;
        const collectionRows = collection === undefined ? undefined : Array.isArray(collection) ? collection.length : null;
        requests.push({ method, path, ...(method === 'GET' && ['/api/attachments', '/api/observations'].includes(path)
            ? { patientId: requestUrl.searchParams.get('patientId') } : {}), ...(method === 'GET' && path === '/api/attachments'
            ? { metadataOnly: requestUrl.searchParams.get('metadata') === 'true' } : {}),
            ...(collectionRows !== undefined ? { collectionRows } : {}) });
        if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return;
        if (scopedNotesOpenInput(request, url.pathname.split('/')[2], url.origin)) return;
        const attachmentWrite = (method === 'POST' && path === '/api/attachments')
            || (method === 'DELETE' && /^\/api\/attachments\/[^/]+$/u.test(path));
        const settings = method === 'POST' && path === '/api/settings' ? request.postDataJSON() : null;
        const shellPreference = settings?.key === 'uiReduceTransparency' && settings.value === false
            && Object.keys(settings).sort().join(',') === 'key,value';
        if (!attachmentWrite && !shellPreference) unexpectedWrites.push(`${method} ${path}`);
    };
    const onPageError = () => { pageErrors.push('pageerror'); };
    const onConsole = (message: { type(): string; text(): string }) => {
        if (['error', 'warning'].includes(message.type())) consoleProblems.push(`${message.type()}: ${message.text().slice(0, 400)}`);
    };
    page.on('request', observe); page.on('pageerror', onPageError); page.on('console', onConsole);
    const docs = page.getByTestId('patient-documents');
    const rows = docs.locator('[data-document-id]');
    const synthesisCalls = () => requests.filter((item) => item.path.startsWith(PREFIX) && item.method === 'POST');
    const writes = (method: string) => requests.filter((item) => item.method === method && item.path.startsWith('/api/attachments'));
    const detailReads = () => requests.filter((item) => item.method === 'GET' && /^\/api\/attachments\/[^/]+$/u.test(item.path));
    const assertScopedMetadataReads = () => {
        const lists = requests.filter((item) => item.method === 'GET' && item.path === '/api/attachments');
        expect(lists.length, 'The page must actually read its attachment lists').toBeGreaterThan(0);
        expect(lists.every((item) => item.metadataOnly), 'Attachment lists must omit original file data').toBe(true);
        const patientLists = requests.filter((item) => item.patientId !== undefined);
        expect(patientLists.every((item) => item.patientId === url.pathname.split('/')[2]),
            'Patient lists must not download another patient’s records for client filtering').toBe(true);
    };
    const openDocuments = async () => {
        await openPatientSection(page, 'documenti');
        await expect(docs).toBeVisible();
        await expect(docs.locator('[data-document-area="list"]')).toHaveAttribute('aria-busy', 'false');
    };
    const verifyHealth = async () => {
        await expect(page).toHaveURL(new RegExp(`/patients/[^/]+/modules(?:#documenti)?$`));
        await expect(page).toHaveTitle(options.expectedPageTitle);
        await expect(docs.getByRole('button', { name: 'Carica documenti', exact: true })).toBeVisible();
        expect(await page.locator('nextjs-portal').evaluateAll((portals) => portals.some((node) => /Runtime Error|Build Error|Unhandled Runtime/u.test(node.textContent ?? '')))).toBe(false);
        expect(pageErrors).toEqual([]); expect(consoleProblems).toEqual([]);
        expect(unexpectedWrites).toEqual([]); expect(externalRequests).toEqual([]);
    };
    try {
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(url.href); await openDocuments();
        await expect(rows).toHaveCount(0); // Explicit fixture precondition; never delete unknown pre-existing files.
        await expect(docs.getByText('Nessun documento caricato.', { exact: false })).toBeVisible();
        expect(synthesisCalls()).toEqual([]);
        assertScopedMetadataReads(); expect(detailReads()).toEqual([]);
        await verifyHealth();
        await page.screenshot({ path: info.outputPath('document-flow-empty-desktop.png'), fullPage: false });

        const suffix = randomUUID();
        const names = [`synthetic-document-a-${suffix}.txt`, `synthetic-document-b-${suffix}.txt`];
        const files = names.map((name, index) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(`Documento di prova inventato ${index + 1}. La sfera è blu. Nessun dato personale o clinico reale.`) }));
        await docs.locator('input[type="file"]').setInputFiles(Array.from({ length: 11 }, (_, index) => ({ ...files[0], name: `synthetic-rejected-${index}.txt` })));
        await expect(docs.getByRole('alert')).toContainText('al massimo 10 file');
        expect(writes('POST')).toHaveLength(0);
        await docs.locator('input[type="file"]').setInputFiles(files);
        await expect(docs.getByRole('status').filter({ hasText: '2 allegati salvati' }), 'Both file writes must be acknowledged').toBeVisible().catch(error => {
            throw new Error(`Upload did not complete; observed attachment POSTs=${writes('POST').length}; pageErrors=${pageErrors.length}; consoleProblems=${consoleProblems.length}`, { cause: error });
        });
        await expect(rows).toHaveCount(2);
        expect(writes('POST')).toHaveLength(2);
        expect(writes('POST').map((item) => item.collectionRows)).toEqual([0, 1]);
        expect(synthesisCalls()).toEqual([]);
        for (const name of names) {
            const row = rows.filter({ has: page.getByRole('heading', { name, exact: true }) });
            await expect(row).toContainText('Caricato il');
            await expect(row.getByTestId('document-source-status')).toHaveText('Allegato salvato · testo non verificato in questa sessione');
        }
        await page.reload(); await openDocuments(); await expect(rows).toHaveCount(2);
        expect(writes('POST')).toHaveLength(2); expect(synthesisCalls()).toEqual([]);
        const first = rows.filter({ has: page.getByRole('heading', { name: names[0], exact: true }) });
        const second = rows.filter({ has: page.getByRole('heading', { name: names[1], exact: true }) });
        const firstId = await first.getAttribute('data-document-id');
        const secondId = await second.getAttribute('data-document-id');
        expect(firstId).toBeTruthy(); expect(secondId).toBeTruthy();
        assertScopedMetadataReads();
        expect(detailReads(), 'Upload and navigation must not download originals').toEqual([]);
        await first.getByRole('button', { name: `Visualizza ${names[0]}`, exact: true }).click();
        await expect(page.getByTestId('document-preview-text')).toHaveText(files[0].buffer.toString('utf8'));
        expect(detailReads().map((item) => item.path)).toEqual(['/api/attachments/' + firstId]);
        await expect(page.locator('iframe, object, embed')).toHaveCount(0);
        await page.getByRole('button', { name: 'Chiudi', exact: true }).click();
        await expect(page.getByTestId('document-viewer')).toHaveCount(0);
        await second.getByRole('button', { name: `Visualizza ${names[1]}`, exact: true }).click();
        await expect(page.getByTestId('document-preview-text')).toHaveText(files[1].buffer.toString('utf8'));
        expect(detailReads().map((item) => item.path)).toEqual([
            '/api/attachments/' + firstId, '/api/attachments/' + secondId,
        ]);
        expect(synthesisCalls()).toEqual([]);
        assertScopedMetadataReads();
        await page.setViewportSize({ width: 390, height: 844 });
        await docs.scrollIntoViewIfNeeded();
        expect(await docs.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        for (const button of await first.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await verifyHealth();
        await page.screenshot({ path: info.outputPath('document-flow-populated-mobile.png'), fullPage: false });

        const deleteRow = async (name: string, cancelFirst: boolean, expectedRows: number) => {
            const row = rows.filter({ has: page.getByRole('heading', { name, exact: true }) });
            const before = writes('DELETE').length;
            await openDocumentActions(page, name);
            await row.getByRole('menuitem', { name: `Elimina ${name}`, exact: true }).click();
            const dialog = page.getByRole('dialog', { name: `Eliminare il documento «${name}»?`, exact: true });
            if (cancelFirst) {
                await dialog.getByRole('button', { name: 'Annulla', exact: true }).click();
                await expect(row).toBeVisible(); expect(writes('DELETE')).toHaveLength(before);
                await openDocumentActions(page, name);
                await row.getByRole('menuitem', { name: `Elimina ${name}`, exact: true }).click();
            }
            await dialog.getByRole('button', { name: 'Elimina', exact: true }).click();
            await expect(row).toHaveCount(0); expect(writes('DELETE')).toHaveLength(before + 1);
            expect(writes('DELETE').at(-1)?.collectionRows, 'Delete carries the reviewed collection').toBe(expectedRows);
        };
        await deleteRow(names[0], true, 2);
        await page.reload(); await openDocuments(); await expect(rows).toHaveCount(1);
        await expect(rows.getByRole('heading', { name: names[1], exact: true })).toBeVisible();
        await deleteRow(names[1], false, 1);
        await expect(docs.getByText('Nessun documento caricato.', { exact: false })).toBeVisible();
        await verifyHealth();
    } finally {
        await info.attach('document-flow-observed-requests', { body: Buffer.from(JSON.stringify({ requests, unexpectedWrites, externalRequests, pageErrors, consoleProblems }, null, 2)), contentType: 'application/json' });
        page.off('request', observe); page.off('pageerror', onPageError); page.off('console', onConsole);
    }
}
