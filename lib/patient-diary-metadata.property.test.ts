import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    PATIENT_DIARY_WORKFLOW_LABELS,
    patientDiarySource,
    patientDiaryWorkflowState,
    type PatientDiaryWorkflowState,
} from './patient-diary-metadata.ts';
import {
    normalizeCheckupStatus,
    normalizeTherapyStatus,
    parseCheckupStatus,
    parseTherapyStatus,
} from './status-normalization.ts';
import { presentAccount } from './chatgpt-account/account-presentation.ts';

const DEFAULT_SEED = 2026112921;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 150);

const INHERITED_OBJECT_KEYS = [
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    '__proto__',
    '__defineGetter__',
    '__lookupGetter__',
] as const;

const CLOSED_DIARY_STATES = new Set<PatientDiaryWorkflowState>([
    'draft',
    'signed',
    'recorded',
    'unrecognized',
    'unreadable',
]);

const KNOWN_DIARY_ALIASES = new Set([
    'draft',
    'bozza',
    'signed',
    'firmata',
    'registered',
    'registrata',
]);

const CLOSED_DIARY_SOURCES = new Set([
    'Assistenza domiciliare',
    'Ospedale',
    'Ambulatorio',
    'Diario locale',
]);

const CLOSED_THERAPY_STATUSES = new Set(['active', 'suspended', 'completed']);
const CLOSED_CHECKUP_STATUSES = new Set(['pending', 'completed', 'cancelled']);
const CLOSED_PLAN_LABELS = new Set([
    'Free',
    'Go',
    'Plus',
    'Pro',
    'Team',
    'Business',
    'Enterprise',
    'Edu',
    'Non disponibile',
]);

const statusCandidateArb = fc.oneof(
    fc.constantFrom(...INHERITED_OBJECT_KEYS),
    fc.constantFrom(...INHERITED_OBJECT_KEYS).map((key) => ` ${key.toUpperCase()} `),
    fc.constantFrom('draft', 'bozza', 'signed', 'firmata', 'registered', 'registrata', 'active', 'paused', 'done', 'canceled'),
    fc.string({ minLength: 0, maxLength: 32 }),
);

test('property: patientDiaryWorkflowState always returns a closed state string for any string including inherited object keys', () => {
    fc.assert(
        fc.property(
            statusCandidateArb,
            fc.constantFrom('status', 'workflowStatus'),
            (rawStatus, field) => {
                const state = patientDiaryWorkflowState({ [field]: rawStatus });
                assert.equal(typeof state, 'string');
                assert.ok(CLOSED_DIARY_STATES.has(state), `unexpected state: ${String(state)}`);
                assert.equal(typeof PATIENT_DIARY_WORKFLOW_LABELS[state], 'string');

                const normalized = rawStatus.trim().toLocaleLowerCase('it-IT');
                if (
                    normalized.length > 0
                    && !KNOWN_DIARY_ALIASES.has(normalized)
                    && !rawStatus.trim().startsWith('ENC:')
                    && !rawStatus.trim().startsWith('ENC2:')
                    && state !== 'unreadable'
                ) {
                    assert.equal(state, 'unrecognized');
                }
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: patientDiarySource always returns a closed source label string for any setting including inherited object keys', () => {
    fc.assert(
        fc.property(
            statusCandidateArb,
            (setting) => {
                const source = patientDiarySource(null, setting);
                assert.equal(typeof source, 'string');
                assert.ok(CLOSED_DIARY_SOURCES.has(source), `unexpected source: ${String(source)}`);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: therapy and checkup status normalizers always return closed status values for any string including inherited object keys', () => {
    fc.assert(
        fc.property(
            statusCandidateArb,
            (rawStatus) => {
                const parsedTherapy = parseTherapyStatus(rawStatus);
                assert.ok(parsedTherapy === null || CLOSED_THERAPY_STATUSES.has(parsedTherapy));

                const normalizedTherapy = normalizeTherapyStatus(rawStatus);
                assert.ok(CLOSED_THERAPY_STATUSES.has(normalizedTherapy));

                const parsedCheckup = parseCheckupStatus(rawStatus);
                assert.ok(parsedCheckup === null || CLOSED_CHECKUP_STATUSES.has(parsedCheckup));

                const normalizedCheckup = normalizeCheckupStatus(rawStatus);
                assert.ok(CLOSED_CHECKUP_STATUSES.has(normalizedCheckup));
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: presentAccount planLabel always returns a closed string label for any plan string including inherited object keys', () => {
    fc.assert(
        fc.property(
            statusCandidateArb,
            (plan) => {
                const view = {
                    kind: 'ready' as const,
                    status: {
                        state: 'connected' as const,
                        notice: null,
                        plan,
                        loginExpiresAt: null,
                        actions: [],
                        inferenceEnabled: false as const,
                        executionBlock: 'data_boundary_unqualified' as const,
                    },
                    busy: null,
                    authUrl: null,
                    models: null,
                    limits: null,
                    error: null,
                    modelsObservedAt: null,
                    limitsObservedAt: null,
                };
                const presented = presentAccount(view, true);
                assert.equal(typeof presented.planLabel, 'string');
                assert.ok(CLOSED_PLAN_LABELS.has(presented.planLabel!), `unexpected planLabel: ${String(presented.planLabel)}`);
            },
        ),
        { seed: SEED + 3, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
