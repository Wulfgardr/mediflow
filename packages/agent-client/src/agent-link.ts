import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { agentPrivateDirectory, readAgentCredential, readAgentRegistration, saveAgentCredential, saveAgentRegistration, type AgentCredential } from './credentials';
import { AGENT_OPERATIONS, MANDATE_OPERATIONS, MANDATE_MAX_DURATION_MS, type AgentOperation } from '../../../lib/agent-mandate-contract';
import { isAgentId } from '../../../lib/agent-cassette-crypto';

export class AgentClientError extends Error {
    constructor(readonly code: 'AGENT_INPUT_INVALID' | 'AGENT_FILE_INVALID' | 'AGENT_HTTP_UNAVAILABLE' | 'AGENT_ACCESS_DENIED' | 'AGENT_STATE_INVALID' | 'AGENT_REPLACEMENT_CONFLICT' | 'AGENT_CANCELLED', readonly status?: number, readonly visitId?: string) { super(code); }
}
export const invalid = () => new AgentClientError('AGENT_INPUT_INVALID');
export const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export function agentOrigin(value: string): string {
    try {
        const url = new URL(value);
        if (url.origin !== value || url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)) throw invalid();
        return url.origin;
    } catch { throw invalid(); }
}
export function agentRequest(origin: string, endpoint: '/api/agent/v1/desktop-chat' | '/api/agent/v1/confirmation' | `/api/agent/v1/confirmation?reference=${string}` | '/api/agent/v1/context' | '/api/agent/v1/mandate' | '/api/agent/v1/visits' | '/api/agent/v1/pairings' | `/api/agent/v1/pairings?requestId=${string}`, authorization?: string, body?: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new AgentClientError('AGENT_CANCELLED');
    agentOrigin(origin);
    if (!/^\/api\/agent\/v1\/(?:context|mandate|visits|desktop-chat|pairings(?:\?requestId=[a-f0-9-]{36})?|confirmation(?:\?reference=[a-f0-9-]{36})?)$/u.test(endpoint)) throw invalid();
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    if (payload && payload.length > 24 * 1024 * 1024) throw invalid();
    return new Promise((resolve, reject) => {
        const request = http.request(new URL(endpoint, origin), { method: payload ? 'POST' : 'GET', agent: false,
            headers: { Accept: 'application/json', ...(authorization ? { Authorization: authorization } : {}), ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } }, response => {
            const chunks: Buffer[] = []; let length = 0;
            response.on('data', (chunk: Buffer) => {
                length += chunk.length;
                if (length > 1024 * 1024) request.destroy(new AgentClientError('AGENT_HTTP_UNAVAILABLE'));
                else chunks.push(chunk);
            });
            response.once('error', () => reject(new AgentClientError(signal?.aborted ? 'AGENT_CANCELLED' : 'AGENT_HTTP_UNAVAILABLE')));
            response.once('end', () => {
                if (signal?.aborted) { reject(new AgentClientError('AGENT_CANCELLED')); return; }
                const status = response.statusCode ?? 0;
                if (status < 200 || status >= 300) { reject(new AgentClientError('AGENT_ACCESS_DENIED', status)); return; }
                try {
                    if (!/^application\/json(?:;|$)/iu.test(response.headers['content-type'] ?? '')) throw invalid();
                    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
                    if (!record(value)) throw invalid();
                    resolve(value);
                } catch { reject(new AgentClientError('AGENT_HTTP_UNAVAILABLE')); }
            });
        });
        const deadline = setTimeout(() => request.destroy(new AgentClientError('AGENT_HTTP_UNAVAILABLE')), 15000);
        request.once('close', () => clearTimeout(deadline));
        request.setTimeout(15000, () => request.destroy(new AgentClientError('AGENT_HTTP_UNAVAILABLE')));
        const cancel = () => request.destroy(new AgentClientError('AGENT_CANCELLED'));
        signal?.addEventListener('abort', cancel, { once: true });
        request.once('close', () => signal?.removeEventListener('abort', cancel));
        request.once('error', () => reject(new AgentClientError(signal?.aborted ? 'AGENT_CANCELLED' : 'AGENT_HTTP_UNAVAILABLE')));
        if (payload) request.end(payload); else request.end();
    });
}
export function statePath(directory: string, kind: 'pairing' | 'visit', id: string): string {
    if (!isAgentId(id)) throw invalid();
    return path.join(agentPrivateDirectory(directory), `${kind}-${id}.json`);
}
export function readState(directory: string, kind: 'pairing' | 'visit', id: string): unknown {
    const file = statePath(directory, kind, id);
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 52 * 1024 * 1024 || process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600)) throw invalid();
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(fd)));
    } catch { throw new AgentClientError('AGENT_STATE_INVALID'); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function createState(directory: string, kind: 'pairing' | 'visit', id: string, value: unknown): void {
    const file = statePath(directory, kind, id), temporary = file + '.' + randomUUID() + '.tmp';
    let owned = false;
    try {
        const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); owned = true;
        try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.linkSync(temporary, file); fs.unlinkSync(temporary); owned = false;
    } catch { throw new AgentClientError('AGENT_STATE_INVALID'); }
    finally { if (owned) fs.unlinkSync(temporary); }
}
export function replaceState(directory: string, kind: 'pairing' | 'visit', id: string, value: unknown): void {
    const file = statePath(directory, kind, id), temporary = file + '.' + randomUUID() + '.tmp';
    let owned = false;
    try {
        const existing = fs.lstatSync(file);
        if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1
            || (process.platform !== 'win32' && (existing.uid !== process.getuid?.() || (existing.mode & 0o7777) !== 0o600))) throw invalid();
        const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); owned = true;
        try { fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, file); owned = false;
    } catch { throw new AgentClientError('AGENT_STATE_INVALID'); }
    finally { if (owned) fs.unlinkSync(temporary); }
}
export async function requestAgentPairing(directory: string, origin: string, name: string, operations: AgentOperation[] = [...AGENT_OPERATIONS], signal?: AbortSignal) {
    agentPrivateDirectory(directory); agentOrigin(origin);
    if (!name.trim() || name.length > 80 || !operations.length || new Set(operations).size !== operations.length || !operations.every(value => MANDATE_OPERATIONS.includes(value))) throw invalid();
    const value = await agentRequest(origin, '/api/agent/v1/pairings', undefined, { name, operations }, signal);
    const receipt = value.receipt, credential = value.pairingCredential;
    if (!record(receipt) || !isAgentId(receipt.id) || typeof receipt.code !== 'string' || !/^[A-F0-9]{8}$/u.test(receipt.code)
        || !Number.isSafeInteger(receipt.expiresAt) || !record(credential) || typeof credential.claim !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(credential.claim)) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    createState(directory, 'pairing', receipt.id, { version: 1, id: receipt.id, origin, claim: credential.claim, expiresAt: receipt.expiresAt });
    return { requestId: receipt.id, code: receipt.code, status: 'pending' as const, expiresAt: receipt.expiresAt };
}
export async function completeAgentPairing(directory: string, requestId: string, signal?: AbortSignal) {
    const state = readState(directory, 'pairing', requestId);
    if (!record(state) || state.version !== 1 || state.id !== requestId || typeof state.origin !== 'string' || typeof state.claim !== 'string'
        || !/^[A-Za-z0-9_-]{43}$/u.test(state.claim) || !Number.isSafeInteger(state.expiresAt) || Number(state.expiresAt) <= Date.now()) throw new AgentClientError('AGENT_STATE_INVALID');
    const value = await agentRequest(state.origin, `/api/agent/v1/pairings?requestId=${requestId}`, 'Pairing ' + state.claim, undefined, signal);
    const receipt = value.receipt, issued = value.credential;
    if (!record(receipt) || receipt.requestId !== requestId) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    if (receipt.status === 'pending' && issued === null) return { requestId, status: 'pending' as const };
    if (receipt.status === 'registered' && receipt.agentRef === requestId && issued === null) {
        const registration = value.registrationCredential;
        if (!record(registration) || typeof registration.token !== 'string' || !/^mfr_[A-Za-z0-9_-]{43}$/u.test(registration.token))
            throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
        saveAgentRegistration(directory, { agentRef: requestId, token: registration.token, origin: state.origin });
        return { agentRef: requestId, status: 'registered' as const };
    }
    if (receipt.status !== 'approved' || receipt.agentRef !== requestId || !isAgentId(receipt.mandateRef) || !record(issued)
        || typeof issued.token !== 'string' || !Number.isSafeInteger(issued.expiresAt)) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    saveAgentCredential(directory, { agentRef: requestId, mandateRef: receipt.mandateRef, token: issued.token, expiresAt: Number(issued.expiresAt), origin: state.origin });
    return { agentRef: requestId, mandateRef: receipt.mandateRef, status: 'approved' as const, expiresAt: issued.expiresAt };
}
export async function retrieveMandate(directory: string, agentRef: string, signal?: AbortSignal, origin?: string) {
    const registration = readAgentRegistration(directory, agentRef);
    if (!registration || origin && registration.origin !== origin) throw new AgentClientError('AGENT_ACCESS_DENIED', 401);
    const value = await agentRequest(registration.origin, '/api/agent/v1/mandate', 'Bearer ' + registration.token, undefined, signal);
    const receipt = value.receipt, issued = value.credential;
    if (!record(receipt) || receipt.agentRef !== agentRef || !isAgentId(receipt.mandateRef)
        || typeof receipt.issuedAt !== 'number' || typeof receipt.expiresAt !== 'number' || !Number.isSafeInteger(receipt.issuedAt)
        || !Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt <= Date.now()
        || receipt.expiresAt - receipt.issuedAt !== MANDATE_MAX_DURATION_MS
        || !record(issued) || typeof issued.token !== 'string' || !/^mfa_[A-Za-z0-9_-]{43}$/u.test(issued.token))
        throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    const access = { agentRef, mandateRef: receipt.mandateRef, expiresAt: receipt.expiresAt, token: issued.token, origin: registration.origin };
    saveAgentCredential(directory, access);
    return { access, receipt: { agentRef, mandateRef: access.mandateRef, issuedAt: receipt.issuedAt, expiresAt: access.expiresAt } };
}
export async function retrieveAgentMandate(directory: string, agentRef: string, signal?: AbortSignal, origin?: string) {
    return (await retrieveMandate(directory, agentRef, signal, origin)).receipt;
}
export async function withCurrentAgentCredential<T>(directory: string, agentRef: string, signal: AbortSignal | undefined,
    origin: string | undefined, perform: (access: AgentCredential) => Promise<T>) {
    const cached = readAgentCredential(directory, agentRef);
    if (cached && origin && cached.origin !== origin) throw new AgentClientError('AGENT_ACCESS_DENIED', 401);
    if (cached) {
        try { return { access: cached, result: await perform(cached) }; }
        catch (error) {
            if (!(error instanceof AgentClientError) || error.status !== 401 || !readAgentRegistration(directory, agentRef)) throw error;
        }
    }
    const { access } = await retrieveMandate(directory, agentRef, signal, origin);
    return { access, result: await perform(access) };
}
export async function loadAgentVisitContext(directory: string, agentRef: string, signal?: AbortSignal, origin?: string) {
    const { access, result: context } = await withCurrentAgentCredential(directory, agentRef, signal, origin,
        current => agentRequest(current.origin, '/api/agent/v1/context', 'Bearer ' + current.token, undefined, signal));
    if (context.agentRef !== agentRef || context.mandateRef !== access.mandateRef || typeof context.publicKey !== 'string' || !Array.isArray(context.operations)) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    return { access, publicKey: context.publicKey, operations: context.operations as unknown[],
        modelProvider: context.modelProvider, allowsClinicalEgress: context.allowsClinicalEgress };
}
