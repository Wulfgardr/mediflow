import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPrivateDirectory } from '../../scripts/windows-private-directory.mjs';
import {
    type AgentCredential, type AgentRegistrationCredential, inside as isInside, synchronizedPath as isBlockedSyncedPath, validOrigin, writePrivateFileAt,
} from '../../packages/agent-client/src/credentials';
import {
    AGENT_PATIENT_CONTEXT_MAX_BYTES,
    AGENT_PATIENT_CONTEXT_SCHEMA,
    type AgentPatientContextEnvelope,
} from '../agent-local-kit-context-contract';

export class LocalKitPathError extends Error {
    constructor(readonly code: 'LOCAL_KIT_PATH_INVALID' | 'LOCAL_KIT_WRITE_FAILED' = 'LOCAL_KIT_PATH_INVALID') {
        super(code);
    }
}

const MAX_DEPOSITO_BYTES = 65536;
export const LOCAL_KIT_CONTEXT_DIR_NAME = 'contesto-pazienti';
export const LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME = 'riferimento-pazienti.json';
const PATIENT_REFERENCE_KEY_RE = /^[a-f0-9]{64}$/u;
const CONTEXT_FILE_RE = /^([a-f0-9]{64})\.json$/u;

function isOwnedByCurrentUser(stat: fs.Stats): boolean {
    return process.platform === 'win32' || stat.uid === process.getuid?.();
}

function isPrivateFile(stat: fs.Stats): boolean {
    return stat.isFile() && stat.nlink === 1 && isOwnedByCurrentUser(stat)
        && (process.platform === 'win32' || (stat.mode & 0o7777) === 0o600);
}

export function defaultLocalKitPath(): string {
    return path.join(os.homedir(), 'Antigravity', 'mf-ambulatorio-kit');
}

export function isValidLoopbackOrigin(value: unknown): value is string {
    return typeof value === 'string' && validOrigin(value);
}

export function validateLocalKitDirectory(rawPath: string): string {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.trim() !== rawPath
        || /[\x00-\x1f\x7f]/u.test(rawPath) || !path.isAbsolute(rawPath)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    const resolved = path.resolve(rawPath);
    try {
        const physical = fs.realpathSync(resolved);
        for (const candidate of [resolved, physical]) {
            const stat = fs.lstatSync(candidate);
            if (isBlockedSyncedPath(candidate) || stat.isSymbolicLink() || !stat.isDirectory() || !isOwnedByCurrentUser(stat)) throw new LocalKitPathError();
        }
        assertPrivateDirectory(physical);
        return physical;
    } catch {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
}

function openRegularKitFile(file: string): number {
    const expected = fs.lstatSync(file, { bigint: true });
    if (!expected.isFile() || expected.nlink !== BigInt(1)) throw new LocalKitPathError();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (opened.dev !== expected.dev || opened.ino !== expected.ino || !opened.isFile() || opened.nlink !== BigInt(1)) {
            throw new LocalKitPathError();
        }
        return fd;
    } catch (error) {
        fs.closeSync(fd);
        throw error;
    }
}

function readKitJson(file: string, maxBytes: number, privateOnly: boolean): unknown {
    const fd = openRegularKitFile(file);
    try {
        const stat = fs.fstatSync(fd);
        if (!isOwnedByCurrentUser(stat) || (privateOnly && !isPrivateFile(stat)) || stat.size > maxBytes) throw new LocalKitPathError();
        return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally {
        fs.closeSync(fd);
    }
}

export function readDepositoJson(kitPath: string): Record<string, unknown> {
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    try {
        const parsed = readKitJson(path.join(physicalKitDir, 'deposito.json'), MAX_DEPOSITO_BYTES, false);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new LocalKitPathError();
        return parsed as Record<string, unknown>;
    } catch (error) {
        if (error instanceof LocalKitPathError) throw error;
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
}

function physicalPathOf(target: string): string {
    const rest: string[] = [];
    let current = target;
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) return target;
        rest.unshift(path.basename(current));
        current = parent;
    }
    return path.join(fs.realpathSync(current), ...rest);
}

