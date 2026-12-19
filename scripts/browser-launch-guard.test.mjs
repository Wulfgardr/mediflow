import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { repositoryBrowserLaunchFindings, validateBrowserLaunchSource } from './browser-launch-guard.mjs';

const playwright = "import { chromium, defineConfig } from '@playwright/test';";
const secure = "import { isolatedChromeLaunch, secureBrowserUse, secureLaunch } from '../e2e/fixtures/secure-browser.ts';";
const lines = (source, fileName = 'scripts/fixture.mjs') => validateBrowserLaunchSource(source, fileName).map(issue => issue.line);
const kind = message => message.match(/^Il flag (--[\w-]+)/u)?.[1] ?? (message.startsWith('La configurazione Playwright') ? 'defineConfig' : message.split(' ')[0]);
const findings = source => validateBrowserLaunchSource(source, 'scripts/fixture.mjs').map(({ line, message }) => `${line} ${kind(message)}`);

test('rifiuta gli avvii che scavalcano la fixture sicura', () => {
    const source = [
        playwright,
        secure,
        'await chromium.launch({ headless: true });',
        'await chromium.launch();',
        'await chromium.launchPersistentContext(dir, { channel: "chrome", chromiumSandbox: true });',
        'await chromium.launch({ ...isolatedChromeLaunch(origin), args: [] });',
        'await chromium.launch({ channel: "chrome", ...isolatedChromeLaunch(origin) });',
        'await chromium.launch(secureLaunch(options));',
        'await chromium.launch(secureLaunch({ headless: true, ...extra }));',
        'await chromium.launch(secureLaunch({ ignoreDefaultArgs: true }));',
        'await chromium.connectOverCDP(endpoint);',
        'await chromium.launchServer({ headless: true });',
        'await chromium.launch(secureLaunch?.({ headless: true }));',
    ].join('\n');
    assert.deepEqual(lines(source), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    assert.ok(validateBrowserLaunchSource(source, 'scripts/fixture.mjs').every(issue => issue.message.includes('e2e/fixtures/secure-browser.ts')));
});

test('rifiuta sandbox spenta, flag pericolosi e launchOptions scritte a mano', () => {
    assert.deepEqual(findings([
        playwright,
        secure,
        'await chromium.launch(secureLaunch({ args: ["--no-sandbox"] }));',
        'await chromium.launch(secureLaunch({ chromiumSandbox: false }));',
        'const flag = `--proxy-server=${proxy}`;',
        'test.use({ launchOptions: { ...secureBrowserUse.launchOptions, args: ["--use-fake-device-for-media-stream"] } });',
        'test.use({ launchOptions });',
        'export default defineConfig({ use: { baseURL } });',
        'await chromium.launch(secureLaunch({ chromiumSandbox }));',
    ].join('\n')), ['3 --no-sandbox', '4 chromiumSandbox', '5 --proxy-server', '6 launchOptions', '7 launchOptions', '8 defineConfig', '9 chromiumSandbox']);
});

test('elenca in ordine di posizione le segnalazioni combinate sulla stessa riga', () => {
    const source = [
        playwright,
        'export default defineConfig({ use: { launchOptions: { chromiumSandbox: false, args: ["--no-sandbox", "--host-resolver-rules=MAP * 127.0.0.1"] } } });',
        'await chromium.launch({ chromiumSandbox: false, proxy: { server: "http://127.0.0.1:1" }, args: ["--disable-setuid-sandbox"] });',
        'await chromium.connectOverCDP(endpoint); await chromium.launch(secureLaunch({ ignoreDefaultArgs: true, args: [`--proxy-server=${proxy}`] }));',
    ].join('\n');
    assert.deepEqual(findings(source), [
        '2 defineConfig', '2 launchOptions', '2 chromiumSandbox', '2 --no-sandbox', '2 --host-resolver-rules',
        '3 launch', '3 chromiumSandbox', '3 --disable-setuid-sandbox',
        '4 connectOverCDP', '4 launch', '4 --proxy-server',
    ]);
    assert.ok(validateBrowserLaunchSource(source, 'scripts/fixture.mjs').every(issue => issue.message.includes('e2e/fixtures/secure-browser.ts')));
});

test('riconosce i browser caricati con require, alias o passati da fuori', () => {
    assert.deepEqual(lines("const { chromium } = require(process.env.X || '@playwright/test');\nawait chromium.launch({ headless: true });"), [2]);
    assert.deepEqual(lines("const { chromium: c } = requireFromRoot('playwright');\nawait c.launch();"), [2]);
    assert.deepEqual(lines('export const open = browserType => browserType.launch({ headless: true });'), [1]);
    assert.deepEqual(lines("import { chromium } from 'playwright';\nfunction secureLaunch(o) { return o; }\nawait chromium.launch(secureLaunch({ headless: true }));"), [3]);
    assert.deepEqual(lines(`${playwright}\nimport { secureLaunch } from './secure-browser';\nawait chromium.launch(secureLaunch({ headless: true }));`), [3]);
});

test('ammette le vie condivise e ignora i file che non usano browser', () => {
    assert.deepEqual(lines([
        playwright,
        secure,
        'await chromium.launch(secureLaunch({ headless: true, executablePath: process.env.X || undefined }));',
        'await chromium.launch(isolatedChromeLaunch(origin));',
        'await chromium.launch({ ...isolatedChromeLaunch(origin), channel: process.env.CI ? undefined : "chrome" });',
        'await chromium.launchPersistentContext(dir, secureLaunch({ channel: "chrome", chromiumSandbox: true, viewport: { width: 1, height: 1 } }));',
        'test.use({ launchOptions: secureLaunch({ args: ["--use-fake-device-for-media-stream"] }) });',
        'export default defineConfig({ use: { ...secureBrowserUse, baseURL } });',
        'const meta = { chromiumSandbox: true };',
    ].join('\n')), []);
    assert.deepEqual(lines("import { chromium } from '@playwright/test';\nconst { isolatedChromeLaunch } = await import('../e2e/fixtures/secure-browser.ts');\nawait chromium.launch(isolatedChromeLaunch(origin));"), []);
    assert.deepEqual(lines("import { chromium } from '@playwright/test';\nimport { secureLaunch } from './secure-browser';\nawait chromium.launch(secureLaunch({}));", 'e2e/fixtures/browser-zoom.ts'), []);
    assert.deepEqual(lines("windows.launch(nodeArgs);\nconst flags = ['--no-sandbox'];\nserver.connect(transport);"), []);
    assert.deepEqual(lines("import { chromium } from '@playwright/test';\nconst x = { args: ['--proxy-server=http://127.0.0.1:1'], chromiumSandbox: false };", 'e2e/fixtures/secure-browser.ts'), []);
});

test('la scansione del repository legge i file tracciati e quelli nuovi, non le dipendenze', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-browser-guard-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '--quiet');
    for (const directory of ['e2e/fixtures', 'scripts', 'node_modules/pkg']) mkdirSync(path.join(root, directory), { recursive: true });
    writeFileSync(path.join(root, 'e2e/fixtures/secure-browser.ts'), 'export const secureLaunch = o => o;');
    writeFileSync(path.join(root, 'scripts/good.mjs'), `${playwright}\n${secure}\nawait chromium.launch(secureLaunch({ headless: true }));`);
    writeFileSync(path.join(root, 'scripts/tracked.mjs'), `${playwright}\nawait chromium.launch();`);
    writeFileSync(path.join(root, 'node_modules/pkg/index.mjs'), `${playwright}\nawait chromium.launch();`);
    git('add', 'e2e', 'scripts/good.mjs', 'scripts/tracked.mjs');
    writeFileSync(path.join(root, 'scripts/new.mjs'), `${playwright}\nawait chromium.launch({ headless: true });`);
    assert.deepEqual(repositoryBrowserLaunchFindings(root).map(({ file, line }) => `${file}:${line}`).sort(),
        ['scripts/new.mjs:2', 'scripts/tracked.mjs:2']);
});
