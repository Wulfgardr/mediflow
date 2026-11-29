#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

const COVERAGE_ENTRIES = [
  {
    file: 'lib/domain/documents/dossier-import.property.test.ts',
    classe: 'parsing_documenti_e_ocr',
    semi: [2026112901, 2026112902],
    numRuns: 100,
    difetti: [
      {
        sha: '4578b971ccc3349f4a05b53ec97b01db85af3c44',
        stato: 'provato',
        modulo: 'lib/domain/documents/dossier-import.ts',
        controesempio: '[["AAAAAA00A01A100G","AAAAAA00A01A101F"],"Referto clinico","Medico prescrittore","CF:"]',
      },
    ],
  },
  {
    file: 'lib/worklist-todo.property.test.ts',
    classe: 'date_fusi_e_calendario',
    semi: [2026112902, 2026112903],
    numRuns: 150,
    difetti: [
      {
        sha: '81087f35a9c87493e9510f4c9dfbbd9df02c4097',
        stato: 'provato',
        modulo: 'lib/worklist-todo.ts',
        controesempio: '[[],"p-synth-1",0]',
      },
    ],
  },
  {
    file: 'lib/backup-restore-key-check.property.test.ts',
    classe: 'cifratura_buste_e_integrita',
    semi: [2026112903, 2026112904],
    numRuns: 40,
    difetti: [
      {
        sha: 'e43ce13e6d867212f037d4411fbae1d92085f0e0',
        stato: 'provato',
        modulo: 'lib/backup-restore-key-check.ts',
        controesempio: 'chiavi miste: [[" "],"entries"," "]; ENC fuori contratto: [[""],[" "]]',
      },
    ],
  },
  {
    file: 'lib/api-schemas/prescriptions.property.test.ts',
    classe: 'validazione_e_normalizzazione_input',
    semi: [2026112931, 2026112932, 2026112933],
    numRuns: 120,
    difetti: [
      {
        sha: 'fabc82401f4c567e88637011b322065f0351325f',
        stato: 'provato',
        modulo: 'lib/api-schemas/prescriptions.ts',
        controesempio: 'id: [[],"!"]; ordinal: [0.01,1]',
      },
    ],
  },
  {
    file: 'lib/patient-identity.property.test.ts',
    classe: 'validazione_e_normalizzazione_input',
    semi: [2026112934, 2026112935],
    numRuns: 150,
    difetti: [
      {
        sha: '4ac3c987f80106c20258bac5f89140137149c244',
        stato: 'provato',
        modulo: 'lib/patient-identity.ts',
        controesempio: '["STPAAA00A01A100M"]',
      },
    ],
  },
  {
    file: 'lib/fhir/clinical-adapter.property.test.ts',
    classe: 'export_interoperabilita_e_cataloghi',
    semi: [2026112936, 2026112937],
    numRuns: 120,
    difetti: [
      {
        sha: '3ba383a431f15fc8c85b7810c46085eac10ac5ab',
        stato: 'provato',
        modulo: 'lib/fhir/clinical-adapter.ts',
        controesempio: '[5e-324,0]',
      },
      {
        sha: 'ea42f64a2bd4858f2fc1bf4a3b2b61ebb7ee707e',
        stato: 'provato',
        modulo: 'lib/fhir/clinical-adapter.ts',
        controesempio: '[" ","ICD-9"," "," "]',
      },
    ],
  },
  {
    file: 'lib/terminology.property.test.ts',
    classe: 'export_interoperabilita_e_cataloghi',
    semi: [2026112938, 2026112939],
    numRuns: 120,
    difetti: [],
  },
  {
    file: 'lib/api-v1-clinical-write-normalization.property.test.ts',
    classe: 'date_fusi_e_calendario',
    semi: [2026112940, 2026112941, 2026112942],
    numRuns: 120,
    difetti: [
      {
        sha: '4b19a1e78198507ba1dc7f7049e4ca349d262997',
        stato: 'provato',
        modulo: 'lib/api-v1-clinical-write-normalization.ts',
        controesempio: '[[2026]]',
      },
    ],
  },
  {
    file: 'lib/patient-diary-registration.property.test.ts',
    classe: 'parita_client_d22',
    semi: [2026112943, 2026112944, 2026112945],
    numRuns: 120,
    difetti: [],
  },
];

function buildCoverage() {
  for (const entry of COVERAGE_ENTRIES) {
    const abs = path.join(root, entry.file);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing property test file: ${entry.file}`);
    }
  }

  let provati = 0;
  let attribuiti = 0;
  for (const entry of COVERAGE_ENTRIES) {
    for (const defect of entry.difetti) {
      if (defect.stato === 'provato') provati += 1;
      else if (defect.stato === 'attribuito') attribuiti += 1;
      else throw new Error(`Invalid stato: ${defect.stato}`);
    }
  }

  return {
    schemaVersion: 1,
    riepilogo: {
      suite_proprieta: COVERAGE_ENTRIES.length,
      difetti_provati: provati,
      difetti_attribuiti: attribuiti,
    },
    suite: COVERAGE_ENTRIES,
  };
}

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const payload = `${JSON.stringify(buildCoverage(), null, 2)}\n`;

if (outPath) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), payload, 'utf8');
} else {
  process.stdout.write(payload);
}
