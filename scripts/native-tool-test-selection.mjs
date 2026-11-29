import fs from 'node:fs';
import { assertNodeRuntime, readNodeContract } from './node-runtime-contract.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { load, JSON_SCHEMA } from 'js-yaml';
import { collectLiteralCiBinding } from './explicit-npm-test-selection.mjs';

const cargoManifest = 'experiments/rust-boundary/Cargo.toml';
const appleProject = 'native/MediFlowAppleApp';
const workflow = '.github/workflows/apple-native.yml';
function relative(value) {
  return typeof value === 'string' && /^[\w./-]+$/u.test(value) && !value.startsWith('/')
    && value.split('/').every(part => part && part !== '.' && part !== '..');
}
function read(root, file) {
  if (!relative(file) || !fs.lstatSync(path.join(root, file)).isFile()
    || !fs.realpathSync(path.join(root, file)).startsWith(fs.realpathSync(root) + path.sep)) throw new Error(`Invalid native selection file: ${file}`);
  return fs.readFileSync(path.join(root, file), 'utf8');
}
function yaml(root, file) {
  const value = load(read(root, file), { schema: JSON_SCHEMA });
  function check(node, ancestors = new Set()) {
    if (!node || typeof node !== 'object') return;
    if (ancestors.has(node) || Object.hasOwn(node, '<<')) throw new Error('Unsupported YAML alias/merge');
    for (const child of Object.values(node)) check(child, new Set([...ancestors, node]));
  }
  check(value); return value;
}

