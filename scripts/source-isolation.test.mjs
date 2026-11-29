import assert from 'node:assert/strict';
import test from 'node:test';
import { exampleProblems, loadRules, ruleViolations, sourceIsolationProblems } from './source-isolation.mjs';

const rules = loadRules();

test('ogni divieto rifiuta il proprio esempio aggiunto al file reale', () => {
    for (const rule of rules) {
        for (const entry of rule.forbidden) {
            const problems = ruleViolations({ ...rule, forbidden: [entry] }, `export const pulito = 1;\n${entry.example}\n`);
            assert.equal(problems.length, 1, `${rule.id}: ${entry.example}`);
            assert.ok(problems[0].includes(rule.solution), rule.id);
        }
    }
});

test('un file pulito passa e un file assente fallisce con la soluzione', () => {
    assert.deepEqual(sourceIsolationProblems(rules, () => 'export const pulito = 1;\n'), []);
    const missing = sourceIsolationProblems(rules.slice(0, 1), () => undefined);
    assert.equal(missing.length, 1);
    assert.match(missing[0], /file assente\. Aggiorna scripts\/source-isolation\.json/u);
});

test('un esempio che non viola il proprio divieto è segnalato', () => {
    const broken = [{ ...rules[0], forbidden: [{ ...rules[0].forbidden[0], example: 'export const innocuo = 1;' }] }];
    assert.equal(exampleProblems(broken, () => '').length, 1);
});
