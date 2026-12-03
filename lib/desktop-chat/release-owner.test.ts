import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { resolve, retire } from '../security/web-auth-lifecycle-owner-adapter';
import { issueSyntheticWebSessionContext, retireSyntheticWebSession } from '../security/web-auth-lifecycle-owner-test-fixture';
import { openDesktopChatTab } from './release-owner';
import { CONFIRMATION_MS, WEB_IDLE_MS, type ClinicalProjection, type DesktopRecipient, type ReleaseRequest } from './release-contract';

const claude = { host: 'claude_desktop', provider: 'anthropic' } as const;
const codex = { host: 'chatgpt_codex_local', provider: 'openai' } as const;
let sequence = 0;

function fixture(t: TestContext, label = 'A', shared?: ReturnType<typeof issueSyntheticWebSessionContext>) {
    const user = 'synthetic-desktop-' + ++sequence;
    const current = shared ?? issueSyntheticWebSessionContext({ id: user, username: user, role: 'admin' }, user);
    if (!shared) t.after(() => retireSyntheticWebSession(current.session));
    const lifetime = new AbortController();
    const selection = { patientId: 'patient-' + label, visitId: 'visit-' + label, archiveGeneration: 'archive-' + label, selectionEpoch: 0 };
    const demographics = label === 'A' ? { given: 'Nome Alfa', family: 'Cognome Sintetico A', birth: '1971-02-01' }
        : { given: 'Nome Beta', family: 'Cognome Sintetico B', birth: '1997-11-30' };
    const people = ['first-' + label, 'second-' + label];
    const reporters = people.map(personId => ({ role: 'caregiver', personId }));
    const clinical = [
        { kind: 'patient_fact', subjectId: selection.patientId, factId: 'dx-' + label, reporters, dayOffset: -3,
            value: { kind: 'diagnosis', icd11: 'BA00', status: 'absent' } },
        { kind: 'patient_fact', subjectId: selection.patientId, factId: 'rx-' + label, reporters: [], dayOffset: -1,
            value: { kind: 'therapy', atc: 'A10BA02', status: 'stopped', dose: 500, unit: 'mg' } },
        { kind: 'patient_fact', subjectId: selection.patientId, factId: 'obs-' + label, reporters: [], dayOffset: 0,
            value: { kind: 'measurement', loinc: '8480-6', value: 126, unit: 'mm[Hg]' } },
    ];
    const segments = [...clinical, ...(['tangent', 'third_party', 'interruption', 'phone_call', 'unrepresented'] as const)
            .map(kind => ({ kind, text: kind + ' ' + Object.values(demographics).join(' ') })),
    ];
    const source = { operation: 'history', selection: { ...selection }, sourceId: 'record-' + label, revision: 'local-rev-' + label, segments };
    const state = { allowed: true, revision: source.revision, load: async (_signal: AbortSignal): Promise<unknown> => source };
    const tabId = 'tab-' + label;
    const authority = {
        readSelection: () => selection,
        permits: (scope: ReleaseRequest) => state.allowed && scope.sourceId === source.sourceId && scope.requestId === 'turn-' + label,
        readRevision: () => state.revision,
        readSource: (_scope: ReleaseRequest, signal: AbortSignal) => state.load(signal),
        catalogContains: (system: string, code: string) => (system === 'ICD-11' && code === 'BA00') || (system === 'ATC' && code === 'A10BA02'),
    };
    const login = resolve(current.session.id, current.controlId);
    assert(login.status === 'active');
    const webSession = login.projection;
    const tab = openDesktopChatTab(webSession, tabId, lifetime.signal, authority);
    t.after(tab.close);
    function bind(recipient: DesktopRecipient = claude, overrides: Partial<ReleaseRequest> = {}) {
        const channel = new AbortController();
        const input: ReleaseRequest = { operation: 'history', requestId: 'turn-' + label,
            returnType: 'visit_note', sourceId: source.sourceId, recipient, ...overrides };
        return { ...tab.bind(input, channel.signal), channel, input };
    }
    return { current, webSession, demographics, clinical, tab, tabId, authority, bind, state, selection, lifetime, source, people, reporters };
}

type Binding = ReturnType<ReturnType<typeof fixture>['bind']>;
async function deliver(binding: Binding) {
    const preview = await binding.web.prepare();
    assert.equal(binding.web.confirm(preview.sha256), true);
    const bytes = binding.port.consume();
    assert(bytes);
    assert.equal(bytes.toString('utf8'), preview.json);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), preview.sha256);
    return JSON.parse(preview.json) as ClinicalProjection;
}

