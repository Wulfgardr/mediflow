import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTables } from './check-schema-writers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFileSync(path.join(root, file), 'utf8');
const families = {
  patients: 'scheda e ciclo di vita',
  patients_to_ambulatories: 'appartenenza alla sede',
  entries: 'diario', entry_revisions: 'rettifiche del diario',
  therapies: 'terapie', observations: 'misure', checkups: 'controlli',
  attachments: 'allegati', service_prescriptions: 'prescrizioni di prestazioni',
  service_prescription_items: 'voci di prestazione', prosthetic_prescriptions: 'prescrizioni protesiche',
  siss_handoff_events: 'passaggi SISS', ambulatories: 'sedi e svuotamento',
};
const excludedTables = {
  'autorità e sessione': 'archive_generation archive_session_generations users agent_mandates agent_pairing_requests agent_clients agent_registrations agent_unlock_grants physician_review_attestations headless_checkup_active_role_attestations',
  'area di preparazione alla revisione': 'agent_cassettes',
  'fondazione senza writer, ADR 0087': 'document_diagnosis_proposals',
  'metadati e ricevute dei writer': 'patient_duplicate_intents patient_retired_ids therapy_status_commands ambulatory_destructive_commands portable_import_origins audit_events',
  'cataloghi condivisi e relative fonti': 'service_catalog_entries drugs exemptions exemption_import_receipts prosthetics_catalog_entries prosthetics_catalog_receipts prosthetics_catalog_sources prosthetics_catalog_documents',
  'conversazioni senza legame con una scheda': 'conversations messages',
  'impostazioni': 'settings',
};
const evidence = new Map();
function cover(writer, ...tests) {
  const paths = tests.map(test => 'lib/' + test + '.test.ts');
  for (const test of paths) if (!existsSync(path.join(root, test))) throw new Error(test);
  evidence.set(writer, paths);
}
cover('lib/therapy-write-operation.ts', 'therapy-required-audit');
cover('lib/checkup-write-operation.ts', 'checkup-required-audit');
cover('lib/observation-write-operation.ts', 'observation-required-audit');
cover('lib/network-attachment-write.ts', 'network-attachment-write');
cover('lib/attachment-web-create.ts', 'attachment-web-create-currentness');
cover('app/api/attachments/[id]/route.ts', 'attachment-web-create-currentness', 'attachment-web-put-currentness');
cover('lib/prosthetic-prescription-write.ts', 'prosthetic-prescription-atomic');
cover('lib/service-prescription-write.ts', 'service-prescription-atomic', 'service-prescription-set');
cover('lib/ambulatory-write.ts', 'ambulatory-atomic');
cover('app/api/patients/route.ts', 'patient-create-required-audit');
cover('app/api/v1/patients/route.ts', 'patient-create-required-audit');
cover('lib/patient-update-operation.ts', 'patient-required-audit');
cover('lib/patient-delete-operation.ts', 'patient-delete-operation');
cover('lib/network-patient-lifecycle.ts', 'network-patient-lifecycle-required-audit');
cover('lib/patient-membership-route.ts', 'patient-membership-required-audit');
cover('app/api/patients/duplicate/route.ts', 'patient-duplicate-required-audit');
cover('app/api/patients/move/route.ts', 'patient-move-required-audit');
cover('app/api/system/restore-patient/route.ts', 'patient-restore-required-audit');
cover('app/api/system/purge-patient/route.ts', 'patient-purge-required-audit');
cover('app/api/siss-handoffs/route.ts', 'siss-handoff-required-audit');
cover('app/api/siss-handoffs/[id]/route.ts', 'siss-handoff-required-audit');
cover('lib/attachment-currentness-host.ts', 'attachment-web-put-currentness', 'attachment-metadata-currentness');
cover('lib/patient-document-create-command.ts', 'patient-document-create-process');
cover('lib/agent-visit-application.ts', 'agent-visit-application');
cover('lib/patient-ambulatory-membership.ts', 'patient-required-audit');
cover('lib/security/headless-checkup-status-transition-storage.ts', 'security/headless-checkup-status-transition-production');
cover('lib/local-operation/specialist/outcome-service.ts', 'local-operation/specialist/vertical');
const nonOrdinary = new Map([
  ['app/api/auth/setup/route.ts', 'creazione iniziale della sede'],
  ['lib/retention-store.ts', 'scarto amministrativo del fascicolo'],
  ['scripts/prepare-e2e-db.mjs', 'fixture sintetica'],
  ['scripts/chat-therapy-withdraw-host.ts', 'host di prova sintetico'],
  ['scripts/document-evidence-backfill-currentness-cas.ts', 'manutenzione delle estrazioni pregresse'],
]);
const generated = new Set(['node_modules', 'target', '.build', '.swiftpm', '.next', 'coverage', 'dist', 'out']);
function sourceFiles(directory) {
  return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const file = directory + '/' + entry.name;
    if (entry.isDirectory() && !generated.has(entry.name)) return sourceFiles(file);
    return entry.isFile() && /\.(?:[cm]?js|tsx?|swift|rs)$/.test(file) ? [file] : [];
  });
}
const roots = ['app', 'components', 'experiments', 'hooks', 'lib', 'native', 'packages', 'plugins', 'scripts', 'tools'];
const files = roots.flatMap(sourceFiles).sort()
  .filter(file => !/(?:^|[./_-])(?:tests?|specs?|fixtures?|smoke|benchmark|baseline|node_modules|build-artifacts|archive-v090|backup-restore-drill)(?:[./_-]|$)|^scripts\/(?:check-|verify-|inventory-)/i.test(file))
  .map(file => [file, read(file)]);
