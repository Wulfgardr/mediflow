import { formatCountLabel } from '@/lib/format-count';
import PrivacyBlur from '@/components/privacy-blur';
import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  ArrowUpRight,
  Database,
  FileText,
  Inbox,
  Sparkles,
  UserSquare2,
} from 'lucide-react';

import type { AreaId } from '../cockpit-shared';
import { db } from '@/lib/db';
import { useLiveQuery } from '@/lib/live-query';
import { buildPatientWorkspace, readDocumentInsightCount, type Kree8Patient, type Kree8PatientWorkspace } from '@/lib/patient-workspace';
import { UNREADABLE_LIST_SUMMARY } from '@/lib/encrypted-list';
import styles from '../kree8-clinical-cockpit-document-review.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

type ReviewWorkspace = Kree8PatientWorkspace & { patientId: string; documentInsightCount: number | null | undefined };
const INSIGHT_NOTES = new Map<number | null | undefined, string>([[null, 'non leggibili'], [undefined, 'non disponibili']]);

const readSelectedPatientRecord = (patientId: string, signal = db.getSessionReadSignal()) => db.patients.get(patientId, { signal })
  .catch(() => { signal.throwIfAborted(); console.error('Impossibile leggere le sintesi del paziente selezionato.'); return undefined; });

/* Issue 109, riferimento 68 */
function LiveDocumentReviewArea({
  patient,
  onOpenArea,
  commandTrigger,
}: {
  patient?: Kree8Patient | null;
  onOpenArea: (area: AreaId) => void;
  commandTrigger?: ReactNode;
}) {
  const liveWorkspace = useLiveQuery<ReviewWorkspace | null>(
    async () => {
      if (!patient) return null;
      const patientId = patient.id;
      const [entries, therapies, checkups, observations, attachments, record] = await Promise.all([
        db.entries.query({ patientId }).toArray(),
        db.therapies.query({ patientId }).toArray(),
        db.checkups.query({ patientId }).toArray(),
        db.observations.query({ patientId }).toArray(),
        db.attachments.query({ patientId, metadataOnly: true }).toArray({ signal: db.getSessionReadSignal() }),
        readSelectedPatientRecord(patientId),
      ]);

      const built = buildPatientWorkspace({ patient, entries, therapies, checkups, observations, attachments });
      return { ...built, patientId, documentInsightCount: readDocumentInsightCount(record) };
    },
    [patient?.id],
    undefined,
    ['patients', 'entries', 'therapies', 'checkups', 'observations', 'attachments'],
  );
  const workspace = liveWorkspace?.patientId === patient?.id ? liveWorkspace : undefined;
  const isWorkspaceLoading = workspace === undefined;
  const codingHints = workspace?.codingHints ?? [];
  const documentNames = workspace?.recentAttachmentNames ?? [];
  const insightsNote = workspace ? INSIGHT_NOTES.get(workspace.documentInsightCount) : undefined;
  const documentInsightCount = workspace?.documentInsightCount ?? 0;
  const insightsLabel = insightsNote ? `sintesi ${insightsNote}` : formatCountLabel(documentInsightCount, 'sintesi locale', 'sintesi locali');
  const hasDocumentEvidence = documentNames.length > 0 || documentInsightCount > 0 || insightsNote !== undefined;
  const hasEvidence = hasDocumentEvidence || codingHints.length > 0;
  const reason = isWorkspaceLoading
    ? 'Il contesto locale è ancora in caricamento.'
    : hasEvidence
      ? `${formatCountLabel(documentNames.length, 'documento recente', 'documenti recenti')} · ${insightsLabel} · ${formatCountLabel(codingHints.length, 'richiamo da verificare', 'richiami da verificare')}.`
      : 'Non risultano evidenze recenti o codifiche aperte per questo caso.';

  return (
    <div className={styles.area} data-record-page data-testid="lume-review-area">
      <header className={styles.header}>
        <div>
          <p className={styles.caption}>Revisione documentale</p>
          <h1 className={styles.title}>Evidenza, decisione e prossimo passo</h1>
          <p className={styles.subtitle}>
            {patient
              ? <>Un solo flusso di revisione per <PrivacyBlur>{patient.name}</PrivacyBlur>, con provenienza e responsabilità leggibili.</>
              : 'Seleziona un paziente per aprire il suo flusso di revisione documentale.'}
          </p>
        </div>
        {commandTrigger}
      </header>

      <section
        className={styles.caseFlow}
        aria-labelledby="lume-review-case-title"
        data-lume-case="review"
        data-testid="lume-review-case"
      >
        <div className={styles.section}>
          <p className={styles.sectionLabel}>Evidenza</p>
          <h2 id="lume-review-case-title" className={styles.sectionHeading}>
            {patient ? <PrivacyBlur>{patient.name}</PrivacyBlur> : 'Caso non selezionato'}
          </h2>
          <p className={styles.register} data-lume-register="true">
            Provenienza: archivio locale · Stato: {isWorkspaceLoading ? 'caricamento' : 'da rivedere'} · Sintesi: {insightsNote ?? documentInsightCount}
          </p>
          <div className={styles.rows} aria-label="Evidenze documentali">
            {isWorkspaceLoading ? (
              <p className={styles.empty}>Caricamento delle evidenze locali.</p>
            ) : (
              <>
                {documentNames.map((name) => (
                  <div key={name} className={styles.row}>
                    <div className={styles.rowMain}>
                      <FileText size={14} aria-hidden="true" />
                      <span className={styles.rowTitle}><PrivacyBlur>{name}</PrivacyBlur></span>
                    </div>
                    <span className={styles.status}>Da leggere</span>
                  </div>
                ))}
                {documentInsightCount > 0 ? (
                  <div className={styles.row}>
                    <div className={styles.rowMain}>
                      <Sparkles size={14} aria-hidden="true" />
                      <span className={styles.rowTitle}>
                        {formatCountLabel(documentInsightCount, 'sintesi documentale salvata', 'sintesi documentali salvate')}
                      </span>
                    </div>
                    <span className={styles.status}>Da verificare</span>
                  </div>
                ) : null}
                {workspace?.documentInsightCount === null ? (
                  <div className={styles.row}>
                    <div className={styles.rowMain}>
                      <Sparkles size={14} aria-hidden="true" />
                      <span className={styles.rowTitle}>{UNREADABLE_LIST_SUMMARY.documentInsights}</span>
                    </div>
                    <span className={styles.status}>Dato protetto</span>
                  </div>
                ) : null}
                {hasDocumentEvidence ? null : (
                  <p className={styles.empty}>Nessuna evidenza documentale agganciata al caso.</p>
                )}
              </>
            )}
          </div>
        </div>

        <div className={styles.section}>
          <p className={styles.sectionLabel}>Decisione</p>
          <h3 className={styles.sectionHeading}>
            {codingHints.length ? 'Richiami di codifica da verificare' : 'Nessun richiamo di codifica aperto'}
          </h3>
          <p className={styles.sectionCopy}>{reason}</p>
          {codingHints.length ? (
            <div className={styles.rows} aria-label="Richiami di codifica da verificare">
              {codingHints.map((hint) => (
                <div key={hint} className={styles.row}>
                  <div className={styles.rowMain}>
                    <Sparkles size={14} aria-hidden="true" />
                    <span className={styles.rowTitle}>{hint}</span>
                  </div>
                  <span className={styles.status}>Promemoria</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <div className={styles.section}>
          <p className={styles.sectionLabel}>Prossimo passo</p>
          <dl className={styles.decisionGrid}>
            <div>
              <dt className={styles.decisionTerm}>Proprietario</dt>
              <dd className={styles.decisionValue}>Medico responsabile del caso</dd>
            </div>
            <div>
              <dt className={styles.decisionTerm}>Motivo</dt>
              <dd className={styles.decisionValue}>{reason}</dd>
            </div>
          </dl>
          <div className={styles.actions}>
            <button {...tooltipProps('Apre i cataloghi locali usati per codificare')} type="button" className={styles.quietAction} onClick={() => onOpenArea('repertori')}>
              <Database size={12} aria-hidden="true" />
              Repertori
            </button>
            {patient ? (
              <>
                <button {...tooltipProps('Torna al quadro clinico del paziente')} type="button" className={styles.quietAction} onClick={() => onOpenArea('scheda')}>
                  <UserSquare2 size={12} aria-hidden="true" />
                  Torna al quadro
                </button>
                <Link {...tooltipProps('Apre l’archivio documenti nella scheda del paziente')}
                  href={`${patient.modulesHref}#documenti`}
                  className={styles.primaryAction}
                  data-lume-primary="true"
                >
                  <ArrowUpRight size={13} aria-hidden="true" />
                  Apri documenti
                </Link>
              </>
            ) : (
              <button {...tooltipProps('Torna all’elenco dei pazienti per sceglierne uno')}
                type="button"
                className={styles.primaryAction}
                data-lume-primary="true"
                onClick={() => onOpenArea('incarico')}
              >
                <Inbox size={13} aria-hidden="true" />
                Scegli paziente
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export { LiveDocumentReviewArea };
