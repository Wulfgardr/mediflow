'use client';

import {useRef, useState, type RefObject} from 'react';
import {Check, Copy} from 'lucide-react';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import styles from './patient-header.module.css';
import { IDENTIFIER_LABELS } from '@/lib/patient-identity';

export type PatientHeaderDetails = {
    sexLabel?: string;
    ageLabel?: string;
    birthDateLabel?: string;
    taxCode?: string;
    /** Nome breve dell'identificativo mostrato accanto al valore (es. «CF», «STP»). */
    identifierLabel?: string;
    identifierAbsent?: boolean;
    allergies?: readonly string[];
    allergiesUnavailable?: boolean;
    exemptions?: readonly string[] | null;
    adi?: boolean;
};

export function PatientHeaderIdentity({name,details,titleRef}: {
    name: string; details: PatientHeaderDetails; titleRef?: RefObject<HTMLHeadingElement | null>;
}) {
    const hasDetails = details.sexLabel || details.ageLabel || details.birthDateLabel || details.identifierAbsent || details.exemptions === null || details.exemptions?.length;
    return <div className={styles.identity}>
        <div className={styles.nameRow}>
            <h1 ref={titleRef} tabIndex={-1} className="type-person"><PrivacyBlur>{name}</PrivacyBlur></h1>
            {details.taxCode ? <CopyableIdentifier label={details.identifierLabel ?? 'CF'} value={details.taxCode} /> : null}
        </div>
        {hasDetails ? <p className={styles.details}>
            {details.ageLabel ? <PrivacyBlur>{details.ageLabel}</PrivacyBlur> : null}
            {details.sexLabel ? <PrivacyBlur>{details.sexLabel}</PrivacyBlur> : null}
            {details.birthDateLabel ? <PrivacyBlur>Nascita {details.birthDateLabel}</PrivacyBlur> : null}
            {!details.taxCode && details.identifierAbsent ? <span>{IDENTIFIER_LABELS.none}</span> : null}
            {details.exemptions === null ? <span>Esenzioni non leggibili</span> : null}
            {details.exemptions?.length ? <span>Esenzioni <PrivacyBlur>{details.exemptions.join(', ')}</PrivacyBlur></span> : null}
        </p> : null}
        <div className={styles.alerts}><PatientHeaderAllergies details={details} />
            {details.adi ? <PrivacyBlur className={styles.adi}>ADI attiva</PrivacyBlur> : null}
        </div>
    </div>;
}

type CopyOutcome = 'idle' | 'copied' | 'failed';
const copyFeedback: Record<CopyOutcome, string> = { idle: '', copied: 'Copiato', failed: 'Copia non riuscita' };

function CopyableIdentifier({label, value}: {label: string; value: string}) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode ?? false;
    const [outcome, setOutcome] = useState<CopyOutcome>('idle');
    const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const spoken = label === 'CF' ? 'codice fiscale' : label;
    const copy = async () => {
        clearTimeout(reset.current);
        const next: CopyOutcome = await navigator.clipboard?.writeText(value).then(() => 'copied' as const, () => 'failed' as const) ?? 'failed';
        setOutcome(next);
        reset.current = setTimeout(() => setOutcome('idle'), 1800);
    };
    const Icon = outcome === 'copied' ? Check : Copy;
    return <span className={styles.identifierGroup}>
        <button type="button" className={styles.identifier} data-copied={outcome === 'copied' || undefined} onClick={copy}
            aria-label={isPrivacyMode ? `Copia ${spoken}` : `Copia ${spoken} ${value}`}
            {...tooltipProps(outcome === 'copied' ? `${spoken.charAt(0).toUpperCase()}${spoken.slice(1)} copiato` : `Copia ${spoken} negli appunti`)}>
            <abbr className={styles.identifierLabel}>{label}</abbr>
            <PrivacyBlur className="type-code">{value}</PrivacyBlur>
            <Icon size={13} aria-hidden="true" className={styles.identifierIcon} />
        </button>
        <span role="status" className={styles.identifierStatus}>{copyFeedback[outcome]}</span>
    </span>;
}

export function PatientHeaderAllergies({ details }: { details: PatientHeaderDetails }) {
    return <>
        {details.allergies?.length ? <ul className={styles.allergies} aria-label="Allergie">
            {details.allergies.map(allergy => <li key={allergy} className={styles.allergy}>
                <span aria-hidden="true">▲ </span>Allergia: <PrivacyBlur>{allergy}</PrivacyBlur>
            </li>)}
        </ul> : <p className={styles.details}>{details.allergiesUnavailable ? 'Allergie: dato non disponibile' : 'Allergie: nessuna registrata'}</p>}
    </>;
}
