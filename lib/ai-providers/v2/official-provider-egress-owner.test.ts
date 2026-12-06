import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCES = ['app', 'components', 'lib', 'scripts'];

function productionFiles(directory: string): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : productionFiles(target);
        return /\.(?:ts|tsx|mjs|cjs|js)$/u.test(entry.name) && !/\.test\.|test-support|\.spec\./u.test(entry.name) ? [target] : [];
    });
}
const files = SOURCES.flatMap((source) => productionFiles(path.join(ROOT, source)));
const users = (pattern: RegExp) => files.filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/')).sort();

test('un solo punto costruisce e invia una richiesta ai provider ufficiali', () => {
    assert.deepEqual(users(/(?<!function )\b(?:executeOpenAIResponsesV2|executeAnthropicMessagesV2|createOpenAIResponsesOfficialHttpsTransport|createAnthropicMessagesOfficialHttpsTransport)\(/u), [
        'lib/ai-providers/v2/official-provider-dispatch.ts',
    ]);
});

test('solo il confine di uscita e la sonda sintetica usano il punto di invio', () => {
    assert.deepEqual(users(/from '[./a-z0-9-]*official-provider-dispatch'/u), [
        'lib/ai-provider-egress/provider-egress-boundary.ts',
        'lib/ai-providers/v2/document-synthesis-cloud-probe-composition.ts',
    ]);
    assert.deepEqual(users(/(?<!function )\bcreateProviderEgressBoundary\(/u), ['lib/ai-provider-egress/provider-egress-host.ts']);
});
