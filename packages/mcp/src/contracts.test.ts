import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHECKUP_STATUS_TRANSITION_OPERATION_ID, FOLLOW_UP_PROPOSAL_OPERATION_ID, OPEN_LOOPS_OPERATION_ID,
  OPERATION_DESCRIPTORS, SEMANTIC_QUERY_OPERATION_ID,
  TERMINOLOGY_OPERATION_ID,
  capabilitiesOutputSchema, followUpProposalArgumentsSchema, followUpProposalOutputSchema,
  headlessStatusOutputSchema, openLoopsOutputSchema, publicCatalog, boundOperationsSchema,
  semanticQueryArgumentsSchema, semanticQueryOutputSchema, terminologyArgumentsSchema, terminologyOutputSchema,
  checkupStatusTransitionArgumentsSchema, checkupStatusTransitionOutputSchema,
  patientProfileQueryArgumentsSchema, patientProfileQueryOutputSchema, PATIENT_PROFILE_QUERY_OPERATION_ID,
} from './contracts.ts';

const terminology = (items: unknown[]) => ({
  schemaVersion: 'mediflow.terminology.search.output.v1', operationId: TERMINOLOGY_OPERATION_ID,
  capabilityId: TERMINOLOGY_OPERATION_ID, applicationServiceRef: 'AipTerminologySearchServiceV1', outcome: 'read', items,
  receipt: { schemaVersion: 'mediflow.terminology.search.receipt.v1', receiptRef: 'aiptr_synthetic_0001',
    operationId: TERMINOLOGY_OPERATION_ID, capabilityId: TERMINOLOGY_OPERATION_ID, outcome: 'read', system: 'LOINC',
    resultCount: items.length, catalogSource: 'local-pilot-catalog', egress: 'none', writesPerformed: 0,
    fabricDependency: 'none', timestamp: 1_000 },
});
const item = (code: string, display = 'Synthetic display') => ({
  system: 'LOINC', code, display, version: null,
});
const semanticArguments = {
  budget: { maxSteps: 2, maxDurationMs: 250, maxOutputBytes: 32_768 },
  explanation: 'Search local terminology and read selected open loops.',
  steps: [{ stepRef: 'step_terminology', operationId: TERMINOLOGY_OPERATION_ID,
    input: { system: 'LOINC', query: 'synthetic query', limit: 2 } },
  { stepRef: 'step_open_loops', operationId: OPEN_LOOPS_OPERATION_ID, input: {} }],
};

test('bounds normalized terminology inputs and service outputs in UTF-8 bytes', () => {
  assert.equal(terminologyArgumentsSchema.safeParse({ system: 'LOINC', query: '   ', limit: 1 }).success, false);
  assert.equal(terminologyArgumentsSchema.safeParse({ system: 'LOINC', query: 'é'.repeat(49), limit: 1 }).success, false);
  assert.equal(terminologyOutputSchema.safeParse(terminology([item('code', 'é'.repeat(129))])).success, false);
});

test('keeps non-PHI status and capability catalog outputs exact and versioned', () => {
  assert.equal(headlessStatusOutputSchema.safeParse({ schemaVersion: 'mediflow.system.headless-status.v1',
    candidateVersion: '0.8.5', protocolVersion: '2026-07-28', dataScope: 'non_phi_system_status',
    writes: 0, apply: 'none' }).success, true);
  assert.equal(capabilitiesOutputSchema.safeParse({ schemaVersion: 'mediflow.system.capabilities.v1', operations: [],
    patientId: 'caller-selected' }).success, false);
});

test('rejects duplicate terminology codes and duplicate open-loop references', () => {
  assert.equal(terminologyOutputSchema.safeParse(terminology([item('same'), item('same')])).success, false);
  const loop = { loopRef: `aipl_${'1'.repeat(64)}`, kind: 'results_pending', temporalState: 'open',
    openedAt: 900, dueAt: 1_100, revision: 1 };
  const loops = { schemaVersion: 'mediflow.patient.open_loops.read.result.v1',
    operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
    items: [loop, loop], truncated: false, snapshotRevision: 7,
    receipt: { schemaVersion: 'mediflow.patient.open_loops.read.receipt.v1', receiptRef: `aipr_${'2'.repeat(64)}`,
      operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
      ownerRefHash: `sha256:${'3'.repeat(64)}`, leaseRefHash: `sha256:${'4'.repeat(64)}`,
      receiptRefHash: `sha256:${'5'.repeat(64)}`, generation: 1, revocationGeneration: 0, selectionEpoch: 2,
      snapshotRevision: 7, itemCount: 2, truncated: false, timestamp: 1_000 },
  };
  assert.equal(openLoopsOutputSchema.safeParse(loops).success, false);
});

