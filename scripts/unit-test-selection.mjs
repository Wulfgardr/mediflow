import fs from 'node:fs';
import path from 'node:path';
import { balancedShards, estimatedSeconds } from './test-shard-selection.mjs';

export const UNIT_TEST_GROUPS = Object.freeze(['lib', 'components']);
export const UNIT_SCRIPT_TESTS = Object.freeze([
  'packages/agent-client/src/credentials.test.ts',
  'packages/agent-client/src/ambulatorio.test.ts',
  'packages/agent-client/src/visit-client.test.ts',
  'packages/agent-client/src/visit-documents.test.ts',
  'packages/agent-client/src/visit-without-code.test.ts',
  'tools/operatore/operatore.test.ts',
  'scripts/local-provider-cold-start.test.ts',
  'scripts/measure-cb-redaction.test.ts',
  'scripts/compare-gesture-reports.test.mjs',
  'scripts/observe-gesture-search.test.mjs',
  'scripts/estrai-unita-referti.test.mjs',
  'scripts/chat-card-native-owner.test.mjs',
  'scripts/check-command-roles.test.mjs',
  'scripts/fhir-r4-gate.test.mjs',
  'scripts/verify-fhir-validator-cache.test.mjs',
  'scripts/fhir-r4-corpus.test.ts',
  'scripts/fhir-scale-export-falsification.test.mjs',
  'scripts/owned-synthetic-http-suite.test.mjs',
  'scripts/launcher-helpers.test.mjs',
  'scripts/launcher-version-display.test.mjs',
  'scripts/loopback-ingress.test.mjs',
  'scripts/network-ingress-policy.test.mjs',
  'scripts/local-ui-lifecycle.test.mjs',
  'scripts/local-ui-feature-navigation.test.mjs',
  'scripts/local-ui-work-preservation.test.mjs',
  'scripts/runtime-leases.test.mjs',
  'scripts/local-ui-browser-port.test.mjs',
  'scripts/local-ui-pairing-authority.test.mjs',
  'scripts/local-ui-pairing-transport.test.mjs',
  'scripts/package-local-ui-plugin.test.mjs',
  'scripts/inline-package-lifecycle.test.mjs',
  'scripts/check-static-routes.test.mjs',
  'scripts/portable-local-test-selection.test.mjs',
  'scripts/conditional-local-groups.test.mjs',
  'scripts/ci-disposition-selection.test.mjs',
  // Arresto del server dell'harness visivo: gira nella suite unit, l'harness no.
  'visual-qualification/owned-server.test.mjs',
  // Explicit route registration; do not discover every app/** test.
  'app/api/agent-mandates/local-kit/route.test.ts',
  'app/api/patients/route.test.ts',
  'app/api/settings/network-mode.test.ts',
  'scripts/admin-route-auth-boundary.test.mjs',
  'scripts/check-never-regress-icd-who.test.mjs',
  'scripts/check-never-regress-ocr-retirement.test.mjs',
  'scripts/check-never-regress-tinetti-provenance.test.mjs',
  'scripts/check-never-regress-agent-channel.test.mjs',
  'scripts/html-sink-guard.test.mjs',
  'scripts/browser-launch-guard.test.mjs',
  'scripts/test-data-dir.test.mjs',
  'scripts/replay-property-coverage.test.mjs',
  'scripts/check-schema-drift.test.ts',
  'scripts/audit-quality-gate.test.mjs',
  'scripts/audit-test-config.test.mjs',
  'scripts/prosthetic-audit-guard.test.mjs',
  'scripts/service-audit-guard.test.mjs',
  'scripts/service-prescription-actions.test.mjs',
  'scripts/ambulatory-audit-guard.test.mjs',
  'scripts/prepare-e2e-db.test.mjs',
  'scripts/db-server-data-isolation.test.mjs',
  'scripts/native-first-install.test.mjs',
  'scripts/native-config-permissions.test.mjs',
  'scripts/sqlite-schema-shape.test.mjs',
  'scripts/native-network-bounded-json.test.mjs',
  'scripts/native-network-attachment-budget.test.mjs',
  'scripts/checkup-parent-lifecycle.test.mjs',
  'scripts/checkup-parent-lifecycle-harness.test.mjs',
  'scripts/anydoc-consumer-diagnostic.test.mjs',
  'scripts/run-unit-suite.test.mjs',
  'scripts/network-catalog-smoke-cleanup.test.mjs',
  'scripts/e2e-quarantine.test.mjs',
  'scripts/run-strip-types.test.mjs',
  'scripts/check-motion-budget.test.mjs',
  'scripts/node-runtime-contract.test.mjs',
  'scripts/generate-runtime-payload-ledger.test.mjs',
  'scripts/unit-test-selection.test.mjs',
  'scripts/check-test-selection.test.mjs',
  'scripts/report-xcuitest-retries.test.mjs',
  'scripts/prove-a-mano.test.mjs',
  'scripts/explicit-npm-test-selection.test.mjs',
  'scripts/playwright-test-selection.test.mjs',
  'scripts/ci-install-playwright-deps.test.mjs',
  'scripts/ci-main-concurrency.test.mjs',
  'scripts/ci-job-timeouts.test.mjs',
  'scripts/verify-diff.test.mjs',
  // Portable Node suites use the same local/CI strip-types runner.
  'scripts/anydoc-desktop-renderer-trace.test.mjs',
  'scripts/anydoc-pdf-smoke-diagnostics.test.mjs',
  'scripts/anydoc-windows-icu-preflight.test.mjs',
  'scripts/anydoc-windows-icu-text-smoke.test.mjs',
  'scripts/attachments-runtime-columns-migration.test.mjs',
  'scripts/macos-web-runtime-payload.test.mjs',
  'scripts/build-input-metadata.test.mjs',
  'scripts/build-mobile-sim-app.test.mjs',
  'scripts/check-capability-mapping.test.mjs',
  'scripts/check-fabric-headless-plane-inventories.test.mjs',
  'scripts/check-fabric-operational-catalog.test.ts',
  'scripts/check-headless-semantic-plane.test.mjs',
  'scripts/check-standalone-runtime-bundle.test.mjs',
  'scripts/document-windows-sandbox.test.mjs',
  'scripts/check-who-local-sidecar-manifest.test.mjs',
  'scripts/icd-docker-packaging-retirement.test.mjs',
  'scripts/icd-docker-runtime-retirement.test.mjs',
  'scripts/launch-bundled-headless-supervisor.test.mjs',
  'scripts/mediflow-headless-supervisor.test.mjs',
  'scripts/patient-insight-revision-lifecycle.test.mjs',
  'scripts/patient-reference-lifecycle.test.mjs',
  'scripts/portable-supervisor-child-shutdown.test.mjs',
  'scripts/portable-supervisor-import-urls.test.mjs',
  'scripts/run-mini-desktop-acceptance.test.mjs',
  'scripts/seed-performance-baseline-currentness.test.mjs',
  'scripts/ui-identita/banco-paths.test.mjs',
  'scripts/web-auth-control-test-client.test.mjs',
  'scripts/web-session-resource-reclamation.test.mjs',
  'scripts/mobile-home-base-interop-cas-relay.test.mjs',
  'scripts/mobile-home-base-interop-module-verifier.test.mjs',
  'scripts/mobile-home-base-interop-response-proxy.test.mjs',
  'scripts/mobile-home-base-interop.test.mjs',
  'scripts/who-local-loopback-transport.test.mjs',
  'scripts/who-local-onboarding-portability.test.mjs',
  'scripts/who-local-onboarding.test.mjs',
  'scripts/who-local-platform.test.mjs',
  'scripts/who-local-setup.test.mjs',
  'scripts/document-evidence-backfill-currentness-cas.test.ts',
  'scripts/local-chat-runtime.test.ts',
  'scripts/chatgpt-account/account-service.test.ts',
  'scripts/chatgpt-account/account-browser.test.ts',
  'scripts/chatgpt-account/account-session-http.test.ts',
  'scripts/chatgpt-account/account-transport.test.ts',
]);

