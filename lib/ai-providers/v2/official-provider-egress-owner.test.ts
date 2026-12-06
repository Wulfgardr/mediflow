import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCES = ['app', 'components', 'lib', 'scripts', 'packages', 'tools'];
const DISPATCH = 'lib/ai-providers/v2/official-provider-dispatch.ts';
const DISPATCH_USERS = ['lib/ai-provider-egress/provider-egress-boundary.ts', 'lib/ai-providers/v2/document-synthesis-cloud-probe-composition.ts'];
const PROVIDER_HOSTS = /api\.openai\.com|api\.anthropic\.com/u;
const OFFICIAL_TRANSPORTS = ['lib/ai-providers/v2/anthropic-messages-official-transport.ts', 'lib/ai-providers/v2/openai-responses-official-transport.ts'];

const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, ROOT);
const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');

function productionFiles(directory: string): string[] {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : productionFiles(target);
        return /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/u.test(entry.name) && !/\.test\.|test-support|\.spec\./u.test(entry.name) ? [target] : [];
    });
}
const files = SOURCES.flatMap((source) => productionFiles(path.join(ROOT, source)));

function resolvedImports(file: string, text = fs.readFileSync(file, 'utf8')): string[] {
    return ts.preProcessFile(text, true, true).importedFiles.flatMap(({ fileName }) => {
        const resolved = ts.resolveModuleName(fileName, file, config.options, ts.sys).resolvedModule?.resolvedFileName;
        return resolved && !resolved.includes(`${path.sep}node_modules${path.sep}`) ? [relative(resolved)] : [];
    });
}
const importers = (target: string) => files.filter((file) => resolvedImports(file).includes(target)).map(relative).sort();

test('il punto di invio ai provider ufficiali si raggiunge solo dal confine di uscita e dalla sonda sintetica, con qualunque forma di import', () => {
    assert.deepEqual(importers(DISPATCH), DISPATCH_USERS,
        `Solo ${DISPATCH_USERS.join(' e ')} importano ${DISPATCH}: il contenuto preparato esce soltanto da createProviderEgressBoundary.`);
});

test('la risoluzione segue alias, import dinamici, require e riesportazioni come il progetto', () => {
    const probe = path.join(ROOT, 'lib/ai-providers/v2/probe-sintetica.ts');
    for (const source of [
        "import { executeOfficialProviderComposition } from '@/lib/ai-providers/v2/official-provider-dispatch';",
        "const dispatch = await import('@/lib/ai-providers/v2/official-provider-dispatch');",
        "const dispatch = require('./official-provider-dispatch');",
        "export * from '../../ai-providers/v2/official-provider-dispatch';",
        "import type { OfficialProviderSources } from './official-provider-dispatch.ts';",
    ]) assert.deepEqual(resolvedImports(probe, source), [DISPATCH], source);
});

test('un solo punto costruisce e invia una richiesta ai provider ufficiali', () => {
    const users = (pattern: RegExp) => files.filter((file) => pattern.test(fs.readFileSync(file, 'utf8'))).map(relative).sort();
    assert.deepEqual(users(/(?<!function )\b(?:executeOpenAIResponsesV2|executeAnthropicMessagesV2|createOpenAIResponsesOfficialHttpsTransport|createAnthropicMessagesOfficialHttpsTransport)\(/u),
        [DISPATCH], `Le richieste ai provider ufficiali si costruiscono solo in ${DISPATCH}.`);
    assert.deepEqual(users(PROVIDER_HOSTS), OFFICIAL_TRANSPORTS,
        `Gli indirizzi dei provider compaiono solo nei trasporti ufficiali, usati da ${DISPATCH}.`);
    assert.deepEqual(users(/(?<!function )\bcreateProviderEgressBoundary\(/u), ['lib/ai-provider-egress/provider-egress-host.ts']);
});
