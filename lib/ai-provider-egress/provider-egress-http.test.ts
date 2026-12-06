import assert from 'node:assert/strict';
import test from 'node:test';
import { isTrustedWebMutationRequest } from '../security/request-transport.ts';
import { isWebAdminSession } from '../security/server-auth-policy.ts';
import { loadModuleWith, testApiFailure, TestNextResponse } from './route-module.test-support.ts';

type Guard = (request: Request) => Promise<{ session: { id: string }; body: Record<string, unknown> } | Response>;
const ADMIN = { id: 'sessione-a', userId: 'utente-a', role: 'admin', authChannel: 'web' };

function guard(sessions: readonly (Record<string, unknown> | null)[], archiveDenial: Response | null = null) {
    let call = 0;
    const http = loadModuleWith<{ guardProviderEgressMutation: Guard }>('lib/ai-provider-egress/provider-egress-http.ts', {
        'next/server': { NextResponse: TestNextResponse },
        '../api-error-response': { apiFailure: testApiFailure },
        '../security/archive-write-request': { archiveWriteRequestDenial: () => archiveDenial },
        '../security/audit': { safeWriteAuditEventFromRequest: async () => undefined },
        '../security/request-transport': { isTrustedWebMutationRequest },
        '../security/server-auth': { requireSession: async () => sessions[Math.min(call++, sessions.length - 1)],
            unauthorizedResponse: () => testApiFailure('unauthorized', 'x', 401), forbiddenResponse: () => testApiFailure('forbidden', 'x', 403) },
        '../security/server-auth-policy': { isWebAdminSession },
    });
    return http.guardProviderEgressMutation;
}
const trusted = (body = '{"kind":"function"}', headers: Record<string, string> = {}) => new Request('http://127.0.0.1:3100/api/settings/ai/provider-egress', {
    method: 'PUT', body, headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:3100', host: '127.0.0.1:3100', ...headers } });
const status = async (value: Promise<unknown>) => { const result = await value; return result instanceof Response ? result.status : 200; };

test('le rotte dei provider esterni chiedono una sessione amministrativa web', async () => {
    assert.equal(await status(guard([null])(trusted())), 401);
    assert.equal(await status(guard([{ ...ADMIN, role: 'doctor' }])(trusted())), 403);
    assert.equal(await status(guard([{ ...ADMIN, authChannel: 'native' }])(trusted())), 403);
    assert.equal(await status(guard([ADMIN])(trusted())), 200);
});

test('le rotte dei provider esterni chiedono una richiesta web fidata con corpo JSON', async () => {
    assert.equal(await status(guard([ADMIN])(trusted(undefined, { 'sec-fetch-site': 'cross-site' }))), 403);
    assert.equal(await status(guard([ADMIN])(trusted(undefined, { origin: 'http://attaccante.invalid' }))), 403);
    assert.equal(await status(guard([ADMIN])(trusted('[1]'))), 400);
});

test('la sessione deve restare la stessa dopo la lettura del corpo e l’archivio deve essere scrivibile', async () => {
    assert.equal(await status(guard([ADMIN, { ...ADMIN, id: 'sessione-b' }])(trusted())), 401);
    assert.equal(await status(guard([ADMIN, { ...ADMIN, role: 'doctor' }])(trusted())), 401);
    assert.equal(await status(guard([ADMIN], testApiFailure('ARCHIVE_REPLACED', 'x', 409))(trusted())), 409);
});