export function validateKitCredentialsDirectory(kitPath: string, deposito: Record<string, unknown>): string {
    const rawResolvedKit = path.resolve(kitPath);
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    let relative: string;
    if (typeof deposito.credenziali === 'string' && deposito.credenziali.trim().length > 0) {
        const candidate = deposito.credenziali.trim();
        if (/[\x00-\x1f\x7f]/u.test(candidate) || !path.isAbsolute(candidate)) {
            throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
        }
        const resolvedCandidate = physicalPathOf(path.resolve(candidate));
        if (isInside(physicalKitDir, resolvedCandidate)) {
            relative = path.relative(physicalKitDir, resolvedCandidate);
        } else if (isInside(rawResolvedKit, resolvedCandidate)) {
            relative = path.relative(rawResolvedKit, resolvedCandidate);
        } else {
            throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
        }
        if (!relative || relative === '.' || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
            throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
        }
    } else {
        relative = '.agente';
    }

    const segments = relative.split(path.sep).filter(Boolean);
    if (!segments.length) throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');

    let current = physicalKitDir;
    for (const segment of segments) {
        current = path.join(current, segment);
        if (fs.existsSync(current)) {
            const stat = fs.lstatSync(current);
            if (stat.isSymbolicLink() || !stat.isDirectory() || !isOwnedByCurrentUser(stat)) {
                throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
            }
        }
    }

    if (fs.existsSync(current)) assertPrivateCredentialsDirectory(current);
    return current;
}

function assertPrivateCredentialsDirectory(directory: string): void {
    const stat = fs.lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isOwnedByCurrentUser(stat)
        || (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
}

export function resolveKitCredentialsDirectory(kitPath: string, deposito: Record<string, unknown>): string {
    const directory = validateKitCredentialsDirectory(kitPath, deposito);
    if (!fs.existsSync(directory)) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        assertPrivateCredentialsDirectory(directory);
    }
    return directory;
}

function writeAtomicPrivateFile(directory: string, filename: string, content: string, requirePrivateExisting: boolean): void {
    try {
        writePrivateFileAt(directory, filename, content, requirePrivateExisting ? 'replace' : 'overwrite');
    } catch {
        throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    }
}

export function writeLocalKitCredentials(
    kitPath: string,
    access: AgentCredential,
    registration: AgentRegistrationCredential,
    patientReferenceKey: string,
): void {
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    const deposito = readDepositoJson(physicalKitDir);
    const credsDir = resolveKitCredentialsDirectory(kitPath, deposito);
    const accessFile = `${access.agentRef}.json`;
    const registrationFile = `${registration.agentRef}.registration.json`;
    writeAtomicPrivateFile(credsDir, accessFile, JSON.stringify(access), true);
    writeAtomicPrivateFile(credsDir, registrationFile, JSON.stringify(registration), true);
    installLocalKitPatientReference(physicalKitDir, patientReferenceKey);
    const updatedDeposito = { ...deposito, agente: access.agentRef };
    writeAtomicPrivateFile(physicalKitDir, 'deposito.json', JSON.stringify(updatedDeposito, null, 2) + '\n', false);
}

function readLocalKitPatientReference(physicalKitDir: string): string | null {
    try {
        const parsed = readKitJson(path.join(physicalKitDir, LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME), 4096, true);
        if (!parsed || typeof parsed !== 'object' || !('contextSchema' in parsed) || parsed.contextSchema !== AGENT_PATIENT_CONTEXT_SCHEMA) return null;
        const secret = 'segreto' in parsed ? parsed.segreto : undefined;
        return typeof secret === 'string' && PATIENT_REFERENCE_KEY_RE.test(secret) ? secret : null;
    } catch {
        return null;
    }
}

export function installLocalKitPatientReference(kitPath: string, patientReferenceKey: string): void {
    if (!PATIENT_REFERENCE_KEY_RE.test(patientReferenceKey)) throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    if (readLocalKitPatientReference(physicalKitDir) === patientReferenceKey) return;
    if (clearLocalKitPatientContexts(physicalKitDir).failed) throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    writeAtomicPrivateFile(
        physicalKitDir,
        LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME,
        JSON.stringify({ segreto: patientReferenceKey, contextSchema: AGENT_PATIENT_CONTEXT_SCHEMA }) + '\n',
        true,
    );
}

