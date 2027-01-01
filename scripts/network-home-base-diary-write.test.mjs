#!/usr/bin/env node
import { syntheticTaxCode } from '../lib/patient-identity.test-support.ts';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { pairingAdminHeaders, loginWithWebAuthControl } from './web-auth-control-test-client.mjs';
import { storedReadProofs } from '../lib/test-fixtures/read-proofs.ts';
import { createWebPatientFixture, LOCAL_TOKEN_READY_PATH } from './test-support/web-patient-fixture.mjs';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3400';
const LOCAL_API_TOKEN = process.env.MEDIFLOW_LOCAL_API_TOKEN || 'mediflow-network-write-smoke-local-token';
const USERNAME = process.env.E2E_USERNAME || 'admin';
const PIN = process.env.E2E_PIN || '1234';
const web = createWebPatientFixture({ baseUrl: BASE_URL, username: USERNAME, password: PIN });
const REPORT_PATH = resolveReportPath();
const READ_PATIENTS_CAPABILITY = 'network.replica.readonly-patients';
const READ_DIARY_CAPABILITY = 'network.replica.readonly-clinical-diary';
const WRITE_DIARY_CAPABILITY = 'network.replica.write-clinical-diary';
const CATALOG_CAPABILITY = 'network.catalogs.readonly';
const VISIT_DRAFT_CAPABILITY = 'network.compute.visit-draft';
const SEALED_TITLE = 'ENC:dGl0bGVpdg==:dGl0bGVjaXBoZXI=';
const SEALED_CONTENT = 'ENC:Y29udGVudGl2:Y29udGVudGNpcGhlcg==';
const SEALED_UPDATED_CONTENT = 'ENC:dXBkYXRlaXY=:dXBkYXRlY2lwaGVy';
const SEALED_METADATA = 'ENC:bWV0YWRhdGFpdg==:bWV0YWRhdGFjaXBoZXI=';
const SEALED_DELETION_REASON = 'ENC:ZGVsZXRlaXY=:ZGVsZXRlY2lwaGVy';

const scenarioResults = [];

