import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as mandateContract from '../lib/agent-mandate-contract.ts';
import type { AgentRegistration } from '../lib/agent-registration-store.ts';
import { formatMandateExpiry } from '../lib/mandate-expiry.ts';
import * as chatChannels from '../packages/aip/src/desktop-chat-channel.ts';
import { find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

const kit: AgentRegistration = { id: 'kit-agent', name: 'Codex · Ambulatorio', lastRenewalAt: 1, revokedAt: null, addable: ['visita.proponi.controllo', 'visita.proponi.allergia'] };
const handPaired: AgentRegistration = { id: 'hand-agent', name: 'Agente di prova', lastRenewalAt: 1, revokedAt: null, addable: ['visita.proponi.allergia'] };
const complete: AgentRegistration = { ...handPaired, id: 'complete-agent', name: 'Agente completo', addable: [] };
const revoked: AgentRegistration = { ...complete, id: 'revoked-agent', name: 'Agente revocato', revokedAt: 2 };

type Extension = { id: string; operations: string[]; pin: string };

function invoke(node: TestNode, handler: string, event: unknown): void {
    const callback = node.props[handler];
    assert.ok(typeof callback === 'function');
    Reflect.apply(callback, null, [event]);
}

function agentsPage(registrations: AgentRegistration[], extensionStatus = 200) {
    const sent: Extension[] = [];
    let load = async () => {};
    const responses: Record<string, unknown> = {
        '/api/agent-mandates': [], '/api/agent-mandates/pairings': [], '/api/agent-mandates/local-kit/context': { count: 0 },
        '/api/agent-mandates/local-kit': { connected: true, active: true, cleanupPending: false, kitPath: '/tmp/kit-di-prova', kitPathConfigured: true,
            agentRef: kit.id, expiresAt: Date.now() + 3_600_000, lastRenewalAt: 1 },
    };
    const mounted = mountContract('app/settings/agenti/page.tsx', 'default', {
        imports: {
            '@/lib/agent-mandate-contract': mandateContract,
            '@/packages/aip/src/desktop-chat-channel': chatChannels,
            '@/lib/mandate-expiry': { formatMandateExpiry },
            '@/components/settings/settings-ui': { SETTINGS_INPUT_CLASS: 'fixture-input', SETTINGS_SECONDARY_BUTTON_CLASS: 'fixture-secondary' },
            '@/components/ui/confirm-dialog': { useConfirm: () => async () => ({ confirmed: false }) },
            '@/lib/agent-mandate-client': {},
            '@/lib/hooks/effects/use-agent-settings-load': { useAgentSettingsLoad: (callback: () => Promise<void>) => { load = callback; } },
        },
        globals: {
            fetch: async (url: string, init?: { method?: string; body?: string }) => {
                if (init?.method !== 'POST') return Response.json(url === '/api/agent-mandates/registrations' ? registrations : responses[url]);
                assert.equal(url, '/api/agent-mandates/registrations');
                const body: Extension = JSON.parse(init.body ?? '');
                sent.push(body);
                if (extensionStatus === 200) registrations = registrations.map(agent => agent.id === body.id ? { ...agent, addable: [] } : agent);
                return Response.json({}, { status: extensionStatus });
            },
        },
    });
    const page = () => mounted.render();
    const section = (id: string) => find(page(), node => node.type === 'section' && node.props.id === id);
    const rows = (id: string) => flatten(section(id)).filter(node => node.type === 'summary' && text(node).startsWith('Nuovi permessi'));
    const form = (id: string) => find(find(section(id), node => node.type === 'details' && text(node).includes('Nuovi permessi')), node => node.type === 'form');
    const pin = (id: string) => find(form(id), node => node.type === 'input');
    const authorize = (id: string) => find(form(id), node => node.type === 'button' && node.props.type === 'submit');
    const outcome = (id: string, role: string) => flatten(section(id)).filter(node => node.props.role === role).map(node => text(node));
    page();
    return { sent, section, rows, form, pin, authorize, outcome, async open() { await load(); },
        submit(id: string, value: string) {
            invoke(pin(id), 'onChange', { target: { value } });
            invoke(form(id), 'onSubmit', { preventDefault() {} });
        },
        settled: () => new Promise(resolve => setTimeout(resolve, 5)) };
}

const labels = (nodes: TestNode[]) => nodes.map(node => text(node).replace(/\s+/gu, ' ').trim());

test('i nuovi permessi compaiono una volta per agente e mancano quando non c’è nulla da aggiungere', async () => {
    const page = agentsPage([kit, handPaired, complete, revoked]);
    await page.open();
    assert.deepEqual(labels(page.rows('codex-ambulatorio')), ['Nuovi permessi: proporre controlli, proporre allergie']);
    assert.deepEqual(labels(page.rows('client')), ['Nuovi permessi: proporre allergie']);

    const updated = agentsPage([{ ...kit, addable: [] }, complete, revoked]);
    await updated.open();
    assert.deepEqual(updated.rows('codex-ambulatorio'), []);
    assert.deepEqual(updated.rows('client'), []);
});

test('il gesto invia i permessi mostrati, svuota il PIN e chiude la riga dello stesso agente', async () => {
    const page = agentsPage([kit, handPaired]);
    await page.open();
    assert.match(text(page.form('codex-ambulatorio')), /PIN per Codex · Ambulatorio/u);
    assert.match(text(page.form('codex-ambulatorio')), /Valgono dalla prossima visita\. L’accesso si rinnova per 24 ore\./u);
    assert.equal(page.authorize('codex-ambulatorio').props.disabled, true);
    invoke(page.pin('codex-ambulatorio'), 'onChange', { target: { value: '2468' } });
    assert.equal(page.authorize('codex-ambulatorio').props.disabled, false);

    page.submit('codex-ambulatorio', '2468');
    assert.equal(page.pin('codex-ambulatorio').props.value, '');
    assert.equal(page.authorize('codex-ambulatorio').props.disabled, true);
    assert.equal(text(page.authorize('codex-ambulatorio')), 'Autorizzazione…');
    assert.equal(text(page.authorize('client')), 'Autorizza');
    await page.settled();
    assert.deepEqual(page.sent, [{ id: kit.id, operations: kit.addable, pin: '2468' }]);
    assert.deepEqual(page.rows('codex-ambulatorio'), []);
    assert.deepEqual(page.outcome('codex-ambulatorio', 'status'), ['Permessi aggiunti.']);
    assert.equal(page.rows('client').length, 1);

    page.submit('client', '1357');
    await page.settled();
    assert.deepEqual(page.sent[1], { id: handPaired.id, operations: ['visita.proponi.allergia'], pin: '1357' });
    assert.deepEqual(page.outcome('client', 'status'), ['Permessi aggiunti.']);
    assert.deepEqual(page.outcome('codex-ambulatorio', 'status'), []);
});

test('un rifiuto lascia la riga, senza PIN, e lo dice accanto all’agente', async () => {
    const page = agentsPage([kit, handPaired], 403);
    await page.open();
    page.submit('client', '2468');
    await page.settled();
    assert.deepEqual(page.outcome('client', 'alert'), ['Operazione non riuscita. Riprova.']);
    assert.equal(page.pin('client').props.value, '');
    assert.equal(page.rows('client').length, 1);
    assert.deepEqual(page.outcome('codex-ambulatorio', 'alert'), []);
});
