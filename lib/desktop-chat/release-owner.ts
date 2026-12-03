import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import {
    beginResourceUse, commitResourceUse, mintResourcePort, registerPrivateResource, releaseResourcePort,
    unregisterPrivateResource, type WebResourceRegistration, type WebSessionProjection,
} from '../security/web-auth-lifecycle-owner-adapter';
import {
    admitsFact, clinicalProjection, CONFIRMATION_MS, localSource, request, sameSelection, selectionSchema, WEB_IDLE_MS,
    type CatalogContains, type ClinicalProjection, type DesktopRecipient, type DesktopSelection, type ReleasedFact, type ReleaseRequest,
} from './release-contract';
import { validateReturnReferences, type DraftRouting } from './return-references';

const runtime = globalThis as typeof globalThis & { mediflowDesktopChatTabs?: Map<string, () => void> };
const openTabs = runtime.mediflowDesktopChatTabs ??= new Map<string, () => void>();
const opaque = () => randomBytes(16).toString('hex');
const unavailable = (): never => { throw new Error('desktop_chat_unavailable'); };

type LocalFact = { factId: string; reporters: { role: 'caregiver' | 'clinician'; personId: string }[] };
type Scope = Readonly<ReleaseRequest> & { readonly selection: Readonly<DesktopSelection> };
type Authority = {
    readSelection(): DesktopSelection | null;
    permits(scope: Scope): boolean;
    readRevision(scope: Scope): string | null;
    readSource(scope: Scope, signal: AbortSignal): Promise<unknown>;
    catalogContains: CatalogContains;
};

function project(raw: unknown, scope: Scope, contains: CatalogContains) {
    const source = localSource.parse(raw);
    if (!sameSelection(scope.selection, source.selection) || source.sourceId !== scope.sourceId || source.operation !== scope.operation) return unavailable();
    const seenFacts = new Set<string>();
    const people = new Map<string, string>();
    const facts: ReleasedFact[] = [];
    const originals: LocalFact[] = [];
    let partial = false;
    for (const segment of source.segments) {
        if (segment.kind !== 'patient_fact') {
            if (segment.kind === 'unrepresented') partial = true;
            continue;
        }
        if (segment.subjectId !== scope.selection.patientId || seenFacts.has(segment.factId)
            || !admitsFact(segment.value, scope.operation, contains)) return unavailable();
        seenFacts.add(segment.factId);
        const distinctReporters = new Set(segment.reporters.map(reporter => reporter.personId));
        if (distinctReporters.size !== segment.reporters.length || distinctReporters.has(scope.selection.patientId)) return unavailable();
        const reporters = segment.reporters.map(({ role, personId }) => {
            const alias = people.get(personId) ?? opaque();
            people.set(personId, alias);
            return { role, alias };
        });
        facts.push({ fact: opaque(), reporters, dayOffset: segment.dayOffset, value: segment.value });
        originals.push({ factId: segment.factId, reporters: segment.reporters });
    }
    const projection = clinicalProjection.parse({ version: 1, operation: scope.operation, returnType: scope.returnType,
        patient: opaque(), source: opaque(), revision: opaque(), coverage: partial ? 'partial' : 'complete', facts } satisfies ClinicalProjection);
    const json = JSON.stringify(projection);
    return { projection, originals, sourceRevision: source.revision, json, digest: createHash('sha256').update(json, 'utf8').digest('hex') };
}