test('rejects impossible open-loop temporal shapes at the output boundary', () => {
  const invalid = { loopRef: `aipl_${'1'.repeat(64)}`, kind: 'series_stalled', temporalState: 'overdue',
    openedAt: 900, dueAt: null, revision: 1 };
  const output = { schemaVersion: 'mediflow.patient.open_loops.read.result.v1',
    operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
    items: [invalid], truncated: false, snapshotRevision: 7,
    receipt: { schemaVersion: 'mediflow.patient.open_loops.read.receipt.v1', receiptRef: `aipr_${'2'.repeat(64)}`,
      operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
      ownerRefHash: `sha256:${'3'.repeat(64)}`, leaseRefHash: `sha256:${'4'.repeat(64)}`,
      receiptRefHash: `sha256:${'5'.repeat(64)}`, generation: 1, revocationGeneration: 0, selectionEpoch: 2,
      snapshotRevision: 7, itemCount: 1, truncated: false, timestamp: 1_000 },
  };
  assert.equal(openLoopsOutputSchema.safeParse(output).success, false);
});

test('binds one closed-world proposal-only follow-up contract without publishing its service ref', () => {
  const descriptor = {
    operationId: FOLLOW_UP_PROPOSAL_OPERATION_ID, capabilityId: FOLLOW_UP_PROPOSAL_OPERATION_ID,
    serviceRef: 'PatientOpenLoopsFollowUpProposalServiceV1', maximumStage: 'proposal_only',
    inputSchema: 'mediflow.patient.open_loops.follow_up.propose.input.v1',
    outputSchema: 'mediflow.patient.open_loops.follow_up.proposal.v1',
  } as const;
  assert.deepEqual(OPERATION_DESCRIPTORS[2], descriptor);
  assert.equal(followUpProposalArgumentsSchema.safeParse({}).success, true);
  assert.equal(followUpProposalArgumentsSchema.safeParse({ patientId: 'caller-selected' }).success, false);
  const item = { loopRef: `aipl_${'1'.repeat(64)}`, action: 'review_result' };
  const output = {
    schemaVersion: 'mediflow.patient.open_loops.follow_up.proposal.v1',
    operationId: FOLLOW_UP_PROPOSAL_OPERATION_ID, capabilityId: FOLLOW_UP_PROPOSAL_OPERATION_ID,
    applicationServiceRef: 'PatientOpenLoopsFollowUpProposalServiceV1', outcome: 'proposed',
    maximumStage: 'proposal_only', reviewRequired: true, writesPerformed: 0, apply: 'none',
    proposalRef: `aipfp_${'2'.repeat(64)}`, basedOnSnapshotRevision: 7, items: [item],
    receipt: { schemaVersion: 'mediflow.patient.open_loops.follow_up.proposal.receipt.v1',
      receiptRef: `aipfr_${'3'.repeat(64)}`, operationId: FOLLOW_UP_PROPOSAL_OPERATION_ID,
      capabilityId: FOLLOW_UP_PROPOSAL_OPERATION_ID,
      applicationServiceRef: 'PatientOpenLoopsFollowUpProposalServiceV1', outcome: 'proposed',
      proposalRefHash: `sha256:${'4'.repeat(64)}`, receiptRefHash: `sha256:${'5'.repeat(64)}`,
      sourceReceiptRefHash: `sha256:${'6'.repeat(64)}`, basedOnSnapshotRevision: 7,
      itemCount: 1, truncated: false, maximumStage: 'proposal_only', reviewRequired: true,
      writesPerformed: 0, apply: 'none', egress: 'none', timestamp: 1_000 },
  };
  assert.equal(followUpProposalOutputSchema.safeParse(output).success, true);
  assert.equal(followUpProposalOutputSchema.safeParse({ ...output, diagnosis: 'forbidden' }).success, false);
  assert.equal(followUpProposalOutputSchema.safeParse({ ...output, items: [item, item],
    receipt: { ...output.receipt, itemCount: 2 } }).success, false);
  const selected = boundOperationsSchema.parse(OPERATION_DESCRIPTORS.map(
    ({ operationId, capabilityId, serviceRef, maximumStage }) =>
      ({ operationId, capabilityId, serviceRef, maximumStage })));
  const published = publicCatalog(selected);
  assert.deepEqual(selected, OPERATION_DESCRIPTORS);
  assert.equal(capabilitiesOutputSchema.safeParse(published).success, true);
  assert.doesNotMatch(JSON.stringify(published), /serviceRef/u);
});

