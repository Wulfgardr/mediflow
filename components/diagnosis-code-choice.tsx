'use client';

import type { ReactNode } from 'react';
import { tooltipProps } from '@/lib/ui/tooltip';
import styles from './patient-bulk-import-panel.module.css';

export function DiagnosisCodeChoice({ id, locked, options, selected, documentCode, documentSystem, chooseCode, children }: {
    id: string; locked: boolean; options: { code: string; title?: string | undefined | undefined }[]; selected?: string | undefined;
    documentCode?: string | undefined; documentSystem?: string | undefined; chooseCode: (code: string, system: string, selection?: string) => void; children?: ReactNode;
}) {
    const option = (key: string, label: string, code: string, system: string) => <label key={key} className={styles.choice}>
        <input {...tooltipProps('Scegli il codice da applicare')} type="radio" name={id + '-choice'} checked={selected === key} disabled={locked}
            onChange={() => chooseCode(code, system, key === 'document' ? key : undefined)} />
        <span>{label}</span></label>;
    return <fieldset className={styles.codeChoice}><legend>Codice da registrare</legend>
        {documentCode && option('document', `Codice del documento · ${documentCode} · ${documentSystem}`, documentCode, documentSystem ?? '')}
        {options.map(({ code, title }) => option(code, `Proposta ICD-11 · ${code}${title ? ' · ' + title : ''}`, code, 'ICD-11'))}
        {option('', 'Solo descrizione', '', '')}
        {children}
    </fieldset>;
}