function proposal(p: ClinicalProjection) {
    return { version: 1, type: p.returnType, patient: p.patient, source: p.source, revision: p.revision,
        action: 'refine', draftRevision: 0, items: p.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'history' } })) };
}

test('two patients and tabs in one Web session and both recipients see identical allowed clinical fields with disjoint references', async t => {
    const first = fixture(t);
    const second = fixture(t, 'B', first.current);
    const sets = new Set<string>();
    const normalized = [];
    for (const local of [first, second]) {
        for (const recipient of [claude, codex]) {
            const binding = local.bind(recipient);
            const p = await deliver(binding);
            const refs = [p.patient, p.source, p.revision, ...p.facts.map(f => f.fact), ...p.facts[0].reporters.map(r => r.alias)];
            for (const ref of refs) { assert.match(ref, /^[a-f0-9]{32}$/u); assert(!sets.has(ref)); sets.add(ref); }
            const json = JSON.stringify(p);
            for (const privateValue of [local.source.sourceId, local.source.revision, ...local.people, ...Object.values(local.demographics), ...Object.values(local.selection).filter(v => typeof v === 'string'),
                ...local.source.segments.flatMap(s => 'text' in s ? [s.text] : [])]) assert(!json.includes(privateValue));
            normalized.push(JSON.stringify(p, (_key, v) => refs.includes(v) ? '<alias>' : v));
            assert.equal(p.coverage, 'partial');
            assert.deepEqual(p.facts.map(f => [f.dayOffset, f.value]), local.clinical.map(s => [s.dayOffset, s.value]));
        }
    }
    assert.equal(new Set(normalized).size, 1);
});

test('one consent authorizes exactly the displayed bytes for the individual host and request', async t => {
    const f = fixture(t);
    const a = f.bind(claude), b = f.bind(codex);
    const [preview, other] = await Promise.all([a.web.prepare(), b.web.prepare()]);
    assert.deepEqual(preview.recipient, claude);
    assert.equal(b.web.confirm(preview.sha256), false);
    assert.equal(a.port.consume(), null);
    assert.equal(a.web.confirm(preview.sha256), true);
    assert.equal(b.port.consume(), null);
    const concurrent = await Promise.all([0, 1].map(() => Promise.resolve().then(a.port.consume)));
    const sent = concurrent.filter(bytes => bytes !== null);
    assert.equal(sent.length, 1, 'one external delivery per consent');
    assert.equal(sent[0].toString('utf8'), preview.json);
    assert.equal(a.web.confirm(preview.sha256), false);
    assert.equal(b.web.confirm(other.sha256), true);
    f.state.allowed = false;
    assert.equal(b.port.consume(), null);
    f.state.allowed = true;
    assert.equal(b.port.consume(), null);
    const denied = f.bind(codex, { requestId: 'other-turn' });
    await assert.rejects(denied.web.prepare, /^Error: desktop_chat_unavailable$/u);
    assert.throws(() => f.bind({ ...codex, provider: 'anthropic' } as unknown as DesktopRecipient));
});

test('only the selected local source contributes typed facts of the requested section', async t => {
    const f = fixture(t);
    const first = f.clinical[0];
    const observation = f.clinical[2];
    const therapy = f.clinical[1];
    const invalid = [
        { ...f.source, sourceId: 'foreign' }, { ...f.source, selection: { ...f.selection, patientId: 'foreign' } },
        { ...f.source, operation: 'document' }, { ...f.source, revision: 'changed' },
        ...[
            { ...first, subjectId: 'foreign' }, { ...first, reporters: [f.reporters[0], f.reporters[0]] },
            { ...first, value: { ...first.value, icd11: 'ZZ99' } },
            { ...first, value: { ...first.value, note: 'untyped sample' } }, { kind: 'narrative', text: 'sample' },
            { ...therapy, value: { ...therapy.value, atc: 'Z99ZZ99' } }, { ...therapy, value: { ...therapy.value, unit: null } },
            { ...observation, value: { ...observation.value, unit: '%' } }, { ...observation, value: { ...observation.value, value: 401 } },
            { ...observation, value: { ...observation.value, value: 110.12345 } },
        ].map(segment => ({ ...f.source, segments: [segment] })),
        { ...f.source, segments: [first, first] },
    ];
    for (const sample of invalid) {
        f.state.load = async () => sample;
        const b = f.bind();
        await assert.rejects(b.web.prepare, /^Error: desktop_chat_unavailable$/u);
        assert.equal(b.port.consume(), null);
    }
    f.state.load = async () => ({ ...f.source, operation: 'measurements' });
    await assert.rejects(f.bind(claude, { operation: 'measurements' }).web.prepare, /desktop_chat_unavailable/u);
});

