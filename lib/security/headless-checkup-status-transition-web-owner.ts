/* @Codex */
import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import { types } from 'node:util';

import { decodeCheckupStatusTransitionIpcFrameV1, encodeCheckupStatusTransitionIpcFrameV1,
  CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1 } from '../../packages/aip/src/checkup-status-transition-ipc.ts';
import { createHeadlessCheckupStatusTransitionServiceV1, HEADLESS_CHECKUP_STATUS_OPERATION_V1 as OPERATION_ID,
  HeadlessCheckupStatusTransitionV1Error, type HeadlessCheckupStatusReceiptV1 } from
  '../../packages/aip/src/checkup-status-transition.ts';
import { createHeadlessCheckupStatusTransitionStorageV1 } from './headless-checkup-status-transition-storage.ts';
import { createSingleUseConfirmationOwner } from './single-use-confirmation.ts';

const SOURCES = ['now', 'readHostScopeCandidate', 'readCurrentUiContext', 'verifyFreshPin', 'writeDenialAudit'] as const;
const SCOPE = ['status', 'actorRef', 'patientId', 'ambulatoryId', 'checkupId', 'generation',
  'revocationGeneration', 'selectionEpoch'] as const;
const UI = ['status', 'actorRef', 'sessionRef', 'role', 'generation', 'revocationGeneration', 'selectionEpoch'] as const;
const GESTURE = ['proposalRef', 'targetStatus', 'expectedRevision'] as const;
const CONFIRM = ['schemaVersion', 'operationId', 'proposalRef', 'targetStatus', 'expectedRevision',
  'candidatePin', 'gesture'] as const;
const PROPOSAL_REF = /^hcsp_[0-9a-f]{64}$/u;
export const HEADLESS_CHECKUP_STATUS_REQUEST_LEDGER_LIMIT_V1 = 32;
const DENIALS = new Set(['invalid_input', 'operation_unavailable', 'resource_unavailable', 'scope_changed',
  'session_unavailable', 'role_unavailable', 'preview_expired', 'confirmation_required', 'proof_unavailable',
  'proof_replayed', 'revision_conflict', 'transition_unavailable', 'idempotency_conflict', 'audit_unavailable',
  'commit_unavailable', 'restart_changed']);

type Canonical = Record<string, unknown>;
type Proposal = { input: Readonly<Canonical>; state: 'current' | 'pending' | 'committed' | 'terminal';
  expiresAt: number; receipt: HeadlessCheckupStatusReceiptV1 | null };
type Gesture = { proposal: Proposal; binding: Readonly<Canonical>; ui: Readonly<Canonical>; generation: number };

function record<T extends object>(value: T): Readonly<T> {
  return Object.freeze(Object.assign(Object.create(null) as T, value));
}
function exact(value: unknown, keys: readonly string[]): Canonical | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)
      || types.isPromise(value)) return null;
    const prototype = Object.getPrototypeOf(value), own = Reflect.ownKeys(value);
    if ((prototype !== null && prototype !== Object.prototype) || own.length !== keys.length
      || own.some((key) => typeof key !== 'string' || !keys.includes(key))) return null;
    const output = Object.create(null) as Canonical;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) return null;
      output[key] = descriptor.value;
    }
    return output;
  } catch { return null; }
}
const CANDIDATE_SOURCES = ['now', 'readHostScopeCandidate'] as const;
const BINDING_KEYS = ['operationId', 'proposalRef', 'commandDigest', 'ownerIdentity', 'resourceIdentity',
  'targetStatus', 'expectedRevision', 'generation', 'revocationGeneration', 'selectionEpoch', 'expiresAt'] as const;
const PROOF_TTL_MS = 30_000;
const PROOF_DIGEST_DOMAIN = 'mediflow.headless.checkup-status.confirmation-proof.v1';
const SELECTION_DENIALS = ['resource_unavailable', 'session_unavailable', 'role_unavailable', 'restart_changed'] as const;
const PROJECTION_DENIALS = [...SELECTION_DENIALS, 'scope_changed'] as const;

type ProofRecord = Readonly<{ proposalRef: string; proofRefHash: string; confirmedAt: number; expiresAt: number;
  restartGeneration: number }>;