test('binds one operation-specific read-only semantic query contract', () => {
  assert.deepEqual(OPERATION_DESCRIPTORS[4], {
    operationId: SEMANTIC_QUERY_OPERATION_ID, capabilityId: SEMANTIC_QUERY_OPERATION_ID,
    serviceRef: 'SemanticQueryOperationServiceV1', maximumStage: 'read_only',
    inputSchema: 'mediflow.semantic-query-operation.input.v1',
    outputSchema: 'mediflow.semantic-query-execution.result.v1',
  });
  assert.equal(semanticQueryArgumentsSchema.safeParse(semanticArguments).success, true);
  assert.equal(semanticQueryArgumentsSchema.safeParse({ ...semanticArguments, sourceRefs: ['caller'] }).success, false);
  assert.equal(semanticQueryArgumentsSchema.safeParse({ ...semanticArguments, purposeCode: 'caller' }).success, false);
  assert.equal(semanticQueryArgumentsSchema.safeParse({ ...semanticArguments,
    budget: { ...semanticArguments.budget, maxSteps: 1 } }).success, false);
  assert.equal(semanticQueryArgumentsSchema.safeParse({ ...semanticArguments,
    steps: [{ stepRef: 'step_generic', operationId: 'generic.invoke', input: { sql: 'SELECT *' } },
      semanticArguments.steps[1]] }).success, false);
});

test('publishes a strict proposal-only checkup preview contract with opaque references', () => {
  assert.deepEqual(OPERATION_DESCRIPTORS[3], {
    operationId: CHECKUP_STATUS_TRANSITION_OPERATION_ID,
    capabilityId: CHECKUP_STATUS_TRANSITION_OPERATION_ID,
    serviceRef: 'HeadlessCheckupStatusTransitionServiceV1', maximumStage: 'proposal_only',
    inputSchema: 'mediflow.patient.checkup.status.transition.input.v1',
    outputSchema: 'mediflow.patient.checkup.status.transition.preview-result.v1',
  });
  const args = { checkupRef: `hcsr_${'1'.repeat(64)}`, targetStatus: 'completed', expectedRevision: 7 };
  assert.equal(checkupStatusTransitionArgumentsSchema.safeParse(args).success, true);
  for (const extra of [{ ...args, patientId: 'forbidden' }, { ...args, pin: '0000' },
    { ...args, checkupRef: 'database-id' }]) {
    assert.equal(checkupStatusTransitionArgumentsSchema.safeParse(extra).success, false);
  }
  const proposed = { schemaVersion: 'mediflow.patient.checkup.status.transition.preview-result.v1',
    operationId: CHECKUP_STATUS_TRANSITION_OPERATION_ID, outcome: 'proposed',
    proposalRef: `hcsp_${'2'.repeat(64)}`, expiresAt: 2_000 };
  assert.equal(checkupStatusTransitionOutputSchema.safeParse(proposed).success, true);
  assert.equal(checkupStatusTransitionOutputSchema.safeParse({ ...proposed, checkupId: 'forbidden' }).success, false);
});

test('validates semantic query output as closed-world orchestration with zero writes', () => {
  const output = {
    schemaVersion: 'mediflow.semantic-query-execution.result.v1', outcome: 'read_completed',
    steps: [{ stepRef: 'step_terminology', operationId: TERMINOLOGY_OPERATION_ID,
      output: terminology([item('synthetic-code')]) }],
    receipt: { schemaVersion: 'mediflow.headless.receipt.v1', requestRef: `sqrq_${'1'.repeat(64)}`,
      actionRef: `sqra_${'2'.repeat(64)}`, capabilityId: SEMANTIC_QUERY_OPERATION_ID,
      outcome: 'orchestration', policyDecision: 'allowed',
      revisionBinding: { generation: 1, revocationGeneration: 0, selectionEpoch: 2 },
      operationCount: 1, durationMs: 4, createdAt: 1_000, writesPerformed: 0, applyPolicy: 'none' },
  };
  assert.equal(semanticQueryOutputSchema.safeParse(output).success, true);
  assert.equal(semanticQueryOutputSchema.safeParse({ ...output, patientId: 'forbidden' }).success, false);
  assert.equal(semanticQueryOutputSchema.safeParse({ ...output,
    receipt: { ...output.receipt, operationCount: 2 } }).success, false);
  assert.equal(semanticQueryOutputSchema.safeParse({ ...output,
    steps: [{ ...output.steps[0], output: { ...output.steps[0].output, diagnosis: 'forbidden' } }] }).success, false);
});

