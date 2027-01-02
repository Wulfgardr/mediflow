/* strict diagnostics over evidence. A positive return is NOT an egress grant. */
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { REDACTION_RUNTIME_ADAPTER, REDACTION_RUNTIME_FILES, REDACTION_RUNTIME_MODEL, REDACTION_RUNTIME_PACKAGES,
    REDACTION_RUNTIME_REVISION, REDACTION_RUNTIME_SCHEMA, REDACTION_WORKER_SHA256, type RedactionRuntimeIdentity } from './redaction-runtime-identity';

const SHA = /^[a-f0-9]{64}$/u;
const ENTITY_TYPES = ['person', 'date', 'phone', 'address', 'tax_id', 'email', 'organization', 'identifier', 'other'];
const STATES = ['shadow-ready', 'shadow-active', 'active-with-fallback'];
export const evidenceHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('evidence_invalid');
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string') throw new Error('evidence_invalid');
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (!d?.enumerable || !('value' in d)) throw new Error('evidence_invalid');
        result[key] = d.value;
    }
    return result;
}
const matches = (got: Record<string, unknown>, expected: Readonly<Record<string, unknown>>): boolean => Object.entries(expected).every(([k, v]) => got[k] === v);
function exact(value: unknown, expected: Readonly<Record<string, string>>): boolean {
    const got = object(value);
    return Object.keys(got).length === Object.keys(expected).length && matches(got, expected);
}
const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const PINNED_IDENTITY = Object.freeze({ schema: REDACTION_RUNTIME_SCHEMA, adapter: REDACTION_RUNTIME_ADAPTER, model: REDACTION_RUNTIME_MODEL,
    revision: REDACTION_RUNTIME_REVISION, workerSha256: REDACTION_WORKER_SHA256 });
export function parseRedactionRuntimeIdentity(value: unknown): RedactionRuntimeIdentity | null {
    try {
        const v = object(value);
        if (Object.keys(v).length !== 8 || !matches(v, PINNED_IDENTITY) || typeof v.pythonSha256 !== 'string' || !SHA.test(v.pythonSha256)
            || !exact(v.files, REDACTION_RUNTIME_FILES) || !exact(v.packages, REDACTION_RUNTIME_PACKAGES)) return null;
        return Object.freeze({ ...PINNED_IDENTITY, pythonSha256: v.pythonSha256, files: REDACTION_RUNTIME_FILES, packages: REDACTION_RUNTIME_PACKAGES });
    } catch { return null; }
}
export function redactionIdentityDigest(identity: RedactionRuntimeIdentity): string {
    const parsed = parseRedactionRuntimeIdentity(identity);
    if (!parsed) throw new Error('redaction_identity_invalid');
    return evidenceHash(JSON.stringify(parsed));
}
export type RedactionEvidenceEvaluation = Readonly<{ status: 'valid' | 'denied'; reasons: readonly string[]; identityDigest: string | null; expiresAt: number | null }>;
/** The host supplies files it just read and the observed worker identity. Raw
 * report booleans, an unbound selectedModel or a gold/oracle adapter never pass. */