function exactOrdered(value: unknown, keys: readonly string[], canonical: boolean): Canonical | null {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if ((canonical && (prototype !== null || !Object.isFrozen(value)))
    || (!canonical && prototype !== null && prototype !== Object.prototype)) return null;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length) return null;
  const output: Canonical = Object.create(null);
  for (const [index, key] of keys.entries()) {
    if (ownKeys[index] !== key) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)
      || (canonical && (descriptor.writable || descriptor.configurable))) return null;
    output[key] = descriptor.value;
  }
  return output;
}
function digest(domain: string, value: string): string {
  return `sha256:${createHash('sha256').update(domain).update('\0').update(value).digest('hex')}`;
}
function safeClock(source: () => unknown) {
  let last = -1;
  return (): number => {
    let value: unknown;
    try { value = source(); } catch (cause) { return fail('operation_unavailable', cause); }
    if (types.isPromise(value) || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value < last) {
      return fail('operation_unavailable');
    }
    last = value;
    return last;
  };
}
function storageDenial(error: unknown, allowed: readonly (typeof PROJECTION_DENIALS)[number][]): never {
  const message = error instanceof Error ? error.message : null;
  return fail(allowed.find((code) => code === message) ?? 'operation_unavailable');
}

/** Internal DB-backed candidate only; it does not compose AIP broker or trusted-UI authority. */
export function createHeadlessCheckupStatusTransitionInternalCandidateV1(sourcesValue: unknown) {
  const sources = exactOrdered(sourcesValue, CANDIDATE_SOURCES, false);
  const nowSource = sources?.now, scopeSource = sources?.readHostScopeCandidate;
  if (typeof nowSource !== 'function' || typeof scopeSource !== 'function') return fail('operation_unavailable');
  let activeCall = false, reentered = false;
  const guarded = <T>(operation: () => T): T => {
    if (activeCall) { reentered = true; return fail('operation_unavailable'); }
    activeCall = true; reentered = false;
    try {
      let result: T;
      try { result = operation(); } catch (error) {
        if (reentered) return fail('operation_unavailable');
        throw error;
      }
      if (reentered) return fail('operation_unavailable');
      return result;
    } finally { activeCall = false; reentered = false; }
  };
  const observe = (read: () => unknown): unknown => {
    const result = read();
    if (reentered) return fail('operation_unavailable');
    return result;
  };
  const now = safeClock(() => observe(() => Reflect.apply(nowSource, undefined, [])));
  const storage = createHeadlessCheckupStatusTransitionStorageV1(record({
    now,
    readHostScopeCandidate: () => observe(() => Reflect.apply(scopeSource, undefined, [])),
  }));
  const knownProposals = new Set<string>();
  const proofs = createSingleUseConfirmationOwner<ProofRecord>();
  let restartGeneration = 0, disposed = false;
  const nextRef = (kind: 'proposal' | 'idempotency'): string =>
    `${kind === 'proposal' ? 'hcsp_' : 'hcsi_'}${randomBytes(32).toString('hex')}`;
  const consumeConfirmation = (proofValue: unknown, bindingValue: unknown,
    operation: (proof: unknown) => unknown): unknown => {
    if (disposed || !proofValue || typeof proofValue !== 'object') return null;
    const proof = proofs.consume(proofValue);
    if (!proof) return null;
    const binding = exactOrdered(bindingValue, BINDING_KEYS, true);
    if (!binding || binding.operationId !== OPERATION_ID || binding.proposalRef !== proof.proposalRef
      || proof.restartGeneration !== restartGeneration || !knownProposals.has(proof.proposalRef)) return null;
    if (now() >= proof.expiresAt) return null;
    return operation(record({ proofRefHash: proof.proofRefHash, confirmedAt: proof.confirmedAt }));
  };
  const core = createHeadlessCheckupStatusTransitionServiceV1({
    now, nextRef, digestCommand: storage.digestCommand, readSnapshot: storage.readSnapshot,
    consumeConfirmation, commit: storage.commit,
  });
  const service = record({
    preview(input: unknown) {
      return guarded(() => {
        const preview = core.preview(input);
        knownProposals.add(preview.proposalRef);
        return preview;
      });
    },
    confirm(proposalRef: unknown, proof: unknown) {
      return guarded(() => core.confirm(proposalRef, proof));
    },
    dispose() {
      return guarded(() => {
        if (disposed) return;
        disposed = true; knownProposals.clear(); proofs.clear(); storage.dispose(); core.dispose();
      });
    },
  });
  const candidateController = record({
    issueSelectedCheckupRef(): string {
      return guarded(() => {
        if (disposed) return fail('operation_unavailable');
        try { return storage.issueSelectedCheckupRef(); } catch (error) { return storageDenial(error, SELECTION_DENIALS); }
      });
    },
    readSelectedCheckupUiProjection(checkupRef: unknown): Readonly<{ title: string; expectedRevision: number }> {
      return guarded(() => {
        if (disposed) return fail('operation_unavailable');
        try { return storage.readSelectedCheckupUiProjection(checkupRef); } catch (error) {
          return storageDenial(error, PROJECTION_DENIALS);
        }
      });
    },
    issueConfirmationProof(proposalRef: unknown): object {
      return guarded(() => {
        if (disposed || typeof proposalRef !== 'string' || !PROPOSAL_REF.test(proposalRef)
          || !knownProposals.has(proposalRef)) return fail('confirmation_required');
        const issuedAt = now(), expiresAt = issuedAt + PROOF_TTL_MS;
        if (!Number.isSafeInteger(expiresAt)) return fail('operation_unavailable');
        const secret = randomBytes(32).toString('hex');
        return proofs.issue({ proposalRef, proofRefHash: digest(PROOF_DIGEST_DOMAIN, secret), confirmedAt: issuedAt,
          expiresAt, restartGeneration });
      });
    },
    restart(): void {
      return guarded(() => {
        if (disposed || restartGeneration >= Number.MAX_SAFE_INTEGER) return fail('operation_unavailable');
        restartGeneration += 1; knownProposals.clear(); proofs.clear(); storage.restart();
      });
    },
  });
  return record({ service, candidateController });
}
function integer(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && (value as number) >= minimum;
}
function fail(code: ConstructorParameters<typeof HeadlessCheckupStatusTransitionV1Error>[0], cause?: unknown): never {
  throw new HeadlessCheckupStatusTransitionV1Error(code, cause === undefined ? undefined : { cause });
}
function safeCode(error: unknown): ConstructorParameters<typeof HeadlessCheckupStatusTransitionV1Error>[0] {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  return typeof code === 'string' && DENIALS.has(code)
    ? code as ConstructorParameters<typeof HeadlessCheckupStatusTransitionV1Error>[0] : 'operation_unavailable';
}
function deniedPreview(requestRef: string, denialCode: string): string {
  return encodeCheckupStatusTransitionIpcFrameV1({ schemaVersion: CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1,
    type: 'preview_result', requestRef, operationId: OPERATION_ID, outcome: 'denied', denialCode });
}
function gestureBinding(value: unknown): Canonical & Readonly<{ proposalRef: string }> {
  const binding = exact(value, GESTURE);
  const proposalRef = binding?.proposalRef;
  if (!binding || typeof proposalRef !== 'string' || !PROPOSAL_REF.test(proposalRef)
    || (binding.targetStatus !== 'completed' && binding.targetStatus !== 'cancelled')
    || !integer(binding.expectedRevision, 1)) return fail('invalid_input');
  return Object.assign(binding, { proposalRef });
}
function sameCurrent(left: Canonical, right: Canonical): boolean {
  return left.actorRef === right.actorRef && left.generation === right.generation
    && left.revocationGeneration === right.revocationGeneration && left.selectionEpoch === right.selectionEpoch;
}