// These two suites exercise the real fixed WHO loopback port and must not overlap.
export const UNIT_SERIAL_SCRIPT_TESTS = Object.freeze([
  'scripts/who-local-onboarding-portability.test.mjs',
  'scripts/who-local-onboarding.test.mjs',
]);

function walk(root, relative) {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(root, child));
    else if (entry.isFile() && child.endsWith('.test.ts')) files.push(child);
  }
  return files;
}

// Shared by the real unit runner and the inventory guard. Discovery never imports tests.
export function collectUnitTestFiles(root) {
  const files = [];
  for (const group of UNIT_TEST_GROUPS) {
    let matches;
    try { matches = walk(root, group).sort(); }
    catch (cause) { throw new Error(`Cannot read required unit test group ${group}`, { cause }); }
    if (matches.length === 0) throw new Error(`Required unit test group ${group} is empty`);
    files.push(...matches);
  }
  for (const file of UNIT_SCRIPT_TESTS) {
    let stat;
    try { stat = fs.statSync(path.join(root, file)); }
    catch (cause) { throw new Error(`Cannot read required unit test file ${file}`, { cause }); }
    if (!stat.isFile()) throw new Error(`Required unit test path is not a file: ${file}`);
    files.push(file);
  }
  if (new Set(files).size !== files.length) throw new Error('Duplicate required unit test selection');
  return files;
}

