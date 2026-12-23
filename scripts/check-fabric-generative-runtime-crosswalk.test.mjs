import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import {
  loadFabricGenerativeRuntimeCrosswalk,
  validateFabricGenerativeRuntimeCrosswalk,
} from './check-fabric-generative-runtime-crosswalk.mjs';

const MANIFEST_PATH = 'docs/capability-mapping/fabric-generative-runtime-crosswalk.v1.json';
const clone = (value) => structuredClone(value);

function repositorySources(overrides = {}) {
  return {
    exists: (relativePath) => overrides[relativePath] === null ? false : existsSync(relativePath),
    read: (relativePath) => {
      const overridden = overrides[relativePath];
      if (typeof overridden === 'string' || Buffer.isBuffer(overridden)) return overridden;
      return readFileSync(relativePath);
    },
  };
}

test('accepts the integrated local 0.9.1 runtime crosswalk', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  assert.doesNotThrow(() => validateFabricGenerativeRuntimeCrosswalk(manifest));
  assert.deepEqual(manifest.capabilities.map(({ id }) => id), [
    'patient_insight',
    'smart_import',
    'document_synthesis',
    'ocr',
    'treatment_reasoning',
    'dossier_step_entries',
    'patient_summary_synthesis',
  ]);
  assert.equal(manifest.capabilities.filter(({ disposition }) => disposition === 'proposal_only').length, 5);
});

for (const [id, route, verifier] of [
  ['patient_insight', 'patient-insight', 'acquireAuthenticatedPatientInsightPreview'],
  ['smart_import', 'smart-import', 'acquireAuthenticatedSmartImportPreview'],
  ['document_synthesis', 'document-synthesis', 'composeAnyDocCurrentSelectionClientProjectionExtraction'],
  ['dossier_step_entries', 'dossier-step-entries', 'verifyDossierStepEntries'],
  ['patient_summary_synthesis', 'patient-summary-synthesis', 'verifyPatientSummarySynthesis'],
]) {
  test(`keeps ${id} without route, interface or missing receipt evidence`, () => {
    const manifest = loadFabricGenerativeRuntimeCrosswalk();
    const index = manifest.capabilities.findIndex((row) => row.id === id);
    const routed = clone(manifest);
    routed.capabilities[index].requestPath = { caller: 'components/synthetic-panel.tsx', routes: [`/api/ai/${route}`] };
    assert.throws(() => validateFabricGenerativeRuntimeCrosswalk(routed), new RegExp(`${id}.*route o interfaccia`, 'u'));
    assert.throws(
      () => validateFabricGenerativeRuntimeCrosswalk(manifest, {
        exists: (relativePath) => relativePath === `app/api/ai/${route}/preview/route.ts` || existsSync(relativePath),
        read: (relativePath) => readFileSync(relativePath),
      }),
      new RegExp(`${id}.*route runtime non prevista`, 'u'),
    );
    const row = manifest.capabilities[index];
    const wire = readFileSync(row.wireEvidence.path, 'utf8').replaceAll(row.wireEvidence.requiredLiterals[1], 'metadata.hidden');
    assert.throws(
      () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ [row.wireEvidence.path]: wire })),
      new RegExp(`${id}.*wire receipt`, 'u'),
    );
    const production = readFileSync(row.productionRoot, 'utf8').replaceAll(verifier, 'trustModelText');
    assert.throws(
      () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ [row.productionRoot]: production })),
      new RegExp(`${id}.*production root.*${verifier}`, 'u'),
    );
  });
}

test('rejects duplicate production roots and an OCR execution path', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  const duplicate = clone(manifest);
  duplicate.capabilities[1].productionRoot = duplicate.capabilities[0].productionRoot;
  assert.throws(() => validateFabricGenerativeRuntimeCrosswalk(duplicate), /production root.*duplicat/u);

  const ocr = clone(manifest);
  const row = ocr.capabilities.find(({ id }) => id === 'ocr');
  row.descriptorEntryPoint = 'app/api/ai/ocr/route.ts';
  assert.throws(() => validateFabricGenerativeRuntimeCrosswalk(ocr), /OCR.*entryPoint.*null/u);
});

test('rejects descriptor entryPoint drift in the live catalog', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  const catalogPath = manifest.catalogPath;
  const catalog = readFileSync(catalogPath, 'utf8').replace(
    manifest.capabilities[0].descriptorEntryPoint,
    'lib/ai-summary-service.ts',
  );
  assert.throws(
    () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ [catalogPath]: catalog })),
    /patient_insight.*descriptor entryPoint/u,
  );
});

test('pins the historical semantic receipt without relabeling it', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  const historical = manifest.historicalArtifacts[0];
  const relabeled = readFileSync(historical.path, 'utf8').replace('candidate_not_integrated', 'integrated');
  assert.throws(
    () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ [historical.path]: relabeled })),
    /artefatto storico.*drift/u,
  );
});

test('rejects the previous package release', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  const stalePackage = { ...JSON.parse(readFileSync('package.json', 'utf8')), version: '0.9.0' };
  assert.throws(
    () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ 'package.json': JSON.stringify(stalePackage) })),
    /package version/u,
  );
});

test('manifest remains a new runtime artifact, separate from the historical receipt', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.schema, 'mediflow.ai.fabric-generative-runtime-crosswalk.v1');
  assert.equal(manifest.release, '0.9.1');
  assert.equal(manifest.integrationStatus, 'local_source_integrated');
  assert.equal(manifest.applyPolicy, 'none');
  assert.notEqual(MANIFEST_PATH, manifest.historicalArtifacts[0].path);
});

test('requires opaque catalog choice and preserves CLI admission and proposal-only authority', () => {
  const manifest = loadFabricGenerativeRuntimeCrosswalk();
  for (const [key, value] of [['mode', 'free_model_id'], ['providerAdmission', 'ui_query'], ['apply', 'allowed']]) {
    const changed = clone(manifest); changed.functionModelChoice[key] = value;
    assert.throws(() => validateFabricGenerativeRuntimeCrosswalk(changed), /broadens authority/u);
  }
  const nativeFabricPath = 'lib/chatgpt-product/native-fabric-execution.ts';
  const unsealed = readFileSync(nativeFabricPath, 'utf8').replaceAll('createFunctionModelDispatch(', 'bypassDispatch(');
  assert.throws(
    () => validateFabricGenerativeRuntimeCrosswalk(manifest, repositorySources({ [nativeFabricPath]: unsealed })),
    /native fabric: sealed model dispatch/u,
  );
});
