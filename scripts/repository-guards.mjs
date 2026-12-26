import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { JSON_SCHEMA, load } from 'js-yaml';

export const guardWorkflow = '.github/workflows/openapi-contract-guard.yml';
export const guardJob = 'repository-guards';
export const guardScript = 'check:repository-guards';
export const guardCall = `npm run ${guardScript}`;
export const guardScriptBody = 'node scripts/repository-guards.mjs';
export const guardManifest = 'scripts/repository-guards.json';

const setup = 'npm ci && npm run prepare:dependencies';
const baseRefDefault = 'origin/' + (process.env.GITHUB_BASE_REF || 'main');
const baseRefCommands = new Set([
    'npm run check:defect-registry -- --base-ref origin/main',
    'npm run check:openapi:drift -- --base-ref origin/main',
    'npm run check:privacy-sentinels -- --base-ref origin/main',
    'git diff --check --merge-base origin/main',
]);

export function repositoryGuardGroups(source) {
    const groups = JSON.parse(source);
    if (!Array.isArray(groups) || !groups.length || groups.some(group => !Array.isArray(group) || !group.length)) {
        throw new Error(`Gruppi di comandi mancanti in ${guardManifest}`);
    }
    const commands = groups.flat();
    for (const command of commands) {
        if (typeof command !== 'string' || command === guardCall || !(
            baseRefCommands.has(command)
            || /^npm run (?:check|test):[\w:-]+(?: -- --self-test)?$/u.test(command)
            || /^node (?:(?:scripts\/run-strip-types\.mjs )?--test )[\w./-]+$/u.test(command)
        )) throw new Error(`Comando non supportato in ${guardManifest}: ${command}`);
    }
    if (new Set(commands).size !== commands.length) throw new Error(`Comando duplicato in ${guardManifest}`);
    return groups;
}

export function repositoryGuardBinding(source, scripts) {
    if (scripts?.[guardScript] !== guardScriptBody) throw new Error(`Atteso ${guardScriptBody} per ${guardScript} in package.json`);
    const workflow = load(source, { schema: JSON_SCHEMA });
    const job = workflow?.jobs?.[guardJob];
    const steps = job?.steps ?? [];
    const matching = steps.flatMap((step, index) => step.run?.trim() === guardCall ? [index] : []);
    const stepIndex = matching[0];
    const installIndex = steps.findIndex(step => step.id === 'install' && step.run?.trim() === setup);
    const step = steps[stepIndex];
    const unexpected = steps.some(other => other !== step && other.run?.trim() !== setup && /\bnpm\s+run\b/u.test(other.run ?? ''));
    const overridden = [workflow?.defaults?.run, job?.defaults?.run, step].some(owner => owner?.['working-directory'] || owner?.shell);
    if (matching.length !== 1 || installIndex < 0 || stepIndex <= installIndex || unexpected || overridden
        || job.if !== undefined || step.if !== undefined || step.uses !== undefined || step.env !== undefined
        || (job['continue-on-error'] !== undefined && job['continue-on-error'] !== false)
        || (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false)) {
        throw new Error(`Il job ${guardJob} deve eseguire una sola volta "${guardCall}" dopo le dipendenze. Sposta gli altri comandi npm in ${guardManifest}.`);
    }
    return { workflow: guardWorkflow, triggers: workflow.on ?? null, job: guardJob, stepIndex, stepName: step.name ?? null,
        run: step.run, jobIf: null, stepIf: null, needs: job.needs ?? null, runsOn: job['runs-on'] ?? null,
        matrix: job.strategy?.matrix ?? null, workflowDefaults: workflow.defaults?.run ?? {}, jobDefaults: job.defaults?.run ?? {},
        workingDirectory: null, shell: null, jobContinueOnError: job['continue-on-error'] ?? null, stepContinueOnError: step['continue-on-error'] ?? null };
}

function main() {
    const root = path.resolve(import.meta.dirname, '..');
    const read = file => readFileSync(path.join(root, file), 'utf8');
    const { values } = parseArgs({ options: { 'base-ref': { type: 'string', default: baseRefDefault } } });
    const baseRef = values['base-ref'];
    if (!baseRef || baseRef.startsWith('-')) throw new Error('Indica un riferimento Git valido con --base-ref.');
    repositoryGuardBinding(read(guardWorkflow), JSON.parse(read('package.json')).scripts);
    const groups = repositoryGuardGroups(read(guardManifest));
    const temp = mkdtempSync(path.join(tmpdir(), 'mediflow-repository-guards-'));
    const failed = [];
    try {
        for (const [index, group] of groups.entries()) {
            const dataDir = path.join(temp, String(index));
            mkdirSync(dataDir);
            for (const command of group) {
                const [program, ...args] = command.split(' ');
                if (baseRefCommands.has(command)) args[args.length - 1] = baseRef;
                const executable = program === 'git' ? 'git' : process.execPath;
                const childArgs = program === 'npm' ? [process.env.npm_execpath, ...args] : args;
                console.log(`\n> ${program} ${args.join(' ')}`);
                const result = spawnSync(executable, childArgs, {
                    cwd: root, stdio: 'inherit', env: { ...process.env, MEDIFLOW_DATA_DIR: dataDir },
                });
                if (result.status === 0) continue;
                failed.push(command);
                if (result.error) console.error(result.error.message);
                break;
            }
        }
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
    if (failed.length) {
        console.error(`Controlli falliti:\n${failed.join('\n')}`);
        process.exitCode = 1;
    }
}

if (import.meta.main) main();
