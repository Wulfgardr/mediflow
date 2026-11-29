#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RULES_PATH = 'scripts/source-isolation.json';

export function loadRules(root = ROOT_DIR) {
    const registry = JSON.parse(fs.readFileSync(path.join(root, RULES_PATH), 'utf8'));
    if (registry.version !== 1 || !Array.isArray(registry.rules) || registry.rules.length === 0) {
        throw new Error(`${RULES_PATH}: serve version 1 e almeno una regola.`);
    }
    const ids = new Set();
    for (const rule of registry.rules) {
        const valid = typeof rule.id === 'string' && !ids.has(rule.id) && typeof rule.file === 'string'
            && typeof rule.solution === 'string' && rule.solution.trim() && Array.isArray(rule.forbidden) && rule.forbidden.length > 0
            && rule.forbidden.every((entry) => typeof entry.pattern === 'string' && typeof entry.flags === 'string'
                && !entry.flags.includes('g') && typeof entry.example === 'string' && entry.example);
        if (!valid) throw new Error(`${RULES_PATH}: regola non valida ${JSON.stringify(rule.id)}. Ogni regola ha id unico, file, forbidden con pattern, flags senza g ed example, e solution.`);
        ids.add(rule.id);
    }
    return registry.rules;
}

export function ruleViolations(rule, text) {
    return rule.forbidden.flatMap((entry) => {
        const found = new RegExp(entry.pattern, entry.flags).exec(text);
        return found ? [`${rule.file} (${rule.id}): contiene «${found[0]}», vietato da /${entry.pattern}/${entry.flags}. ${rule.solution}`] : [];
    });
}

export function sourceIsolationProblems(rules, readFile) {
    return rules.flatMap((rule) => {
        const text = readFile(rule.file);
        return text === undefined ? [`${rule.file} (${rule.id}): file assente. Aggiorna ${RULES_PATH} se il modulo è stato spostato.`] : ruleViolations(rule, text);
    });
}

export function exampleProblems(rules, readFile) {
    return rules.flatMap((rule) => rule.forbidden.flatMap((entry) => {
        const mutated = { ...rule, forbidden: [entry] };
        return ruleViolations(mutated, `${readFile(rule.file) ?? ''}\n${entry.example}\n`).length === 1 ? []
            : [`${rule.id}: l'esempio ${JSON.stringify(entry.example)} non viene rifiutato da /${entry.pattern}/${entry.flags}.`];
    }));
}

function readFromRoot(file) {
    const full = path.join(ROOT_DIR, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const rules = loadRules();
    const problems = [...sourceIsolationProblems(rules, readFromRoot), ...exampleProblems(rules, readFromRoot)];
    if (problems.length) {
        console.error(problems.join('\n'));
        process.exitCode = 1;
    } else {
        console.log(`check:source-isolation: ${rules.length} regole, ${rules.reduce((sum, rule) => sum + rule.forbidden.length, 0)} divieti rispettati.`);
    }
}
