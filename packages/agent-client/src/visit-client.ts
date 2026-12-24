import { patientAllergySchema } from '../../../lib/patient-allergies';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readAgentCredential } from './credentials';
import { sealAgentItemNode } from './cassette-crypto';
import { AgentClientError, agentRequest, createState, invalid, loadAgentVisitContext, readState, statePath, withCurrentAgentCredential, type VisitPlanKey } from './agent-link';
import { AGENT_ITEM_OPERATION, cassetteItems, type AgentCassetteItem } from '../../../lib/agent-cassette-contract';
import { AGENT_MAX_ITEM_BYTES, isAgentId, validAgentEnvelope, type AgentEnvelope, type AgentItemKind } from '../../../lib/agent-cassette-crypto';
import { parsePreparedExtraction, DOSSIER_PREPARED_MAX_BYTES } from '../../../lib/domain/documents/dossier-prepared';
import type { AgentVisitOutcome, VisitConfirmationReceipt } from '../../../lib/agent-visit-confirmation-contract';
import { isValidItalianTaxCode } from '../../../lib/patient-identity';

export { AgentClientError, agentOrigin, agentRequest, completeAgentPairing, loadAgentVisitContext, requestAgentPairing, retrieveAgentMandate } from './agent-link';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const agentId = z.string().refine(isAgentId);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const visitIdentity = z.strictObject({ visitId: agentId, agentRef: agentId, mandateRef: agentId, replaces: agentId.optional() })
    .refine(plan => plan.replaces !== plan.visitId);
const planSchema = visitIdentity.safeExtend({
    skipped: z.array(z.strictObject({ kind: z.string(), position: z.int().positive(), operation: z.string() })).optional(),
    version: z.literal(1), inputFingerprint: digest, contentFingerprint: digest.optional(),
    anchor: z.custom<AgentEnvelope>(validAgentEnvelope), items: z.custom<AgentCassetteItem[]>(Array.isArray),
});
export type AgentVisitPlan = z.infer<typeof planSchema>;
function readSource(file: string, max: number): Buffer {
    let fd: number | undefined;
    try {
        const original = fs.lstatSync(file);
        if (!original.isFile()) throw invalid();
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (stat.dev !== original.dev || stat.ino !== original.ino || !stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > max) throw invalid();
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== stat.size || fs.fstatSync(fd).mtimeMs !== stat.mtimeMs) throw invalid();
        return bytes;
    } catch { throw new AgentClientError('AGENT_FILE_INVALID'); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}
