#!/usr/bin/env node

import { createPythonClinicalEntitiesRunnerAdapter } from './python-clinical-entities-runner-adapter.ts';

const CONFIDENCE_THRESHOLD = Number.parseFloat(process.env.MEDIFLOW_HUMADEX_CONFIDENCE_THRESHOLD || '0');

const adapter = createPythonClinicalEntitiesRunnerAdapter({
    adapterName: 'humadex_italian_medical_ner',
    runnerLabel: 'HUMADEX runner',
    requestIdPrefix: 'humadex',
    envPrefix: 'MEDIFLOW_HUMADEX',
    venvDirectory: '.venv_humadex',
    runnerFile: 'humadex-clinical-entities-runner.py',
    defaultRequestTimeoutMs: 120_000,
    requestFields: () => ({ confidenceThreshold: Number.isFinite(CONFIDENCE_THRESHOLD) ? CONFIDENCE_THRESHOLD : 0 }),
});

export function createAdapter() {
    return adapter;
}

export default createAdapter;
