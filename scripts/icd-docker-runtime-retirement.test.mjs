import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const source = (path) => readFileSync(new URL(path, root), 'utf8');
const retiredPattern = /127\.0\.0\.1:8888|optional-docker-icd|Docker\s*\/\s*ICD|docker compose up -d icd-api|mediflow-icd/iu;

test('macOS launcher never starts or manages the retired ICD container', () => {
    const launcher = source('scripts/mediflow.mjs');
    assert.doesNotMatch(launcher, retiredPattern);
    assert.doesNotMatch(launcher, /command -v docker|docker-compose|ICD-11 API \(Docker\)/iu);
});

test('native optional-service diagnostics no longer probe Docker ICD', () => {
    const probe = source('native/MediFlowMac/Sources/MediFlowAppleShared/HomeBaseOptionalServicesProbe.swift');
    assert.doesNotMatch(probe, retiredPattern);
});
