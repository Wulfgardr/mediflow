import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPrivateDirectory } from '../../scripts/windows-private-directory.mjs';
import type { AgentCredential, AgentRegistrationCredential } from '../../packages/agent-client/src/credentials';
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

const BLOCKED_HOME_FOLDERS = ['Documents', 'Desktop', 'Downloads', 'Library/Mobile Documents', 'Library/CloudStorage'];
const MAX_DEPOSITO_BYTES = 65536;
export const LOCAL_KIT_CONTEXT_DIR_NAME = 'contesto-pazienti';
export const LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME = 'riferimento-pazienti.json';
const PATIENT_REFERENCE_KEY_RE = /^[a-f0-9]{64}$/u;
const CONTEXT_FILE_RE = /^([a-f0-9]{64})\.json$/u;

function isInside(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function isBlockedSyncedPath(candidate: string): boolean {
    const home = os.homedir();
    const blocked = BLOCKED_HOME_FOLDERS.map(relative => path.join(home, relative));
    if (blocked.some(root => isInside(root, candidate))) return true;
    const physicalBlocked = blocked.map(root => (fs.existsSync(root) ? fs.realpathSync(root) : root));
    return physicalBlocked.some(root => isInside(root, candidate));
}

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
    if (typeof value !== 'string') return false;
    try {
        const origin = new URL(value);
        return origin.origin === value && origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname);
    } catch {
        return false;
    }
}

export function validateLocalKitDirectory(rawPath: string): string {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.trim() !== rawPath
        || /[\x00-\x1f\x7f]/u.test(rawPath) || !path.isAbsolute(rawPath)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    const resolved = path.resolve(rawPath);
    if (isBlockedSyncedPath(resolved)) throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(resolved);
    } catch {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isOwnedByCurrentUser(stat)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    const physical = fs.realpathSync(resolved);
    if (isBlockedSyncedPath(physical)) throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    const physicalStat = fs.lstatSync(physical);
    if (physicalStat.isSymbolicLink() || !physicalStat.isDirectory() || !isOwnedByCurrentUser(physicalStat)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    try {
        assertPrivateDirectory(physical);
    } catch {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
    return physical;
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

export function readDepositoJson(kitPath: string): Record<string, unknown> {
    const physicalKitDir = validateLocalKitDirectory(kitPath);
    const depositoPath = path.join(physicalKitDir, 'deposito.json');
    let fd: number | undefined;
    try {
        fd = openRegularKitFile(depositoPath);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || !isOwnedByCurrentUser(stat) || stat.size > MAX_DEPOSITO_BYTES) {
            throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
        }
        const parsed: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
        }
        return parsed as Record<string, unknown>;
    } catch (error) {
        if (error instanceof LocalKitPathError) throw error;
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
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
    const destination = path.join(directory, filename);
    try {
        const stat = fs.lstatSync(destination);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || !isOwnedByCurrentUser(stat)
            || (requirePrivateExisting && !isPrivateFile(stat))) {
            throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
        }
    } catch (error) {
        if (error instanceof LocalKitPathError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    }
    const temporary = path.join(directory, `.mediflow-${randomUUID()}.tmp`);
    let owned = false;
    try {
        const fd = fs.openSync(
            temporary,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
            0o600,
        );
        owned = true;
        try {
            fs.writeFileSync(fd, content, 'utf8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, destination);
        owned = false;
    } catch {
        throw new LocalKitPathError('LOCAL_KIT_WRITE_FAILED');
    } finally {
        if (owned) fs.unlinkSync(temporary);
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
    let fd: number | undefined;
    try {
        fd = openRegularKitFile(path.join(physicalKitDir, LOCAL_KIT_PATIENT_REFERENCE_FILE_NAME));
        const stat = fs.fstatSync(fd);
        if (!isPrivateFile(stat) || stat.size > 4096) return null;
        const parsed: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !('contextSchema' in parsed) || parsed.contextSchema !== AGENT_PATIENT_CONTEXT_SCHEMA) return null;
        const secret = 'segreto' in parsed ? parsed.segreto : undefined;
        return typeof secret === 'string' && PATIENT_REFERENCE_KEY_RE.test(secret) ? secret : null;
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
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
    let stat = fs.lstatSync(contextDir, { throwIfNoEntry: false });
    if (!stat) {
        if (!createIfMissing) return null;
        fs.mkdirSync(contextDir, { mode: 0o700 });
        stat = fs.lstatSync(contextDir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isOwnedByCurrentUser(stat)
        || (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700)) {
        throw new LocalKitPathError('LOCAL_KIT_PATH_INVALID');
    }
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
        const filePath = path.join(contextDir, name);
        let fd: number | undefined;
        try {
            fd = openRegularKitFile(filePath);
            const stat = fs.fstatSync(fd);
            if (!isPrivateFile(stat) || stat.size > AGENT_PATIENT_CONTEXT_MAX_BYTES + 4096) continue;
            const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as Partial<AgentPatientContextEnvelope>;
            if (parsed.schema !== AGENT_PATIENT_CONTEXT_SCHEMA
                || typeof parsed.expiresAt !== 'number'
                || typeof parsed.exportedAt !== 'number'
                || !parsed.patient
                || parsed.patient.cfHash !== match[1]
                || Object.keys(parsed.patient).some(key => key !== 'cfHash' && key !== 'isAdi')) {
                continue;
            }
            if (parsed.expiresAt <= nowMs) {
                fs.closeSync(fd);
                fd = undefined;
                unlinkSafeRegularFile(contextDir, name);
                continue;
            }
            items.push({
                exportedAt: parsed.exportedAt,
                expiresAt: parsed.expiresAt,
            });
        } catch {
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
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