export const UNIT_SHARD_COUNT = 4;

export const UNIT_KNOWN_SECONDS = Object.freeze({
  'scripts/audit-quality-gate.test.mjs': 140,
  'lib/security/account-reset-http.test.ts': 75,
  'scripts/launcher-helpers.test.mjs': 60,
  'lib/patient-document-create-process.test.ts': 45,
  'lib/security/plugin-local-ui-boundary.test.ts': 45,
  'lib/security/server-session.test.ts': 36,
  'lib/sqlite-swap-startup.test.ts': 29,
  'lib/security/web-auth-control-record.test.ts': 28,
  'lib/db-server-attachment-currentness-bootstrap.test.ts': 20,
  'lib/backup-audit-recovery.test.ts': 19,
  'components/document-viewer-pdf-glyphs.test.ts': 18,
  'lib/attachment-currentness-host.test.ts': 15,
  'packages/agent-client/src/visit-client.test.ts': 15,
});

export function unitTestWeight(root) {
  return file => estimatedSeconds(root, file, { knownSeconds: UNIT_KNOWN_SECONDS, baseSeconds: 1, bytesPerSecond: 4000 });
}

export function unitTestShards(root, total = UNIT_SHARD_COUNT, files = collectUnitTestFiles(root)) {
  return balancedShards(files, total, unitTestWeight(root), { together: [UNIT_SERIAL_SCRIPT_TESTS] });
}

function unitTestArgument(root, file) {
  return UNIT_TEST_GROUPS.some(group => file.startsWith(`${group}/`)) ? path.resolve(root, file) : file;
}

export function unitTestArguments(root) {
  return ['scripts/run-strip-types.mjs', '--test', ...collectUnitTestFiles(root).map(file => unitTestArgument(root, file))];
}

export function unitTestInvocationArguments(root, shard = null) {
  const files = collectUnitTestFiles(root);
  const selected = shard ? unitTestShards(root, shard.total, files)[shard.index - 1] : files;
  const parallel = selected.filter(file => !UNIT_SERIAL_SCRIPT_TESTS.includes(file));
  const invocations = [
    ...(parallel.length ? [['scripts/run-strip-types.mjs', '--test', ...parallel.map(file => unitTestArgument(root, file))]] : []),
    ...UNIT_SERIAL_SCRIPT_TESTS.filter(file => selected.includes(file)).map(file => ['scripts/run-strip-types.mjs', '--test', file]),
  ];
  if (!invocations.length) throw new Error(`Unit shard ${shard.index}/${shard.total} is empty`);
  return invocations;
}
