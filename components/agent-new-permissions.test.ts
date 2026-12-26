import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as mandateContract from '../lib/agent-mandate-contract.ts';
import type { AgentRegistration } from '../lib/agent-registration-store.ts';
import { formatMandateExpiry } from '../lib/mandate-expiry.ts';
import * as chatChannels from '../packages/aip/src/desktop-chat-channel.ts';
import { find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

const kit: AgentRegistration = { id: 'kit-agent', name: 'Codex · Ambulatorio', templateRef: 'mandato-kit', lastRenewalAt: 1, expiresAt: Date.now() + 3_600_000, revokedAt: null, consented: true, addable: ['visita.proponi.controllo', 'visita.proponi.allergia'] };
const handPaired: AgentRegistration = { id: 'hand-agent', name: 'Agente di prova', templateRef: 'mandato-anthropic', lastRenewalAt: 1, expiresAt: Date.now() + 3_600_000, revokedAt: null, consented: true, addable: ['visita.proponi.allergia'] };
const complete: AgentRegistration = { ...handPaired, id: 'complete-agent', name: 'Agente completo', addable: [] };
const revoked: AgentRegistration = { ...complete, id: 'revoked-agent', name: 'Agente revocato', revokedAt: 2 };

type Extension = { id: string; operations: string[]; pin: string };

function invoke(node: TestNode, handler: string, event: unknown): void {
    const callback = node.props[handler];
    assert.ok(typeof callback === 'function');
    Reflect.apply(callback, null, [event]);
}

type Listed = { mandates?: object[]; pairings?: unknown[]; kitExpiresAt?: number; revocationStatus?: number };

function agentsPage(registrations: AgentRegistration[], extensionStatus = 200, { mandates = [], pairings = [], kitExpiresAt = Date.now() + 3_600_000, revocationStatus }: Listed = {}) {
    const sent: Extension[] = [], renewed: { id: string }[] = [], questions: string[] = [], revocations: unknown[] = [];
    let load = async () => {};
    const responses: Record<string, unknown> = {
        '/api/agent-mandates': mandates, '/api/agent-mandates/pairings': pairings, '/api/agent-mandates/local-kit/context': { count: 0 },
        '/api/agent-mandates/local-kit': { connected: true, active: true, cleanupPending: false, kitPath: '/tmp/kit-di-prova', kitPathConfigured: true,
            agentRef: kit.id, expiresAt: kitExpiresAt, lastRenewalAt: 1 },
    };
    const mounted = mountContract('app/settings/agenti/page.tsx', 'default', {
        imports: {
            '@/lib/agent-mandate-contract': mandateContract,
            '@/packages/aip/src/desktop-chat-channel': chatChannels,
            '@/lib/mandate-expiry': { formatMandateExpiry },
            '@/components/settings/settings-ui': { SETTINGS_INPUT_CLASS: 'fixture-input', SETTINGS_SECONDARY_BUTTON_CLASS: 'fixture-secondary' },
            '@/components/ui/confirm-dialog': { useConfirm: () => async ({ message }: { message: string }) => { questions.push(message); return { confirmed: revocationStatus !== undefined }; } },
            '@/lib/agent-mandate-client': {},
            '@/lib/hooks/effects/use-agent-settings-load': { useAgentSettingsLoad: (callback: () => Promise<void>) => { load = callback; } },
        },
        globals: {
            fetch: async (url: string, init?: { method?: string; body?: string }) => {
                if (init?.method === 'PATCH') {
                    assert.equal(url, '/api/agent-mandates/registrations');
                    const body: { id: string } = JSON.parse(init.body ?? '');
                    renewed.push(body);
                    registrations = registrations.map(agent => agent.id === body.id ? { ...agent, expiresAt: Date.now() + 86_400_000 } : agent);
                    return Response.json({});
                }
                if (init?.method === 'DELETE') {
                    assert.equal(url, '/api/agent-mandates');
                    revocations.push(JSON.parse(init.body ?? ''));
                    if (revocationStatus === 200) responses[url] = mandates.map(item => ({ ...item, revokedAt: 2 }));
                    return Response.json({ code: 'MANDATE_AGENTS_CHANGED' }, { status: revocationStatus ?? 500 });
                }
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
    return { sent, renewed, questions, revocations, section, rows, form, pin, authorize, outcome, async open() { await load(); },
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

test('«Rinnova ora» compare solo sull’app col mandato scaduto e manda il suo solo identificativo', async () => {
    const claude: AgentRegistration = { ...complete, id: 'claude-agent', name: 'Claude · Ambulatorio', expiresAt: null };
    const page = agentsPage([kit, complete, claude, { ...revoked, expiresAt: null }]);
    await page.open();
    const renewals = () => flatten(page.section('client')).filter(node => node.type === 'button' && String(node.props['aria-label']).startsWith('Rinnova'));
    assert.deepEqual(renewals().map(node => node.props['aria-label']), ['Rinnova ora Claude · Ambulatorio']);
    assert.match(text(page.section('client')), /Mandato da rinnovare/u);
    invoke(renewals()[0]!, 'onClick', {});
    await page.settled();
    assert.deepEqual(page.renewed, [{ id: claude.id }]);
    assert.deepEqual(page.outcome('client', 'status'), ['Mandato rinnovato.']);
    assert.deepEqual(renewals(), []);
});

test('il rinnovo del kit manda l’identificativo del kit', async () => {
    const page = agentsPage([kit, complete], 200, { kitExpiresAt: 1 });
    await page.open();
    invoke(find(page.section('codex-ambulatorio'), node => node.type === 'button' && text(node) === 'Rinnova ora'), 'onClick', {});
    await page.settled();
    assert.deepEqual(page.renewed, [{ id: kit.id }]);
});

test('un’app senza consenso all’invio non propone il rinnovo: dice di revocarla e ricollegarla', async () => {
    const old: AgentRegistration = { ...complete, id: 'old-agent', name: 'Agente senza consenso', expiresAt: null, consented: false };
    const page = agentsPage([old]);
    await page.open();
    assert.match(text(page.section('client')), /Manca il consenso all’invio dei dati\. Revoca l’app e ricollegala\./u);
    assert.deepEqual(flatten(page.section('client')).filter(node => node.type === 'button').map(node => node.props['aria-label']), ['Revoca Agente senza consenso']);

    const closed = agentsPage([{ ...old, revokedAt: 2 }]);
    await closed.open();
    assert.match(text(closed.section('client')), /Revocato/u);
    assert.doesNotMatch(text(closed.section('client')), /Manca il consenso/u);
});

const mandate = (id: string, provider: string, allowsClinicalEgress: boolean) => ({ id, provider, allowsClinicalEgress,
    operations: [...mandateContract.VISIT_OPERATIONS], revokedAt: null, expiresAt: Date.now() + 3_600_000 });

test('la revoca di un mandato nomina le app che ferma e manda proprio quelle', async () => {
    const mandates = [mandate('mandato-anthropic', 'anthropic', true)];
    const kitMandate = [mandate('mandato-kit', 'openai', true)];
    const elsewhere: AgentRegistration = { ...complete, id: 'other-agent', name: 'Agente altrove', templateRef: 'altro-mandato' };
    for (const [registrations, listed, question, agents] of [
        [[handPaired, complete, revoked, elsewhere, kit], mandates, 'Anthropic. Ferma anche: Agente di prova, Agente completo.', [handPaired.id, complete.id]],
        [[kit, handPaired], kitMandate, 'OpenAI. Ferma anche: Codex · Ambulatorio. I contesti verranno rimossi dal kit.', [kit.id]],
        [[revoked, elsewhere], mandates, 'Anthropic', []], [[], mandates, 'Anthropic', []],
    ] as const) for (const [revocationStatus, role, outcome] of [
        [200, 'status', 'Mandato revocato.'], [409, 'alert', 'Le app collegate sono cambiate. Premi «Aggiorna» e riprova.'],
    ] as const) {
        const page = agentsPage([...registrations], 200, { mandates: [...listed], revocationStatus });
        await page.open();
        invoke(find(page.section('mandati'), node => node.type === 'button'), 'onClick', {});
        await page.settled();
        assert.deepEqual(page.questions, [question]);
        assert.deepEqual(page.revocations, [{ id: listed[0]!.id, agents }]);
        assert.deepEqual(page.outcome('mandati', role), [outcome]);
        assert.equal(/Revocato/u.test(text(page.section('mandati'))), revocationStatus === 200);
    }
    const cancelled = agentsPage([complete], 200, { mandates });
    await cancelled.open();
    invoke(find(cancelled.section('mandati'), node => node.type === 'button'), 'onClick', {});
    await cancelled.settled();
    assert.deepEqual([cancelled.questions.length, cancelled.revocations], [1, []]);
});

test('l’approvazione propone solo mandati col consenso e nomina il fornitore di quello scelto', async () => {
    const page = agentsPage([], 200, {
        mandates: [mandate('senza-consenso', 'openai', false), mandate('mandato-openai', 'openai', true), mandate('mandato-anthropic', 'anthropic', true), mandate('mandato-locale', 'local', false)],
        pairings: [{ id: 'richiesta', name: 'Agente nuovo', code: 'ABCD1234', operations: ['visita.apri'] }],
    });
    await page.open();
    const choice = () => find(page.section('abbinamenti'), node => node.type === 'select');
    const recipient = () => flatten(page.section('abbinamenti')).filter(node => node.type === 'p').map(node => text(node).replace(/\s+/gu, ' ')).filter(line => line.includes('potrà inviare'));
    assert.deepEqual(flatten(choice()).filter(node => node.type === 'option').map(node => node.props.value), ['mandato-openai', 'mandato-anthropic', 'mandato-locale']);
    for (const [id, expected] of [
        ['mandato-anthropic', ['Agente nuovo potrà inviare documenti e trascrizioni a Anthropic .']],
        ['mandato-openai', ['Agente nuovo potrà inviare documenti e trascrizioni a OpenAI .']],
        ['mandato-locale', []],
    ] as const) {
        invoke(choice(), 'onChange', { target: { value: id } });
        assert.deepEqual(recipient(), expected);
    }
});
