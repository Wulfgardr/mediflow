import type {
  Attachment,
  Checkup,
  ClinicalEntry,
  Observation,
  Patient,
  Therapy,
} from '@/lib/db';
import type {
  AgendaFilterCategory,
  LegacySemanticSignalAlias,
  SemanticSignal,
} from '@/lib/ui-semantic-signal';

import { parseArrayField } from './patient-structured-fields';
import { readEncryptedList, UNREADABLE_LIST_SUMMARY } from './encrypted-list';
import { formatDiagnosisLabel, isClinicalCode, rankClinicalProblems, type PrincipalProblem } from './principal-problem';

export type InboxList = 'attivi' | 'archivio';

export type Kree8PatientSource = Partial<Patient> & {
  id: string;
  statusReason?: string | null;
};

export type Kree8Patient = {
  id: string;
  name: string;
  code: string;
  scope: 'ambulatorio' | 'network';
  list: InboxList;
  status: SemanticSignal;
  statusLabel: string;
  diagnoses: string[];
  principalProblem: PrincipalProblem | null;
  lastTouch: string;
  pathway: string;
  href: string;
  modulesHref: string;
  ageLabel: string;
  summary: string;
  raw: Kree8PatientSource;
};

export type PillVariant = SemanticSignal | LegacySemanticSignalAlias;

export type Kree8PatientWorkspace = {
  entriesCount: number;
  latestEntry?: { title: string; date: string; type: string };
  activeTherapiesCount: number;
  therapyLabels: string[];
  pendingCheckupsCount: number;
  nextCheckup?: { title: string; date: string; pill: PillVariant; pillLabel: string };
  observationsCount: number;
  latestObservation?: { label: string; date: string; value: string };
  attachmentsCount: number;
  recentAttachmentNames: string[];
  codingHints: string[];
};

export type Kree8AgendaRow = {
  id: string;
  patientId?: string;
  patientHref?: string | undefined;
  checkupVersion?: number | undefined;
  dateLabel?: string | undefined;
  rawDate?: string;
  time: string;
  title: string;
  sub: string;
  pill: PillVariant;
  pillLabel: string;
  filterCategory: AgendaFilterCategory;
};

export type Kree8CheckupSource = {
  id: string;
  patientId: string;
  version?: number;
  date: string | Date;
  title: string;
  notes?: string | null;
  status?: string | null;
};

export function parseDiagnosisLabels(value: unknown): string[] {
  return rankClinicalProblems(value).map(formatDiagnosisLabel).slice(0, 3);
}

const checkupTime = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });

export function formatCheckupTime(value: string | Date): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '–';
  return checkupTime.format(date);
}

export function isSameCalendarDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

const shortDate = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });
const agendaPills = {
  overdue: { pill: 'critical', pillLabel: 'Scaduto' },
  today: { pill: 'neutral', pillLabel: 'Oggi' },
  upcoming: { pill: 'neutral', pillLabel: 'Prossimi' },
} as const;

function category(date: Date, start: Date): AgendaFilterCategory {
  return date < start ? 'overdue' : isSameCalendarDay(date, start) ? 'today' : 'upcoming';
}

export function classifyCheckupPill(checkup: Kree8CheckupSource, midnight = new Date().setHours(0, 0, 0, 0)): Pick<Kree8AgendaRow, 'pill' | 'pillLabel'> {
  if (checkup.status === 'completed') return { pill: 'success', pillLabel: 'Completato' };
  if (checkup.status === 'cancelled') return { pill: 'neutral', pillLabel: 'Annullato' };
  return agendaPills[category(new Date(checkup.date), new Date(midnight))];
}

export function mapCheckupsForKree8(checkups: Kree8CheckupSource[], patients: Kree8Patient[], midnight = new Date().setHours(0, 0, 0, 0)) {
  const start = new Date(midnight);
  const byId = new Map(patients.map(patient => [patient.id, patient]));
  const rows: Kree8AgendaRow[] = [];
  let todayCount = 0;
  for (const checkup of checkups) {
    if (checkup.status === 'cancelled' || checkup.status === 'completed') continue;
    const date = new Date(checkup.date);
    if (!Number.isFinite(date.getTime())) continue;
    const filterCategory = category(date, start);
    if (filterCategory === 'today') todayCount++;
    const patient = byId.get(checkup.patientId);
    rows.push({
      id: checkup.id, patientId: checkup.patientId, checkupVersion: checkup.version,
      patientHref: patient ? `/patients/${encodeURIComponent(patient.id)}/modules#follow-up` : undefined,
      rawDate: date.toISOString(),
      dateLabel: filterCategory === 'today' ? undefined : shortDate.format(date),
      time: checkupTime.format(date),
      title: checkup.title || 'Appuntamento clinico',
      sub: patient ? `${patient.name} · ${patient.code}` : 'Paziente non presente nell’elenco pazienti',
      ...agendaPills[filterCategory], filterCategory,
    });
  }
  rows.sort((a, b) => a.rawDate!.localeCompare(b.rawDate!));
  return { rows, todayCount, plannedCount: rows.length };
}