function openRequest(scope: Scope, authority: Authority, tabCurrent: () => boolean, disconnected: AbortSignal, forget: () => void) {
    const cancellation = new AbortController();
    let phase: 'new' | 'preparing' | 'preview' | 'confirmed' | 'delivered' | 'closed' = 'new';
    let packet: ReturnType<typeof project> | null = null;
    let draftRevision = 0;
    const isolated = new Set<number>();
    let confirmBy = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function close() {
        if (phase === 'closed') return;
        phase = 'closed';
        packet = null;
        clearTimeout(timer);
        disconnectListener[Symbol.dispose]();
        forget();
        cancellation.abort();
    }
    const disconnectListener = addAbortListener(disconnected, close);

    function current(expected: typeof phase, sourceRevision?: string) {
        try {
            if (phase === expected && !disconnected.aborted && authority.permits(scope) === true
                && (sourceRevision === undefined || authority.readRevision(scope) === sourceRevision)
                && tabCurrent() && phase === expected) return true;
        } catch { }
        close();
        return false;
    }

    async function prepare() {
        if (phase !== 'new' || !current('new')) return unavailable();
        phase = 'preparing';
        try {
            const raw = await authority.readSource(scope, cancellation.signal);
            if (!current('preparing')) return unavailable();
            const next = project(raw, scope, authority.catalogContains);
            if (!current('preparing', next.sourceRevision)) return unavailable();
            packet = next;
            confirmBy = performance.now() + CONFIRMATION_MS;
            timer = setTimeout(close, CONFIRMATION_MS);
            timer.unref();
            phase = 'preview';
            return Object.freeze({ json: next.json, sha256: next.digest, recipient: scope.recipient,
                operation: scope.operation, requestId: scope.requestId });
        } catch {
            close();
            return unavailable();
        }
    }

    function confirm(sha256: string) {
        if (!packet || phase !== 'preview' || !current('preview', packet.sourceRevision)) return false;
        if (performance.now() >= confirmBy) { close(); return false; }
        if (packet.digest !== sha256) return false;
        clearTimeout(timer);
        phase = 'confirmed';
        return true;
    }

    function consume() {
        if (!packet || phase !== 'confirmed' || !current('confirmed', packet.sourceRevision)) return null;
        phase = 'delivered';
        return Buffer.from(packet.json, 'utf8');
    }

    function resolveReturn(wire: string) {
        if (!packet || phase !== 'delivered' || !current('delivered', packet.sourceRevision)) return null;
        const expectedRevision = draftRevision;
        const validated = validateReturnReferences(wire, packet.projection, expectedRevision);
        if (!validated || !current('delivered', packet.sourceRevision) || draftRevision !== expectedRevision) return null;
        if (validated.routing.some((item, index) => isolated.has(index) && item.disposition === 'patient_fact')) return null;
        for (const proposed of validated.proposals) {
            if (proposed.evidence.some(index => isolated.has(index))
                || (proposed.type === 'therapy' && authority.catalogContains('ATC', proposed.atc) !== true)
                || (proposed.type === 'diagnosis' && authority.catalogContains('ICD-11', proposed.icd11) !== true)) return null;
        }
        const patientFacts: (LocalFact & { section: Extract<DraftRouting, { disposition: 'patient_fact' }>['section'] })[] = [];
        const excluded: { factId: string; reason: Exclude<DraftRouting['disposition'], 'patient_fact'> }[] = [];
        validated.routing.forEach((routing, index) => {
            const fact = packet!.originals[index];
            if (routing.disposition === 'patient_fact') patientFacts.push({ ...structuredClone(fact), section: routing.section });
            else {
                if (routing.disposition !== 'tangent') isolated.add(index);
                excluded.push({ factId: fact.factId, reason: routing.disposition });
            }
        });
        const proposals = validated.proposals.map(({ evidence, ...proposed }) => ({
            ...proposed, evidence: evidence.map(index => packet!.originals[index].factId) }));
        const draft = { type: scope.returnType, action: validated.action, draftRevision: ++draftRevision,
            selection: scope.selection, sourceId: scope.sourceId, sourceRevision: packet.sourceRevision, patientFacts, excluded, proposals };
        if (validated.action === 'finish') close();
        return draft;
    }
    return Object.freeze({ web: Object.freeze({ prepare, confirm, resolveReturn, revoke: close }),
        port: Object.freeze({ consume }), close });
}

export function openDesktopChatTab(session: WebSessionProjection, tabId: string, lifetime: AbortSignal, authority: Authority) {
    if (!tabId || tabId.length > 256 || lifetime.aborted) return unavailable();
    const selection = Object.freeze(selectionSchema.parse(authority.readSelection()));
    const resource = mintResourcePort(session);
    if (!resource) return unavailable();
    const key = JSON.stringify([session.id, tabId]);
    openTabs.get(key)?.();
    const requests = new Map<DesktopRecipient['host'], ReturnType<typeof openRequest>>();
    let active = true;
    let registration: WebResourceRegistration | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idleAt = 0;

    function dispose(retired: boolean) {
        if (!active) return;
        active = false;
        if (openTabs.get(key) === close) openTabs.delete(key);
        clearTimeout(timer);
        lifetimeListener[Symbol.dispose]();
        for (const entry of requests.values()) entry.close();
        if (!retired) {
            if (registration) unregisterPrivateResource(resource, registration);
            releaseResourcePort(resource);
        }
    }
    function close() { dispose(false); }
    function current() {
        if (!active) return false;
        try {
            if (!lifetime.aborted && sameSelection(selection, authority.readSelection()) && performance.now() < idleAt) {
                const use = beginResourceUse(resource);
                if (use && commitResourceUse(use) && active) return true;
            }
        } catch { }
        close();
        return false;
    }
    function armIdle() {
        clearTimeout(timer);
        idleAt = performance.now() + WEB_IDLE_MS;
        timer = setTimeout(close, WEB_IDLE_MS);
        timer.unref();
    }
    const lifetimeListener = addAbortListener(lifetime, close);
    registration = registerPrivateResource(resource, () => dispose(true));
    if (!registration || lifetime.aborted) { close(); return unavailable(); }
    openTabs.set(key, close);
    armIdle();
    return Object.freeze({
        bind(input: ReleaseRequest, disconnected: AbortSignal) {
            const parsed = request.safeParse(input);
            if (!parsed.success || disconnected.aborted || !current()) return unavailable();
            const { recipient, ...rest } = parsed.data;
            const scope = Object.freeze({ ...rest, recipient: Object.freeze(recipient), selection });
            requests.get(recipient.host)?.close();
            if (!active || disconnected.aborted || requests.has(recipient.host)) return unavailable();
            const entry = openRequest(scope, authority, current, disconnected, () => {
                if (requests.get(recipient.host) === entry) requests.delete(recipient.host);
            });
            requests.set(recipient.host, entry);
            return Object.freeze({ web: entry.web, port: entry.port });
        },
        isCurrent: current,
        recordWebActivity() {
            if (!current()) return false;
            armIdle();
            return true;
        },
        close,
    });
}
