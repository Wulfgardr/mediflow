import { attestationLabel, attestationSchema } from './clinical-attestation';
import { cleanClinicalStatement, clinicalRelevanceRank } from './clinical-statement-text';
import { parseArrayField } from './patient-structured-fields';

export type ClinicalProblem = { label: string; code: string; system: string; isHistorical: boolean };
export type PrincipalProblem = ClinicalProblem & { fullLabel: string; extraCount: number };

const CLINICAL_CODE = /^(?:[A-TV-Z]\d{2}(?:\.[0-9A-Z]{1,4})?|\d{3}(?:\.\d{1,2})?|(?=[1-9A-HJ-NP-Z0-9]*[A-HJ-NP-Z])[1-9A-HJ-NP-Z][A-HJ-NP-Z0-9]\d[A-HJ-NP-Z0-9](?:\.[A-HJ-NP-Z0-9]{1,3})?)$/u;

export function isClinicalCode(value: string): boolean {
  return CLINICAL_CODE.test(value.trim());
}

export function cleanDiagnosisDescription(value: string): string {
  return cleanClinicalStatement(value);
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
  const rawCode = textField(record, 'code');
  const code = isClinicalCode(rawCode) ? rawCode : '';
  const label = cleanClinicalStatement(textField(record, 'description') || textField(record, 'name')) || code;
  const provenance = attestationLabel(attestationSchema.safeParse(record.attestation).data);
  return label ? { label: [label, provenance].filter(Boolean).join(' · '), code, system: textField(record, 'system'), isHistorical: clinicalRelevanceRank(label) === 2 } : null;
}

const clinicalRank = (problem: ClinicalProblem) => clinicalRelevanceRank(problem.label) * 2 + Number(!problem.code);

export function rankClinicalProblems(value: unknown): ClinicalProblem[] {
  const problems = (parseArrayField(value) ?? []).map(readProblem).filter((problem): problem is ClinicalProblem => problem !== null)
    .sort((left, right) => clinicalRank(left) - clinicalRank(right));
  const keys = problems.map(problem => problem.label.toLocaleLowerCase('it-IT'));
  return problems.filter((_, index) => keys.indexOf(keys[index]!) === index);
}

export function selectPrincipalProblem(value: unknown): PrincipalProblem | null {
  const ranked = rankClinicalProblems(value);
  const [principal] = ranked;
  return principal ? { ...principal, extraCount: ranked.length - 1, fullLabel: ranked.map(formatDiagnosisLabel).join('; ') } : null;
}
