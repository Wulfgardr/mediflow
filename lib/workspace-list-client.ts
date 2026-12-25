import { subscribeDbChange } from './live-query';
import { ARCHIVE_REPLACED_EVENT, captureClientAccountAuthority, subscribeClientAccountAuthority } from './security/client-auth-api';

export function clientAmbulatoryCookie(): string | null {
    const values = document.cookie.split(';').map(value => value.trim()).filter(value => value.startsWith('ambulatory_id='));
    if (values.length > 1) throw new Error('Ambulatory selection ambiguous.');
    return values[0]?.length > 'ambulatory_id='.length ? values[0] : null;
}

type Representation = { tag: string; rows: unknown[] };
type Scope = {
    session: AbortSignal;
    cookie: string | null;
    authorized: () => boolean;
    lists: Map<string, Map<string, Representation>>;
    generations: Map<string, number>;
};

const WORKSPACE_LISTS = { '/api/patients': ['patients', 'patients_to_ambulatories'], '/api/checkups': ['checkups'], '/api/entries': ['entries'] };
let active: Scope | undefined;

function discard() {
    active?.session.removeEventListener('abort', discard);
    active?.lists.clear();
    active = undefined;
}

subscribeClientAccountAuthority(discard);
Object.entries(WORKSPACE_LISTS).forEach(([endpoint, tables]) => subscribeDbChange(() => {
    if (!active) return;
    active.lists.get(endpoint)?.clear();
    active.generations.set(endpoint, (active.generations.get(endpoint) ?? 0) + 1);
}, tables));
const cookieChanges = typeof window !== 'undefined' ? window.cookieStore : undefined;
if (cookieChanges) {
    window.addEventListener(ARCHIVE_REPLACED_EVENT, discard);
    window.addEventListener('pagehide', discard);
    cookieChanges.addEventListener('change', event => {
        if ([...event.changed, ...event.deleted].some(cookie => cookie.name === 'ambulatory_id')) discard();
    });
}

export function hasWorkspaceListValidator(endpoint: string, url: string, session: AbortSignal): boolean {
    return !session.aborted && active?.session === session && active.authorized()
        && active.cookie === clientAmbulatoryCookie() && active.lists.get(endpoint)?.has(url) === true;
}

export function captureWorkspaceList(endpoint: string, url: string, session: AbortSignal | null) {
    if (!session || session.aborted || !cookieChanges || !Object.hasOwn(WORKSPACE_LISTS, endpoint)
        || new URLSearchParams(url.split('?')[1]).has('patientId')) return;
    const cookie = clientAmbulatoryCookie();
    if (active?.session !== session || active.cookie !== cookie || !active.authorized()) {
        discard();
        const authorized = captureClientAccountAuthority();
        if (!authorized()) return;
        active = {
            session, cookie, authorized,
            lists: new Map(Object.keys(WORKSPACE_LISTS).map(list => [list, new Map()])),
            generations: new Map(Object.keys(WORKSPACE_LISTS).map(list => [list, 0])),
        };
        session.addEventListener('abort', discard, { once: true });
    }
    const scope = active;
    const assertCurrent = () => {
        if (scope !== active || !scope.authorized() || scope.cookie !== clientAmbulatoryCookie()) {
            throw new DOMException('Sessione di lettura scaduta.', 'AbortError');
        }
    };
    return {
        assertCurrent,
        async fetch(signal: AbortSignal | undefined, decode: (response: Response) => Promise<unknown[]>): Promise<Response | unknown[]> {
            assertCurrent();
            const generation = scope.generations.get(endpoint);
            const match = scope.lists.get(endpoint)?.get(url);
            const response = await fetch(url, { signal, cache: 'no-store',
                headers: match ? { 'If-None-Match': match.tag } : undefined });
            if (response.status === 401 || response.status === 403) {
                if (scope === active) discard();
                return response;
            }
            assertCurrent();
            const tag = response.headers.get('ETag');
            if (response.status === 304) {
                if (!match || tag !== match.tag) throw new Error('Invalid list validator.');
                return structuredClone(match.rows);
            }
            if (response.status !== 200 || !tag) return response;
            const rows = await decode(response);
            signal?.throwIfAborted();
            assertCurrent();
            if (scope.generations.get(endpoint) === generation) scope.lists.get(endpoint)?.set(url, { tag, rows: structuredClone(rows) });
            return rows;
        },
    };
}
