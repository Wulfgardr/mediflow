import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readAgentCredential, type AgentCredential } from './credentials';
import { sealAgentItemNode } from './cassette-crypto';
import { AgentClientError, agentRequest, createState, invalid, loadAgentVisitContext, readState, record, replaceState, statePath, withCurrentAgentCredential } from './agent-link';
import { AGENT_ITEM_OPERATION, cassetteItems, type AgentCassetteItem } from '../../../lib/agent-cassette-contract';
import { AGENT_MAX_ITEM_BYTES, isAgentId, validAgentEnvelope, type AgentEnvelope } from '../../../lib/agent-cassette-crypto';
import { parsePreparedExtraction, DOSSIER_PREPARED_MAX_BYTES } from '../../../lib/domain/documents/dossier-prepared';
import type { VisitConfirmationReceipt } from '../../../lib/agent-visit-confirmation-contract';
import { isValidItalianTaxCode } from '../../../lib/patient-identity';

export { AgentClientError, agentOrigin, agentRequest, completeAgentPairing, loadAgentVisitContext, requestAgentPairing, retrieveAgentMandate } from './agent-link';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export type AgentVisitPlan = { version: 1; inputFingerprint: string; contentFingerprint?: string; replaces?: string; agentRef: string; mandateRef: string; visitId: string; anchor: AgentEnvelope; items: AgentCassetteItem[] };
function readSource(file: string, max: number): Buffer {
    let fd: number | undefined;
    try {
        const original = fs.lstatSync(file), physical = fs.realpathSync(file);
        if (original.isSymbolicLink()) throw invalid();
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const stat = fs.fstatSync(fd);
        if (stat.dev !== original.dev || stat.ino !== original.ino || !stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > max) throw invalid();
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw invalid();
        return bytes;
    } catch { throw new AgentClientError('AGENT_FILE_INVALID'); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function prepareAgentVisit(publicKey: string, agentRef: string, mandateRef: string, extractionFile: string, fiscalCode: string, transcriptionFile?: string, visitId: string = randomUUID(), replaces?: string): AgentVisitPlan {
    if (!extractionFile.toLowerCase().endsWith('.json') || transcriptionFile && !transcriptionFile.toLowerCase().endsWith('.txt')) throw invalid();
    if (!isAgentId(visitId) || !isAgentId(agentRef) || !isAgentId(mandateRef) || !isValidItalianTaxCode(fiscalCode) || fiscalCode !== fiscalCode.toUpperCase()) throw invalid();
    if (replaces !== undefined && (!isAgentId(replaces) || replaces === visitId)) throw invalid();
    const extractionBytes = readSource(extractionFile, DOSSIER_PREPARED_MAX_BYTES);
    const parsed = parsePreparedExtraction(new TextDecoder('utf-8', { fatal: true }).decode(extractionBytes), 'document-only');
    if (!parsed.ok || parsed.warnings.length || !parsed.value.sources.length) throw invalid();
    const fingerprintSource = replaces ? JSON.stringify([replaces, parsed.value.sources]) : extractionBytes;
    const fingerprint = createHash('sha256').update(JSON.stringify([agentRef, mandateRef, fiscalCode])).update(fingerprintSource);
    const content = createHash('sha256').update(JSON.stringify([agentRef, fiscalCode])).update(fingerprintSource);
    const items: AgentCassetteItem[] = [];
    const seal = (kind: AgentCassetteItem['kind'], value: unknown, documentHash: string | null = null) => {
        const id = randomUUID(), bytes = new TextEncoder().encode(JSON.stringify(value));
        try { items.push({ id, kind, envelope: sealAgentItemNode(publicKey, { mandateRef, visitId, itemId: id, kind }, bytes), byteLength: bytes.length, documentHash }); }
        finally { bytes.fill(0); }
    };
    const kinds = { therapy: 'therapy', service_prescription: 'service', diagnosis: 'diagnosis', exemption: 'exemption', observation: 'observation' } as const;
    for (const source of parsed.value.sources) {
        if (source.patient?.taxCode !== fiscalCode || path.basename(source.fileName) !== source.fileName || !source.fileName.toLowerCase().endsWith('.pdf')) throw invalid();
        const bytes = readSource(path.join(path.dirname(extractionFile), source.fileName), AGENT_MAX_ITEM_BYTES);
        if (sha(bytes) !== source.sha256 || bytes.subarray(0, 5).toString() !== '%PDF-') throw new AgentClientError('AGENT_FILE_INVALID');
        fingerprint.update(source.sha256);
        content.update(source.sha256);
        const provenance = { sha256: source.sha256, fileName: source.fileName, documentDate: source.documentDate };
        seal('pdf', { name: source.fileName, base64: bytes.toString('base64') }, source.sha256);
        for (const fact of source.facts) {
            if (fact.kind === 'document_entry' && source.fileName === 'nota-visita.pdf' && fact.values.text) {
                seal('note', { text: fact.values.text, date: fact.values.date || source.documentDate, source: provenance, quote: fact.quote ?? null });
            } else if (Object.hasOwn(kinds, fact.kind)) {
                seal(kinds[fact.kind as keyof typeof kinds], { values: fact.values, source: provenance, quote: fact.quote ?? null });
            } else throw invalid();
        }
    }
    if (transcriptionFile) {
        const bytes = readSource(transcriptionFile, AGENT_MAX_ITEM_BYTES); fingerprint.update(bytes); content.update(bytes);
        seal('transcription', { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
    }
    cassetteItems({ itemsCiphertext: JSON.stringify(items) });
    const identity = Object.fromEntries((['firstName', 'lastName'] as const).flatMap(field => {
        const candidates = [...new Set(parsed.value.sources.flatMap(source => source.patient?.[field] ? [source.patient[field]] : []))];
        return candidates.length === 1 ? [[field, candidates[0]]] : [];
    }));
    const anchorBytes = new TextEncoder().encode(JSON.stringify({ fiscalCode, ...identity }));
    const anchor = sealAgentItemNode(publicKey, { mandateRef, visitId, itemId: visitId, kind: 'anchor' }, anchorBytes);
    anchorBytes.fill(0);
    return { version: 1, inputFingerprint: fingerprint.digest('hex'), contentFingerprint: content.digest('hex'), ...(replaces ? { replaces } : {}), agentRef, mandateRef, visitId, anchor, items };
}
function credential(directory: string, agentRef: string): AgentCredential {
    const value = readAgentCredential(directory, agentRef);
    if (!value) throw new AgentClientError('AGENT_ACCESS_DENIED', 401);
    return value;
}
function visitPlan(value: unknown): value is AgentVisitPlan {
    if (!record(value)) return false;
    const keys = Object.keys(value).filter(key => key !== 'contentFingerprint' && key !== 'replaces').sort().join(',');
    if (keys !== 'agentRef,anchor,inputFingerprint,items,mandateRef,version,visitId') return false;
    if (value.replaces !== undefined && (!isAgentId(value.replaces) || value.replaces === value.visitId)) return false;
    if (value.version !== 1
        || typeof value.inputFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.inputFingerprint)
        || (value.contentFingerprint !== undefined && (typeof value.contentFingerprint !== 'string' || !/^[a-f0-9]{64}$/u.test(value.contentFingerprint)))
        || ![value.agentRef, value.mandateRef, value.visitId].every(isAgentId) || !validAgentEnvelope(value.anchor) || !Array.isArray(value.items)) return false;
    try { cassetteItems({ itemsCiphertext: JSON.stringify(value.items) }); return true; } catch { return false; }
}
async function depositAgentVisit(access: AgentCredential, plan: AgentVisitPlan, signal?: AbortSignal) {
    if (!visitPlan(plan) || access.agentRef !== plan.agentRef) throw new AgentClientError('AGENT_STATE_INVALID');
    if (access.mandateRef !== plan.mandateRef) throw new AgentClientError('AGENT_STATE_INVALID');
    const call = async (body: unknown) => {
        const value = await agentRequest(access.origin, '/api/agent/v1/visits', 'Bearer ' + access.token, body, signal);
        const receipt = value.receipt;
        if (!record(receipt) || receipt.visitId !== plan.visitId || receipt.mandateRef !== access.mandateRef || receipt.agentRef !== access.agentRef
            || !Number.isSafeInteger(receipt.revision) || !['open', 'closed'].includes(String(receipt.status)) || !Number.isSafeInteger(receipt.itemCount)
            || !['openai', 'anthropic', 'local'].includes(String(receipt.modelProvider)) || typeof receipt.allowsClinicalEgress !== 'boolean') throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
        return { visitId: plan.visitId, mandateRef: access.mandateRef, agentRef: access.agentRef, revision: Number(receipt.revision), status: String(receipt.status), itemCount: Number(receipt.itemCount), modelProvider: receipt.modelProvider, allowsClinicalEgress: receipt.allowsClinicalEgress };
    };
    let receipt = await call({ operation: 'visita.apri', visitId: plan.visitId, anchor: plan.anchor, ...(plan.replaces ? { replaces: plan.replaces } : {}) });
    if (receipt.status === 'closed') return receipt;
    for (const item of plan.items) receipt = await call({ operation: AGENT_ITEM_OPERATION[item.kind], visitId: plan.visitId, expectedRevision: receipt.revision, item });
    return call({ operation: 'visita.chiudi', visitId: plan.visitId, expectedRevision: receipt.revision });
}
export async function prepareAndDepositAgentVisit(directory: string, agentRef: string, extraction: string, fiscalCode: string, transcription?: string, visitId?: string, signal?: AbortSignal, replaces?: string) {
    const { access, publicKey, operations } = await loadAgentVisitContext(directory, agentRef, signal);
    let plan = prepareAgentVisit(publicKey, agentRef, access.mandateRef, extraction, fiscalCode, transcription, visitId, replaces);
    if (!['visita.apri', 'visita.chiudi', ...plan.items.map(item => AGENT_ITEM_OPERATION[item.kind])].every(operation => operations.includes(operation))) throw new AgentClientError('AGENT_ACCESS_DENIED', 403);
    try { createState(directory, 'visit', plan.visitId, plan); }
    catch (error) {
        const existing = readState(directory, 'visit', plan.visitId);
        if (!visitPlan(existing)) throw error;
        if (existing.mandateRef === plan.mandateRef && existing.inputFingerprint === plan.inputFingerprint) {
            plan = existing;
        } else if (existing.agentRef === plan.agentRef && existing.mandateRef !== plan.mandateRef
            && existing.contentFingerprint !== undefined && existing.contentFingerprint === plan.contentFingerprint) {
            replaceState(directory, 'visit', plan.visitId, plan);
        } else {
            throw error;
        }
    }
    return depositAgentVisit(access, plan, signal).catch(error => {
        if (error instanceof AgentClientError) {
            const conflict = replaces && (error.status === 404 || error.status === 409);
            throw new AgentClientError(conflict ? 'AGENT_REPLACEMENT_CONFLICT' : error.code, error.status, plan.visitId);
        }
        throw new AgentClientError('AGENT_HTTP_UNAVAILABLE', undefined, plan.visitId);
    });
}
export async function resumeAgentVisit(directory: string, agentRef: string, visitId: string, signal?: AbortSignal) {
    const plan = readState(directory, 'visit', visitId);
    if (!visitPlan(plan) || plan.agentRef !== agentRef) throw new AgentClientError('AGENT_STATE_INVALID');
    return depositAgentVisit(credential(directory, agentRef), plan, signal);
}

export function resumeAgentReference(directory: string, visitId: string): string | undefined {
    const file = statePath(directory, 'visit', visitId);
    if (!fs.existsSync(file)) return undefined;
    const plan = readState(directory, 'visit', visitId);
    if (!visitPlan(plan)) throw new AgentClientError('AGENT_STATE_INVALID');
    return plan.agentRef;
}

export async function requestAgentVisitConfirmation(directory: string, agentRef: string,
    operation: { visitId: string } | { reference: string }, signal?: AbortSignal, origin?: string): Promise<VisitConfirmationReceipt> {
    const id = 'visitId' in operation ? operation.visitId : operation.reference;
    if (!isAgentId(id)) throw invalid();
    const { result } = await withCurrentAgentCredential(directory, agentRef, signal, origin, access => 'visitId' in operation
        ? agentRequest(access.origin, '/api/agent/v1/confirmation', 'Bearer ' + access.token, { visitId: id }, signal)
        : agentRequest(access.origin, `/api/agent/v1/confirmation?reference=${id}`, 'Bearer ' + access.token, undefined, signal));
    if (!isAgentId(result.reference) || typeof result.status !== 'string' || !['waiting', 'applied', 'not_applied', 'unavailable'].includes(result.status)
        || ('reference' in operation && id !== result.reference)) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    return { reference: result.reference, status: result.status as VisitConfirmationReceipt['status'] };
}