test('binds open-loop receipts to the semantic query currentness receipt', () => {
  const loop = { loopRef: `aipl_${'1'.repeat(64)}`, kind: 'results_pending', temporalState: 'open',
    openedAt: 900, dueAt: 1_100, revision: 1 };
  const openLoops = { schemaVersion: 'mediflow.patient.open_loops.read.result.v1',
    operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
    items: [loop], truncated: false, snapshotRevision: 7,
    receipt: { schemaVersion: 'mediflow.patient.open_loops.read.receipt.v1', receiptRef: `aipr_${'2'.repeat(64)}`,
      operationId: OPEN_LOOPS_OPERATION_ID, capabilityId: OPEN_LOOPS_OPERATION_ID, outcome: 'read',
      ownerRefHash: `sha256:${'3'.repeat(64)}`, leaseRefHash: `sha256:${'4'.repeat(64)}`,
      receiptRefHash: `sha256:${'5'.repeat(64)}`, generation: 3, revocationGeneration: 4, selectionEpoch: 5,
      snapshotRevision: 7, itemCount: 1, truncated: false, timestamp: 1_000 },
  };
  const output = {
    schemaVersion: 'mediflow.semantic-query-execution.result.v1', outcome: 'read_completed',
    steps: [{ stepRef: 'step_open_loops', operationId: OPEN_LOOPS_OPERATION_ID, output: openLoops }],
    receipt: { schemaVersion: 'mediflow.headless.receipt.v1', requestRef: `sqrq_${'6'.repeat(64)}`,
      actionRef: `sqra_${'7'.repeat(64)}`, capabilityId: SEMANTIC_QUERY_OPERATION_ID,
      outcome: 'orchestration', policyDecision: 'allowed',
      revisionBinding: { generation: 3, revocationGeneration: 4, selectionEpoch: 5 },
      operationCount: 1, durationMs: 4, createdAt: 1_001, writesPerformed: 0, applyPolicy: 'none' },
  };
  assert.equal(semanticQueryOutputSchema.safeParse(output).success, true);
  for (const key of ['generation', 'revocationGeneration', 'selectionEpoch'] as const) {
    const stale = { ...openLoops, receipt: { ...openLoops.receipt, [key]: openLoops.receipt[key] + 1 } };
    assert.equal(semanticQueryOutputSchema.safeParse({ ...output,
      steps: [{ ...output.steps[0], output: stale }] }).success, false, key);
  }
  const afterCommit = { ...openLoops,
    receipt: { ...openLoops.receipt, timestamp: output.receipt.createdAt + 1 } };
  assert.equal(semanticQueryOutputSchema.safeParse({ ...output,
    steps: [{ ...output.steps[0], output: afterCommit }] }).success, false, 'timestamp');
});

test('keeps the profile operation separate from semantic reads and enforces exact projections and UTF-8 budget', () => {
  const input = { kind: 'open', contractVersion: 1, projection: 'notes', expectedSelectionEpoch: 2 };
  assert.equal(patientProfileQueryArgumentsSchema.safeParse(input).success, true);
  assert.equal(patientProfileQueryArgumentsSchema.safeParse({ ...input, patientId: 'forbidden' }).success, false);
  const result = { schemaVersion: 'mediflow.patient.profile-view.v1', operationId: PATIENT_PROFILE_QUERY_OPERATION_ID,
    contractVersion: 1, handle: `pph_${'a'.repeat(64)}`, projection: 'notes',
    currentness: { revision: 1, selectionEpoch: 2, observedAt: 1000, expiresAt: 2000 }, profile: { notes: 'Synthetic' } };
  assert.equal(patientProfileQueryOutputSchema.safeParse(result).success, true);
  const full = { ...result, projection: 'profile', profile: {
    firstName: 'Qax', lastName: 'Sintetica', taxCode: 'SYNTHETIC', birthDate: null,
    address: null, phone: null, caregiver: null, diagnoses: null, exemptions: null, notes: null,
    isAdi: false, isArchived: false, statusReason: null, archiveReason: null, archiveNote: null,
  } };
  assert.equal(patientProfileQueryOutputSchema.safeParse(full).success, true);
  for (const [key, value] of Object.entries({ identifierType: 'other', birthDatePrecision: 'estimated', birthYear: 1940 })) {
    assert.equal(patientProfileQueryOutputSchema.safeParse({ ...full, profile: { ...full.profile, [key]: value } }).success, false, key);
    assert.equal(patientProfileQueryOutputSchema.safeParse({ ...result, profile: { ...result.profile, [key]: value } }).success, false, key);
  }
  assert.equal(patientProfileQueryOutputSchema.safeParse({ ...result, profile: { notes: 'Synthetic', id: 'forbidden' } }).success, false);
  assert.equal(patientProfileQueryOutputSchema.safeParse({ ...result, profile: { notes: '😀'.repeat(9000) } }).success, false);
  assert.equal(semanticQueryArgumentsSchema.safeParse({ ...semanticArguments,
    steps: [{ stepRef: 'step_profile', operationId: PATIENT_PROFILE_QUERY_OPERATION_ID, input }] }).success, false);
});

