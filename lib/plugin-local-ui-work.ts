export const LOCAL_UI_REVOKE_EVENT = 'mediflow-local-ui-revoke';

export type LocalUiWorkScope = Readonly<{ request: string; link: string }>;

export function readLocalUiWorkScope(id: string | undefined): LocalUiWorkScope | null {
    const match = id?.match(/^([a-f0-9-]{36})\/(initial|[a-f0-9-]{36})$/u);
    return match ? { request: match[1], link: match[2] } : null;
}

export function createLocalUiWork() {
    const revokedLinks = new Set<string>();
    return {
        isRevoked(scope: LocalUiWorkScope) { return revokedLinks.has(scope.link); },
        revoke(link: string) { revokedLinks.add(link); },
    };
}
