import { requirePublicReportShard } from '../e2e/reporters/public-files.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { load, JSON_SCHEMA } from 'js-yaml';
import { PLAYWRIGHT_SHARD_COUNT, PLAYWRIGHT_SHARD_ENV } from './playwright-test-selection.mjs';
import { guardJob, guardManifest, guardWorkflow, repositoryGuardBinding, repositoryGuardGroups } from './repository-guards.mjs';

export const EXPLICIT_NPM_SUITES = Object.freeze([
  { script: 'test:launcher-helpers', workflow: '.github/workflows/cross-platform.yml', job: 'headless-contracts' },
  { script: 'test:release-usage', workflow: '.github/workflows/release-usage.yml', job: 'release-usage' },
  { script: 'test:repository-guards', workflow: guardWorkflow, job: guardJob },
  { script: 'test:privacy-sentinels', workflow: guardWorkflow, job: guardJob },
  { script: 'test:markdown-index', workflow: guardWorkflow, job: guardJob },
  { script: 'test:formal-coverage', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:test-vacuity', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:clinical-scent', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:usage-dashboard', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:database-import-boundary', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:new-comments', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:use-effect-ratchet', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:size-ratchet', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:raw-error-message', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:defect-registry', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:strict-ai-ratchet', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:button-system', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:pairing-state-writers', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:test-fake-schema-ratchet', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:attachment-currentness-writers', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:anydoc-local-only', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:ci-guards-wired', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:seatbelt-profiles', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:public-sanitization', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:local-voice-binary', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:dossier-conformance-corpus', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:fabric-generative-runtime-crosswalk', workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards' },
  { script: 'test:anydoc-diagnostics', workflow: '.github/workflows/e2e.yml', job: 'e2e-shard' },
  { script: 'test:lume-tokens', workflow: '.github/workflows/web-core.yml', job: 'web-core-static' },
].map(suite => Object.freeze({ ...suite, id: `npm:${suite.script}` })));

export const GUARD_SELF_TEST_SUITES = Object.freeze([
  { script: 'check:claims', file: 'scripts/check-claims-guard.mjs' },
  { script: 'check:schema-writers', file: 'scripts/check-schema-writers.mjs' },
  { script: 'check:ai-clinical-writes', file: 'scripts/check-ai-clinical-write-gate.mjs' },
  { script: 'check:api-error-leak', file: 'scripts/check-api-error-leak.mjs' },
  { script: 'check:apple-app-version', file: 'scripts/check-apple-app-version.mjs' },
  { script: 'check:openapi:drift', file: 'scripts/check-openapi-drift.mjs',
    companionCall: 'check:openapi:drift -- --base-ref origin/main' },
].map(suite => Object.freeze({ ...suite, id: `npm:${suite.script}:self-test`,
  workflow: '.github/workflows/openapi-contract-guard.yml', job: 'repository-guards', selfTest: true })));

function regularFile(root, relative) {
  const file = path.join(root, relative);
  if (!fs.lstatSync(file).isFile()) throw new Error(`Not a regular file: ${relative}`);
  const real = fs.realpathSync(file);
  if (!real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error(`Path escapes root: ${relative}`);
  return real;
}

function readText(root, relative) {
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(regularFile(root, relative)));
}

/** Only the script body is modeled; no npm process, lifecycle hook or test is run. */
export function collectExplicitNpmNodeTests(root, scriptName) {
  const pkg = JSON.parse(readText(root, 'package.json'));
  const command = pkg.scripts?.[scriptName];
  if (typeof command !== 'string' || !/^node --test [^\r\n]+$/u.test(command)) {
    throw new Error(`Unsupported or missing node --test command: ${scriptName}`);
  }
  const files = command.slice('node --test '.length).split(/[ \t]+/u);
  const seen = new Set();
  const realPaths = new Set();
  for (const file of files) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/u.test(file)) {
      throw new Error(`Unsupported literal test path: ${JSON.stringify(file)}`);
    }
    const real = regularFile(root, file);
    if (seen.has(file) || realPaths.has(real)) throw new Error(`Duplicate test path: ${file}`);
    seen.add(file); realPaths.add(real);
  }
  return files;
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function checkYamlTree(value, ancestors = new Set()) {
  if (!value || typeof value !== 'object') return;
  if (ancestors.has(value)) throw new Error('Cyclic YAML aliases are unsupported');
  if (Object.hasOwn(value, '<<')) throw new Error('YAML merge keys are unsupported');
  const next = new Set(ancestors).add(value);
  for (const child of Object.values(value)) checkYamlTree(child, next);
}

