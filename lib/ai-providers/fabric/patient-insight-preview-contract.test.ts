import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePatientInsightPreviewRequest, serializePatientInsightPreviewWireRoot } from './patient-insight-preview-contract.ts';

const capturedAt = '2026-09-01T10:00:00.000Z';
const requestId = 'pi_01234567-89ab-cdef-0123-456789abcdef';

test('parses the exact preview request and rejects identity, prompt, authority, stale shapes, and accessors', () => {
    const base = {
        schemaVersion: 'mediflow.patient-insight.preview-request.v1', requestId, patientId: 'patient.synthetic.01',
        ambulatoryId: 'ambulatory.synthetic.01', patientRevision: 4, capturedAt,
        sources: { focus: { summary: 'Synthetic focus' }, conditions: [{ label: 'Synthetic condition' }], activeTherapies: [], recentEvents: [] },
    };
    assert.deepEqual(parsePatientInsightPreviewRequest(JSON.parse(JSON.stringify(base))), base);
    let reads = 0;
    const accessor = { ...base } as Record<string, unknown>;
    Object.defineProperty(accessor, 'patientId', { enumerable: true, get() { reads += 1; throw new Error('must not read'); } });
    for (const invalid of [
        { ...base, prompt: 'free prompt' }, { ...base, fullName: 'Synthetic Person' }, { ...base, authority: 'physician' },
        { ...base, patientRevision: 0 }, { ...base, capturedAt: 'not-a-date' },
        { ...base, sources: { ...base.sources, provider: 'caller-selected' } }, accessor,
    ]) assert.equal(parsePatientInsightPreviewRequest(invalid), null);
    assert.equal(reads, 0);
});

test('publishes only a strict review proposal with Fabric receipt, provenance, and currentness', () => {
    const receipt = {
        schemaVersion: 'mediflow.ai.fabric-resolution.v1', capability: 'patient_insight', class: 'generative', venue: 'local_process',
        egressProfile: { id: 'local_only', version: 'mediflow.ai.egress-profile.v1', egress: 'none' }, provider: 'ollama', model: 'synthetic:latest',
        providerReceipt: { schemaVersion: 'mediflow.ai.provider-selection.v1', authorityPlane: 'clinical_application', task: 'clinical', provider: 'ollama', model: 'synthetic:latest', execution: 'local', endpointClass: 'loopback', egress: 'none', runtimeReadiness: 'required', fallbackCount: 0 }, fallbackCount: 0,
    };
    const provenance = { schemaVersion: 'mediflow.ai.fabric-provenance.v1', capability: 'patient_insight', venue: 'local_process', provider: 'ollama', model: 'synthetic:latest', preprocessing: ['context_minimization', 'envelope_validation'], attempts: 2, receipt };
    const proposal = {
        schemaVersion: 'mediflow.patient-insight.review-proposal.v2', reviewOnly: true, summary: 'Synthetic summary [S1]',
        currentState: ['Synthetic state [S1]'], alerts: [], nextSteps: ['Synthetic review [S1]'], gaps: [], generatedAt: capturedAt,
        currentness: { selectionEpoch: 7, patientRevision: 4, projectionDigest: `sha256_${'a'.repeat(64)}`, capturedAt, verifiedAt: capturedAt },
    };
    const input = { writesPerformed: 0, apply: 'denied', status: 'available', code: null, proposal, receipt, provenance, reviewRef: `review_${'b'.repeat(32)}` };
    const parsed = serializePatientInsightPreviewWireRoot({ preview: input });
    assert.equal(parsed?.preview.status, 'available');
    if (parsed?.preview.status === 'available') {
        assert.equal(parsed.preview.receipt.egress, 'none');
        assert.deepEqual(parsed.preview.provenance.preprocessing, ['context_minimization', 'envelope_validation']);
        assert.equal(parsed.preview.provenance.provider === 'ollama' && parsed.preview.provenance.attempts, 2);
        assert.equal(parsed.preview.proposal.currentness.patientRevision, 4);
    }
    assert.equal(serializePatientInsightPreviewWireRoot({ preview: { ...input, writesPerformed: 1 } }), null);
    assert.equal(serializePatientInsightPreviewWireRoot({ preview: { ...input, apply: 'allowed' } }), null);

    // WUL-826: l'host pubblica la provenienza locale solo con il numero dei tentativi, 1 o 2.
    const hostRoot = (value: Record<string, unknown>) => serializePatientInsightPreviewWireRoot({ preview: { ...input, provenance: value } });
    const withoutAttempts = Object.fromEntries(Object.entries(provenance).filter(([key]) => key !== 'attempts'));
    assert.equal(hostRoot(withoutAttempts), null, 'host: provenienza senza tentativi');
    for (const attempts of [0, 3, '1', null]) assert.equal(hostRoot({ ...provenance, attempts }), null, `host: attempts ${String(attempts)}`);
    const once = hostRoot({ ...provenance, attempts: 1 });
    assert.ok(once);
    assert.equal((once.preview.provenance as Readonly<{ attempts?: unknown }>).attempts, 1);
});
