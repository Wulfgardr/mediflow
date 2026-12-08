import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    BASELINE_FILE,
    SYNTAX_RULES,
    compareWithBaseline,
    countSyntaxViolations,
    countTypesRepository,
    lowerBaseline,
    parseParts,
    ratchetedFilePatterns,
    runRatchet,
} from './check-strict-ai-ratchet.mjs';

const DISABLE = 'eslint-disable';

function temporaryRepository(t, files, baseline) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-strict-ai-ratchet-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    writeFiles(root, { ...files, [BASELINE_FILE]: `${JSON.stringify(baseline, null, 2)}\n` });
    return root;
}

function writeFiles(root, files) {
    for (const [file, source] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), source);
    }
}

async function run(root, options = {}) {
    const out = [];
    const status = await runRatchet({ root, parts: ['syntax'], log: line => out.push(line), error: line => out.push(line), ...options });
    return { status, output: out.join('\n'), baseline: JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf8')) };
}

test('le regole sintattiche contano any, cast, catch muti e direttive senza motivo', () => {
    const disable = rest => `${'/'.repeat(2)} ${DISABLE}-next-line ${rest}`;
    const source = [
        'export function probe(value: any): number {',
        "    const kinds = ['a', 'b'] as const;",
        '    const count = value as number;',
        '    try { read(); } catch {}',
        '    try { read(); } catch { fallback(); }',
        '    try { read(); } catch (error) { fallback(); }',
        '    try { read(); } catch (error) { report(error); }',
        '    try { read(); } catch (error) { fallback({ error: 1 }, state.error); }',
        `    const text = '${disable('no-console')}';`,
        `    ${disable('no-console')}`,
        '    console.log(text, kinds);',
        `    ${disable('no-console -- output di diagnostica richiesto dal terminale')}`,
        '    console.log(count);',
        '    const list = [',
        '        1,',
        `        ${disable('no-magic-numbers')}`,
        '    ];',
        '    return <number>list.length;',
        '}',
    ].join('\n');
    assert.deepEqual(countSyntaxViolations(source, 'lib/probe.ts'), {
        'no-explicit-any': 1,
        'type-assertion': 2,
        'empty-catch': 1,
        'catch-discards-error': 3,
        'eslint-disable-without-reason': 2,
    });
});

test('i moduli di parsing possono usare cast e i file JavaScript non hanno regole di tipo', () => {
    assert.deepEqual(countSyntaxViolations('export const read = (raw: unknown) => raw as string;', 'lib/api-schemas/probe.ts'), {});
    assert.deepEqual(countSyntaxViolations('export const read = (raw: unknown) => raw as string;', 'lib/probe-contract.ts'), {});
    assert.deepEqual(countSyntaxViolations('try { run(); } catch (error) { report(error); }', 'scripts/probe.mjs'), {});
    assert.deepEqual(countSyntaxViolations(`export const P = () => <p>// ${DISABLE}-next-line</p>;`, 'components/probe.tsx'), {});
});

test('un file nuovo con una violazione è rosso e indica regola e rimedio', async t => {
    const root = temporaryRepository(t, { 'lib/new.ts': 'export const x = (y: unknown) => y as string;\n' }, {});
    const { status, output } = await run(root);
    assert.equal(status, 1);
    assert.match(output, /lib\/new\.ts: file nuovo nel cricchetto, type-assertion deve essere 0 e invece è 1\./u);
    assert.match(output, /restringi il tipo con un controllo/u);
});

test('una violazione aggiunta a un file esistente è rossa', async t => {
    const root = temporaryRepository(t, {
        'lib/old.ts': 'try { a(); } catch {}\ntry { b(); } catch {}\n',
    }, { 'lib/old.ts': { 'empty-catch': 1 } });
    const { status, output } = await run(root);
    assert.equal(status, 1);
    assert.match(output, /lib\/old\.ts: empty-catch sale a 2, il cricchetto ne ammette 1\./u);
});

test('una riduzione è verde e --update abbassa la baseline', async t => {
    const baseline = { 'lib/old.ts': { 'empty-catch': 2, 'no-unchecked-indexed-access': 4 } };
    const root = temporaryRepository(t, { 'lib/old.ts': 'try { a(); } catch {}\n' }, baseline);
    const checked = await run(root);
    assert.equal(checked.status, 0);
    assert.match(checked.output, /1 conteggi sono scesi/u);
    assert.deepEqual(checked.baseline, baseline);
    const updated = await run(root, { update: true });
    assert.equal(updated.status, 0);
    assert.deepEqual(updated.baseline, { 'lib/old.ts': { 'empty-catch': 1, 'no-unchecked-indexed-access': 4 } });
});

test('--update rifiuta un aumento e lascia la baseline invariata', async t => {
    const baseline = { 'lib/old.ts': { 'empty-catch': 2 } };
    const root = temporaryRepository(t, {
        'lib/old.ts': 'try { a(); } catch {}\n',
        'lib/new.ts': 'export const x: any = 1;\n',
    }, baseline);
    const { status, output, baseline: after } = await run(root, { update: true });
    assert.equal(status, 1);
    assert.match(output, /--update abbassa soltanto/u);
    assert.match(output, /lib\/new\.ts: file nuovo nel cricchetto, no-explicit-any deve essere 0/u);
    assert.deepEqual(after, baseline);
});

test('il confronto separa aumenti e riduzioni e ignora le regole fuori parte', () => {
    const result = compareWithBaseline(
        { 'a.ts': { 'type-assertion': 3, 'no-unchecked-indexed-access': 9 }, 'b.ts': { 'empty-catch': 1 } },
        { 'a.ts': { 'type-assertion': 4 }, 'b.ts': { 'empty-catch': 1 } },
        SYNTAX_RULES,
    );
    assert.deepEqual(result.increases, []);
    assert.deepEqual(result.decreases, [{ file: 'a.ts', rule: 'type-assertion', found: 3, allowed: 4 }]);
    const lowered = lowerBaseline({ 'a.ts': { 'type-assertion': 3 } }, { 'a.ts': { 'type-assertion': 4 }, 'b.ts': { 'empty-catch': 1 } }, SYNTAX_RULES);
    assert.deepEqual(lowered.baseline, { 'a.ts': { 'type-assertion': 3 } });
});

test('le parti e i percorsi della baseline restano validi per ESLint', () => {
    assert.deepEqual(parseParts('all'), ['syntax', 'types']);
    assert.throws(() => parseParts('lint'), /Parte sconosciuta: lint/u);
    assert.deepEqual(ratchetedFilePatterns('no-explicit-any', {
        'app/patients/[id]/page.tsx': { 'no-explicit-any': 1 },
        'lib/clean.ts': { 'empty-catch': 1 },
    }), ['app/patients/\\[id\\]/page.tsx']);
});

test('la parte sui tipi conta i flag stretti e le regole ESLint tipizzate per file', async t => {
    const root = temporaryRepository(t, {
        'tsconfig.typecheck.json': JSON.stringify({
            compilerOptions: { strict: true, target: 'ES2022', module: 'esnext', moduleResolution: 'bundler', lib: ['es2022'], skipLibCheck: true, types: [] },
            include: ['**/*.ts'],
        }),
        'lib/index.ts': 'export function first(values: number[]): number { return values[0] + 1; }\n',
        'lib/optional.ts': 'type Draft = { note?: string };\nexport const draft: Draft = { note: undefined };\n',
        'lib/promises.ts': [
            'export async function ready(): Promise<boolean> { return true; }',
            'function onClick(handler: () => void): void { handler(); }',
            'export async function check(): Promise<number> { onClick(async () => { await ready(); }); return await 1; }',
            'type Kind = "a" | "b" | "c";',
            'export function label(kind: Kind): string { switch (kind) { case "a": return "A"; default: return "?"; } }',
            '',
        ].join('\n'),
    }, {});
    assert.deepEqual(await countTypesRepository(root), {
        'lib/index.ts': { 'no-unchecked-indexed-access': 1 },
        'lib/optional.ts': { 'exact-optional-property-types': 1 },
        'lib/promises.ts': { 'no-misused-promises': 1, 'await-thenable': 1, 'switch-default-over-union': 1 },
    });
});
