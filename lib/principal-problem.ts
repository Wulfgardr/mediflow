import { parseArrayField } from './patient-structured-fields';

export type ClinicalProblem = { label: string; code: string; system: string; isHistorical: boolean };
export type PrincipalProblem = ClinicalProblem & { fullLabel: string; extraCount: number };

const PROVENANCE_TAIL = /(?:^|\s*[·;,(]|\s+[-–])\s*(?:documentat[oaie]\b|data del doc|fonte\s*:|riportat[oaie] (?:in|nel|nella|da)\b)[\s\S]*$/iu;
const DANGLING_PUNCTUATION = /[\s·;,:(–-]+$/u;
const HISTORICAL_PROBLEM = /(?:^|[^\p{L}])(?:pregress[oaie]|gi[àa] trattat[oaie]|esit[io]|anamnes|in remissione|storia di)(?![\p{L}])/iu;
const CLINICAL_CODE = /^(?=[0-9A-Z.-]*\d)[0-9A-Z][0-9A-Z.-]{1,9}$/u;

export function isClinicalCode(value: string): boolean {
  return CLINICAL_CODE.test(value.trim());
}

export function cleanDiagnosisDescription(value: string): string {
  return value.replace(/\s+/gu, ' ').replace(PROVENANCE_TAIL, '').replace(DANGLING_PUNCTUATION, '').trim();
}

export function splitDiagnosisLabel(value: string): { code: string; description: string } {
  const [head = '', ...rest] = value.split(' · ');
  return rest.length > 0 && isClinicalCode(head) ? { code: head.trim(), description: rest.join(' · ') } : { code: '', description: value };
}

export function formatDiagnosisLabel({ code, label }: Pick<ClinicalProblem, 'code' | 'label'>): string {
  return code && code !== label ? `${code} · ${label}` : label;
}

function textField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

function readProblem(item: unknown): ClinicalProblem | null {
  const record: Record<string, unknown> = typeof item === 'string' ? splitDiagnosisLabel(item) : Object(item);
  const code = textField(record, 'code');
  const label = cleanDiagnosisDescription(textField(record, 'description') || textField(record, 'name')) || code;
  return label ? { label, code, system: textField(record, 'system'), isHistorical: HISTORICAL_PROBLEM.test(label) } : null;
}

const clinicalRank = (problem: ClinicalProblem) => Number(problem.isHistorical) * 2 + Number(!isClinicalCode(problem.code));

export function rankClinicalProblems(value: unknown): ClinicalProblem[] {
  const problems = (parseArrayField(value) ?? []).map(readProblem).filter((problem): problem is ClinicalProblem => problem !== null);
  const keys = problems.map(problem => problem.label.toLocaleLowerCase('it-IT'));
  return problems.filter((_, index) => keys.indexOf(keys[index]!) === index).sort((left, right) => clinicalRank(left) - clinicalRank(right));
}

export function selectPrincipalProblem(value: unknown): PrincipalProblem | null {
  const ranked = rankClinicalProblems(value);
  const [principal] = ranked;
  return principal ? { ...principal, extraCount: ranked.length - 1, fullLabel: ranked.map(formatDiagnosisLabel).join('; ') } : null;
}