/** Web-process owner: parent IPC can only create previews; F10 remains on hostUi. */
export function createHeadlessCheckupStatusTransitionWebOwnerV1(sourcesValue: unknown) {
  const sources = exact(sourcesValue, SOURCES);
  if (!sources || SOURCES.some((key) => typeof sources[key] !== 'function' || types.isProxy(sources[key]))) {
    return fail('operation_unavailable');
  }
  const now = sources.now as () => unknown;
  const readScopeSource = sources.readHostScopeCandidate as () => unknown;
  const readUiSource = sources.readCurrentUiContext as () => Promise<unknown>;
  const verifyPin = sources.verifyFreshPin as (pin: string) => Promise<unknown>;
  const writeAudit = sources.writeDenialAudit as (value: unknown) => unknown;
  const candidate = createHeadlessCheckupStatusTransitionInternalCandidateV1(record({ now,
    readHostScopeCandidate: readScopeSource }));
  const proposals = new Map<string, Proposal>(), requests = new Set<string>();
  const gestures = new WeakMap<object, Gesture>();
  let generation = 0, disposed = false, ledgerExhausted = false;

  const scope = (): Canonical => {
    let value: unknown;
    try { value = readScopeSource(); } catch { return fail('session_unavailable'); }
    const parsed = exact(value, SCOPE);
    if (!parsed || parsed.status !== 'available' || typeof parsed.actorRef !== 'string'
      || !integer(parsed.generation, 1) || !integer(parsed.revocationGeneration)
      || !integer(parsed.selectionEpoch)) return fail('session_unavailable');
    return parsed;
  };
  const ui = async (): Promise<Readonly<Canonical>> => {
    let value: unknown;
    try { value = await readUiSource(); } catch { return fail('session_unavailable'); }
    const parsed = exact(value, UI);
    if (!parsed || parsed.status !== 'available') return fail('session_unavailable');
    if (parsed.role !== 'physician') return fail('role_unavailable');
    if (typeof parsed.actorRef !== 'string' || typeof parsed.sessionRef !== 'string'
      || !integer(parsed.generation, 1) || !integer(parsed.revocationGeneration)
      || !integer(parsed.selectionEpoch) || !sameCurrent(parsed, scope())) return fail('session_unavailable');
    return record(parsed);
  };
  const auditDenied = async (code: string): Promise<void> => {
    const timestamp = now();
    if (!integer(timestamp, 1)) return fail('audit_unavailable');
    const audit = record({ schemaVersion: 'mediflow.aip.audit.v1', eventType: 'checkup_status_transition',
      outcome: 'denied', operation: OPERATION_ID, capabilityId: OPERATION_ID, maxStage: 'proposal_only',
      egress: 'none', writesPerformed: 0, timestamp, denialCode: code });
    try { await Promise.resolve(writeAudit(audit)); } catch { return fail('audit_unavailable'); }
  };
  const revoke = (): boolean => {
    if (disposed) return false;
    generation += 1; proposals.clear(); requests.clear(); candidate.candidateController.restart(); return true;
  };
  const deny = async (error: unknown): Promise<never> => {
    const code = safeCode(error); await auditDenied(code); throw new HeadlessCheckupStatusTransitionV1Error(code);
  };
  const handlePreview = async (frameValue: unknown): Promise<string> => {
    if (disposed) return fail('operation_unavailable');
    let frame: Readonly<Canonical>;
    try { frame = decodeCheckupStatusTransitionIpcFrameV1(frameValue); }
    catch (error) { return deny(error); }
    if (frame.type !== 'preview') return deny(new Error('wrong frame'));
    const requestRef = frame.requestRef as string;
    if (ledgerExhausted || requests.size >= HEADLESS_CHECKUP_STATUS_REQUEST_LEDGER_LIMIT_V1) {
      const code = 'operation_unavailable'; await auditDenied(code); revoke(); ledgerExhausted = true;
      return deniedPreview(requestRef, code);
    }
    if (requests.has(requestRef)) {
      const code = 'proof_replayed'; await auditDenied(code); revoke();
      return deniedPreview(requestRef, code);
    }
    requests.add(requestRef);
    try {
      scope();
      const input = frame.input as Readonly<Canonical>, preview = candidate.service.preview(input);
      proposals.set(preview.proposalRef, { input, state: 'current', expiresAt: preview.expiresAt, receipt: null });
      return encodeCheckupStatusTransitionIpcFrameV1({ schemaVersion: CHECKUP_STATUS_TRANSITION_IPC_SCHEMA_V1,
        type: 'preview_result', requestRef, operationId: OPERATION_ID, outcome: 'proposed',
        proposalRef: preview.proposalRef, expiresAt: preview.expiresAt });
    } catch (error) {
      const code = safeCode(error); await auditDenied(code);
      return deniedPreview(requestRef, code);
    }
  };
  const issueExactGesture = async (value: unknown): Promise<object> => {
    if (disposed) return fail('operation_unavailable');
    const binding = gestureBinding(value);
    const proposal = proposals.get(binding.proposalRef);
    if (!proposal || proposal.state !== 'current' || proposal.input.targetStatus !== binding.targetStatus
      || proposal.input.expectedRevision !== binding.expectedRevision) return fail('proof_replayed');
    const timestamp = now();
    if (!integer(timestamp, 1) || timestamp >= proposal.expiresAt) return fail('preview_expired');
    const current = await ui(), gesture = Object.freeze(Object.create(null));
    gestures.set(gesture, { proposal, binding: record(binding), ui: current, generation });
    return gesture;
  };
  const readCurrentProposal = async (proposalRef: unknown): Promise<Readonly<Canonical>> => {
    if (disposed || typeof proposalRef !== 'string' || !PROPOSAL_REF.test(proposalRef)) return fail('invalid_input');
    const proposal = proposals.get(proposalRef);
    if (!proposal || proposal.state !== 'current') return fail('proof_replayed');
    const timestamp = now();
    if (!integer(timestamp, 1) || timestamp >= proposal.expiresAt) return fail('preview_expired');
    await ui();
    return record({ schemaVersion: 'mediflow.patient.checkup.status.transition.proposal-view.v1', proposalRef,
      targetStatus: proposal.input.targetStatus, expectedRevision: proposal.input.expectedRevision,
      expiresAt: proposal.expiresAt });
  };
  const readCommittedReceipt = (value: unknown): HeadlessCheckupStatusReceiptV1 | null => {
    if (disposed) return fail('operation_unavailable');
    const binding = gestureBinding(value);
    const proposal = proposals.get(binding.proposalRef);
    if (!proposal) return fail('proof_replayed');
    const same = proposal.input.targetStatus === binding.targetStatus
      && proposal.input.expectedRevision === binding.expectedRevision;
    if (proposal.state === 'committed') {
      if (!same) return fail('idempotency_conflict');
      return proposal.receipt ?? fail('operation_unavailable');
    }
    if (proposal.state !== 'current') return fail('proof_replayed');
    if (!same) return fail('proof_replayed');
    return null;
  };
  const confirm = async (value: unknown): Promise<HeadlessCheckupStatusReceiptV1> => {
    const input = exact(value, CONFIRM);
    if (!input || input.schemaVersion !== 'mediflow.patient.checkup.status.transition.confirmation.v1'
      || input.operationId !== OPERATION_ID || typeof input.proposalRef !== 'string'
      || !PROPOSAL_REF.test(input.proposalRef) || typeof input.candidatePin !== 'string'
      || (input.targetStatus !== 'completed' && input.targetStatus !== 'cancelled')
      || !integer(input.expectedRevision, 1) || !input.gesture || typeof input.gesture !== 'object') {
      return fail('invalid_input');
    }
    const proposal = proposals.get(input.proposalRef);
    if (proposal?.state === 'committed' && proposal.receipt) {
      if (proposal.input.targetStatus === input.targetStatus
        && proposal.input.expectedRevision === input.expectedRevision) return proposal.receipt;
      return fail('idempotency_conflict');
    }
    if (!proposal || proposal.state !== 'current' || proposal.input.targetStatus !== input.targetStatus
      || proposal.input.expectedRevision !== input.expectedRevision) return fail('proof_replayed');
    proposal.state = 'pending';
    try {
      const confirmationGeneration = generation;
      const gesture = gestures.get(input.gesture as object), before = await ui();
      if (!gesture || gesture.proposal !== proposal || gesture.generation !== generation
        || !sameCurrent(gesture.ui, before) || GESTURE.some((key) => gesture.binding[key] !== input[key])) {
        return fail('confirmation_required');
      }
      let pin: unknown;
      try { pin = await verifyPin(input.candidatePin as string); } catch { return fail('confirmation_required'); }
      if (generation !== confirmationGeneration || proposals.get(input.proposalRef as string) !== proposal) {
        return fail('session_unavailable');
      }
      const proof = exact(pin, ['actorRef', 'sessionRef']);
      if (!proof || proof.actorRef !== before.actorRef || proof.sessionRef !== before.sessionRef) {
        return fail('confirmation_required');
      }
      const after = await ui();
      if (!sameCurrent(before, after) || before.sessionRef !== after.sessionRef) return fail('session_unavailable');
      gestures.delete(input.gesture as object);
      const confirmationProof = candidate.candidateController.issueConfirmationProof(input.proposalRef);
      const receipt = candidate.service.confirm(input.proposalRef, confirmationProof);
      proposal.state = 'committed'; proposal.receipt = receipt; return receipt;
    } catch (error) {
      proposal.state = 'terminal'; revoke(); return deny(error);
    }
  };
  const dispose = (): boolean => {
    if (disposed) return false;
    disposed = true; generation += 1; proposals.clear(); requests.clear(); candidate.service.dispose(); return true;
  };
  return record({ parent: record({ handlePreview }), hostUi: record({
    issueSelectedCheckupRef: candidate.candidateController.issueSelectedCheckupRef,
    readSelectedCheckupUiProjection: candidate.candidateController.readSelectedCheckupUiProjection,
    readCurrentProposal, readCommittedReceipt, issueExactGesture, confirm }), revoke, dispose });
}
