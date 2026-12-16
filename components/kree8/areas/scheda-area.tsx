'use client';

import type { Kree8Patient } from '@/lib/patient-workspace';
import styles from '../kree8-clinical-cockpit-foundation.module.css';
import patientStyles from '../kree8-clinical-cockpit-patient-inbox.module.css';

function SchedaArea({ patient }: { patient?: Kree8Patient | null }) {
  if (patient) {
    // the cockpit owns this navigation, including its summary intent.
    return null;
  }

  return (
    <div className={styles.areaShell}>
      <section
        className={patientStyles.quadroFocal}
        aria-labelledby="lume-quadro-empty-title"
        data-testid="lume-quadro"
      >
        <header className={patientStyles.quadroHeader}>
          <div className={patientStyles.quadroHeading}>
            <p className={patientStyles.quadroCaption}>Quadro paziente</p>
            <h1 id="lume-quadro-empty-title" className={patientStyles.quadroName}>
              Nessun paziente selezionato
            </h1>
            <p className={patientStyles.quadroAtoms}>Il quadro è in attesa di un contesto paziente.</p>
          </div>
        </header>
        <p className={patientStyles.quadroEmpty}>
          Apri un paziente dalla lista in carico per vedere sintesi, azioni,
          documenti e follow-up del caso.
        </p>
      </section>
    </div>
  );
}

export { SchedaArea };