const tables = parseTables(read('lib/schema.ts')).map(({ symbol, table }) => {
  const excluded = Object.entries(excludedTables).find(([, names]) => names.split(' ').includes(table));
  if (excluded) return { table, perimetro: excluded[0] };
  const literal = new RegExp('\\b(?:INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|DELETE\\s+FROM|UPDATE(?:\\s+OR\\s+\\w+)?)\\s+["`\\[]?' + table + '\\b', 'gi');
  const orm = new RegExp('\\.(?:update|insert|delete)\\(\\s*(?:schema\\.)?' + symbol + '\\s*\\)', 'g');
  const writers = [];
  for (const [file, source] of files) {
    const matches = [...source.matchAll(orm), ...source.matchAll(literal)];
    if (file === 'lib/patient-cascade.ts' && source.includes('table: ' + symbol + ',')) {
      matches.push(...source.matchAll(/\.delete\(child\.table\)/g));
    }
    if (file.endsWith('/SQLiteClinicalStore.swift') && source.includes('table: "' + table + '"')) {
      matches.push(...source.matchAll(/(?:INSERT INTO|UPDATE) .[(]table[)]/g));
    }
    if (!matches.length) continue;
    const locations = [...new Set(matches.map(m => source.slice(0, m.index).split('\n').length))].sort((a,b) => a-b);
    let stato = 'scoperta';
    let prove = evidence.get(file) ?? [];
    let perimetro = nonOrdinary.get(file) ?? 'ordinaria';
    if (file === 'lib/patient-cascade.ts') perimetro = 'cascata amministrativa su tabelle figlie';
    if (/backup|schema|migration|db-server|\/system\/(?:migrate|fix-orphans)|sqlite-archive|seed-performance/.test(file)) perimetro = 'manutenzione';
    if (/\/SQLite(?:Patient|Clinical)Store\.swift$/.test(file)) perimetro = 'store Swift con chiamanti di test';
    if (prove.length) stato = 'provata';
    if (file === 'lib/entry-write-operation.ts') {
      stato = 'provata';
      prove = ['scripts/audit-quality-gate.mjs', 'lib/entry-required-audit.test.ts', 'PR #1200 · lib/entry-write-operation.property.test.ts'];
    }
    writers.push({ file, righe: locations, perimetro, stato, prove });
  }
  const ordinary = writers.filter(writer => writer.perimetro === 'ordinaria');
  const stato = !ordinary.length || ordinary.some(writer => writer.stato === 'scoperta') ? 'scoperta'
    : ordinary.some(writer => writer.stato === 'presidiata da guard') ? 'presidiata da guard' : 'provata';
  return { table, famiglia: families[table] ?? 'da classificare', stato, writers };
});
console.log(JSON.stringify({ schema: 'lib/schema.ts', tables }, null, 2));