function unlinkSafeRegularFile(directory: string, filename: string): boolean {
    const target = path.join(directory, filename);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile() || !isOwnedByCurrentUser(stat)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    try {
        fs.unlinkSync(target);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

export function removeLocalKitCredentials(kitPath: string, agentRef: string): boolean {
    if (!/^[a-f0-9-]{36}$/u.test(agentRef)) return false;
    let contextsCleared = false;
    try {
        contextsCleared = clearLocalKitPatientContexts(kitPath).failed === 0;
    } catch {
    }
    try {
        const physicalKitDir = validateLocalKitDirectory(kitPath);
        unlinkSafeRegularFile(physicalKitDir, LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME);
        const deposito = readDepositoJson(physicalKitDir);
        const credsDir = validateKitCredentialsDirectory(kitPath, deposito);
        unlinkSafeRegularFile(credsDir, `${agentRef}.json`);
        unlinkSafeRegularFile(credsDir, `${agentRef}.registration.json`);
        if (deposito.agente === agentRef) {
            const updatedDeposito = { ...deposito, agente: null };
            writeAtomicPrivateFile(physicalKitDir, 'deposito.json', JSON.stringify(updatedDeposito, null, 2) + '\n', false);
        }
        return contextsCleared;
    } catch {
        return false;
    }
}

function resolveKitContextDirectory(kitPath: string, createIfMissing: boolean): string | null {
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    const contextDir = path.join(physicalKitDir, LOCAL_KIT_CONTEXT_DIR_NAME);
    if (!fs.lstatSync(contextDir, { throwIfNoEntry: false })) {
        if (!createIfMissing) return null;
        fs.mkdirSync(contextDir, { mode: 0o700 });
    }
    assertPrivateCredentialsDirectory(contextDir);
    return contextDir;
}

export type LocalKitPatientContextSummary = {
    exportedAt: number;
    expiresAt: number;
};

export function listLocalKitPatientContexts(kitPath: string, nowMs = Date.now()): LocalKitPatientContextSummary[] {
    const contextDir = resolveKitContextDirectory(kitPath, false);
    if (!contextDir) return [];
    const items: LocalKitPatientContextSummary[] = [];
    for (const name of fs.readdirSync(contextDir)) {
        const match = CONTEXT_FILE_RE.exec(name);
        if (!match) continue;
        try {
            const parsed = readKitJson(path.join(contextDir, name), AGENT_PATIENT_CONTEXT_MAX_BYTES + 4096, true) as Partial<AgentPatientContextEnvelope>;
            if (parsed.schema !== AGENT_PATIENT_CONTEXT_SCHEMA
                || typeof parsed.expiresAt !== 'number'
                || typeof parsed.exportedAt !== 'number'
                || !parsed.patient
                || parsed.patient.cfHash !== match[1]
                || Object.keys(parsed.patient).some(key => key !== 'cfHash' && key !== 'isAdi')) {
                continue;
            }
            if (parsed.expiresAt <= nowMs) {
                unlinkSafeRegularFile(contextDir, name);
                continue;
            }
            items.push({
                exportedAt: parsed.exportedAt,
                expiresAt: parsed.expiresAt,
            });
        } catch {
        }
    }
    items.sort((a, b) => b.exportedAt - a.exportedAt);
    return items;
}

export function writeLocalKitPatientContext(kitPath: string, envelope: AgentPatientContextEnvelope, nowMs = Date.now()): void {
    const contextDir = resolveKitContextDirectory(kitPath, true);
    if (!contextDir) throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    const filename = `${envelope.patient.cfHash}.json`;
    if (!CONTEXT_FILE_RE.test(filename)) throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    listLocalKitPatientContexts(kitPath, nowMs);
    writeAtomicPrivateFile(contextDir, filename, JSON.stringify(envelope, null, 2) + '\n', true);
}

export function removeLocalKitPatientContext(kitPath: string, cfHash: string): void {
    const filename = `${cfHash}.json`;
    if (!CONTEXT_FILE_RE.test(filename)) return;
    const contextDir = resolveKitContextDirectory(kitPath, false);
    if (!contextDir) return;
    unlinkSafeRegularFile(contextDir, filename);
}

export function clearLocalKitPatientContexts(kitPath: string): { removed: number; failed: number } {
    const contextDir = resolveKitContextDirectory(kitPath, false);
    if (!contextDir) return { removed: 0, failed: 0 };
    let removed = 0;
    let failed = 0;
    for (const name of fs.readdirSync(contextDir)) {
        if (!CONTEXT_FILE_RE.test(name)) continue;
        try {
            if (unlinkSafeRegularFile(contextDir, name)) removed += 1;
        } catch {
            failed += 1;
        }
    }
    return { removed, failed };
}
