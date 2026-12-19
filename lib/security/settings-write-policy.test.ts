// D2 security hardening: coverage for the settings write allowlist matrix.
// Run with: node scripts/run-strip-types.mjs --test lib/security/settings-write-policy.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
    SETTINGS_WRITE_REGISTRY,
    evaluateSettingsWrite,
    settingsWriteChannelForSession,
} from './settings-write-policy.ts';
import type { ServerSession } from './server-session.ts';

function session(overrides: Partial<ServerSession>): ServerSession {
    return {
        id: 'session-id',
        userId: 'user-id',
        username: 'policy-user',
        role: 'doctor',
        authChannel: 'web',
        createdAt: 0,
        expiresAt: 1,
        ...overrides,
    };
}

const webSession = session({ role: 'doctor', authChannel: 'web' });
const webAdminSession = session({ role: 'admin', authChannel: 'web' });
const nativeSession = session({ role: 'doctor', authChannel: 'native' });
const localTokenSession = session({ role: 'admin', authChannel: 'system' });

test('channel derivation maps sessions to write channels', () => {
    assert.equal(settingsWriteChannelForSession(webSession), 'web-session');
    assert.equal(settingsWriteChannelForSession(webAdminSession), 'web-admin');
    assert.equal(settingsWriteChannelForSession(nativeSession), 'web-session');
    assert.equal(settingsWriteChannelForSession(localTokenSession), 'local-token');
});

test('local token can write only the enumerated bootstrap keys', () => {
    // Allowed bootstrap keys.
    assert.equal(evaluateSettingsWrite('network.mode', localTokenSession).allowed, true);
    assert.equal(evaluateSettingsWrite('clinicName', localTokenSession).allowed, true);

    // Operator/AI keys: denied for the local token.
    for (const key of ['aiUrl', 'aiProvider', 'aiModel_clinical', 'aiPatientInsightKillSwitch', 'aiTreatmentReasoningKillSwitch', 'aiOcrKillSwitch', 'uiStyleMode', 'aifaNetworkAccess']) {
        const decision = evaluateSettingsWrite(key, localTokenSession);
        assert.equal(decision.allowed, false, `${key} must be denied for local-token`);
        assert.equal(decision.allowed === false && decision.status, 403);
    }
});

test('an unregistered key is rejected on every HTTP channel', () => {
    const keys: unknown[] = ['brandNewFlag', 'doctorName', 'aiModel_clinical ', '__proto__', 'constructor', ['aiUrl']];
    for (const actor of [webSession, webAdminSession, nativeSession, localTokenSession]) {
        for (const key of keys) {
            const decision = evaluateSettingsWrite(key, actor);
            assert.equal(decision.allowed, false, `${String(key)} denied for ${actor.authChannel}/${actor.role}`);
            assert.equal(decision.allowed === false && decision.status, 400);
        }
    }
});

test('server-managed and retired OCR keys are denied on every HTTP channel', () => {
    for (const key of ['network.nodeId', 'network.pairing.state', 'backupScheduler', 'aiModel_ocr', 'aiOcrKillSwitch', 'onboarding.workProfile', 'aifaCatalogRemoteState', 'aifaCatalogManifest']) {
        assert.equal(evaluateSettingsWrite(key, webAdminSession).allowed, false, `${key} denied for web-admin`);
        assert.equal(evaluateSettingsWrite(key, webSession).allowed, false, `${key} denied for web-session`);
        assert.equal(evaluateSettingsWrite(key, localTokenSession).allowed, false, `${key} denied for local-token`);
    }
});

test('web-admin satisfies web-session keys', () => {
    assert.equal(evaluateSettingsWrite('aiProvider', webAdminSession).allowed, true);
    assert.equal(evaluateSettingsWrite('uiReduceMotion', webAdminSession).allowed, true);
});

test('web session can write all web-session registry keys (current UI writers keep working)', () => {
    for (const [key, policy] of Object.entries(SETTINGS_WRITE_REGISTRY)) {
        if (policy.write.includes('web-session')) {
            assert.equal(
                evaluateSettingsWrite(key, webSession).allowed,
                true,
                `${key} should stay writable by the web session`,
            );
        }
    }
});

// Prove every key a current writer uses keeps working for its documented channel.
test('active UI writers remain allowed; the shared AI save excludes the retired switch', () => {
    const sharedSave = readFileSync(new URL('../hooks/use-ai-settings-controller.ts', import.meta.url), 'utf8').split('const saveAiConfig = async () => {')[1].split('const testAiConnection')[0];
    assert.doesNotMatch(sharedSave, /AI_TREATMENT_REASONING_KILL_SWITCH_KEY|aiTreatmentReasoningKillSwitch/);
    assert.equal(evaluateSettingsWrite('aiTreatmentReasoningKillSwitch', webSession).allowed, false);
    const webWritten = [
        'aiProvider', 'aiUrl', 'ollamaUrl', 'aiModel', 'aiModel_clinical',
        'aiModel_reasoning', 'aiModelDefaultVersion', 'hardwareProfile',
        'aiInsightMode', 'aiInsightManualConfig', 'aiPatientInsightKillSwitch',
        'documentRouterControlFlow',
        'aiDocumentSynthesisKillSwitch', 'aiSmartImportKillSwitch',
        'uiReduceMotion',
        'uiReduceTransparency', 'uiStyleMode', 'terminologyRegistry', 'clinicName', 'network.mode',
        'aifaNetworkAccess', 'servicePackageCandidates.personalReview.v1',
    ];
    for (const key of webWritten) {
        assert.equal(evaluateSettingsWrite(key, webSession).allowed, true, `${key} allowed for web session`);
    }

    // Paired/native bootstrap over the local token.
    for (const key of ['network.mode', 'clinicName']) {
        assert.equal(evaluateSettingsWrite(key, localTokenSession).allowed, true, `${key} allowed for local-token bootstrap`);
    }
});

test('archive restore receipts cannot be forged through any generic settings channel', () => {
    for (const actor of [webSession, webAdminSession, nativeSession, localTokenSession]) {
        for (const key of ['archive.restore.receipt.', 'archive.restore.receipt.12345678-1234-4123-8123-123456789012']) {
            const decision = evaluateSettingsWrite(key, actor);
            assert.equal(decision.allowed, false);
            assert.equal(decision.allowed === false && decision.status, 403);
        }
    }
});

test('physician tax code is owned by the conditional profile service', () => {
    for (const authority of [webSession, webAdminSession, nativeSession, localTokenSession]) {
        assert.equal(evaluateSettingsWrite('accountProfile.doctorTaxCode:synthetic-user', authority).allowed, false);
    }
});