export function matchesOpenCheckup(row: Kree8AgendaRow, current: Checkup): boolean {
  return current.id === row.id && current.patientId === row.patientId && current.status === 'pending'
    && current.date.toISOString() === row.rawDate && (current.title || 'Appuntamento clinico') === row.title
    && !!current.version && (row.checkupVersion === undefined || current.version === row.checkupVersion);
}

const workspaceDate = new Intl.DateTimeFormat('it-IT', {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
});

export function formatWorkspaceDate(value: string | Date | null | undefined): string {
  if (!value) return 'n/d';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'n/d';
  return workspaceDate.format(date);
}

const entryLabels = new Map([
  ['visit', 'Visita'], ['phone', 'Telefonata'], ['exam', 'Esame'], ['hospitalization', 'Ricovero'],
  ['access', 'Accesso'], ['scale', 'Scala'], ['remote', 'Remoto'],
]);

export function clinicalEntryTypeLabel(type: ClinicalEntry['type'] | undefined): string {
  return entryLabels.get(type ?? '') ?? 'Nota';
}

export function summarizeObservation(observation: Observation): string {
  const unit = observation.unitCode ? ` ${observation.unitCode}` : '';
  return `${observation.display || observation.code}: ${observation.value}${unit}`;
}

function buildCodingHints(
  patient: Pick<Kree8Patient, 'raw'>,
  therapies: Therapy[],
  attachments: Attachment[],
): string[] {
  const hints: string[] = [];
  const diagnoses = readEncryptedList(patient.raw.diagnoses);
  const hasCodedDiagnosis = rankClinicalProblems(diagnoses).some(problem => isClinicalCode(problem.code));
  const therapiesWithoutDiagnosis = therapies.filter((therapy) => therapy.status === 'active' && !therapy.diagnosisCode);

  if (!diagnoses) {
    hints.push(UNREADABLE_LIST_SUMMARY.diagnoses);
  } else if (!hasCodedDiagnosis) {
    hints.push('Diagnosi da collegare a codifica clinica');
  }
  if (therapiesWithoutDiagnosis.length > 0) {
    const therapyLabel = therapiesWithoutDiagnosis.length === 1 ? 'terapia' : 'terapie';
    hints.push(`${therapiesWithoutDiagnosis.length} ${therapyLabel} senza aggancio diagnosi`);
  }
  if (attachments.length > 0) {
    hints.push('Documenti recenti da usare per confermare codifiche');
  }

  return hints.slice(0, 3);
}

export const readDocumentInsightCount = (record: Pick<Patient, 'documentInsights'> | undefined): number | null | undefined =>
  record && (readEncryptedList(record.documentInsights)?.length ?? null);

export function buildPatientWorkspace({
  patient,
  entries,
  therapies,
  checkups,
  observations,
  attachments,
}: {
  patient: Pick<Kree8Patient, 'raw'>;
  entries: ClinicalEntry[];
  therapies: Therapy[];
  checkups: Checkup[];
  observations: Observation[];
  attachments: Attachment[];
}): Kree8PatientWorkspace {
  const activeEntries = entries
    .filter((entry) => !entry.deletedAt)
    .sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());
  const activeTherapies = therapies
    .filter((therapy) => therapy.status === 'active')
    .sort((left, right) => new Date(right.updatedAt ?? right.createdAt).getTime() - new Date(left.updatedAt ?? left.createdAt).getTime());
  const pendingCheckups = checkups
    .filter((checkup) => checkup.status !== 'completed' && checkup.status !== 'cancelled')
    .sort((left, right) => new Date(left.date).getTime() - new Date(right.date).getTime());
  const latestObservations = [...observations]
    .sort((left, right) => new Date(right.observedAt).getTime() - new Date(left.observedAt).getTime());
  const recentAttachments = [...attachments]
    .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime());
  const nextCheckup = pendingCheckups[0];
  const latestEntry = activeEntries[0];
  const latestObservation = latestObservations[0];

  return {
    entriesCount: activeEntries.length,
    latestEntry: latestEntry
      ? {
        title: latestEntry.title || 'Voce diario',
        date: formatWorkspaceDate(latestEntry.date),
        type: clinicalEntryTypeLabel(latestEntry.type),
      }
      : undefined,
    activeTherapiesCount: activeTherapies.length,
    therapyLabels: activeTherapies
      .slice(0, 3)
      .map((therapy) => [therapy.drugName, therapy.dosage].filter(Boolean).join(' · ')),
    pendingCheckupsCount: pendingCheckups.length,
    nextCheckup: nextCheckup
      ? {
        title: nextCheckup.title || 'Follow-up',
        date: formatWorkspaceDate(nextCheckup.date),
        ...classifyCheckupPill(nextCheckup),
      }
      : undefined,
    observationsCount: latestObservations.length,
    latestObservation: latestObservation
      ? {
        label: summarizeObservation(latestObservation),
        date: formatWorkspaceDate(latestObservation.observedAt),
        value: String(latestObservation.value),
      }
      : undefined,
    attachmentsCount: recentAttachments.length,
    recentAttachmentNames: recentAttachments.slice(0, 3).map((attachment) => attachment.name || 'Documento clinico'),
    codingHints: buildCodingHints(patient, activeTherapies, recentAttachments),
  };
}
