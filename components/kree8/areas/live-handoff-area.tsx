import { type ReactNode } from 'react';
import Link from 'next/link';
import {
  Database,
  Plus,
  UserSquare2,
  Workflow,
} from 'lucide-react';

import { useSissHandoff } from '@/hooks/use-siss-handoff';
import { tooltipProps } from '@/lib/ui/tooltip';
import { normalizeSissPatientTaxCode } from '@/lib/siss-patient-context-shared';
import { getSissActionDescriptor } from '@/lib/siss-catalog';
import type { AreaId } from '../cockpit-shared';
import PrivacyBlur from '@/components/privacy-blur';
import type { Kree8Patient } from '@/lib/patient-workspace';
import styles from '../kree8-clinical-cockpit-handoff.module.css';


function LiveHandoffArea({
  patient,
  onOpenArea,
  commandTrigger,
}: {
  patient: Kree8Patient;
  onOpenArea: (area: AreaId) => void;
  commandTrigger?: ReactNode;
}) {
  const { activeAction, feedback, launch } = useSissHandoff({ patientId: patient.id });
  const fiscalCodeReady = normalizeSissPatientTaxCode(patient.raw.taxCode, patient.raw.identifierType) !== null;
  const prescription = getSissActionDescriptor('prescription.create');

  const reason = fiscalCodeReady
    ? 'Il profilo ha il codice fiscale necessario per preparare il passaggio ufficiale.'
    : 'Il codice fiscale manca o non è valido: il Prescrittivo Regionale resta bloccato.';

  return (
    <div className={styles.area} data-record-page data-testid="lume-handoff-area">
      <header className={styles.header}>
        <div>
          <p className={styles.caption}>Handoff regionale</p>
          <h1 className={styles.title}>Preparazione SISS con responsabilità esplicita</h1>
          <p className={styles.subtitle}>
            Un solo passaggio assistito per <PrivacyBlur>{patient.name}</PrivacyBlur>, senza invio o writeback automatico.
          </p>
        </div>
        {commandTrigger}
      </header>

      <section
        className={styles.caseFlow}
        aria-labelledby="lume-handoff-case-title"
        data-lume-case="handoff"
        data-testid="lume-handoff-case"
      >
        <div className={styles.section}>
          <p className={styles.sectionLabel}>Evidenza</p>
          <h2 id="lume-handoff-case-title" className={styles.sectionHeading}>
            <PrivacyBlur>{patient.name}</PrivacyBlur>
          </h2>
          <p className={styles.register} data-lume-register="true">
            Provenienza: profilo locale · Stato: {fiscalCodeReady ? 'CF pronto' : 'CF richiesto'}
          </p>
          <ul className={styles.evidenceList} aria-label="Prerequisiti handoff">
            <li className={styles.evidenceRow}>
              <span className={styles.evidenceKey}>Identità</span>
              <span className={styles.evidenceValue}>
                <PrivacyBlur>{patient.code} · {patient.ageLabel}</PrivacyBlur>
              </span>
            </li>
            <li className={styles.evidenceRow}>
              <span className={styles.evidenceKey}>Canale</span>
              <span className={styles.evidenceValue}>Portale regionale ufficiale, apertura assistita</span>
            </li>
          </ul>
        </div>

        <div className={styles.section}>
          <p className={styles.sectionLabel}>Decisione</p>
          <h3 className={styles.sectionHeading}>
            {fiscalCodeReady ? 'Preparare il Prescrittivo Regionale' : 'Non aprire il portale finché manca il CF'}
          </h3>
          <p className={styles.sectionCopy}>
            MediFlow prepara il contesto e registra l&apos;apertura. Prescrizione, conferma e invio restano nel portale ufficiale.
          </p>
        </div>

        <div className={styles.section}>
          <p className={styles.sectionLabel}>Prossimo passo</p>
          <dl className={styles.decisionGrid}>
            <div>
              <dt className={styles.decisionTerm}>Proprietario</dt>
              <dd className={styles.decisionValue}>Medico in sessione</dd>
            </div>
            <div>
              <dt className={styles.decisionTerm}>Motivo</dt>
              <dd className={styles.decisionValue}>{reason}</dd>
            </div>
          </dl>
          <div className={styles.actions}>
            <Link {...tooltipProps('Apre le impostazioni per importare o aggiornare i cataloghi')} href="/settings/repertori" className={styles.quietAction}>
              <Database size={12} aria-hidden="true" />
              Gestisci repertori
            </Link>
            <button {...tooltipProps('Torna al quadro clinico del paziente')} type="button" className={styles.quietAction} onClick={() => onOpenArea('scheda')}>
              <UserSquare2 size={12} aria-hidden="true" />
              Quadro paziente
            </button>
            <Link {...tooltipProps('Apre una nuova voce nel diario per annotare l’esito del passaggio')} href={`${patient.href}/modules?voce=nuova`} className={styles.quietAction}>
              <Plus size={12} aria-hidden="true" />
              Nota esito
            </Link>
            <button
              type="button"
              className={styles.primaryAction}
              data-lume-primary="true"
              disabled={Boolean(activeAction) || !fiscalCodeReady}
              {...tooltipProps(prescription.tooltip)}
              onClick={() => void launch('prescription.create')}
            >
              <Workflow size={13} aria-hidden="true" />
              {!fiscalCodeReady
                ? 'CF richiesto'
                : activeAction === 'prescription.create'
                  ? 'Apertura...'
                  : `Apri ${prescription.label}`}
            </button>
          </div>
          {feedback ? (
            <div className={styles.feedback} role="status">
              <p className={styles.feedbackTitle}>
                {feedback.kind === 'success'
                  ? 'Portale aperto'
                  : feedback.kind === 'warning'
                    ? 'Passaggio da completare'
                    : 'Portale non avviato'}
              </p>
              <p className={styles.feedbackMessage}>
                {feedback.message}
                {feedback.correlationId ? ` · ${feedback.correlationId}` : ''}
              </p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

export { LiveHandoffArea };
