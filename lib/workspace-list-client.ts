import { ARCHIVE_REPLACED_EVENT, captureClientAccountAuthority, subscribeClientAccountAuthority } from './security/client-auth-api';

export function clientAmbulatoryCookie(): string | null {
    const values = document.cookie.split(';').map(value => value.trim()).filter(value => value.startsWith('ambulatory_id='));
    if (values.length > 1) throw new Error('Ambulatory selection ambiguous.');
    return values[0]?.length > 'ambulatory_id='.length ? values[0] : null;
}

type Representation = { url: string; tag: string; body: string };
type Scope = {
    session: AbortSignal;
    cookie: string | null;
    authorized: () => boolean;
    lists: Map<string, Representation>;
};

let active: Scope | undefined;

function discard() {
    active?.session.removeEventListener('abort', discard);
    active?.lists.clear();
    active = undefined;
}

subscribeClientAccountAuthority(discard);
const cookieChanges = typeof window !== 'undefined' ? window.cookieStore : undefined;
if (cookieChanges) {
    window.addEventListener(ARCHIVE_REPLACED_EVENT, discard);
    window.addEventListener('pagehide', discard);
    cookieChanges.addEventListener('change', event => {
        if ([...event.changed, ...event.deleted].some(cookie => cookie.name === 'ambulatory_id')) discard();
    });
}

export function hasWorkspaceListValidator(endpoint: string, session: AbortSignal): boolean {
    return !session.aborted && active?.session === session && active.authorized()
        && active.cookie === clientAmbulatoryCookie() && active.lists.get(endpoint)?.url === endpoint;
}

export function captureWorkspaceList(endpoint: string, url: string, session: AbortSignal | null) {
    if (!session || session.aborted || !cookieChanges
        || !['/api/patients', '/api/checkups', '/api/entries'].includes(endpoint)
        || new URLSearchParams(url.split('?')[1]).has('patientId')) return;
    const cookie = clientAmbulatoryCookie();
    if (active?.session !== session || active.cookie !== cookie || !active.authorized()) {
        discard();
        const authorized = captureClientAccountAuthority();
        if (!authorized()) return;
        active = { session, cookie, authorized, lists: new Map() };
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
        async fetch(signal?: AbortSignal) {
            assertCurrent();
            const previous = scope.lists.get(endpoint);
            const match = previous?.url === url ? previous : undefined;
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
                return new Response(match.body);
            }
            if (response.status !== 200 || !tag) return response;
            const body = await response.text();
            signal?.throwIfAborted();
            assertCurrent();
            scope.lists.set(endpoint, { url, tag, body });
            return new Response(body);
        },
    };
}
