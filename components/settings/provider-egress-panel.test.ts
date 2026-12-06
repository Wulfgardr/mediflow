import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ORIGIN_NOTICES } from '../../lib/ai-provider-egress/provider-egress-messages';
import type { ProviderEgressStatus } from '../../lib/ai-provider-egress/provider-egress-browser';

type LoadHook = (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { load: LoadHook }) => void };
registerHooks({
    load(url, context, nextLoad) {
        if (url.endsWith('.module.css')) {
            return { format: 'commonjs', shortCircuit: true, source: 'const names = new Proxy({}, { get: (_target, key) => String(key) }); module.exports = { __esModule: true, default: names };' };
        }
        return nextLoad(url, context);
    },
});

const status = (origin: ProviderEgressStatus['origin']): ProviderEgressStatus => ({
    revision: 'sha256_sintetica', origin, controllerDeclaration: null,
    functions: [{ functionId: 'dossier_step_entries', documents: 'synthetic_only', providers: [
        { provider: 'openai', enabled: false, model: 'gpt-6.2-astra', patientDocuments: false, credentialConfigured: true },
        { provider: 'anthropic', enabled: false, model: 'claude-opus-5-5', patientDocuments: false, credentialConfigured: false },
    ] }],
});
async function render(value: ProviderEgressStatus | null): Promise<string> {
    const { ProviderEgressFunctionCard } = await import('./provider-egress-panel');
    return renderToStaticMarkup(React.createElement(ProviderEgressFunctionCard, { status: value, busy: false, onToggle: () => undefined }));
}

test('il medico legge che le impostazioni non autentiche o ripristinate valgono come spente', async () => {
    for (const origin of ['unattested', 'restored'] as const) {
        const html = await render(status(origin));
        assert.ok(html.includes('data-testid="provider-egress-origin"'), origin);
        assert.ok(html.includes(ORIGIN_NOTICES[origin] ?? '\u0000'), origin);
    }
    for (const origin of ['default', 'authentic'] as const) assert.equal((await render(status(origin))).includes('provider-egress-origin'), false, origin);
    assert.ok((await render(null)).includes('Lettura in corso.'));
});