export function cargoTestCommand(root) {
  const source = read(root, cargoManifest);
  if (/"""|'''/u.test(source)) throw new Error('Unsupported multiline Cargo values');
  const sections = [...source.matchAll(/^\s*(\[\[?[^\]\r\n]+\]\]?)\s*(?:#[^\r\n]*)?$/gmu)];
  if (sections.some(match => !['[package]', '[dependencies]', '[lib]', '[[bin]]'].includes(match[1]))) throw new Error('Unsupported Cargo sections');
  function section(header) {
    const matches = sections.map((match, index) => ({ match, index })).filter(item => item.match[1] === header);
    if (matches.length !== 1) throw new Error(`Expected one Cargo ${header}`);
    const { match, index } = matches[0];
    return source.slice(match.index + match[0].length, sections[index + 1]?.index ?? source.length);
  }
  function fields(header, expected) {
    const out = {};
    for (const raw of section(header).split(/\r?\n/u)) {
      if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
      const match = /^\s*([a-z]+)\s*=\s*"([A-Za-z0-9_./-]+)"\s*(?:#.*)?$/u.exec(raw);
      if (!match || !expected.includes(match[1]) || Object.hasOwn(out, match[1])) throw new Error(`Unsupported Cargo target fields: ${header}`);
      out[match[1]] = match[2];
    }
    if (Object.keys(out).length !== expected.length) throw new Error(`Missing Cargo target fields: ${header}`);
    return out;
  }
  const names = [...section('[package]').matchAll(/^\s*name\s*=\s*"([A-Za-z0-9_-]+)"\s*(?:#.*)?$/gmu)];
  if (names.length !== 1 || /(?:^|\n)\s*(?:workspace|default-run)\s*=/u.test(section('[package]'))) throw new Error('Unsupported Cargo package');
  const library = fields('[lib]', ['path']);
  const binary = fields('[[bin]]', ['name', 'path']);
  if (binary.name !== names[0][1]) throw new Error('Cargo default binary name changed');
  const files = [library.path, binary.path].map(file => {
    if (!relative(file) || !file.endsWith('.rs')) throw new Error('Invalid Cargo source path');
    const full = path.posix.join(path.posix.dirname(cargoManifest), file); read(root, full); return full;
  });
  if (new Set(files).size !== files.length) throw new Error('Duplicate Cargo source');
  return { files, executable: 'cargo', args: ['test', '--manifest-path', cargoManifest] };
}

const gpuiDirectory = 'experiments/gpui-patient-pilot';
const gpuiWorkflow = '.github/workflows/rust-gpui-pilot.yml';
const gpuiPaths = [`${gpuiDirectory}/**`, 'native/local-voice/**', 'app/fonts/**', 'native/MediFlowMac/Sources/MediFlowAppleShared/Resources/Fonts/**',
  'docs/design/punto-inchiostro/tokens/punto-inchiostro.tokens.json', 'docs/design/lume/tokens/lume.tokens.json',
  'public/brand/mediflow/*.svg', 'native/contracts/crypto-golden-vectors.v3.json', 'native/contracts/recovery-backup-golden.v1.json', 'native/contracts/dossier-conformance/**', 'scripts/*dossier*', 'app/api/**', 'lib/**', 'drizzle/**',
  'packages/web-auth-lifecycle-owner/**', 'package.json', 'package-lock.json', 'scripts/prepare-e2e-db.mjs',
  'scripts/web-auth-control-test-client.mjs', 'scripts/chat-card-*.mjs', 'scripts/*chat-therapy*', 'scripts/fixtures/chat-card-owned-tree.mjs',
  'scripts/native-tool-test-selection.mjs', 'scripts/probe-patient-document-key-erasure.mjs', 'scripts/check-test-selection.test.mjs', gpuiWorkflow];
const gpuiTriggers = { pull_request: { paths: gpuiPaths }, push: { branches: ['main'], paths: gpuiPaths }, workflow_dispatch: null };
function gpuiTables(root, file, allowed) {
  const tables = Object.create(null);
  let table;
  for (const raw of read(root, file).split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/u.exec(line)?.[1];
    if (header) {
      if (!allowed.includes(header) || Object.hasOwn(tables, header)) throw new Error(`Unsupported pilot Cargo table: ${file}: ${header}`);
      table = tables[header] = Object.create(null);
      continue;
    }
    const field = /^([\w.-]+)\s*=\s*(.+)$/u.exec(line);
    if (!table || !field || Object.hasOwn(table, field[1]) || /"""|'''/u.test(field[2])) throw new Error(`Unsupported pilot Cargo field: ${file}`);
    table[field[1]] = field[2].replace(/\s+#.*$/u, '').trim();
  }
  return tables;
}
function exactFields(actual, expected, label) {
  if (!actual || Object.keys(actual).length !== Object.keys(expected).length
    || Object.entries(expected).some(([key, value]) => actual[key] !== value)) throw new Error(`Pilot Cargo ${label} changed`);
}
export function cargoGpuiPilotTestCommand(root) {
  const manifest = `${gpuiDirectory}/Cargo.toml`;
  const workspace = gpuiTables(root, manifest, ['[workspace]', '[workspace.package]', '[workspace.dependencies]', '[patch.crates-io]', '[profile.dev]', '[profile.dev.package.mediflow-runtime-client]', '[profile.dev.package.sha2]', '[profile.dev.package.hmac]', '[profile.dev.package.pbkdf2]', '[profile.dev.package.digest]', '[profile.dev.package.block-buffer]', '[profile.dev.package.generic-array]', '[profile.dev.package.crypto-common]', '[profile.release]']);
  exactFields(workspace['[workspace]'], { members: '["client", "transport", "app", "state"]', 'default-members': '["client"]', resolver: '"3"' }, 'workspace membership');
  const toolchain = /^"(\d+\.\d+\.\d+)"$/u.exec(workspace['[workspace.package]']?.['rust-version'])?.[1];
  if (!toolchain) throw new Error('Pilot requires an exact Rust version');
  const rust = gpuiTables(root, `${gpuiDirectory}/rust-toolchain.toml`, ['[toolchain]']);
  exactFields(rust['[toolchain]'], { channel: `"${toolchain}"`, profile: '"minimal"', components: '["rustfmt", "clippy"]' }, 'toolchain');
  const client = gpuiTables(root, `${gpuiDirectory}/client/Cargo.toml`, ['[package]', '[lib]', '[dependencies]', '[dev-dependencies]', '[[test]]']);
  const transport = gpuiTables(root, `${gpuiDirectory}/transport/Cargo.toml`, ['[package]', '[lib]', '[[bin]]', '[dependencies]', "[target.'cfg(windows)'.dependencies]"]);
  const app = gpuiTables(root, `${gpuiDirectory}/app/Cargo.toml`, ['[package]', '[[bin]]', "[target.'cfg(windows)'.dependencies]", '[dependencies]', '[dev-dependencies]', "[target.'cfg(target_os = \"macos\")'.dependencies]", "[target.'cfg(target_os = \"macos\")'.dev-dependencies]"]);
  if (app["[target.'cfg(target_os = \"macos\")'.dependencies]"]) throw new Error('Pilot Cargo macOS local voice engine moved to native/local-voice');
  exactFields(app["[target.'cfg(windows)'.dependencies]"], {
    'raw-window-handle': '"0.6"',
    'mediflow-local-state': '{ path = "../state" }',
    'windows-sys': '{ version = "0.61", features = ["Win32_Foundation", "Win32_Graphics_Dwm", "Win32_Graphics_Gdi", "Win32_UI_WindowsAndMessaging", "Win32_Security", "Win32_Security_Authorization", "Win32_System_Threading", "Win32_Storage_FileSystem"] }',
  }, 'Windows platform dependencies');
  exactFields(transport["[target.'cfg(windows)'.dependencies]"], {
    'mediflow-local-state': '{ path = "../state" }',
  }, 'transport Windows state boundary');
  const state = gpuiTables(root, `${gpuiDirectory}/state/Cargo.toml`, ['[package]', '[lib]', "[target.'cfg(windows)'.dependencies]"]);
  exactFields(state['[lib]'], { path: '"src/lib.rs"' }, 'state library target');
  exactFields(state["[target.'cfg(windows)'.dependencies]"], {
    'windows-sys': '{ version = "0.61", features = ["Win32_Foundation", "Win32_Security", "Win32_Security_Authorization", "Win32_System_Threading", "Win32_Storage_FileSystem"] }',
  }, 'state Windows dependencies');
  exactFields(app['[dev-dependencies]'], {
    gpui: '{ workspace = true, features = ["test-support"] }', gpui_platform: '{ workspace = true, features = ["test-support"] }', 'chrono-tz': '"0.10"',
    'mediflow-local-voice': '{ path = "../../../native/local-voice/engine", features = ["test-support"] }',
  }, 'app test-support dependencies');
  exactFields(app["[target.'cfg(target_os = \"macos\")'.dev-dependencies]"], {
    gpui_apple: '{ git = "https://github.com/zed-industries/zed", rev = "56934ec0560bce8929025497411de7f5322fb6ca" }',
  }, 'Apple text support on macOS');
  for (const [tables, name] of [[client, 'mediflow-patient-client'], [transport, 'mediflow-runtime-client'], [app, 'mediflow-gpui-patient-pilot'], [state, 'mediflow-local-state']]) {
    exactFields(tables['[package]'], { name: `"${name}"`, 'version.workspace': 'true', 'edition.workspace': 'true',
      'rust-version.workspace': 'true', 'license.workspace': 'true', 'publish.workspace': 'true' }, 'package');
  }
  exactFields(client['[lib]'], { path: '"src/lib.rs"' }, 'library target');
  exactFields(client['[[test]]'], { name: '"flow"', path: '"tests/flow.rs"' }, 'integration test target');
  exactFields(transport['[lib]'], { path: '"src/lib.rs"' }, 'transport library target');
  exactFields(transport['[[bin]]'], { name: '"mediflow-runtime-probe"', path: '"src/bin/mediflow-runtime-probe.rs"' }, 'transport probe target');
  exactFields(app['[[bin]]'], { name: '"mediflow-gpui-patient-pilot"', path: '"src/main.rs"' }, 'binary test target');
  const main = read(root, `${gpuiDirectory}/app/src/main.rs`).replace(/^(?:\s|\/\/[^\n]*(?:\n|$))*/u, '');
  if (!/^mod appointments;\s*#\[cfg\(unix\)\]\s*mod chat_access;\s*mod clinical_text;\s*mod clinical_units;\s*mod components;\s*mod demo;\s*mod demo_app;\s*mod documents;\s*mod editing;\s*mod icons;\s*#\[cfg\(unix\)\]\s*mod local_voice;\s*mod native_lock;\s*mod navigation;\s*mod patient_forms;\s*mod patient_text;\s*mod platform_integration;\s*mod references;\s*mod shell;\s*mod text_input;\s*mod theme;\s*mod title;/u.test(main)) throw new Error('Pilot binary module binding changed');
  const shell = read(root, `${gpuiDirectory}/app/src/shell.rs`).replace(/^(?:\s|\/\/[^\n]*(?:\n|$))*/u, '');
  if (!/^mod account_profile;\s*mod agenda_flow;\s*mod ai_preferences;\s*mod ai_status;\s*mod ambulatories;\s*mod ambulatory_commands;\s*mod analytics;\s*#\[cfg\(unix\)\]\s*mod chat_access;\s*mod clinical_forms;\s*mod document_curation;\s*mod document_details;\s*mod document_library;\s*mod document_synthesis;\s*mod dossier_import;\s*#\[cfg\(unix\)\]\s*mod evidence_queue;\s*mod generation;\s*mod local_host;\s*pub\(crate\) mod local_preferences;\s*mod local_settings;\s*#\[cfg\(unix\)\]\s*mod local_voice;\s*#\[cfg\(test\)\]\s*mod notes_recovery_tests;\s*mod open_loops;\s*#\[cfg\(unix\)\]\s*mod patient_document;\s*mod patient_insight;\s*mod patient_record;\s*#\[cfg\(all\(test, target_os = "macos"\)\)\]\s*mod record_capture;\s*mod record_changes;\s*#\[cfg\(test\)\]\s*pub\(crate\) mod rendered_command;\s*mod scales;\s*#\[cfg\(unix\)\]\s*mod service_matching;\s*mod settings;\s*mod smart_import;\s*mod therapy_picker;\s*mod threshold_actions;\s*#\[cfg\(test\)\]\s*mod ui_cli;\s*mod view_state;\s*#\[cfg\(target_os = "macos"\)\]\s*mod voice_model;\s*mod who_lookup;/u.test(shell)) throw new Error('Pilot shell module binding changed');
  for (const file of ['app/src/shell/local_host.rs', 'transport/src/local_host.rs']) {
    let binding = read(root, `${gpuiDirectory}/${file}`);
    if (file === 'transport/src/local_host.rs') {
      if (!/^mod archives;\s*mod chatgpt;\s*mod controls;\s*mod document_synthesis;\s*mod documents;\s*mod dossier;\s*(?:mod drug_catalog;\s*)?mod generation;\s*mod governance;/u.test(binding)) throw new Error('Pilot document archive module binding changed');
      binding = binding.replace('mod document_synthesis;', '').replace('mod documents;', '').replace('mod dossier;', '').replace('mod generation;', '');
    }
    if (!/^mod archives;\s*mod chatgpt;\s*mod controls;\s*(?:mod drug_catalog;\s*)?mod governance;\s*(?:mod macos_preferences;\s*)?mod models;\s*mod network;\s*mod parameters;\s*(?:mod patient_insight;\s*)?mod references;\s*(?:mod retention;\s*)?(?:mod rich_text;\s*)?mod security;\s*(?:mod smart_import;\s*)?(?:mod territorial;\s*)?mod who_administration;\s*mod work_profile;/u.test(binding)) throw new Error('Pilot local settings module binding changed');
  }
  if (!/^mod network;/mu.test(read(root, `${gpuiDirectory}/app/src/shell/local_host.rs`))) throw new Error('Pilot network module binding changed');
  if (!/^mod schedule;/u.test(read(root, `${gpuiDirectory}/app/src/shell/local_host/archives.rs`))) throw new Error('Pilot archive schedule module binding changed');
  if (!/^mod provider;/u.test(read(root, `${gpuiDirectory}/app/src/shell/local_host/models.rs`))) throw new Error('Pilot local provider module binding changed');
  const documents = read(root, `${gpuiDirectory}/app/src/documents.rs`).replace(/^(?:\s|\/\/[^\n]*(?:\n|$))*/u, '');
  if (!/^pub\(crate\) mod pdf;/u.test(documents)) throw new Error('Pilot PDF module binding changed');
  const library = read(root, `${gpuiDirectory}/transport/src/lib.rs`).replace(/^(?:\s|\/\/[^\n]*(?:\n|$))*/u, '');
  if (!/^#!\[forbid\(unsafe_code\)\]\s*mod account_profile;\s*mod ai_preferences;\s*mod ambulatories;\s*mod ambulatory_command_recovery;\s*mod ambulatory_command_transport;\s*mod ambulatory_commands;\s*mod analytics;\s*mod catalogs;\s*mod context;\s*mod crypto;\s*pub mod dossier;\s*mod dto;\s*mod error;\s*mod http;\s*mod local_host;\s*pub mod patient_identity;\s*mod ports;\s*mod profile_query;\s*mod retirement_notice;\s*mod scales;\s*mod session;\s*mod tls;\s*mod who;/u.test(library)) throw new Error('Pilot transport module binding changed');
  if (!/^pub mod evidence_queue;\s*pub mod open_loops;\s*pub mod patient_document;\s*pub mod service_matching;/u.test(read(root, `${gpuiDirectory}/transport/src/session.rs`))) throw new Error('Patient document transport module binding changed');
  const build = read(root, `${gpuiDirectory}/app/build.rs`);
  if (!build.includes('[\"src/chat_access/native.m\", \"chat-access.o\"]')
    && !build.includes('(\"src/chat_access/native.m\", \"chat-access.o\")')) throw new Error('Pilot native bridge binding changed');
  if (!build.includes('(\"src/documents/pdf_native.m\", \"pdf-preview.o\")')) throw new Error('Pilot PDFKit bridge binding changed');
  if (!read(root, `${gpuiDirectory}/app/src/documents/pdf_native.m`).includes('#include "adobe_glyph_names.h"')
    || !build.includes('cargo:rerun-if-changed=src/documents/adobe_glyph_names.h')) throw new Error('Pilot glyph list binding changed');
  read(root, `${gpuiDirectory}/app/src/documents/adobe_glyph_names.h`);
  const files = ['client/tests/flow.rs', 'client/tests/patient_names.rs', 'app/src/demo_app_tests.rs', 'app/src/demo_ui_cli.rs', 'app/src/shell/ui_cli.rs', 'app/src/chat_access/owner.rs', 'app/src/chat_access/chain.rs', 'app/src/chat_access/native.rs', 'app/src/chat_access/card.rs', 'app/src/chat_access/references.rs', 'app/src/clinical_text.rs', 'app/src/clinical_units.rs', 'app/src/components.rs', 'app/src/demo.rs', 'app/src/documents.rs', 'app/src/documents/pdf.rs', 'app/tests/document_pdf.rs', 'app/tests/identity_contract.rs', 'app/src/editing.rs', 'app/src/main.rs', 'app/src/native_lock.rs', 'app/src/navigation.rs', 'app/src/patient_forms.rs', 'app/src/patient_text.rs', 'app/src/platform_integration.rs', 'app/src/references.rs', 'app/src/shell.rs', 'app/src/shell/account_profile.rs', 'app/src/shell/agenda_flow.rs', 'app/src/shell/ambulatories.rs', 'app/src/shell/ambulatory_commands.rs', 'app/src/shell/ai_preferences.rs', 'app/src/shell/ai_status.rs', 'app/src/shell/analytics.rs', 'app/src/shell/chat_access.rs', 'app/src/shell/document_details.rs', 'app/src/shell/document_library.rs', 'app/src/shell/patient_document.rs', 'app/src/shell/settings.rs', 'app/src/shell/local_preferences.rs', 'app/src/shell/local_settings.rs', 'app/src/shell/local_host.rs', 'app/src/shell/local_host/archives.rs', 'app/src/shell/local_host/security.rs', 'app/src/shell/local_host/models.rs', 'app/src/shell/local_host/models/provider.rs', 'app/src/shell/local_host/parameters.rs', 'app/src/shell/local_host/chatgpt.rs', 'app/src/shell/notes_recovery_tests.rs', 'app/src/shell/rendered_command.rs', 'app/src/shell/scales.rs', 'app/src/shell/therapy_picker.rs', 'app/src/shell/view_state.rs', 'app/src/shell/voice_model.rs', 'app/src/shell/who_lookup.rs', 'app/src/text_input.rs', 'app/src/theme.rs', 'app/src/title.rs',
    'transport/src/dto.rs', 'transport/src/account_profile.rs', 'transport/src/ambulatories.rs', 'transport/src/ambulatory_command_recovery.rs', 'transport/src/ambulatory_command_transport.rs', 'transport/src/ambulatory_commands.rs', 'transport/src/ai_preferences.rs', 'transport/src/analytics.rs', 'transport/src/catalogs.rs', 'transport/src/context.rs', 'transport/src/crypto.rs', 'transport/src/http.rs', 'transport/src/local_host.rs', 'transport/src/local_host/models.rs', 'transport/src/local_host/parameters.rs', 'transport/src/local_host/chatgpt.rs', 'transport/src/ports.rs', 'transport/src/profile_query.rs', 'transport/src/retirement_notice.rs', 'transport/src/scales.rs', 'transport/src/session.rs', 'transport/src/session/patient_document.rs', 'transport/src/who.rs', 'transport/src/bin/mediflow-runtime-probe.rs', 'app/src/shell/local_host/controls.rs', 'transport/src/local_host/controls.rs', 'app/src/shell/local_host/network.rs', 'app/src/shell/local_host/governance.rs', 'transport/src/local_host/governance.rs', 'app/src/shell/local_host/references.rs', 'transport/src/local_host/references.rs', 'app/src/shell/local_voice.rs', 'app/src/shell/local_host/archives/schedule.rs', 'transport/src/local_host/archives.rs', 'app/src/chat_access/adapter.rs', 'app/src/chat_access/clinical.rs', 'app/src/shell/local_host/work_profile.rs', 'app/src/shell/local_host/macos_preferences.rs', 'transport/src/local_host/work_profile.rs', 'transport/src/local_host/who_administration.rs', 'app/src/shell/local_host/who_administration.rs', 'app/src/shell/local_host/controls/audit.rs', 'app/src/shell/local_host/controls/diagnostics.rs', 'app/src/shell/document_curation.rs', 'app/src/shell/dossier_import.rs', 'transport/src/dossier.rs', 'transport/src/dossier_transport_tests.rs', 'transport/src/local_host/dossier.rs', 'transport/src/local_host/documents.rs', 'transport/src/local_host/territorial.rs', 'transport/src/local_host/drug_catalog.rs', 'app/src/shell/local_host/drug_catalog.rs', 'transport/src/local_host/retention.rs', 'app/src/shell/local_host/retention.rs', 'transport/src/local_host/patient_insight.rs', 'transport/src/local_host/rich_text.rs', 'transport/tests/patient_insight_live.rs', 'app/src/shell/patient_insight/tests.rs', 'transport/src/local_host/document_synthesis.rs', 'transport/tests/document_synthesis_live.rs', 'app/src/shell/document_synthesis/tests.rs',
    'app/src/shell/document_synthesis/tests/chat.rs', 'app/src/shell/generation.rs', 'transport/src/local_host/smart_import/tests.rs', 'transport/tests/smart_import_live.rs', 'app/src/shell/smart_import/tests.rs', 'app/src/shell/smart_import/tests/chat.rs', 'app/src/shell/who_lookup/tests/chat.rs', 'app/src/shell/open_loops.rs', 'transport/src/session/open_loops.rs', 'app/src/shell/patient_record.rs', 'app/src/shell/record_changes.rs', 'app/src/shell/record_capture.rs'].map(file => `${gpuiDirectory}/${file}`);
  for (const file of [...files, `${gpuiDirectory}/app/src/shell/clinical_forms.rs`, `${gpuiDirectory}/app/src/shell/threshold_actions.rs`, `${gpuiDirectory}/client/src/lib.rs`, `${gpuiDirectory}/transport/src/bin/mediflow-runtime-probe.rs`, `${gpuiDirectory}/Cargo.lock`, `${gpuiDirectory}/state/src/lib.rs`, `${gpuiDirectory}/transport/src/local_host/archives.rs`, `${gpuiDirectory}/transport/src/local_host/security.rs`, `${gpuiDirectory}/transport/src/patient_identity.rs`]) read(root, file);
  return { files, executable: 'cargo', args: ['test', '--manifest-path', manifest, '--workspace', '--all-targets', '--locked'], toolchain };
}
export function collectGpuiPilotSelection(root) {
  const command = cargoGpuiPilotTestCommand(root);
  const suite = { workflow: gpuiWorkflow, job: 'native-tests',
    triggers: gpuiTriggers };
  const binding = collectLiteralCiBinding(root, { ...suite, ciCall: [command.executable, ...command.args].join(' ') });
  const install = collectLiteralCiBinding(root, { ...suite, ciCall: `rustup toolchain install ${command.toolchain} --profile minimal --component rustfmt --component clippy` });
  const ci = yaml(root, gpuiWorkflow), job = ci.jobs['native-tests'];
  const env = { ...ci.env, ...job.env, ...job.steps[binding.stepIndex].env };
  if (env.RUSTUP_TOOLCHAIN !== command.toolchain || install.stepIndex >= binding.stepIndex
    || binding.jobIf !== null || binding.stepIf !== null || install.stepIf !== null
    || binding.runsOn !== '${{ matrix.os }}'
    || JSON.stringify(binding.matrix) !== JSON.stringify({ os: ['ubuntu-24.04', 'macos-latest', 'windows-latest'] })) throw new Error('Pilot CI toolchain or platform binding changed');
  return { files: command.files, errors: [], mode: 'conditional', conditional: true,
    binding: { ...binding, command: [command.executable, ...command.args], toolchain: command.toolchain,
      scope: 'Synthetic tests and native target compilation; no UI execution or product qualification' } };
}

function collectGpuiTherapyWithdrawal(root) {
  const files = ['scripts/check-chat-therapy-withdraw.mjs', 'scripts/chat-therapy-withdraw-host.ts'];
  for (const file of files) read(root, file);
  const binding = collectLiteralCiBinding(root, {
    workflow: gpuiWorkflow, job: 'native-tests', triggers: gpuiTriggers, ciCall: `node ${files[0]}`,
  });
  if (binding.jobIf !== null || binding.stepIf !== "runner.os == 'macOS'"
    || !read(root, files[0]).includes("'real_route_withdraw_during_pin'")
    || !read(root, files[0]).includes(files[1])) throw new Error('Native therapy withdrawal CI binding changed');
  return { files, errors: [], mode: 'conditional', conditional: true, binding };
}

export function collectGpuiBundleSelection(root) {
  const file = `${gpuiDirectory}/scripts/test_bundle_macos.py`;
  read(root, file);
  const command = `python3 -m unittest discover -s ${gpuiDirectory}/scripts -p 'test_bundle_macos.py'`;
  const binding = collectLiteralCiBinding(root, {
    workflow: gpuiWorkflow, job: 'native-tests', triggers: gpuiTriggers, ciCall: command,
  });
  if (binding.jobIf !== null || binding.stepIf !== "runner.os == 'Linux'"
    || binding.runsOn !== '${{ matrix.os }}'
    || JSON.stringify(binding.matrix) !== JSON.stringify({ os: ['ubuntu-24.04', 'macos-latest', 'windows-latest'] })) throw new Error('GPUI bundle test CI binding changed');
  const packaging = collectLiteralCiBinding(root, {
    workflow: gpuiWorkflow, job: 'native-tests', triggers: gpuiTriggers,
    ciCall: `python3 ${gpuiDirectory}/scripts/bundle_macos.py --staging "$RUNNER_TEMP/gpui-bundle" --target-dir "$RUNNER_TEMP/gpui-release"\n"$RUNNER_TEMP/gpui-bundle/MediFlow GPUI.app/Contents/MacOS/mediflow-gpui-patient-pilot" --verify-bundled-assets`,
  });
  if (packaging.stepIf !== "runner.os == 'macOS'" || packaging.jobIf !== null) throw new Error('GPUI package build CI binding changed');
  return { files: [file], errors: [], mode: 'conditional', conditional: true, binding };
}

export function collectGpuiComparisonSelection(root) {
  const command = `node ${gpuiDirectory}/comparison/run.mjs --rust-probe ${gpuiDirectory}/target/release/mediflow-runtime-probe --output-dir comparison-results --samples 5`;
  const suite = { workflow: gpuiWorkflow, job: 'runtime-comparison', triggers: gpuiTriggers };
  const binding = collectLiteralCiBinding(root, { ...suite, ciCall: command });
  const build = collectLiteralCiBinding(root, { ...suite, ciCall: `cargo build --manifest-path ${gpuiDirectory}/Cargo.toml -p mediflow-runtime-client --bin mediflow-runtime-probe --locked --release` });
  if (binding.jobIf !== null || binding.stepIf !== null || build.stepIf !== null
    || binding.runsOn !== 'ubuntu-24.04' || build.stepIndex >= binding.stepIndex) throw new Error('Runtime comparison CI binding changed');
  const governance = collectLiteralCiBinding(root, { ...suite, ciCall: `node --import ./scripts/register-strip-types-loader.mjs ${gpuiDirectory}/comparison/governance.mjs --check` });
  if (governance.jobIf !== null || governance.stepIf !== null) throw new Error('Governance fixture CI binding changed');
  const source = read(root, `${gpuiDirectory}/comparison/run.mjs`);
  const files = ['prepare-runtime.mjs', 'js-client.mjs', 'compare.mjs', 'verify-vectors.mjs', 'governance.mjs', 'audit.mjs'].map(file => `${gpuiDirectory}/comparison/${file}`);
  for (const file of files) read(root, file);
  for (const required of [
    "import { compareReports, compareResourceWritesReports, comparePatientProfileWritesReports } from './compare.mjs';",
    "import { clinicalEvents, expectedAudit, verifyClinicalAudit } from './audit.mjs';",
    "[path.join(directory, 'verify-vectors.mjs')]",
    "[path.join(directory, 'prepare-runtime.mjs'), 'candidate', privatePath, workspace]",
    "[path.join(directory, 'js-client.mjs'), '--config', configPath]",
    'compareReports(mutationReports.javascript, mutationReports.rust)',
    'compareResourceWritesReports(resourceReports.javascript, resourceReports.rust)',
    'comparePatientProfileWritesReports(profileReports.javascript, profileReports.rust)',
    'checkAudit(cursor, expectedAudit.writes)',
    'checkAudit(cursor, expectedAudit.resources)',
    'checkAudit(cursor, expectedAudit.profiles)',
  ]) {
    if (source.split(required).length !== 2) throw new Error('Runtime comparison child binding changed');
  }
  return { files, errors: [], mode: 'conditional', conditional: true, binding: {
    ...binding, build, command, scope: 'Golden vectors and real paired HTTP comparison on an owned synthetic Linux runtime; no GUI qualification',
  } };
}

export function collectPatientDocumentKeyErasureSelection(root) {
  const runner = 'scripts/probe-patient-document-key-erasure.mjs';
  const example = `${gpuiDirectory}/transport/examples/patient_document_key_erasure.rs`;
  const suite = { workflow: gpuiWorkflow, job: 'native-tests', triggers: gpuiTriggers };
  const build = collectLiteralCiBinding(root, { ...suite, ciCall: `cargo rustc --manifest-path ${gpuiDirectory}/Cargo.toml -p mediflow-runtime-client --example patient_document_key_erasure --locked -- -C opt-level=2` });
  const binding = collectLiteralCiBinding(root, { ...suite, ciCall: `node ${runner} ${gpuiDirectory}/target/debug/examples/patient_document_key_erasure key-erasure-ci --ci` });
  if (binding.jobIf !== null || build.jobIf !== null || binding.stepIf !== "runner.os == 'Linux'"
    || build.stepIf !== binding.stepIf || build.stepIndex >= binding.stepIndex) throw new Error('Key erasure CI binding changed');
  read(root, example); read(root, runner);
  return { files: [example, runner], errors: [], mode: 'conditional', conditional: true, binding: {
    ...binding, build, scope: 'Dedicated optimized executable, 5 MiB/403; cancellation and 10 MiB remain manual',
  } };
}

const localVoiceDirectory = 'native/local-voice';
const localVoiceWorkflow = '.github/workflows/local-voice.yml';
const localVoicePaths = [`${localVoiceDirectory}/**`, 'lib/local-voice/**', 'scripts/local-voice-service*', 'scripts/local-voice-model-install*',
  'scripts/local-voice-binary*', 'scripts/install-local-voice-binary*', 'scripts/prove-ascolto-visita.mjs',
  'scripts/fixtures/visita-due-voci.json', localVoiceWorkflow];
const localVoiceTriggers = { pull_request: { paths: localVoicePaths }, push: { branches: ['main'], paths: localVoicePaths }, workflow_dispatch: null };
export function collectLocalVoiceSelection(root) {
  const manifest = `${localVoiceDirectory}/Cargo.toml`;
  const workspace = gpuiTables(root, manifest, ['[workspace]', '[workspace.package]']);
  exactFields(workspace['[workspace]'], { members: '["engine", "service"]', resolver: '"3"' }, 'local voice workspace membership');
  const toolchain = /^"(\d+\.\d+\.\d+)"$/u.exec(workspace['[workspace.package]']?.['rust-version'])?.[1];
  const rust = gpuiTables(root, `${localVoiceDirectory}/rust-toolchain.toml`, ['[toolchain]']);
  if (!toolchain) throw new Error('Local voice requires an exact Rust version');
  exactFields(rust['[toolchain]'], { channel: `"${toolchain}"`, profile: '"minimal"', components: '["rustfmt", "clippy"]' }, 'local voice toolchain');
  const engine = ['lib.rs', 'drug_review.rs', 'listening.rs', 'model.rs', 'recording.rs', 'voices.rs', 'whisper.rs'].map(file => `${localVoiceDirectory}/engine/src/${file}`);
  const service = ['auth.rs', 'http.rs', 'install.rs', 'server.rs', 'stream.rs'].map(file => `${localVoiceDirectory}/service/src/${file}`);
  const node = 'scripts/local-voice-service.test.mjs';
  const installer = 'scripts/local-voice-model-install.test.mjs';
  for (const file of [...engine, ...service, node, installer, `${localVoiceDirectory}/Cargo.lock`, `${localVoiceDirectory}/engine/build.rs`]) read(root, file);
  const suite = { workflow: localVoiceWorkflow, job: 'local-voice', triggers: localVoiceTriggers };
  const install = collectLiteralCiBinding(root, { ...suite, ciCall: `rustup toolchain install ${toolchain} --profile minimal --component rustfmt --component clippy` });
  const cargo = collectLiteralCiBinding(root, { ...suite, ciCall: `cargo test --manifest-path ${manifest} --workspace --all-targets --locked` });
  const build = collectLiteralCiBinding(root, { ...suite, ciCall: `cargo build --manifest-path ${manifest} -p mediflow-voice --release --locked` });
  const binding = collectLiteralCiBinding(root, { ...suite, ciCall: `node --test ${node}` });
  const installerBinding = collectLiteralCiBinding(root, { ...suite, ciCall: `node --test ${installer}` });
  const ci = yaml(root, localVoiceWorkflow), job = ci.jobs['local-voice'];
  const env = { ...ci.env, ...job.env, ...job.steps[binding.stepIndex].env };
  if (job.env?.RUSTUP_TOOLCHAIN !== toolchain || install.stepIndex >= cargo.stepIndex || cargo.stepIndex >= build.stepIndex || build.stepIndex >= binding.stepIndex
    || binding.stepIndex >= installerBinding.stepIndex
    || [install, cargo, build, binding, installerBinding].some(item => item.jobIf !== null || item.stepIf !== null)
    || binding.runsOn !== '${{ matrix.os }}'
    || JSON.stringify(binding.matrix) !== JSON.stringify({ os: ['macos-latest', 'ubuntu-24.04'] })
    || env.MEDIFLOW_LOCAL_VOICE_BINARY !== `\${{ github.workspace }}/${localVoiceDirectory}/target/release/mediflow-voice`) throw new Error('Local voice CI binding changed');
  return { files: [...engine, ...service, node, installer], errors: [], mode: 'conditional', conditional: true,
    binding: { ...cargo, node: binding, installer: installerBinding, toolchain,
      scope: 'Synthetic engine and service tests; loopback, signature and sandbox checks on macOS; no model, no microphone' } };
}

const uiTarget = 'MediFlowMobileAppUITests';
function swiftSources(root, folder) {
  const files = [];
  function walk(directory) {
    const disk = path.join(root, directory);
    if (!fs.lstatSync(disk).isDirectory() || !fs.realpathSync(disk).startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Invalid Xcode source directory');
    for (const entry of fs.readdirSync(disk, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const file = path.posix.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Xcode source symlink unsupported');
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith('.swift')) { read(root, file); files.push(file); }
    }
  }
  walk(folder); if (!files.length) throw new Error('Empty Xcode UI sources'); return files;
}
export function collectXcodeUiSelection(root) {
  const spec = yaml(root, `${appleProject}/project.yml`);
  if (Object.keys(spec).some(key => !['name', 'options', 'settings', 'packages', 'targets', 'schemes'].includes(key))) throw new Error('Unsupported Xcode spec overlay');
  const target = spec.targets?.[uiTarget];
  const settingsText = JSON.stringify([spec.settings, target?.settings]);
  if (/EXCLUDED_SOURCE_FILE_NAMES|INCLUDED_SOURCE_FILE_NAMES/u.test(settingsText)) throw new Error('Unsupported Xcode source build settings');
  const testAction = spec.schemes?.MediFlowMobileApp?.test;
  if (target?.type !== 'bundle.ui-testing' || target.platform !== 'iOS'
    || Object.keys(target).some(key => !['type', 'platform', 'deploymentTarget', 'sources', 'dependencies', 'settings'].includes(key))
    || !Array.isArray(target.sources) || target.sources.length !== 1
    || Object.keys(target.sources[0]).join(',') !== 'path' || !relative(target.sources[0].path)
    || !testAction || Object.keys(testAction).join(',') !== 'targets'
    || JSON.stringify(testAction.targets) !== JSON.stringify([uiTarget])) throw new Error('Unsupported Xcode UI membership/scheme');
  const files = swiftSources(root, path.posix.join(appleProject, target.sources[0].path));
  const generator = read(root, 'scripts/generate-apple-xcodeproj.sh');
  for (const line of ['set -euo pipefail', 'PROJECT_DIR="$ROOT_DIR/native/MediFlowAppleApp"', '( cd "$PROJECT_DIR" && xcodegen generate --spec project.yml )']) {
    if (generator.split('\n').filter(value => value === line).length !== 1) throw new Error('XcodeGen consumer binding changed');
  }
  const ci = yaml(root, workflow);
  const job = ci.jobs?.['ui-tests'];
  if (job?.if !== "${{ needs.changes.outputs.apple == 'true' && github.event_name != 'pull_request' }}"
    || JSON.stringify(job.strategy?.matrix) !== JSON.stringify({ idiom: ['iPhone', 'iPad'] })) throw new Error('Xcode UI condition/matrix changed');
  const generation = collectLiteralCiBinding(root, { workflow, job: 'ui-tests', ciCall: 'scripts/generate-apple-xcodeproj.sh' });
  const testSteps = job.steps.filter(step => typeof step.run === 'string' && step.run.includes('xcodebuild test'));
  if (testSteps.length !== 1) throw new Error('Expected one Xcode UI invocation');
  const run = testSteps[0].run;
  const lines = run.trim().split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const prefix = ['set -o pipefail', 'only_testing=()', 'if [[ "${{ matrix.idiom }}" == "iPad" ]]; then', 'only_testing=('];
  if (JSON.stringify(lines.slice(0, 4)) !== JSON.stringify(prefix)) throw new Error('Xcode UI filter branch changed');
  const end = lines.indexOf(')', 4);
  const filters = lines.slice(4, end);
  if (end < 5 || new Set(filters).size !== filters.length || filters.some(filter => !/^-only-testing:MediFlowMobileAppUITests\/MediFlowMobileAppUITests\/test[A-Za-z0-9_]+$/u.test(filter))) throw new Error('Unsupported Xcode iPad filters');
  const tail = ['fi', 'xcodebuild test \\', '-project native/MediFlowAppleApp/MediFlowAppleApp.xcodeproj \\', '-scheme MediFlowMobileApp \\', '-destination "platform=iOS Simulator,id=${{ steps.sim.outputs.id }}" \\', '"${only_testing[@]}" \\', '-resultBundlePath "${RUNNER_TEMP}/xcuitest-${{ matrix.idiom }}.xcresult" \\', '-retry-tests-on-failure -test-iterations 2 \\', 'CODE_SIGNING_ALLOWED=NO \\', '2>&1 | tee "${RUNNER_TEMP}/xcuitest-${{ matrix.idiom }}.log"'];
  if (JSON.stringify(lines.slice(end + 1)) !== JSON.stringify(tail)) throw new Error('Xcode UI argv changed');
  const binding = collectLiteralCiBinding(root, { workflow, job: 'ui-tests', ciCall: run.trim() });
  if (generation.stepIndex >= binding.stepIndex) throw new Error('XcodeGen must precede UI invocation');
  return { files, errors: [], mode: 'conditional', conditional: true, binding: {
    ...binding, generation, authority: `${appleProject}/project.yml`, target: uiTarget,
    iphone: 'Whole generated scheme test target; method-level skips are not execution evidence',
    ipadOnlyTesting: filters.map(filter => filter.slice('-only-testing:'.length)),
  } };
}
const visitConfirmationDirectory = 'native/AgentVisitConfirmation';
function collectVisitConfirmationTests(root) {
  const runner = visitConfirmationDirectory + '/test.sh';
  const tests = ['AuthenticationTests', 'ProtocolTests'];
  const compile = '"${compiler[@]}" "$source_dir"/{Authentication,Protocol,' + tests.join(',') + '}.swift -o "$test_dir/tests"';
  const lines = read(root, runner).split(/\r?\n/u);
  if (!lines.includes(compile) || !lines.includes('"$test_dir/tests"')) throw new Error('Visit confirmation test compile or execution changed');
  const files = tests.map(name => visitConfirmationDirectory + '/' + name + '.swift');
  for (const file of files) read(root, file);
  const binding = collectLiteralCiBinding(root, { script: 'swift:visit-confirmation', workflow, job: 'native-build-test',
    stepIf: null, ciCall: 'bash ' + runner });
  if (binding.runsOn !== 'macos-15' || !binding.jobIf?.includes("needs.changes.outputs.apple == 'true'")) {
    throw new Error('Visit confirmation macOS test binding changed');
  }
  return { files, errors: [], mode: 'conditional', conditional: true, binding };
}

export function collectNativeToolSelections(root) {
  const result = {};
  if (fs.existsSync(path.join(root, visitConfirmationDirectory))) {
    try { result['swift:visit-confirmation'] = collectVisitConfirmationTests(root); }
    catch (error) { result['swift:visit-confirmation'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
  }
  if (fs.existsSync(path.join(root, cargoManifest))) {
    try { const command = cargoTestCommand(root); result['cargo:boundary:local'] = { files: command.files, errors: [], mode: 'local', binding: { command: [command.executable, ...command.args], prerequisites: 'Rust/Cargo and dependencies; synthetic research, no CI or product qualification' } }; }
    catch (error) { result['cargo:boundary:local'] = { files: [], errors: [error.message], mode: 'local' }; }
  }
  if (fs.existsSync(path.join(root, `${gpuiDirectory}/Cargo.toml`))) {
    try { result['cargo:gpui-pilot'] = collectGpuiPilotSelection(root); }
    catch (error) { result['cargo:gpui-pilot'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
    try { result['http:gpui-therapy-withdraw'] = collectGpuiTherapyWithdrawal(root); }
    catch (error) { result['http:gpui-therapy-withdraw'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
    try { result['python:gpui-bundle'] = collectGpuiBundleSelection(root); }
    catch (error) { result['python:gpui-bundle'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
    try { result['memory:patient-document-key'] = collectPatientDocumentKeyErasureSelection(root); }
    catch (error) { result['memory:patient-document-key'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
    try { result['http:gpui-comparison'] = collectGpuiComparisonSelection(root); }
    catch (error) { result['http:gpui-comparison'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
  }
  if (fs.existsSync(path.join(root, localVoiceDirectory))) {
    try { result['cargo:local-voice'] = collectLocalVoiceSelection(root); }
    catch (error) { result['cargo:local-voice'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
  }
  if (fs.existsSync(path.join(root, `${appleProject}/project.yml`))) {
    try { result['xcode:mobile-ui'] = collectXcodeUiSelection(root); }
    catch (error) { result['xcode:mobile-ui'] = { files: [], errors: [error.message], mode: 'conditional', conditional: true }; }
  }
  return result;
}
const root = fileURLToPath(new URL('..', import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--run-cargo') throw new Error('Usage: node scripts/native-tool-test-selection.mjs --run-cargo');
    const command = cargoTestCommand(root);
    assertNodeRuntime(readNodeContract(root));
    const result = spawnSync(command.executable, command.args, { cwd: root, stdio: 'inherit', shell: false });
    if (result.error) throw result.error;
    process.exitCode = result.signal ? 1 : result.status ?? 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