function npmRunBlock(run, selfTestCall, companionCall) {
  if (typeof run !== 'string') return null;
  const commands = [];
  for (const raw of run.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (selfTestCall && line === `npm run ${selfTestCall}`) {
      commands.push(selfTestCall);
      continue;
    }
    if (companionCall && line === `npm run ${companionCall}`) {
      commands.push(companionCall);
      continue;
    }
    const match = /^npm run ([A-Za-z0-9_][A-Za-z0-9:_-]*)$/u.exec(line);
    if (!match) return null;
    commands.push(match[1]);
  }
  return commands;
}

function condition(value, label) {
  if (value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'boolean') throw new Error(`Unsupported ${label}`);
  if (value === false || (typeof value === 'string' && /^(?:false|\$\{\{\s*false\s*\}\})$/u.test(value.trim()))) {
    throw new Error(`Disabled ${label}`);
  }
  return value;
}

function runDefaults(owner, label) {
  if (owner.defaults === undefined) return {};
  if (!object(owner.defaults) || (owner.defaults.run !== undefined && !object(owner.defaults.run))) {
    throw new Error(`Unsupported ${label} defaults`);
  }
  return owner.defaults.run ?? {};
}

function ciBinding(root, suite) {
  const source = readText(root, suite.workflow);
  if (suite.workflow === guardWorkflow && suite.job === guardJob) {
    const scripts = JSON.parse(readText(root, 'package.json')).scripts;
    const binding = repositoryGuardBinding(source, scripts);
    const groups = repositoryGuardGroups(readText(root, guardManifest));
    const call = suite.selfTest ? `${suite.script} -- --self-test` : suite.script;
    const commands = groups.find(group => group.includes(`npm run ${call}`));
    const companion = suite.companionCall ?? suite.script;
    if (!commands || (suite.selfTest && commands[commands.indexOf(`npm run ${call}`) - 1] !== `npm run ${companion}`)) {
      throw new Error(`Required repository guard command or companion missing: ${call}`);
    }
    return { ...binding, commands: commands.filter(command => command.startsWith('npm run ')).map(command => command.slice(8)) };
  }
  const workflow = load(source, { schema: JSON_SCHEMA });
  checkYamlTree(workflow);
  if (suite.triggers && !isDeepStrictEqual(workflow.on, suite.triggers)) throw new Error('Required CI triggers changed');
  const job = workflow?.jobs?.[suite.job];
  if (!object(workflow) || !object(job) || !Array.isArray(job.steps)) throw new Error(`Missing CI job: ${suite.job}`);
  const matches = [];
  const selfTestCall = suite.selfTest === true ? `${suite.script} -- --self-test` : null;
  const expectedCall = selfTestCall ?? suite.script;
  job.steps.forEach((step, index) => {
    if (!object(step)) return;
    const commands = suite.ciCall
      ? (typeof step.run === 'string' && step.run.trim() === suite.ciCall ? [suite.script] : null)
      : npmRunBlock(step.run, selfTestCall, suite.companionCall);
    for (const command of commands ?? []) if (command === expectedCall) matches.push({ step, index, commands });
  });
  if (matches.length !== 1) throw new Error(`Expected exactly one literal CI call: ${expectedCall}; found ${matches.length}`);
  const { step, index, commands } = matches[0];
  if (step.uses !== undefined) throw new Error('CI binding cannot combine uses and run');
  for (const [label, owner] of [['job', job], ['step', step]]) {
    if (owner['continue-on-error'] !== undefined && owner['continue-on-error'] !== false) throw new Error(`Unsupported ${label} continue-on-error`);
  }
  const jobIf = condition(job.if, 'job if');
  const stepIf = condition(step.if, 'step if');
  if (suite.stepIf !== undefined && stepIf !== suite.stepIf) throw new Error(`Required platform condition changed: ${suite.script}`);
  const workflowDefaults = runDefaults(workflow, 'workflow');
  const jobDefaults = runDefaults(job, 'job');
  const effective = { ...workflowDefaults, ...jobDefaults, ...step };
  const directory = effective['working-directory'];
  if (suite.workingDirectory) {
    if (directory !== suite.workingDirectory) throw new Error('Required CI working directory changed');
  } else if (directory !== undefined && directory !== '.' && directory !== './') throw new Error('CI binding must run at repository root');
  const shell = effective.shell;
  if (shell !== undefined && !['bash', 'sh', 'pwsh'].includes(shell)) throw new Error('Unsupported CI binding shell');
  return {
    workflow: suite.workflow, triggers: workflow.on ?? null, job: suite.job, stepIndex: index, stepName: step.name ?? null,
    run: step.run, commands, jobIf, stepIf, needs: job.needs ?? null,
    runsOn: job['runs-on'] ?? null, matrix: job.strategy?.matrix ?? null,
    workflowDefaults, jobDefaults, workingDirectory: directory ?? null, shell: shell ?? null,
    jobContinueOnError: job['continue-on-error'] ?? null, stepContinueOnError: step['continue-on-error'] ?? null,
  };
}

