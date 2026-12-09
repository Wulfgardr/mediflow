#!/usr/bin/env node

import { createPythonClinicalEntitiesRunnerAdapter } from './python-clinical-entities-runner-adapter.ts';

const adapter = createPythonClinicalEntitiesRunnerAdapter({
    adapterName: 'openmed_clinical_entities',
    runnerLabel: 'OpenMed clinical runner',
    requestIdPrefix: 'openmed-clinical',
    envPrefix: 'MEDIFLOW_OPENMED',
    venvDirectory: '.venv_openmed',
    runnerFile: 'openmed-clinical-entities-runner.py',
    defaultRequestTimeoutMs: 180_000,
    requestFields: () => ({}),
});

export function createAdapter() {
    return adapter;
}

export default createAdapter;