after(() => {
    const report = {
        generatedAt: new Date().toISOString(),
        baseUrl: BASE_URL,
        scenarios: scenarioResults,
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[network-home-base-diary-write] Report written to ${REPORT_PATH}`);
});

test('paired diary write requires capability, session, scope, version, and PHI-safe audit', async () => {
    await assertServerReady();

    const ambulatoryId = await resolveDefaultAmbulatoryId();
    await enableHomeBaseMode();
    const patientId = await createSeedPatient(ambulatoryId);

    try {
        const readOnlyClient = await pairClient(
            [READ_PATIENTS_CAPABILITY, READ_DIARY_CAPABILITY],
            'Desk iPad diary readonly',
        );
        const diaryWriter = await pairClient(
            [READ_PATIENTS_CAPABILITY, READ_DIARY_CAPABILITY, WRITE_DIARY_CAPABILITY, VISIT_DRAFT_CAPABILITY, CATALOG_CAPABILITY],
            'Desk iPad diary writer',
        );

        const login = await loginWithWebAuthControl(BASE_URL, { username: USERNAME, password: PIN });
        assert.equal(login.response.status, 200);
        const sessionHeaders = login.webHeaders;

        await setNetworkMode('local-only');
        const disabledDiaryRead = await request('GET', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(disabledDiaryRead.response.status, 403);
        assert.equal(disabledDiaryRead.json?.code, 'NETWORK_MODE_DISABLED');
        await setNetworkMode('network-home-base');

        const localAiRuntime = await request('GET', '/api/v1/network/ai-runtime', {
            headers: localApiHeaders(),
        });
        assert.equal(localAiRuntime.response.status, 200, 'Local API token must retain AI runtime discovery access');

        const pairedAiRuntime = await request('GET', '/api/v1/network/ai-runtime', {
            headers: pairedHeaders(diaryWriter),
        });
        assert.equal(pairedAiRuntime.response.status, 200, 'Paired client must receive AI runtime discovery');
        for (const key of ['patientInsight', 'documentSynthesis', 'smartImport', 'treatmentReasoning']) {
            assert.ok(['enabled', 'disabled'].includes(pairedAiRuntime.json?.killSwitches?.[key]), `AI runtime kill switch ${key} must be enabled or disabled`);
        }
        assert.equal(pairedAiRuntime.json?.surfaces?.includes('treatment-reasoning'), false, 'AI runtime must not advertise the retired treatment-reasoning surface');

        const auditBeforeVisitDraft = await listAuditEvents(sessionHeaders);
        const patientScopedVisitDraft = await request('POST', '/api/v1/network/visit-draft', {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                patientId,
                transcript: 'P: continuare terapia',
            },
        });
        assert.equal(patientScopedVisitDraft.response.status, 400, 'Visit draft must reject a patientId presence claim');

        const emptyVisitDraft = await request('POST', '/api/v1/network/visit-draft', {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {},
        });
        assert.equal(emptyVisitDraft.response.status, 400, 'Visit draft must reject an empty transcript');

        const tooLongVisitDraft = await request('POST', '/api/v1/network/visit-draft', {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: { transcript: 'x'.repeat(12_001) },
        });
        assert.equal(tooLongVisitDraft.response.status, 413);

        const inlineTranscript = 'S: tosse persistente. P: continuare terapia e rivalutare.';
        const visitDraft = await request('POST', '/api/v1/network/visit-draft', {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                transcript: inlineTranscript,
                events: [{ type: 'start', atMs: 0 }, { type: 'stop', atMs: 180000 }],
            },
        });
        assert.equal(visitDraft.response.status, 200, 'Paired visit draft must accept a synthetic transcript');
        assert.equal(typeof visitDraft.json?.draftText, 'string', 'Visit draft response must include draftText');
        assert.ok(visitDraft.json?.sections && typeof visitDraft.json.sections === 'object' && !Array.isArray(visitDraft.json.sections), 'Visit draft response must include section groups');
        assert.ok(Array.isArray(visitDraft.json?.medications), 'Visit draft response must include medications');
        assert.equal(visitDraft.json?.safety?.reviewRequired, true);
        assert.equal(visitDraft.json?.safety?.rawAudioPersisted, false);
        assert.deepEqual(visitDraft.json?.safety?.writesPerformed, []);
        assert.ok(visitDraft.json.sections.subjective.length + visitDraft.json.sections.plan.length > 0);
        assert.equal(visitDraft.json.draftText, inlineTranscript);
        assert.deepEqual(visitDraft.json.medications, []);
        const computeDraft = transcript => request('POST', '/api/v1/network/visit-draft', {
            headers: { ...pairedHeaders(diaryWriter), ...sessionHeaders }, body: { transcript },
        });
        const unchanged = await computeDraft(visitDraft.json.draftText);
        assert.equal(unchanged.response.status, 200);
        assert.equal(unchanged.json.draftText, inlineTranscript);
        assert.deepEqual(unchanged.json.medications, []);
        const split = await computeDraft('Riferisce tosse. Controllo a 48 ore.');
        assert.equal(split.response.status, 200);
        assert.deepEqual(split.json.draftText.match(/^[SOAP]:/gmu), ['S:', 'O:', 'A:', 'P:']);
        const repeated = 'P: Prima riga\nP: Seconda riga\nP: Terza riga';
        const partial = await computeDraft(repeated);
        assert.equal(partial.response.status, 200);
        assert.deepEqual(partial.json.sections.plan, ['Prima riga', 'Seconda riga', 'Terza riga']);
        for (const [body, reason] of [
            [{ transcript: split.json.draftText }, 'Draft already divided'],
            [{ transcript: repeated + '\nP: Quarta riga' }, 'Draft already divided'],
            [{ segments: [{ text: 'S: Riferisce tosse' }, { text: 'P: Controllo' }, { text: 'Altra riga' }] }, 'Draft already divided'],
            [{ transcript: 'Non è\npiù in terapia con Zeprova 5 mg.' }, 'Manual review required'],
            [{ segments: [{ text: 'Riferisce tosse' }, { text: 'Controllo tra due giorni' }] }, 'Manual review required'],
            [{ transcript: 'S: \u200B\nP:' }, 'Manual review required'],
        ]) {
            const refusedDraft = await request('POST', '/api/v1/network/visit-draft', {
                headers: { ...pairedHeaders(diaryWriter), ...sessionHeaders }, body,
            });
            assert.equal(refusedDraft.response.status, 400, reason);
            assert.deepEqual(refusedDraft.json, { error: reason });
        }
        assert.deepEqual(await listAuditEvents(sessionHeaders), auditBeforeVisitDraft);

        const scaleHeaders = { ...pairedHeaders(diaryWriter), ...sessionHeaders,
            'x-mediflow-expected-ambulatory-id': encodeURIComponent(ambulatoryId) };
        const noCatalogGrant = await request('GET', '/api/v1/network/scales', {
            headers: { ...pairedHeaders(readOnlyClient), ...sessionHeaders },
        });
        assert.equal(noCatalogGrant.response.status, 403);
        const noScaleSession = await request('POST', `/api/v1/network/patients/${patientId}/scales/prepare`, { body: {} });
        assert.equal(noScaleSession.response.status, 401);
        const scaleCatalog = await request('GET', '/api/v1/network/scales', { headers: scaleHeaders });
        assert.equal(scaleCatalog.response.status, 200);
        assert.equal(scaleCatalog.response.headers.get('cache-control'), 'no-store');
        assert.equal(scaleCatalog.json?.scales.length, 5);
        const selectionEpoch = await request('GET', '/api/v1/network/patient-profile/selection-epoch', { headers: scaleHeaders });
        assert.equal(selectionEpoch.response.status, 200);
        const selectedProfile = await request('POST', `/api/v1/network/patients/${patientId}/profile-query`, {
            headers: scaleHeaders, body: { kind: 'open', contractVersion: 1, projection: 'profile',
                expectedSelectionEpoch: selectionEpoch.json.selectionEpoch },
        });
        assert.equal(selectedProfile.response.status, 200);
        const vector = JSON.parse(fs.readFileSync(new URL('./fixtures/clinical-scales-v1.json', import.meta.url), 'utf8'));
        const scaleInput = { contractVersion: 1, scaleId: vector.scaleId, answers: vector.valid[1].answers,
            expectedCatalogRevision: scaleCatalog.json.catalogRevision,
            expectedPatientVersion: selectedProfile.json.currentness.revision,
            expectedSelectionEpoch: selectedProfile.json.currentness.selectionEpoch };
        const auditBeforeScale = await listAuditEvents(sessionHeaders);
        const scaleDraft = await request('POST', `/api/v1/network/patients/${patientId}/scales/prepare`, { headers: scaleHeaders, body: scaleInput });
        assert.equal(scaleDraft.response.status, 200, JSON.stringify(scaleDraft.json));
        assert.equal(scaleDraft.response.headers.get('cache-control'), 'no-store');
        assert.equal(scaleDraft.json.status, 'draft'); assert.equal(scaleDraft.json.context.patientId, patientId);
        assert.deepEqual(scaleDraft.json.submission.metadata.answers, vector.valid[1].answers);
        assert.equal(scaleDraft.json.submission.metadata.score, vector.valid[1].score);
        assert.deepEqual(scaleDraft.json.submission.metadata.instrument, vector.instrument);
        const inventedScale = await request('POST', `/api/v1/network/patients/${patientId}/scales/prepare`, {
            headers: scaleHeaders, body: { ...scaleInput, score: 999 },
        });
        assert.equal(inventedScale.response.status, 400);
        const staleScale = await request('POST', `/api/v1/network/patients/${patientId}/scales/prepare`, {
            headers: scaleHeaders, body: { ...scaleInput, expectedPatientVersion: scaleInput.expectedPatientVersion + 1 },
        });
        assert.equal(staleScale.response.status, 409);
        assert.deepEqual(await listAuditEvents(sessionHeaders), auditBeforeScale);

        const readOnlyCreate = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(readOnlyClient),
                ...sessionHeaders,
            },
            body: {
                type: 'note',
                title: 'Diario rete',
                date: '2026-05-02T09:00:00.000Z',
                content: 'prima nota',
            },
        });
        assert.equal(readOnlyCreate.response.status, 403);

        const missingSession = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: pairedHeaders(diaryWriter),
            body: {
                type: 'note',
                title: 'Diario rete',
                date: '2026-05-02T09:00:00.000Z',
                content: 'prima nota',
            },
        });
        assert.equal(missingSession.response.status, 401);

        const plaintextClinicalField = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                type: 'note',
                title: 'Diario rete',
                date: '2026-05-02T09:00:00.000Z',
                content: SEALED_CONTENT,
            },
        });
        assert.equal(plaintextClinicalField.response.status, 400);
        assert.equal(plaintextClinicalField.json?.error, 'Network diary title must be sealed with ENC:');

        const createBody = {
            id: `network-diary-${crypto.randomUUID()}`,
            type: 'note',
            title: SEALED_TITLE,
            date: '2026-05-02T09:00:00.000Z',
            content: SEALED_CONTENT,
            setting: 'ambulatory',
            metadata: SEALED_METADATA,
            attachments: 'ENC:aXY=:c2VhbGVkcmVmcw==',
        };
        const create = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: createBody,
        });
        assert.equal(create.response.status, 201);
        const entryId = create.json?.id;
        assert.ok(typeof entryId === 'string' && entryId.length > 0);
        assert.equal(entryId, createBody.id);
        assert.equal(create.json?.version, 1);

        const entryList = await request('GET', `/api/v1/network/patients/${patientId}/entries?type=note&limit=10`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(entryList.response.status, 200);
        assert.ok(Array.isArray(entryList.json));
        const listedEntry = entryList.json.find((entry) => entry.id === entryId);
        assert.ok(listedEntry, 'Patient-scoped diary list must include the synthetic entry');
        assert.equal(listedEntry.title, SEALED_TITLE);
        assert.equal(listedEntry.version, 1);

        const idempotentCreate = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: createBody,
        });
        assert.equal(idempotentCreate.response.status, 200);
        assert.equal(idempotentCreate.json?.id, entryId);
        assert.equal(idempotentCreate.json?.version, 1);
        assert.equal(idempotentCreate.json?.idempotent, true);

        const conflictingCreate = await request('POST', `/api/v1/network/patients/${patientId}/entries`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                ...createBody,
                content: SEALED_UPDATED_CONTENT,
            },
        });
        assert.equal(conflictingCreate.response.status, 409);

        const detail = await request('GET', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(detail.response.status, 200);
        assert.equal(detail.json?.id, entryId);
        assert.equal(detail.json?.version, 1);
        assert.equal(detail.json?.title, SEALED_TITLE);
        assert.equal(detail.json?.setting, 'ambulatory');
        assert.equal(detail.json?.attachments, createBody.attachments);

        const plaintextAttachmentArray = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                attachments: [{ id: 'plaintext-reference' }],
            },
        });
        assert.equal(plaintextAttachmentArray.response.status, 400);
        assert.equal(plaintextAttachmentArray.json?.error, 'Network diary attachment references must be sealed with ENC:');

        const plaintextAttachmentJson = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                attachments: '["plaintext-reference"]',
            },
        });
        assert.equal(plaintextAttachmentJson.response.status, 400);
        assert.equal(plaintextAttachmentJson.json?.error, 'Network diary attachment references must be sealed with ENC:');

        const emptyAttachmentArray = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                attachments: [],
            },
        });
        assert.equal(emptyAttachmentArray.response.status, 400, 'Even an empty plaintext array must be rejected');
        assert.equal(emptyAttachmentArray.json?.error, 'Network diary attachment references must be sealed with ENC:');

        const detailAfterRejectedArray = await request('GET', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(detailAfterRejectedArray.response.status, 200);
        assert.equal(detailAfterRejectedArray.json?.attachments, createBody.attachments);
        assert.equal(detailAfterRejectedArray.json?.version, 1);

        const clearAttachments = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                attachments: null,
            },
        });
        assert.equal(clearAttachments.response.status, 200, 'Null is the documented clear representation');
        assert.deepEqual(clearAttachments.json, { success: true });

        const clearDetail = await request('GET', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(clearDetail.response.status, 200);
        assert.equal(clearDetail.json?.attachments, null);
        assert.equal(clearDetail.json?.version, 2);

        const update = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 2,
                content: SEALED_UPDATED_CONTENT,
            },
        });
        assert.equal(update.response.status, 200);
        assert.deepEqual(update.json, { success: true });

        const updatedDetail = await request('GET', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(updatedDetail.response.status, 200);
        assert.equal(updatedDetail.json?.content, SEALED_UPDATED_CONTENT);
        assert.equal(updatedDetail.json?.version, 3);

        const conflict = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 2,
                content: SEALED_CONTENT,
            },
        });
        assert.equal(conflict.response.status, 409);
        assert.equal(conflict.json?.code, 'VERSION_CONFLICT');
        assert.equal(conflict.json?.entity, 'entry');
        assert.equal(conflict.json?.currentVersion, 3);
        assert.equal(Object.prototype.hasOwnProperty.call(conflict.json?.currentSnapshot ?? {}, 'content'), false);

        const aiField = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 3,
                documentInsights: 'blocked remote document-derived field',
            },
        });
        assert.equal(aiField.response.status, 403);
        assert.equal(aiField.json?.error, 'Network diary write boundary excludes AI/document-derived fields');

        const softDelete = await request('PUT', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
            body: {
                version: 3,
                deletedAt: '2026-05-02T10:00:00.000Z',
                deletionReason: SEALED_DELETION_REASON,
            },
        });
        assert.equal(softDelete.response.status, 200);

        const deletedDetail = await request('GET', `/api/v1/network/patients/${patientId}/entries/${entryId}`, {
            headers: {
                ...pairedHeaders(diaryWriter),
                ...sessionHeaders,
            },
        });
        assert.equal(deletedDetail.response.status, 200);
        assert.equal(deletedDetail.json?.version, 4);
        assert.equal(deletedDetail.json?.deletedAt, '2026-05-02T10:00:00.000Z');

        const createdAudit = await findAuditEvent('entry.created', entryId, sessionHeaders);
        assert.equal(createdAudit.actorType, 'user');
        assert.equal(createdAudit.sourceSurface, 'native');
        assert.ok(createdAudit.redactedMetadata?.flags?.includes('auth:paired-client'));
        assert.ok(createdAudit.redactedMetadata?.flags?.includes(`paired-client:${diaryWriter.pairedClientId}`));
        assert.deepEqual(createdAudit.redactedMetadata?.changedFields, ['type', 'title', 'date', 'content', 'setting', 'metadata', 'attachments']);
        assert.equal(createdAudit.redactedMetadata?.resourceVersion, 1);

        const updatedAudit = await findAuditEvent('entry.updated', entryId, sessionHeaders, ['content']);
        assert.deepEqual(updatedAudit.redactedMetadata?.changedFields, ['content']);
        assert.equal(updatedAudit.redactedMetadata?.resourceVersion, 3);

        const deletedAudit = await findAuditEvent('entry.deleted', entryId, sessionHeaders);
        assert.deepEqual(deletedAudit.redactedMetadata?.changedFields, ['deletedAt', 'deletionReason']);
        assert.equal(deletedAudit.redactedMetadata?.resourceVersion, 4);

        scenarioResults.push({
            name: 'paired clinical diary write',
            ambulatoryId,
            patientId,
            entryId,
            readOnlyForbiddenStatus: readOnlyCreate.response.status,
            missingSessionStatus: missingSession.response.status,
            localAiRuntimeStatus: localAiRuntime.response.status,
            pairedAiRuntimeStatus: pairedAiRuntime.response.status,
            disabledDiaryReadStatus: disabledDiaryRead.response.status,
            disabledDiaryReadCode: disabledDiaryRead.json?.code,
            patientScopedVisitDraftStatus: patientScopedVisitDraft.response.status,
            emptyVisitDraftStatus: emptyVisitDraft.response.status,
            tooLongVisitDraftStatus: tooLongVisitDraft.response.status,
            visitDraftStatus: visitDraft.response.status,
            createStatus: create.response.status,
            idempotentCreateStatus: idempotentCreate.response.status,
            conflictingCreateStatus: conflictingCreate.response.status,
            updateStatus: update.response.status,
            conflictStatus: conflict.response.status,
            plaintextAttachmentArrayStatus: plaintextAttachmentArray.response.status,
            plaintextAttachmentJsonStatus: plaintextAttachmentJson.response.status,
            clearAttachmentsStatus: clearAttachments.response.status,
            aiFieldStatus: aiField.response.status,
            softDeleteStatus: softDelete.response.status,
            pairedClientId: diaryWriter.pairedClientId,
        });
    } finally {
        await cleanupPatient(patientId);
    }
});

async function findAuditEvent(eventType, subjectRef, sessionHeaders, changedFields) {
    const auditEvents = await listAuditEvents(sessionHeaders, `eventType=${eventType}&subjectType=entry&limit=20`);
    const event = auditEvents.find((row) => row.subjectRef === subjectRef
        && (!changedFields || JSON.stringify(row.redactedMetadata?.changedFields) === JSON.stringify(changedFields)));
    assert.ok(event, `Expected ${eventType} audit event for ${subjectRef}`);
    return event;
}

async function listAuditEvents(sessionHeaders, query = 'limit=500') {
    const audit = await request('GET', `/api/system/audit?${query}`, {
        headers: {
            ...sessionHeaders,
        },
    });
    assert.equal(audit.response.status, 200);
    assert.ok(Array.isArray(audit.json));
    return audit.json;
}

async function assertServerReady() {
    const response = await request('GET', LOCAL_TOKEN_READY_PATH, {
        headers: localApiHeaders(),
    });
    assert.equal(response.response.status, 200, `Expected ${BASE_URL}${LOCAL_TOKEN_READY_PATH} to be reachable`);
}

async function resolveDefaultAmbulatoryId() {
    return web.defaultAmbulatoryId();
}

async function enableHomeBaseMode() {
    await setNetworkMode('network-home-base');

    const clinicName = await request('PUT', '/api/settings/clinicName', {
        headers: localApiHeaders(),
        body: { value: 'MediFlow Network Diary Write Smoke' },
    });
    assert.equal(clinicName.response.status, 200);
}

async function setNetworkMode(value) {
    const networkMode = await request('PUT', '/api/settings/network.mode', {
        headers: localApiHeaders(),
        body: { value },
    });
    assert.equal(networkMode.response.status, 200);
}

async function pairClient(requestedCapabilities, deviceName) {
    const pairingIntent = await request('POST', '/api/v1/network/pairing-intents', {
        body: {
            deviceName,
            clientPlatform: 'ipados',
            appVersion: '0.5.0-smoke',
            requestedCapabilities,
        },
    });
    assert.equal(pairingIntent.response.status, 201);
    const intentId = pairingIntent.json?.intentId;
    assert.ok(typeof intentId === 'string' && intentId.length > 0);

    const confirmation = await request('POST', `/api/v1/network/pairing-intents/${intentId}/confirm`, {
        headers: await pairingAdminHeaders(BASE_URL, USERNAME, PIN),
    });
    assert.equal(confirmation.response.status, 201);
    const pairedClientId = confirmation.json?.pairedClient?.clientId;
    const pairedClientToken = confirmation.json?.pairedClientToken;
    assert.ok(typeof pairedClientId === 'string' && pairedClientId.length > 0);
    assert.ok(typeof pairedClientToken === 'string' && pairedClientToken.length > 0);
    return { pairedClientId, pairedClientToken };
}

async function createSeedPatient(ambulatoryId) {
    const patientId = crypto.randomUUID();
    const suffix = patientId.replace(/-/g, '').slice(0, 13).toUpperCase();
    const response = await web.createPatient(ambulatoryId, {
        id: patientId,
        firstName: 'Network',
        lastName: 'Diary',
        taxCode: syntheticTaxCode(suffix),
        notes: 'ENC:c3ludGhldGlj:bmV0d29yay1ob21lLWJhc2UtZGlhcnktd3JpdGUtc21va2U=',
        isAdi: false,
        isArchived: false,
    });

    assert.equal(response.response.status, 201);
    assert.equal(response.json?.id, patientId);
    return patientId;
}

async function cleanupPatient(patientId) {
    await web.deleteActiveRecords('entries', patientId);
    purgePatientEntriesFromTestDb(patientId);
    await web.deletePatient(patientId);
}

function purgePatientEntriesFromTestDb(patientId) {
    const dataDir = process.env.MEDIFLOW_DATA_DIR;
    if (!dataDir) return;
    const dbPath = path.join(dataDir, 'medical.db');
    if (!fs.existsSync(dbPath)) return;

    const db = new Database(dbPath);
    try {
        db.prepare('DELETE FROM entries WHERE patient_id = ?').run(patientId);
    } finally {
        db.close();
    }
}

function localApiHeaders() {
    return {
        Authorization: `Bearer ${LOCAL_API_TOKEN}`,
        'Cache-Control': 'no-store',
    };
}

function pairedHeaders(client) {
    return {
        'x-mediflow-paired-client-id': client.pairedClientId,
        'x-mediflow-paired-client-token': client.pairedClientToken,
    };
}

function readProofs() {
    const dataDir = process.env.MEDIFLOW_DATA_DIR;
    return dataDir ? { 'x-mediflow-read-proofs': storedReadProofs(path.join(dataDir, 'medical.db')) } : {};
}

async function request(method, pathname, { headers = {}, body } = {}) {
    const url = new URL(pathname, BASE_URL);
    const finalHeaders = { ...readProofs(), ...headers };
    let payload;

    if (body !== undefined) {
        finalHeaders['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
    }

    const response = await fetch(url, {
        method,
        headers: finalHeaders,
        body: payload,
    });

    const text = await response.text();
    let json = null;
    if (text.length > 0) {
        try {
            json = JSON.parse(text);
        } catch {
            json = text;
        }
    }

    return { response, json, text };
}

function resolveReportPath() {
    if (process.env.MEDIFLOW_NETWORK_WRITE_REPORT_PATH) {
        return process.env.MEDIFLOW_NETWORK_WRITE_REPORT_PATH;
    }

    const dataDir = process.env.MEDIFLOW_DATA_DIR || process.env.MEDIFLOW_NETWORK_WRITE_DATA_DIR;
    if (dataDir) {
        return path.join(dataDir, 'reports', 'network-home-base-diary-write-report.json');
    }

    return path.join(process.cwd(), 'tmp-network-home-base-diary-write-report.json');
}