/** Reuse the same closed YAML binding for a literal non-npm runner call. */
export function collectLiteralCiBinding(root, suite) {
  if (typeof suite.ciCall !== 'string' || !suite.ciCall.trim()) throw new Error('Literal CI call required');
  return ciBinding(root, suite);
}

/** Verify a known runner entrypoint without launching npm or parsing its source. */
export function collectNpmScriptBinding(root, suite, expectedCommand) {
  const pkg = JSON.parse(readText(root, suite.packageFile ?? 'package.json'));
  if (pkg.scripts?.[suite.script] !== expectedCommand) {
    throw new Error(`Required npm command changed or missing: ${suite.script}`);
  }
  return ciBinding(root, suite);
}

export function shardMatrix(total) {
  return { 'fail-fast': false, matrix: { shard: Array.from({ length: total }, (_, index) => index + 1) } };
}

function requireAggregateGate(gate, name, checks) {
  const env = Object.fromEntries(checks.map(([variable, job]) => [variable, `\${{ needs.${job}.result }}`]));
  const run = checks.map(([variable]) => `test "$${variable}" = success`).join(' && ');
  if (!isDeepStrictEqual(gate, {
    if: 'always()', needs: checks.map(([, job]) => job), 'runs-on': 'ubuntu-latest', 'timeout-minutes': 2,
    steps: [{ name, env, run }],
  })) throw new Error(`Aggregate must require success from every job: ${checks.map(([, job]) => job).join(', ')}`);
}

export function collectShardedPlaywrightBinding(root) {
  const binding = collectNpmScriptBinding(root, {
    script: 'test:e2e', workflow: '.github/workflows/e2e.yml', job: 'e2e-shard', ciCall: 'npm run test:e2e',
  }, 'playwright test --workers=1');
  const workflow = load(readText(root, binding.workflow), { schema: JSON_SCHEMA });
  const shard = requirePublicReportShard(workflow.jobs['e2e-shard'], binding.stepIndex);
  if (!isDeepStrictEqual(shard.strategy, shardMatrix(PLAYWRIGHT_SHARD_COUNT))
    || binding.jobIf !== null || binding.stepIf !== null) throw new Error('Incomplete Playwright shard matrix');
  if (shard.steps[binding.stepIndex].env?.[PLAYWRIGHT_SHARD_ENV] !== `\${{ matrix.shard }}/${PLAYWRIGHT_SHARD_COUNT}`
    || shard.env?.[PLAYWRIGHT_SHARD_ENV] !== undefined || workflow.env?.[PLAYWRIGHT_SHARD_ENV] !== undefined) {
    throw new Error('Playwright suite must select its balanced shard from the matrix');
  }
  requireAggregateGate(workflow.jobs.e2e, 'Require every shard to succeed', [['SHARD_RESULT', 'e2e-shard']]);
  return binding;
}

export const WEB_CORE_JOBS = Object.freeze(['web-core-static', 'web-core-unit', 'web-core-runtime']);

export function collectWebCoreAggregate(root) {
  const workflow = load(readText(root, '.github/workflows/web-core.yml'), { schema: JSON_SCHEMA });
  checkYamlTree(workflow);
  for (const name of WEB_CORE_JOBS) {
    const owner = workflow?.jobs?.[name];
    if (!object(owner) || owner.if !== undefined || owner['continue-on-error'] !== undefined) {
      throw new Error(`Web Core job missing or conditional: ${name}`);
    }
  }
  requireAggregateGate(workflow.jobs['web-core'], 'Require every Web Core job to succeed',
    [['STATIC_RESULT', 'web-core-static'], ['UNIT_RESULT', 'web-core-unit'], ['RUNTIME_RESULT', 'web-core-runtime']]);
  return workflow;
}

/** Only stat the guard and inspect its npm/CI binding; never import its source. */
function collectGuardSelfTestSelection(root, suite) {
  try {
    regularFile(root, suite.file);
    const binding = collectNpmScriptBinding(root, suite, `node ${suite.file}`);
    return { files: [suite.file], errors: [], binding };
  } catch (error) {
    return { files: [], errors: [error.message], binding: null };
  }
}

export function collectClaimsSelfTestSelection(root) {
  return collectGuardSelfTestSelection(root, GUARD_SELF_TEST_SUITES[0]);
}