test('each return slot is bound to the exact source, revision, patient, fact, role and person', async t => {
    const f = fixture(t);
    const b = f.bind();
    const p = await deliver(b), a = proposal(p);
    const other = await deliver(f.bind(codex));
    const foreign = proposal(other);
    const [first, second] = a.items[0].reporters;
    const slots = (reporters: typeof a.items[0]['reporters']) => [{ ...a.items[0], reporters }, ...a.items.slice(1)];
    for (const wire of [
        '{', '{}', '{"unexpected":[[[[[[]]]]]]}', JSON.stringify(a).replace('"version":1', '"version":0,"version":1'),
        ...[foreign, { ...a, type: 'diagnosis' }, { ...a, patient: other.patient }, { ...a, source: other.source },
            { ...a, revision: other.revision }, { ...a, items: a.items.slice(1) }, { ...a, items: [...a.items, a.items[0]] },
            { ...a, items: [...a.items].reverse() }, { ...a, items: slots([second, first]) }, { ...a, items: slots([first, first]) },
            { ...a, items: slots([first]) }, { ...a, items: slots([{ ...first, role: 'clinician' }, second]) },
            { ...a, items: slots([{ ...first, alias: '0'.repeat(32) }, second]) },
            { ...a, items: slots(foreign.items[0].reporters) }, { ...a, items: [{ ...a.items[0], text: 'free' }, ...a.items.slice(1)] },
            { ...a, extra: 'arbitrary text' }, { ...a, draftRevision: 1 }, { ...a, action: 'persist' },
        ].map(candidate => JSON.stringify(candidate)),
    ]) assert.equal(b.web.resolveReturn(wire), null);
    const valid = b.web.resolveReturn(JSON.stringify(a));
    assert.deepEqual(valid?.patientFacts[0].reporters, f.reporters);
    valid!.patientFacts[0].reporters.reverse();
    const finished = b.web.resolveReturn(JSON.stringify({ ...a, action: 'finish', draftRevision: 1 }));
    assert.deepEqual(finished?.patientFacts[0].reporters, f.reporters);
});

test('visit refinements replace the previous selection and isolate tangents and calls before local use', async t => {
    const f = fixture(t);
    const b = f.bind();
    const p = await deliver(b), a = proposal(p);
    const ids = f.clinical.map(s => s.factId);
    for (const [draftRevision, reason] of ['tangent', 'third_party', 'interruption', 'phone_call'].entries()) {
        const wire = JSON.stringify({ ...a, draftRevision, items: a.items.map((item, index) => ({ ...item, routing: index === 1 ? { disposition: reason } : { disposition: 'patient_fact', section: draftRevision ? 'assessment' : 'history' } })) });
        const draft = b.web.resolveReturn(wire);
        assert.deepEqual(draft?.patientFacts.map(fact => fact.factId), [ids[0], ids[2]]);
        assert(draft?.patientFacts.every(fact => fact.section === (draftRevision ? 'assessment' : 'history')));
        assert.deepEqual(draft?.excluded, [{ factId: ids[1], reason }]);
        assert.equal(draft?.draftRevision, draftRevision + 1);
        assert.equal(b.web.resolveReturn(wire), null);
        assert.equal(b.port.consume(), null);
    }
    const finish = JSON.stringify({ ...a, action: 'finish', draftRevision: 4 });
    assert.equal(b.web.resolveReturn(finish), null);
    const isolatedFinish = JSON.stringify({ ...a, action: 'finish', draftRevision: 4, items: a.items.map((item, index) =>
        index === 1 ? { ...item, routing: { disposition: 'phone_call' } } : item) });
    assert.deepEqual(b.web.resolveReturn(isolatedFinish)?.patientFacts.map(item => item.factId), [ids[0], ids[2]]);
    assert.equal(b.web.resolveReturn(finish), null);
    const c = f.bind(claude, { returnType: 'therapy' });
    const once = proposal(await deliver(c));
    assert.equal(c.web.resolveReturn(JSON.stringify(once)), null);
    assert.equal(c.web.resolveReturn(JSON.stringify({ ...once, action: 'finish' }))?.type, 'therapy');
});