function visitSealer(publicKey: string, mandateRef: string, visitId: string) {
    const items: AgentCassetteItem[] = [];
    const sealed = (itemId: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        try { return { envelope: sealAgentItemNode(publicKey, { mandateRef, visitId, itemId, kind }, bytes), byteLength: bytes.length }; }
        finally { bytes.fill(0); }
    };
    return { items, anchor: (value: unknown) => sealed(visitId, 'anchor', value).envelope,
        seal(kind: AgentCassetteItem['kind'], value: unknown, documentHash: string | null = null) {
            const id = randomUUID();
            items.push({ id, kind, ...sealed(id, kind, value), documentHash });
        } };
}
export function prepareAgentVisit(publicKey: string, agentRef: string, mandateRef: string, extractionFile: string, fiscalCode: string, transcriptionFile?: string, visitId: string = randomUUID(), replaces?: string): AgentVisitPlan {
    if (!extractionFile.toLowerCase().endsWith('.json') || transcriptionFile && !transcriptionFile.toLowerCase().endsWith('.txt')) throw invalid();
    if (!visitIdentity.safeParse({ agentRef, mandateRef, visitId, replaces }).success || !isValidItalianTaxCode(fiscalCode) || fiscalCode !== fiscalCode.toUpperCase()) throw invalid();
    const extractionBytes = readSource(extractionFile, DOSSIER_PREPARED_MAX_BYTES);
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(extractionBytes));
    const extra = z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('allergy'), values: patientAllergySchema.omit({ id: true, attestation: true }), quote: z.string().trim().min(12).max(600) }),
        z.object({ kind: z.literal('checkup'), values: z.strictObject({ title: z.string().trim().min(1).max(256), date: z.iso.date() }), quote: z.string().trim().min(12).max(600) }),
    ]);
    const additions = new Map<string, z.infer<typeof extra>[]>();
    if (!Array.isArray(raw?.sources)) throw invalid();
    for (const source of raw.sources) {
        if (!Array.isArray(source?.facts)) continue;
        const rows: z.infer<typeof extra>[] = [];
        source.facts = source.facts.filter((fact: { kind?: string }) => {
            if (fact?.kind !== 'allergy' && fact?.kind !== 'checkup') return true;
            const result = extra.safeParse(fact);
            if (!result.success) throw invalid();
            rows.push(result.data);
            return false;
        });
        additions.set(String(source.sha256).trim().toLowerCase(), rows);
    }
    const parsed = parsePreparedExtraction(JSON.stringify(raw), 'document-and-proposal');
    if (!parsed.ok || parsed.warnings.length || !parsed.value.sources.length) throw invalid();
    const fingerprintSource = replaces ? JSON.stringify([replaces, parsed.value.sources, ...[...additions.values()].flat()]) : extractionBytes;
    const fingerprint = createHash('sha256').update(JSON.stringify([agentRef, mandateRef, fiscalCode])).update(fingerprintSource);
    const content = createHash('sha256').update(JSON.stringify([agentRef, fiscalCode])).update(fingerprintSource);
    const { items, seal, anchor } = visitSealer(publicKey, mandateRef, visitId);
    const kinds = { therapy: 'therapy', service_prescription: 'service', diagnosis: 'diagnosis', exemption: 'exemption', observation: 'observation' } as const;
    for (const source of parsed.value.sources) {
        if (source.patient?.taxCode !== fiscalCode || path.basename(source.fileName) !== source.fileName || !source.fileName.toLowerCase().endsWith('.pdf')) throw invalid();
        const bytes = readSource(path.join(path.dirname(extractionFile), source.fileName), AGENT_MAX_ITEM_BYTES);
        if (sha(bytes) !== source.sha256 || bytes.subarray(0, 5).toString() !== '%PDF-') throw new AgentClientError('AGENT_FILE_INVALID');
        fingerprint.update(source.sha256);
        content.update(source.sha256);
        const provenance = { sha256: source.sha256, fileName: source.fileName, documentDate: source.documentDate };
        seal('pdf', { name: source.fileName, base64: bytes.toString('base64') }, source.sha256);
        for (const { kind, values, quote } of additions.get(source.sha256) ?? []) seal(kind, { values, source: provenance, quote });
        for (const fact of source.facts) {
            if (fact.kind === 'document_entry' && source.fileName === 'nota-visita.pdf' && fact.values.text) {
                seal('note', { text: fact.values.text, date: fact.values.date || source.documentDate, source: provenance, quote: fact.quote ?? null });
            } else if (Object.hasOwn(kinds, fact.kind)) {
                const values = fact.kind === 'diagnosis' && fact.values.proposedCode
                    ? { ...fact.values, proposedSystem: 'ICD-11', codeStatus: 'proposto' } : fact.values;
                seal(kinds[fact.kind as keyof typeof kinds], { values, source: provenance, quote: fact.quote ?? null });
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
    return { version: 1, inputFingerprint: fingerprint.digest('hex'), contentFingerprint: content.digest('hex'), ...(replaces ? { replaces } : {}), agentRef, mandateRef, visitId, anchor: anchor({ fiscalCode, ...identity }), items };
}
const visitWithoutCode = visitIdentity.safeExtend({
    date: z.iso.date().refine(date => date <= new Date().toLocaleDateString('sv')),
    texts: z.array(z.strictObject({ kind: z.enum(['note', 'transcription']), file: z.string().regex(/\.txt$/iu) })).min(1),
});
export type VisitWithoutCode = Pick<z.infer<typeof visitWithoutCode>, 'visitId' | 'replaces' | 'date'> & { note?: string | undefined; transcription?: string | undefined };
function prepareAgentVisitWithoutCode(publicKey: string, agentRef: string, mandateRef: string, { visitId, replaces, date, note, transcription }: VisitWithoutCode): AgentVisitPlan {
    const { texts } = visitWithoutCode.parse({ agentRef, mandateRef, visitId, replaces, date, texts: [{ kind: 'note', file: note }, { kind: 'transcription', file: transcription }].filter(({ file }) => file) });
    const { items, seal, anchor } = visitSealer(publicKey, mandateRef, visitId);
    const written = texts.map(({ kind, file }) => {
        const text = z.string().regex(/\S/u).parse(new TextDecoder('utf-8', { fatal: true }).decode(readSource(file, AGENT_MAX_ITEM_BYTES)));
        seal(kind, { text, date });
        return [kind, text];
    });
    cassetteItems({ itemsCiphertext: JSON.stringify(items) });
    const fingerprint = (...refs: string[]) => sha(JSON.stringify([...refs, 'none', replaces, date, written]));
    return { version: 1, inputFingerprint: fingerprint(agentRef, mandateRef), contentFingerprint: fingerprint(agentRef), replaces, agentRef, mandateRef, visitId, anchor: anchor({ identifierType: 'none' }), items };
}
const planDigest = (plan: AgentVisitPlan) => sha(JSON.stringify([
    plan.visitId, plan.agentRef, plan.mandateRef, plan.replaces, plan.inputFingerprint, plan.contentFingerprint, plan.anchor, plan.items, ...(plan.skipped ?? []),
]));
const storedPlan = planSchema.safeExtend({ checksum: digest.optional() });
const blocked = (visitId: string) => new AgentClientError('AGENT_STATE_INVALID', 409, visitId);
export class AgentVisitOpenedUnderPreviousMandate extends AgentClientError {
    constructor(visitId: string) { super('AGENT_STATE_INVALID', 409, visitId); }
}
type AgentVisitContext = Awaited<ReturnType<typeof loadAgentVisitContext>>;
function savedPlan(directory: string, visitId: string, kind: VisitPlanKey, candidate?: AgentVisitPlan) {
    if (candidate) {
        try { createState(directory, kind, visitId, { ...candidate, checksum: planDigest(candidate) }); return candidate; }
        catch (error) { if (!fs.existsSync(statePath(directory, kind, visitId))) throw error; }
    }
    try {
        const plan = storedPlan.parse(readState(directory, kind, visitId));
        if (plan.visitId !== visitId || plan.checksum !== undefined && plan.checksum !== planDigest(plan)) throw blocked(visitId);
        if (!cassetteItems({ itemsCiphertext: JSON.stringify(plan.items) }).length) throw blocked(visitId);
        return plan;
    } catch { throw blocked(visitId); }
}

async function depositAgentVisit(directory: string, agent: string | AgentVisitContext, visitId: string, signal?: AbortSignal, candidate?: AgentVisitPlan) {
    const access = typeof agent === 'string' ? readAgentCredential(directory, agent) : agent.access;
    if (!access) throw new AgentClientError('AGENT_ACCESS_DENIED', 401, visitId);
    const context = typeof agent === 'string' ? undefined : agent;
    const input = candidate ?? savedPlan(directory, visitId, 'visit');
    const permits = (plan: AgentVisitPlan) => !context || ['visita.apri', 'visita.chiudi', ...plan.items.map(item => AGENT_ITEM_OPERATION[item.kind])].every(operation => context.operations.includes(operation));
    if (!permits(input)) throw new AgentClientError('AGENT_ACCESS_DENIED', 403, visitId);
    const original = candidate ? savedPlan(directory, visitId, 'visit', candidate) : input;
    const renewal = original.mandateRef !== access.mandateRef;
    const matches = (other: AgentVisitPlan) => other.agentRef === original.agentRef && other.replaces === original.replaces
        && other.contentFingerprint === original.contentFingerprint;
    if (original.agentRef !== access.agentRef || renewal && (!original.contentFingerprint || candidate && !matches(candidate))) throw blocked(visitId);
    const plan = renewal ? savedPlan(directory, visitId, { renewal: access.mandateRef }, candidate) : original;
    if (!matches(plan) || plan.mandateRef !== access.mandateRef || !permits(plan)
        || candidate && (plan.inputFingerprint !== candidate.inputFingerprint || plan.replaces !== candidate.replaces)) throw blocked(visitId);
    const count = plan.items.length;
    const expected = z.object({
        visitId: z.literal(visitId), mandateRef: z.literal(access.mandateRef), agentRef: z.literal(access.agentRef),
        revision: z.int(), itemCount: z.int().max(count), status: z.enum(['open', 'closed']),
        modelProvider: z.enum(['openai', 'anthropic', 'local']), allowsClinicalEgress: z.boolean(),
    }).refine(r => r.status === 'closed' ? r.itemCount === count && r.revision === count + 2 : r.revision === r.itemCount + 1);
    const unavailable = () => new AgentClientError('AGENT_HTTP_UNAVAILABLE', undefined, visitId);
    const call = async (body: { operation: string; item?: AgentCassetteItem; anchor?: AgentEnvelope; replaces?: string | undefined }, minimum: number, previous?: z.infer<typeof expected>) => {
        const payload = { visitId, expectedRevision: previous?.revision, ...body };
        const value = await agentRequest(access.origin, '/api/agent/v1/visits', 'Bearer ' + access.token, payload, signal);
        const result = expected.safeParse(value.receipt);
        if (!result.success || result.data.itemCount < minimum) throw unavailable();
        const policy = previous ?? context;
        if (previous && result.data.revision < previous.revision) throw unavailable();
        if (policy && (result.data.modelProvider !== policy.modelProvider || result.data.allowsClinicalEgress !== policy.allowsClinicalEgress)) throw unavailable();
        return result.data;
    };
    try {
        let receipt = await call({ operation: 'visita.apri', anchor: plan.anchor, replaces: plan.replaces }, 0);
        for (const [index, item] of plan.items.entries()) {
            receipt = await call({ operation: AGENT_ITEM_OPERATION[item.kind], item }, index + 1, receipt);
        }
        if (receipt.status === 'open') receipt = await call({ operation: 'visita.chiudi' }, count, receipt);
        if (receipt.status !== 'closed') throw unavailable();
        return plan.skipped ? { ...receipt, skipped: plan.skipped } : receipt;
    } catch (error) {
        if (!(error instanceof AgentClientError)) throw unavailable();
        if (renewal && !plan.replaces && error.status === 404) throw new AgentVisitOpenedUnderPreviousMandate(visitId);
        const conflict = plan.replaces && (error.status === 404 || error.status === 409);
        throw new AgentClientError(conflict ? 'AGENT_REPLACEMENT_CONFLICT' : error.code, error.status, visitId);
    }
}
export async function depositPreparedAgentVisit(directory: string, context: AgentVisitContext, extraction: string, fiscalCode: string, transcription?: string, visitId?: string, signal?: AbortSignal, replaces?: string) {
    const { access, publicKey } = context;
    const plan = prepareAgentVisit(publicKey, access.agentRef, access.mandateRef, extraction, fiscalCode, transcription, visitId, replaces);
    const skipped: NonNullable<AgentVisitPlan['skipped']> = [];
    plan.items = plan.items.filter(({ kind }, index) => {
        const operation = AGENT_ITEM_OPERATION[kind];
        if (!operation.startsWith('visita.proponi.') || context.operations.includes(operation)) return true;
        skipped.push({ kind, position: index + 1, operation });
        return false;
    });
    if (skipped.length) plan.skipped = skipped;
    return depositAgentVisit(directory, context, plan.visitId, signal, plan);
}
export async function prepareAndDepositAgentVisit(directory: string, agentRef: string, extraction: string, fiscalCode: string, transcription?: string, visitId?: string, signal?: AbortSignal, replaces?: string) {
    return depositPreparedAgentVisit(directory, await loadAgentVisitContext(directory, agentRef, signal), extraction, fiscalCode, transcription, visitId, signal, replaces);
}
export async function depositAgentVisitWithoutCode(directory: string, agentRef: string, visit: VisitWithoutCode, signal?: AbortSignal) {
    const context = await loadAgentVisitContext(directory, agentRef, signal);
    if (!context.identityTypes.includes('none')) throw new AgentClientError('AGENT_READER_OUTDATED');
    const { access: { mandateRef }, publicKey } = context;
    return depositAgentVisit(directory, context, visit.visitId, signal, prepareAgentVisitWithoutCode(publicKey, agentRef, mandateRef, visit));
}
export function resumeAgentVisit(directory: string, agent: string | AgentVisitContext, visitId: string, signal?: AbortSignal) {
    return depositAgentVisit(directory, agent, visitId, signal);
}

export function resumeAgentReference(directory: string, visitId: string): string | undefined {
    return fs.existsSync(statePath(directory, 'visit', visitId)) ? savedPlan(directory, visitId, 'visit').agentRef : undefined;
}

const decision = z.enum(['registrata', 'parziale', 'in_attesa', 'scartata']);
const count = z.int().nonnegative();
const outcome = z.union([
    z.strictObject({ stato: decision, registrate: count, giaInScheda: count, corrette: count, scartate: count, restano: count })
        .refine(row => {
            const kept = row.registrate + row.giaInScheda;
            const expected = row.restano ? (kept + row.scartate ? 'parziale' : 'in_attesa') : (kept ? 'registrata' : 'scartata');
            return row.corrette <= kept && row.stato === expected;
        }),
    z.strictObject({ stato: z.literal('sostituita'), da: agentId }),
    z.strictObject({ stato: decision.or(z.enum(['incompleta', 'da_verificare'])) }),
]);
const confirmationReceipt = z.object({
    reference: agentId, status: z.enum(['waiting', 'applied', 'not_applied', 'unavailable']), outcome: outcome.optional(),
});

export async function requestAgentVisitConfirmation(directory: string, agentRef: string,
    operation: { visitId: string } | { reference: string }, signal?: AbortSignal, origin?: string): Promise<VisitConfirmationReceipt & { outcome?: AgentVisitOutcome | undefined }> {
    const reading = 'reference' in operation;
    const id = reading ? operation.reference : operation.visitId;
    if (!isAgentId(id)) throw invalid();
    if (!fs.existsSync(directory)) throw new AgentClientError('AGENT_ACCESS_DENIED', 401);
    const { result } = await withCurrentAgentCredential(directory, agentRef, signal, origin,
        access => reading
            ? agentRequest(access.origin, `/api/agent/v1/confirmation?reference=${id}`, 'Bearer ' + access.token, undefined, signal)
            : agentRequest(access.origin, '/api/agent/v1/confirmation', 'Bearer ' + access.token, { visitId: id }, signal),
        reading ? 'memory' : 'save');
    const receipt = confirmationReceipt.safeParse(result);
    if (!receipt.success || (reading && id !== receipt.data.reference)) throw new AgentClientError('AGENT_HTTP_UNAVAILABLE');
    return receipt.data;
}
