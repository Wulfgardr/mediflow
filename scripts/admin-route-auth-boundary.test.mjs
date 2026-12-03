#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const WEB_ADMIN_ROUTES = [
    { file: 'app/api/system/audit/route.ts', handlers: ['GET'] },
    { file: 'app/api/system/backup-restore/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/backup-restore/verify/route.ts', handlers: ['POST'] },
    { file: 'app/api/system/backup-restore/receipts/[id]/route.ts', handlers: ['GET'] },
    { file: 'app/api/system/backup-scheduler/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/cloud-provider-probe/route.ts', handlers: ['POST'] },
    { file: 'app/api/system/fix-orphans/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/icd11-reference-count/route.ts', handlers: ['GET'] },
    { file: 'app/api/system/migrate-m2m/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/purge-patient/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/repair-db/route.ts', handlers: ['POST'] },
    { file: 'app/api/system/restore-patient/route.ts', handlers: ['GET', 'POST'] },
    { file: 'app/api/system/retention/route.ts', handlers: ['GET', 'PUT', 'POST'] },
];

const SESSION_REQUIRED_SYSTEM_ROUTES = [
    { file: 'app/api/system/update-awareness/route.ts', handlers: ['GET'] },
];

function readSource(file) {
    return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function handlerSource(source, handlerName) {
    const start = source.indexOf(`export async function ${handlerName}`);
    assert.notEqual(start, -1, `Expected ${handlerName} handler`);
    const next = source.indexOf('\nexport async function ', start + 1);
    return source.slice(start, next === -1 ? source.length : next);
}

test('admin system routes require a web admin session instead of local-token admin inheritance', () => {
    for (const route of WEB_ADMIN_ROUTES) {
        const source = readSource(route.file);
        assert.match(source, /requireSession/, `${route.file} should read the cookie-backed session`);
        assert.match(source, /isWebAdminSession/, `${route.file} should enforce the web-admin policy`);
        assert.doesNotMatch(source, /requireSessionOrLocalToken/, `${route.file} should not accept local API token fallback`);

        for (const handler of route.handlers) {
            const block = handlerSource(source, handler);
            assert.match(block, /requireSession\(\)/, `${route.file} ${handler} should use requireSession()`);
            assert.match(block, /isWebAdminSession\(session\)/, `${route.file} ${handler} should check web admin`);
            assert.doesNotMatch(block, /session\.role\s*!==\s*['"]admin['"]/, `${route.file} ${handler} should not use role-only admin checks`);
        }
    }
});

test('backup restore rejects cross-port and text/plain transport before preflight, fence, or database mutation, and reports a blocked restore as blocked', () => {
    const routeUrl = pathToFileURL(path.join(ROOT, 'app/api/system/backup-restore/route.ts')).href;
    const verifyUrl = pathToFileURL(path.join(ROOT, 'app/api/system/backup-restore/verify/route.ts')).href;
    const transportUrl = pathToFileURL(path.join(ROOT, 'lib/security/request-transport.ts')).href;
    const toDataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
    const program = `
        import { registerHooks } from 'node:module';
        const routeUrl = ${JSON.stringify(routeUrl)};
        const verifyUrl = ${JSON.stringify(verifyUrl)};
        const blockedUrl = ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/backup-restore-blocked.ts')).href)};
        const responseUrl = ${JSON.stringify(pathToFileURL(path.join(ROOT, 'app/api/system/backup-restore/blocked-restore-response.ts')).href)};
        globalThis.SyntheticBlockedError = (await import(blockedUrl)).BackupRestoreBlockedError;
        const modules = new Map([
            ['@/lib/backup-restore-blocked', blockedUrl],
            ['./blocked-restore-response', responseUrl],
            ['../blocked-restore-response', responseUrl],
            ['@/lib/server-error-log', ${JSON.stringify(toDataModule(`export { logServerError } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'lib/server-error-log.ts')).href)};`))}],
            ['@/lib/backup-restore-receipt', ${JSON.stringify(toDataModule("export function parseRestoreIntent() { return { id: 'synthetic', expectedSnapshot: 'a'.repeat(64), expectedSourceChecksum: 'b'.repeat(64) }; } export function readRestorePreview() { return { expectedSnapshot: 'a'.repeat(64), excludedRetiredPatients: 0 }; }"))}],
            ['@/lib/security/loopback-ingress.mjs', ${JSON.stringify(toDataModule("export function isLocalClientSession() { return false; }"))}],
            ['next/server', ${JSON.stringify(toDataModule("export const NextResponse = Response;"))}],
            ['@/lib/db-server', ${JSON.stringify(toDataModule("export const dbServer = { transaction() { globalThis.dbCalls = (globalThis.dbCalls ?? 0) + 1; throw new Error('database touched'); } };"))}],
            ['@/lib/schema', ${JSON.stringify(toDataModule(`export const ${[
                'attachments', 'ambulatories', 'checkups', 'conversations', 'documentDiagnosisProposals',
                'agentCassettes',
                'drugs', 'entries', 'entryRevisions',
                'exemptions', 'exemptionImportReceipts', 'messages',
                'observations', 'patients', 'patientsToAmbulatories', 'physicianReviewAttestations',
                'prostheticPrescriptions', 'prostheticsCatalogEntries', 'prostheticsCatalogReceipts', 'prostheticsCatalogSources', 'prostheticsCatalogDocuments',
                'serviceCatalogEntries', 'servicePrescriptionItems',
                'servicePrescriptions', 'sissHandoffEvents', 'therapies', 'therapyStatusCommands', 'ambulatoryDestructiveCommands',
            ].map((name) => `${name} = Object.freeze({})`).join(', ')};`))}],
            ['@/lib/security/server-auth', ${JSON.stringify(toDataModule("export async function requireSession() { globalThis.sessionCalls = (globalThis.sessionCalls ?? 0) + 1; if (globalThis.sessionMode === 'anonymous') return null; return Object.freeze({ id: 'session.synthetic.restore', userId: 'user.synthetic.restore', role: globalThis.sessionMode ?? 'admin' }); } export function unauthorizedResponse() { return new Response(null, { status: 401 }); } export function forbiddenResponse() { return new Response(null, { status: 403 }); }"))}],
            ['@/lib/security/host-credential-verification', ${JSON.stringify(toDataModule("export async function verifyRestoreCredentials() { return { kind: 'verified', account: { id: 'user.synthetic.restore', role: 'admin' } }; }"))}],
            ['@/lib/security/current-session-authority', ${JSON.stringify(toDataModule("export function isCurrentServerSession() { return true; }"))}],
            ['@/lib/security/archive-session-generation', ${JSON.stringify(toDataModule("export function archiveGenerationForSession() { return 'synthetic-generation'; }"))}],
            ['@/lib/archive-generation', ${JSON.stringify(toDataModule("export function assertArchiveGeneration() {}"))}],
            ['@/lib/security/archive-write-request', ${JSON.stringify(toDataModule("export function archiveWriteRequestDenial() { return null; }"))}],
            ['@/lib/security/server-auth-policy', ${JSON.stringify(toDataModule("export function isWebAdminSession(session) { globalThis.adminCalls = (globalThis.adminCalls ?? 0) + 1; return session.role === 'admin'; }"))}],
            ['@/lib/reference-data/prosthetics-catalog-backup', ${JSON.stringify(toDataModule("export function serializeProstheticsDocument(row) { return row; }"))}],
            ['@/lib/backup-artifact', ${JSON.stringify(toDataModule("export const BACKUP_COLLECTIONS = Object.freeze([]); export function backupArtifactInputChecksum() { return 'b'.repeat(64); } export async function serializeBackupArtifact() { return '{}'; }"))}],
            ['@/lib/backup-patient-ambulatory-links', ${JSON.stringify(toDataModule("export function enrichBackupPatientsWithAmbulatoryLinks(rows) { return rows; }"))}],
            ['@/lib/backup-restore-preflight', ${JSON.stringify(toDataModule("export async function withBackupRestoreRequest(request, apply) { await request.json(); globalThis.preflightCalls = (globalThis.preflightCalls ?? 0) + 1; return apply({ artifact: { format: 'mediflow-backup', version: 1, manifest: { recordCounts: {} } }, result: { ok: true } }); }"))}],
            ['@/lib/backup-restore-executor', ${JSON.stringify(toDataModule("export function restoreBackupArtifact(_artifact, fence) { globalThis.restoreCalls = (globalThis.restoreCalls ?? 0) + 1; if (globalThis.blockRestore) throw new globalThis.SyntheticBlockedError('audit', 'synthetic block'); fence(); }"))}],
            ['@/lib/api-error-response', ${JSON.stringify(toDataModule("export function archiveReplacementResponse() { return null; } export function apiFailure(code, error, status) { const response = Response.json({ error, code }, { status }); response.headers.set('Cache-Control', 'no-store'); return response; } export function apiInternalError() { return Response.json({ error: 'internal' }, { status: 500 }); }"))}],
            ['@/lib/security/headless-checkup-status-transition-web-production', ${JSON.stringify(toDataModule("export function disposeCheckupStatusTransitionForHostV1() { globalThis.fenceCalls = (globalThis.fenceCalls ?? 0) + 1; return true; }"))}],
            ['@/lib/security/request-transport', ${JSON.stringify(toDataModule(`export { isTrustedWebMutationRequest } from ${JSON.stringify(transportUrl)};`))}],
        ]);
        registerHooks({ resolve(specifier, context, nextResolve) {
            if ((context.parentURL === routeUrl || context.parentURL === verifyUrl || context.parentURL === responseUrl) && modules.has(specifier)) {
                const url = modules.get(specifier);
                return url.startsWith('file:') ? { shortCircuit: true, url } : { shortCircuit: true, url, format: 'module' };
            }
            return nextResolve(specifier, context);
        } });
        const { POST } = await import(routeUrl);
        const cases = [
            { origin: 'http://127.0.0.1:4000', 'sec-fetch-site': 'same-site', 'content-type': 'application/json' },
            { origin: 'http://127.0.0.1:4000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
            { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' },
        ];
        for (const headers of cases) {
            const response = await POST(new Request('http://127.0.0.1:3000/api/system/backup-restore', {
                method: 'POST', headers, body: '{}',
            }));
            const observed = { status: response.status, cacheControl: response.headers.get('cache-control'),
                body: await response.json() };
            const expected = { status: 403, cacheControl: 'no-store', body: {
                error: 'Ripristino backup non disponibile.', code: 'request_transport_invalid',
            } };
            if (JSON.stringify(observed) !== JSON.stringify(expected)) throw new Error(JSON.stringify(observed));
        }
        const counters = { sessionCalls: globalThis.sessionCalls ?? 0, adminCalls: globalThis.adminCalls ?? 0,
            preflightCalls: globalThis.preflightCalls ?? 0, restoreCalls: globalThis.restoreCalls ?? 0,
            fenceCalls: globalThis.fenceCalls ?? 0, dbCalls: globalThis.dbCalls ?? 0 };
        const expectedCounters = { sessionCalls: 3, adminCalls: 3, preflightCalls: 0,
            restoreCalls: 0, fenceCalls: 0, dbCalls: 0 };
        if (JSON.stringify(counters) !== JSON.stringify(expectedCounters)) throw new Error(JSON.stringify(counters));
        // A restore the executor blocks is reported as blocked, with its reason, not as a generic failure.
        globalThis.blockRestore = true;
        const blocked = await POST(new Request('http://127.0.0.1:3000/api/system/backup-restore', {
            method: 'POST', body: '{}',
            headers: { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-mediflow-restore-credential': JSON.stringify({pin:'synthetic-pin'}) },
        }));
        const blockedObserved = { status: blocked.status, cacheControl: blocked.headers.get('cache-control'), body: await blocked.json() };
        const blockedExpected = { status: 409, cacheControl: 'no-store', body: { success: false, code: 'restore_blocked',
            reason: 'audit', error: 'Ripristino bloccato. I dati attuali sono rimasti intatti.' } };
        if (JSON.stringify(blockedObserved) !== JSON.stringify(blockedExpected)) throw new Error(JSON.stringify(blockedObserved));
        const { POST: VERIFY } = await import(verifyUrl);
        for (const handler of [POST, VERIFY]) {
            for (const [mode, headers, expected] of [
                ['anonymous', {}, 401],
                ['reader', {}, 403],
                ['admin', { origin: 'http://other.invalid', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, 403],
                ['admin', { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, 403],
                ['admin', { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', 'content-type': 'text/plain' }, 403],
            ]) {
                globalThis.sessionMode = mode;
                const request = new Request('http://127.0.0.1:3000/api/system/backup-restore', { method: 'POST', headers, body: '{}' });
                const before = globalThis.preflightCalls ?? 0;
                const response = await handler(request);
                if (response.status !== expected || request.bodyUsed || (globalThis.preflightCalls ?? 0) !== before)
                    throw new Error('Backup route consumed or admitted a denied request');
            }
        }
    `;
    const child = spawnSync(process.execPath, [
        '--experimental-strip-types', '--input-type=module', '--eval', program,
    ], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('backup verification cannot write: its route imports the preflight and no executor or database', () => {
    const source = readSource('app/api/system/backup-restore/verify/route.ts');
    assert.doesNotMatch(source, /backup-restore-executor|restoreBackupArtifact|db-server|@\/lib\/schema/);
});

test('session-only system metadata routes require a web session before returning local details', () => {
    for (const route of SESSION_REQUIRED_SYSTEM_ROUTES) {
        const source = readSource(route.file);
        assert.match(source, /requireSession/, `${route.file} should read the cookie-backed session`);
        assert.doesNotMatch(source, /requireSessionOrLocalToken/, `${route.file} should not accept local API token fallback`);

        for (const handler of route.handlers) {
            const block = handlerSource(source, handler);
            assert.match(block, /requireSession\(\)/, `${route.file} ${handler} should use requireSession()`);
            assert.match(block, /unauthorizedResponse\(\)/, `${route.file} ${handler} should return the standard 401`);
        }
    }
});

test('system revision remains unauthenticated but exposes only launcher and drift-check fields without a session', () => {
    const source = readSource('app/api/system/revision/route.ts');
    const block = handlerSource(source, 'GET');

    assert.match(source, /requireSession/, 'revision route may read a cookie-backed session for optional detail fields');
    assert.doesNotMatch(source, /unauthorizedResponse/, 'revision route should not reject unauthenticated launcher and drift probes');
    assert.match(block, /revision:\s*getAppRevision\(\)/, 'revision route should expose launcher revision');
    assert.match(block, /sourceFingerprint:\s*getAppSourceFingerprint\(\)/, 'revision route should expose launcher source fingerprint');
    assert.match(block, /fingerprint:\s*getAppFingerprint\(\)/, 'revision route should expose UI drift fingerprint');

    const unauthenticatedPayload = block.slice(block.indexOf('{'), block.indexOf('...(session'));
    assert.doesNotMatch(unauthenticatedPayload, /branch:\s*getAppBranch\(\)/, 'revision route should not expose branch without a session');
    assert.doesNotMatch(unauthenticatedPayload, /worktreeHash:\s*getAppWorktreeHash\(\)/, 'revision route should not expose worktree hash without a session');
    assert.match(block, /session\s*\?\s*{[\s\S]*branch:\s*getAppBranch\(\)[\s\S]*worktreeHash:\s*getAppWorktreeHash\(\)/, 'revision route should keep detail fields session-only');
});

test('the MLX lifecycle route is gone with ATHENA (ADR 0180)', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'app/api/system/mlx/route.ts')), false);
});