export function evaluateRedactionRuntimeEvidence(input: Readonly<{
    validation: unknown; validationSha256: string; corpus: unknown; corpusSha256: string;
    rollout: unknown; observed: unknown; now: number;
}>): RedactionEvidenceEvaluation {
    const reasons: string[] = [];
    const deny = (reason: string) => { reasons.push(reason); };
    let identityDigest: string | null = null, expiresAt: number | null = null;
    try {
        const observed = parseRedactionRuntimeIdentity(input.observed);
        const report = object(input.validation), binding = object(report.runtimeBinding), rollout = object(input.rollout);
        const boundIdentity = parseRedactionRuntimeIdentity(binding.identity);
        if (!observed || !boundIdentity || redactionIdentityDigest(observed) !== redactionIdentityDigest(boundIdentity)) deny('runtime_identity');
        else identityDigest = redactionIdentityDigest(observed);
        if (![input.validationSha256, input.corpusSha256].every(sha => SHA.test(sha)) || binding.corpusSha256 !== input.corpusSha256) deny('corpus_digest');
        const readyBinding = object(rollout.runtimeBinding);
        if (!matches(readyBinding, { validationSha256: input.validationSha256, identityDigest })) deny('readiness_binding');
        if (!matches(rollout, { lane: 'redaction', status: 'shadow-ready', selectedModel: REDACTION_RUNTIME_MODEL })
            || !STATES.includes(String(rollout.currentState)) || !isEmptyList(rollout.blockers)) deny('lane_state');
        const governance = object(rollout.evidence);
        if (!matches(governance, { fallbackWritten: true, licenseClear: true }) || typeof governance.owner !== 'string'
            || !governance.owner.trim() || governance.owner.length > 256) deny('existing_governance_prerequisites');
        const maxAge = governance.maxAgeDays;
        const generated = Date.parse(String(report.generatedAt)), evaluated = Date.parse(String(rollout.generatedAt));
        if (typeof maxAge !== 'number' || ![maxAge, input.now, generated, evaluated].every(Number.isFinite) || maxAge <= 0 || generated > evaluated || evaluated > input.now || governance.reportGeneratedAt !== report.generatedAt) deny('evidence_time');
        else { expiresAt = generated + maxAge * 86400000; if (input.now >= expiresAt) deny('evidence_expired'); }
        const benchmark = object(report.benchmark), metrics = object(benchmark.metrics);
        const corpusRoot = Array.isArray(input.corpus) ? { cases: input.corpus } : object(input.corpus);
        const corpusCases = [corpusRoot.cases, corpusRoot.entries].find(Array.isArray);
        if (!corpusCases?.length || corpusCases.length > 2048 || !Array.isArray(benchmark.cases)
            || [benchmark.cases.length, benchmark.corpusSize].some(size => size !== corpusCases.length)) throw new Error('corpus_cases');
        if (!matches(report, { schemaVersion: 'mediflow.redaction-runtime-validation.v1', shadowReady: true, adapterModule: REDACTION_RUNTIME_ADAPTER })
            || !isEmptyList(report.failures) || !matches(benchmark, { adapter: REDACTION_RUNTIME_ADAPTER, schemaVersion: 'mediflow.redaction.v1' }) || binding.benchmarkSha256 !== evidenceHash(JSON.stringify(benchmark))) deny('validation_contract');
        if (!matches(metrics, { contractValidRate: 1, offsetIntegrityRate: 1, criticalRecall: 1, forbiddenLeakRate: 0 })) deny('required_metrics');
        const ids = new Set<string>(); let critical = 0;
        const expectedCritical: Record<string, number> = Object.create(null);
        for (let i = 0; i < corpusCases.length; i++) {
            const c = object(corpusCases[i]), test = object(benchmark.cases[i]), gold = object(c.gold);
            if (typeof c.id !== 'string' || !c.id || ids.has(c.id) || test.id !== c.id) deny('case_identity');
            ids.add(String(c.id));
            if (!Array.isArray(gold.entities) || !Array.isArray(gold.forbiddenTokens) || typeof c.inputText !== 'string') throw new Error('corpus_shape');
            for (const raw of gold.entities) {
                const e = object(raw);
                if (typeof e.type !== 'string' || !ENTITY_TYPES.includes(e.type) || typeof e.text !== 'string' || !e.text
                    || ![undefined, true, false].some(critical => critical === e.critical)) throw new Error('gold_shape');
                if (e.critical === true) { critical++; expectedCritical[e.type] = (expectedCritical[e.type] ?? 0) + 1; }
            }
            if (!matches(test, { contractValid: true, criticalRecall: 1, offsetIntegrityRate: 1, forbiddenLeakCount: 0 })
                || !isEmptyList(test.leakedForbiddenTokens) || !Array.isArray(test.missingEntities)
                || test.missingEntities.some(e => object(e).critical === true) || Object.hasOwn(test, 'error')) deny('case_failed');
        }
        if (!critical) deny('no_critical_observations');
        let criticalGold = 0, criticalMatched = 0;
        for (const [type, entry] of Object.entries(object(metrics.recallByType))) {
            const m = object(entry);
            const expected = expectedCritical[type] ?? 0;
            if (!matches(m, { criticalGoldCount: expected, criticalMatchedCount: expected, criticalRecall: 1 })) deny('critical_counts');
            criticalGold += Number(m.criticalGoldCount); criticalMatched += Number(m.criticalMatchedCount);
        }
        if ([criticalGold, criticalMatched].some(total => total !== critical)) deny('critical_totals');
    } catch { deny('evidence_shape'); }
    return Object.freeze({ status: reasons.length ? 'denied' : 'valid', reasons: Object.freeze([...new Set(reasons)]), identityDigest, expiresAt });
}