test('structured proposals resolve only released references of the same recipient, in the local catalog and outside isolated segments', async t => {
    const f = fixture(t);
    const b = f.bind();
    const p = await deliver(b);
    const other = await deliver(f.bind(codex));
    const finish = { ...proposal(p), action: 'finish' };
    const [dx, rx, obs] = p.facts.map(fact => fact.fact);
    const therapy = { type: 'therapy', evidence: [dx], atc: 'A10BA02', dose: 850, unit: 'mg' };
    const checkup = { type: 'checkup', evidence: [], dayOffset: 90 };
    const diagnosis = { type: 'diagnosis', evidence: [rx, obs], icd11: 'BA00' };
    const isolating = (index: number, disposition: string) => finish.items.map((item, at) => at === index ? { ...item, routing: { disposition } } : item);
    for (const candidate of [
        { ...finish, proposals: [] }, { ...finish, action: 'refine', proposals: [checkup] },
        { ...finish, proposals: Array.from({ length: 17 }, () => checkup) },
        { ...finish, proposals: [{ ...therapy, atc: 'C09AA05' }] }, { ...finish, proposals: [{ ...diagnosis, icd11: 'BA01' }] },
        { ...finish, proposals: [{ ...therapy, evidence: [other.facts[0].fact] }] }, { ...finish, proposals: [{ ...therapy, evidence: [p.patient] }] },
        { ...finish, proposals: [{ ...therapy, evidence: [dx, dx] }] }, { ...finish, proposals: [{ ...therapy, evidence: Array.from({ length: 9 }, () => dx) }] },
        { ...finish, proposals: [{ ...therapy, dose: 0 }] }, { ...finish, proposals: [{ ...therapy, unit: 'cpr' }] },
        { ...finish, proposals: [{ ...therapy, drugName: 'free text' }] }, { ...finish, proposals: [{ ...checkup, title: 'free text' }] },
        { ...finish, proposals: [{ ...checkup, dayOffset: 366 }] }, { ...finish, proposals: [{ ...checkup, dayOffset: -1 }] },
        { ...finish, proposals: [{ ...checkup, dayOffset: 1.5 }] }, { ...finish, proposals: [{ type: 'visit_note', evidence: [] }] },
        ...['third_party', 'interruption', 'phone_call'].map(disposition => ({ ...finish, items: isolating(0, disposition), proposals: [therapy] })),
    ]) assert.equal(b.web.resolveReturn(JSON.stringify(candidate)), null);
    const wire = JSON.stringify({ ...finish, items: isolating(2, 'tangent'), proposals: [therapy, checkup, diagnosis] });
    const draft = b.web.resolveReturn(wire);
    assert.deepEqual(draft?.proposals, [
        { type: 'therapy', evidence: ['dx-A'], atc: 'A10BA02', dose: 850, unit: 'mg' },
        { type: 'checkup', evidence: [], dayOffset: 90 }, { type: 'diagnosis', evidence: ['rx-A', 'obs-A'], icd11: 'BA00' }]);
    assert.deepEqual(draft?.patientFacts.map(fact => fact.factId), ['dx-A', 'rx-A']);
    assert.equal(b.web.resolveReturn(wire), null);
    const c = f.bind(codex);
    const again = await deliver(c), refine = proposal(again);
    assert(c.web.resolveReturn(JSON.stringify({ ...refine, items: refine.items.map((item, at) => at ? item : { ...item, routing: { disposition: 'phone_call' } }) })));
    const afterIsolation = { ...refine, action: 'finish', draftRevision: 1,
        items: refine.items.map((item, at) => at ? item : { ...item, routing: { disposition: 'tangent' } }) };
    assert.equal(c.web.resolveReturn(JSON.stringify({ ...afterIsolation, proposals: [{ ...therapy, evidence: [again.facts[0].fact] }] })), null);
    assert.equal(c.web.resolveReturn(JSON.stringify({ ...afterIsolation, proposals: [{ ...therapy, evidence: [again.facts[1].fact] }] }))?.proposals.length, 1);
});

test('revocation while the source reader is suspended cannot publish a late preview', async t => {
    const f = fixture(t);
    const b = f.bind();
    const pending = Promise.withResolvers<unknown>();
    let signal: AbortSignal | undefined;
    f.state.load = async s => { signal = s; return pending.promise; };
    const preview = b.web.prepare();
    b.web.revoke();
    assert.equal(signal?.aborted, true);
    pending.resolve(f.source);
    await assert.rejects(preview, /desktop_chat_unavailable/u);
    assert.equal(b.port.consume(), null);
});

test('revision changes between preview, delivery or return retire the operation', async t => {
    for (const stage of ['preview', 'confirmed', 'delivered']) {
        const f = fixture(t);
        const b = f.bind();
        const preview = await b.web.prepare();
        if (stage !== 'preview') assert(b.web.confirm(preview.sha256));
        if (stage === 'delivered') assert(b.port.consume());
        f.state.revision += '-new';
        const wire = JSON.stringify(proposal(JSON.parse(preview.json)));
        assert.equal(b.web.confirm(preview.sha256), false);
        assert.equal(b.port.consume(), null);
        assert.equal(b.web.resolveReturn(wire), null);
        f.state.revision = f.source.revision;
        assert.equal(b.web.resolveReturn(wire), null);
    }
});