test('no MCP operation that reaches a proposal or a write accepts host text, so a profile placeholder cannot return as data', async () => {
  const { toJSONSchema } = await import('zod');
  const argumentsByOperation = new Map<string, import('zod').ZodType>([
    [TERMINOLOGY_OPERATION_ID, terminologyArgumentsSchema], [OPEN_LOOPS_OPERATION_ID, followUpProposalArgumentsSchema],
    [FOLLOW_UP_PROPOSAL_OPERATION_ID, followUpProposalArgumentsSchema], [SEMANTIC_QUERY_OPERATION_ID, semanticQueryArgumentsSchema],
    [CHECKUP_STATUS_TRANSITION_OPERATION_ID, checkupStatusTransitionArgumentsSchema],
    [PATIENT_PROFILE_QUERY_OPERATION_ID, patientProfileQueryArgumentsSchema],
  ]);
  assert.deepEqual([...argumentsByOperation.keys()].sort(), OPERATION_DESCRIPTORS.map(item => item.operationId).sort());
  const freeText = (node: unknown, path: string): string[] => {
    if (!node || typeof node !== 'object') return [];
    const schema = node as Record<string, unknown>;
    const own = schema.type === 'string' && schema.pattern === undefined && schema.enum === undefined && schema.const === undefined ? [path] : [];
    return [...own, ...Object.entries(schema).flatMap(([key, value]) => Array.isArray(value)
      ? value.flatMap((item, index) => freeText(item, `${path} ${key}[${index}]`)) : freeText(value, `${path} ${key}`))];
  };
  const textInputs = OPERATION_DESCRIPTORS.flatMap(descriptor =>
    freeText(toJSONSchema(argumentsByOperation.get(descriptor.operationId)!, { io: 'input' }), descriptor.operationId)
      .map(path => ({ path, maximumStage: descriptor.maximumStage })));
  assert.deepEqual(textInputs.filter(input => input.maximumStage !== 'read_only'), []);
  assert.deepEqual(textInputs.map(input => input.path), [`${TERMINOLOGY_OPERATION_ID} properties query`,
    `${SEMANTIC_QUERY_OPERATION_ID} properties explanation`,
    `${SEMANTIC_QUERY_OPERATION_ID} properties steps items oneOf[0] properties input properties query`]);
  const placeholder = '[[MF_PAZ1_abcdefgh]]';
  assert.equal(checkupStatusTransitionArgumentsSchema.safeParse({ checkupRef: placeholder, targetStatus: 'completed', expectedRevision: 1 }).success, false);
  assert.equal(followUpProposalArgumentsSchema.safeParse({ note: placeholder }).success, false);
});

test('il catalogo headless rifiuta descrizioni doppie o contraddittorie senza riutilizzare la selezione precedente', () => {
  const entries = OPERATION_DESCRIPTORS.map(({ operationId, capabilityId, serviceRef, maximumStage }) =>
    ({ operationId, capabilityId, serviceRef, maximumStage }));
  const first = entries[0]!;
  const inconsistent = { ...first, maximumStage: 'proposal_only' };
  assert.deepEqual(boundOperationsSchema.parse(entries), OPERATION_DESCRIPTORS);
  assert.equal(boundOperationsSchema.safeParse([...entries, inconsistent]).success, false);
  assert.equal(boundOperationsSchema.safeParse([inconsistent, ...entries]).success, false);
  assert.equal(boundOperationsSchema.safeParse([first, first]).success, false);
  assert.deepEqual(boundOperationsSchema.parse([inconsistent]), []);
  assert.deepEqual(boundOperationsSchema.parse([first]), [OPERATION_DESCRIPTORS[0]]);
  assert.deepEqual(boundOperationsSchema.parse([]), []);
});