export function collectGuardSelfTestSelections(root) {
  return Object.fromEntries(GUARD_SELF_TEST_SUITES.map(suite =>
    [suite.id, collectGuardSelfTestSelection(root, suite)]));
}

/** Required suites stay present with errors; invalid bindings never promote files. */
export function collectExplicitNpmSelections(root) {
  return Object.fromEntries(EXPLICIT_NPM_SUITES.map(suite => {
    try {
      const files = collectExplicitNpmNodeTests(root, suite.script);
      const binding = ciBinding(root, suite);
      return [suite.id, { files, errors: [], binding }];
    } catch (error) {
      return [suite.id, { files: [], errors: [error.message], binding: null }];
    }
  }));
}


/** Closed bindings for the path-conditional synthetic plugin workflows. */
function collectPluginSelections(root, directory, workflow, job, paths, scripts) {
  const common = { workflow, job, workingDirectory: directory,
    packageFile: `${directory}/package.json`,
    triggers: { pull_request: { paths }, push: { branches: ['main'], paths } } };
  return Object.fromEntries(scripts.map(suite => {
    const id = `npm:${job}:${suite.script}`;
    try {
      const binding = collectNpmScriptBinding(root, { ...common, ...suite }, suite.command);
      let files;
      if (suite.script === 'test') {
        const group = `${directory}/test`;
        const real = fs.realpathSync(path.join(root, group));
        if (!real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Plugin test group escapes root');
        files = fs.readdirSync(path.join(root, group)).filter(name => !name.startsWith('.') && name.endsWith('.test.mjs'))
          .sort().map(name => `${group}/${name}`);
        if (!files.length) throw new Error('Required synthetic plugin test group is empty');
      } else files = suite.files?.map(file => `${directory}/${file}`)
        ?? [`${directory}/scripts/${suite.script === 'test:falsification' ? 'falsify' : 'browser-smoke'}.mjs`];
      for (const file of files) regularFile(root, file);
      return [id, { files, errors: [], binding, conditional: true }];
    } catch (error) {
      return [id, { files: [], errors: [error.message], binding: null, conditional: true }];
    }
  }));
}

export function collectSyntheticPluginSelections(root) {
  const workflow = '.github/workflows/synthetic-plugin.yml';
  const directory = 'plugins/mediflow-synthetic';
  const scripts = [
    { script: 'test', ciCall: 'npm test', command: 'node --test test/*.test.mjs' },
    { script: 'test:browser', ciCall: 'npm run test:browser', command: 'node scripts/browser-smoke.mjs' },
  ];
  return {
    ...collectPluginSelections(root, directory, workflow, 'synthetic-plugin',
      [`${directory}/**`, 'packages/mcp/src/contracts.ts', workflow], scripts),
    ...collectPluginSelections(root, 'plugins/mediflow-chat-demo', '.github/workflows/chat-demo.yml', 'chat-demo',
      ['plugins/mediflow-chat-demo/**', 'lib/chat-card/**', 'scripts/chat-card-native-owner*', 'e2e/native-chat-access-frame*', 'lib/ai-preparation/**',
        'scripts/fixtures/chat-card-corpus.json', 'scripts/register-strip-types-loader.mjs', 'package.json', 'package-lock.json',
        'app/fonts/Newsreader*', 'docs/design/lume/tokens/lume.tokens.json', '.github/workflows/chat-demo.yml'],
      [...scripts, { script: 'test:falsification', ciCall: 'npm run test:falsification', command: 'node scripts/falsify.mjs' },
        { script: 'test:reference', ciCall: 'npm run test:reference', command: 'node scripts/run-reference.mjs',
          files: ['scripts/reference-performance.mjs'] },
        { script: 'test:performance-negative', ciCall: 'npm run test:performance-negative', command: 'node scripts/run-reference.mjs --falsify',
          files: ['scripts/falsify-performance.mjs'] },
        { script: 'test:card-desktop', ciCall: 'npm run test:card-desktop', command: 'node scripts/run-reference.mjs --card --desktop-regressions',
          files: ['test/card-desktop-regressions.mjs'] },
        { script: 'test:card-desktop-negative', ciCall: 'npm run test:card-desktop-negative', command: 'node scripts/falsify-card-desktop.mjs',
          files: ['scripts/falsify-card-desktop.mjs'] },
        { script: 'test:card-reference', ciCall: 'npm run test:card-reference', command: 'node scripts/run-reference.mjs --card',
          files: ['test/card-reference.mjs'] },
        { script: 'test:card-performance-negative', ciCall: 'npm run test:card-performance-negative', command: 'node scripts/falsify-card-performance.mjs',
          files: ['scripts/falsify-card-performance.mjs'] }]),
  };
}
