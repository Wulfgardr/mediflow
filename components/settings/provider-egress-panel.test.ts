import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ORIGIN_NOTICES, RESTART_NOTICE } from '../../lib/ai-provider-egress/provider-egress-messages';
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

const PENDING = { revision: 'sha256_ricordata', providers: ['anthropic'] as const,
    controllerDeclaration: { legalBasis: 'Base ricordata', processorAgreement: 'Accordo ricordato', retention: 'Ritenzione ricordata', declaredAt: '2026-12-06T10:00:00.000Z' } };
const status = (origin: ProviderEgressStatus['origin']): ProviderEgressStatus => ({
    revision: 'sha256_sintetica', origin, controllerDeclaration: null, pending: origin === 'to_reconfirm' ? PENDING : null,
    functions: [{ functionId: 'dossier_step_entries', documents: 'synthetic_only', providers: [
        { provider: 'openai', enabled: false, model: 'gpt-6.2-astra', patientDocuments: false, credentialConfigured: true },
        { provider: 'anthropic', enabled: false, model: 'claude-opus-5-5', patientDocuments: false, credentialConfigured: false },
    ] }],
});
async function render(value: ProviderEgressStatus | null): Promise<string> {
    const { ProviderEgressFunctionCard } = await import('./provider-egress-panel');
    return renderToStaticMarkup(React.createElement(ProviderEgressFunctionCard, { status: value, busy: false, onToggle: () => undefined, onReconfirm: () => undefined }));
}

test('il medico legge che la scelta da riconfermare vale come spenta, rilegge cosa sta riconfermando e trova il gesto', async () => {
    const html = await render(status('to_reconfirm'));
    assert.ok(html.includes(ORIGIN_NOTICES.to_reconfirm ?? '\u0000'));
    assert.ok(html.includes('Scelta salvata: Anthropic acceso.'));
    assert.ok(html.includes('Base giuridica: Base ricordata. Accordo con il fornitore: Accordo ricordato. Ritenzione: Ritenzione ricordata.'));
    assert.ok(html.includes('>Riconferma</button>'));
    assert.equal(html.includes(RESTART_NOTICE), false);
    for (const origin of ['default', 'confirmed'] as const) {
        const plain = await render(status(origin));
        assert.equal(plain.includes('provider-egress-origin') || plain.includes('provider-egress-pending'), false, origin);
    }
    assert.ok((await render(null)).includes('Lettura in corso.'));
});

test('con un provider acceso il medico sa che dopo un riavvio va riconfermato', async () => {
    const on = status('confirmed');
    const html = await render({ ...on, functions: [{ ...on.functions[0], providers: [{ ...on.functions[0].providers[0], enabled: true }, on.functions[0].providers[1]] }] });
    assert.ok(html.includes(RESTART_NOTICE));
});
