import { after, before, test } from 'node:test';
import { chromium, expect, type Browser } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../../e2e/fixtures/secure-browser';

let browser: Browser;
let script: string;
before(async () => {
    const bundle = await build({
        stdin: { contents: `import React, { lazy, Suspense } from 'react';import {createRoot} from 'react-dom/client';
import {PrivacyProvider} from './components/privacy-provider';
import {RuntimeTwinDesignProvider} from './components/runtime-twin-design';
import {Kree8WorkspaceShell} from './components/kree8/kree8-workspace-shell';
import {CollapsibleSection} from './components/kree8/collapsible-section';
import {MountOnSectionOpen} from './components/kree8/section-opened';
import {Disclosure} from './components/disclosure';
const Archivio = lazy(() => new Promise(resolve => setTimeout(() => resolve({ default: () => <div><section id="document-synthesis" className="solo-da-ancora"><h3>Sintesi documenti</h3></section><Disclosure id="document-insights" title="Sintesi archiviate"><p>Sintesi sintetica</p></Disclosure></div> }), 50)));
const shell = <Kree8WorkspaceShell variant="clinical" eyebrow="Scheda" title="Paziente sintetico" subtitle="" backHref="/" backLabel="Pazienti" patientDetails={{}} navItems={[{href:'#quadro',label:'Quadro'},{href:'#documenti',label:'Documenti'}]}>
<section id="quadro"><h3>Quadro</h3></section>
<CollapsibleSection id="documenti" keepMounted title="Archivio documenti"><p>Conteggio file</p><MountOnSectionOpen anchors={['document-synthesis', 'document-insights']}><Suspense fallback={null}><Archivio /></Suspense></MountOnSectionOpen></CollapsibleSection>
</Kree8WorkspaceShell>;
const folder = new URLSearchParams(location.search).has('folder');
createRoot(document.getElementById('root')).render(<PrivacyProvider>{folder ? <RuntimeTwinDesignProvider>{shell}</RuntimeTwinDesignProvider> : shell}</PrivacyProvider>);`, resolveDir: process.cwd(), loader: 'tsx' },
        bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser', format: 'iife',
        plugins: [{ name: 'pathname', setup(b) { b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'pathname', namespace: 'fixture' })); b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: "export const usePathname=()=>'/patients/synthetic/modules';export const useRouter=()=>({push(){},replace(){},back(){},refresh(){},prefetch(){}});" })); } }],
        jsx: 'automatic', loader: { '.css': 'empty' },
        define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => { await browser?.close(); });

for (const layout of [{ name: 'a cartelle', query: '?folder' }, { name: 'a scorrimento', query: '' }]) {
    test(`il deep-link a una sintesi apre la sezione documenti mai aperta (${layout.name})`, { timeout: 15_000 }, async t => {
        const page = await browser.newPage();
        page.setDefaultTimeout(3000);
        t.after(() => page.close());
        await page.route('http://127.0.0.1/**', route => route.fulfill({ contentType: 'text/html', body: `<style>.solo-da-ancora:not(:target){display:none}</style><div id="root"></div><script>${script}</script>` }));
        await page.goto(`http://127.0.0.1/${layout.query}`);
        await expect(page.getByText('Conteggio file')).toBeAttached();
        await expect(page.locator('#document-insights')).toHaveCount(0);
        await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.location.hash = 'document-synthesis'; });
        if (layout.query) await expect(page.locator('main')).toHaveAttribute('data-folder-section', 'documenti');
        await expect(page.getByRole('heading', { name: 'Sintesi documenti' })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Sintesi documenti' })).toBeFocused();
        await page.evaluate(() => { window.location.hash = 'document-insights'; });
        await expect(page.getByText('Sintesi sintetica')).toBeVisible();
        await expect(page.locator('#document-insights [data-disclosure-control]')).toBeFocused();
    });
}