test('real Web lock, changed selection or archive, disconnect, reload and close invalidate all old references', async t => {
    for (const event of ['lock', 'patient', 'visit', 'archive', 'selection-epoch', 'disconnect', 'lifetime', 'reload', 'close', 'revoke']) {
        const f = fixture(t);
        const b = f.bind();
        const wire = JSON.stringify(proposal(await deliver(b)));
        switch (event) {
            case 'lock':
                assert.equal(retire(f.current.session, 'lock', { controlId: f.current.controlId, ifMatch: f.current.etag,
                    idempotencyKey: 'desktop-lock-test' }).outcome, 'completed');
                break;
            case 'patient': f.selection.patientId += '-next'; break;
            case 'visit': f.selection.visitId += '-next'; break;
            case 'archive': f.selection.archiveGeneration += '-next'; break;
            case 'selection-epoch': f.selection.selectionEpoch++; break;
            case 'disconnect': b.channel.abort(); break;
            case 'lifetime': f.lifetime.abort(); break;
            case 'reload': t.after(openDesktopChatTab(f.webSession, f.tabId, f.lifetime.signal, f.authority).close); break;
            case 'revoke': b.web.revoke(); break;
            case 'close': f.tab.close(); break;
        }
        assert.equal(b.web.resolveReturn(wire), null, event);
    }
});

test('30 seconds to confirm and five minutes without Web activity are inclusive boundaries', async t => {
    let now = 100;
    t.mock.method(performance, 'now', () => now);
    const f = fixture(t);
    const expired = f.bind();
    const preview = await expired.web.prepare();
    now += CONFIRMATION_MS;
    assert.equal(expired.web.confirm(preview.sha256), false);
    const next = f.bind();
    const live = await next.web.prepare();
    now += CONFIRMATION_MS - 1;
    assert(next.web.confirm(live.sha256));
    now = 100 + WEB_IDLE_MS - 1;
    assert(next.port.consume());
    now++;
    assert.equal(next.web.resolveReturn(JSON.stringify(proposal(JSON.parse(live.json)))), null);
    assert.equal(f.tab.recordWebActivity(), false);
});

test('a fresh owner cannot recover aliases after the operation is revoked', async t => {
    const f = fixture(t);
    const previous = f.bind();
    const stale = JSON.stringify(proposal(await deliver(previous)));
    previous.web.revoke();
    const next = f.bind();
    const current = await deliver(next);
    assert.equal(next.web.resolveReturn(stale), null);
    assert(next.web.resolveReturn(JSON.stringify(proposal(current))));
    assert.deepEqual(Object.keys(next.port), ['consume']);
    assert.equal(JSON.stringify(next.port), '{}');
});

test('closing the selection cancels both host preparations synchronously', async t => {
    const f = fixture(t);
    const pending = Promise.withResolvers<unknown>();
    const signals: AbortSignal[] = [];
    f.state.load = async signal => { signals.push(signal); return pending.promise; };
    const a = f.bind(claude), b = f.bind(codex);
    const preparations = [a.web.prepare(), b.web.prepare()];
    f.lifetime.abort();
    assert.equal(signals.length, 2);
    assert(signals.every(signal => signal.aborted));
    pending.resolve(f.source);
    for (const result of await Promise.allSettled(preparations)) assert.equal(result.status, 'rejected');
    assert.equal(a.port.consume(), null);
    assert.equal(b.port.consume(), null);
});

test('release, resolution and revocation work in a fresh process without filesystem writes', t => {
    const directory = mkdtempSync(join(tmpdir(), 'mediflow-desktop-release-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const env = { ...process.env, MEDIFLOW_DATA_DIR: directory, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
    Reflect.deleteProperty(env, 'NODE_TEST_CONTEXT');
    const proof = spawnSync(process.execPath, [
        '--permission', '--allow-fs-read=*', '--import', new URL('../../scripts/register-strip-types-loader.mjs', import.meta.url).href,
        '--test-isolation=none', '--test', '--test-reporter=tap', '--test-name-pattern=^a fresh owner cannot recover',
        fileURLToPath(import.meta.url),
    ], { encoding: 'utf8', timeout: 30_000, env });
    assert.equal(proof.status, 0, proof.stderr + proof.stdout);
    assert.match(proof.stdout, /ok 1 - a fresh owner cannot recover/u);
    assert.deepEqual(readdirSync(directory), []);
});
