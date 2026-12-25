'use client';

import { attestationLabel } from '@/lib/clinical-attestation';
import { patientDisplayName, taxCodeBirthDetails } from '@/lib/patient-identity';

import { ViewState } from '@/components/ui/view-state';
import type { ReactNode } from 'react';

import disclosure from '@/components/patient-disclosure.module.css';
import PrivacyBlur from '@/components/privacy-blur';
import type { Diagnosis, Patient } from '@/lib/db';
import { readEncryptedList } from '@/lib/encrypted-list';
import { allergyDetail, patientAllergiesSchema } from '@/lib/patient-allergies';

interface PatientExemptionLensItem {
    code: string;
    description?: string;
}

interface PatientIdentityLensProps {
    domain: 'anagrafica' | 'clinica' | 'amministrazione';
    patient: Patient;
    ageLabel: string;
    birthDateLabel: string;
    diagnoses: Diagnosis[];
    exemptions: string[];
    exemptionDetails?: PatientExemptionLensItem[];
}

function diagnosisSystemLabel(system?: string) {
    const normalized = system?.trim().toUpperCase();
    if (!normalized) return 'Codice';
    if (normalized.startsWith('ICD-11') || normalized === 'ICD11') return 'ICD-11';
    if (normalized.startsWith('ICD-10') || normalized === 'ICD10') return 'ICD-10';
    if (normalized.startsWith('ICD-9') || normalized === 'ICD9' || normalized === 'ICD-9-CM') return 'ICD-9';
    return normalized;
}

function Records({ id, title, items, empty }: { id: string; title: string; items: { name: string; details: (string | undefined)[] }[] | null; empty: ReactNode }) {
    return <section aria-labelledby={id}>
        <h2 id={id}>{title} {items ? <span className={disclosure.count}>{items.length}</span> : null}</h2>
        {!items ? <p>{title} non leggibili.</p> : items.length ? <ul className={disclosure.records} aria-label={`${title} registrate`}>
            {items.map(({ name, details }, index) => <li key={`${name}-${index}`}>
                <strong><PrivacyBlur>{name}</PrivacyBlur></strong>
                {details.filter(Boolean).map(detail => <span key={detail}><PrivacyBlur>{detail}</PrivacyBlur></span>)}
            </li>)}
        </ul> : empty}
    </section>;
}

export function PatientIdentityLens({
    domain,
    patient,
    ageLabel,
    birthDateLabel,
    diagnoses,
    exemptions,
    exemptionDetails = [],
}: PatientIdentityLensProps) {
    const birth = (patient.identifierType ?? 'cf') === 'cf' ? taxCodeBirthDetails(patient.taxCode) : null;
    /* WUL-678: normalize both lookup sides, preserving the original exemption contract. */
    const detailByCode = new Map(exemptionDetails.map((item) => [item.code.trim().toUpperCase(), item.description?.trim()]));
    const allergies = patientAllergiesSchema.safeParse(patient.allergies ?? []);
    return (
        <div className={disclosure.identity}>
            {domain === 'anagrafica' ? <section aria-label="Dati anagrafici">
                <dl className={disclosure.facts}>
                    <div><dt>Nome e cognome</dt><dd><PrivacyBlur>{patientDisplayName(patient, 'given-first') || 'Da completare'}</PrivacyBlur></dd></div>
                    <div><dt>Codice fiscale</dt><dd><PrivacyBlur intensity="sm">{patient.taxCode || 'Non registrato'}</PrivacyBlur></dd></div>
                    {birth && <div><dt>Sesso nel codice fiscale</dt><dd><PrivacyBlur>{birth.sex}</PrivacyBlur></dd></div>}
                    <div><dt>Data di nascita</dt><dd><PrivacyBlur>{birthDateLabel} · {ageLabel}</PrivacyBlur></dd></div>
                    <div><dt>Telefono</dt><dd><PrivacyBlur intensity="sm">{patient.phone || 'Non registrato'}</PrivacyBlur></dd></div>
                    <div><dt>Indirizzo</dt><dd><PrivacyBlur intensity="sm">{patient.address || 'Non registrato'}</PrivacyBlur></dd></div>
                </dl>
            </section> : null}
            {domain === 'clinica' ? <>
                <Records id="patient-allergies-title" title="Allergie" empty={<p>Allergie non registrate.</p>}
                    items={allergies.success ? allergies.data.map(allergy => ({ name: allergy.substance, details: [allergyDetail(allergy)] })) : null} />
                <Records id="patient-clinical-title" title="Diagnosi" empty={<ViewState state="empty" title="Nessuna diagnosi registrata." />}
                    items={readEncryptedList(patient.diagnoses) && diagnoses.map(diagnosis => ({ name: diagnosis.description || diagnosis.code,
                        details: [attestationLabel(diagnosis.attestation), diagnosis.code ? `${diagnosis.code} · ${diagnosisSystemLabel(diagnosis.system)}` : 'Diagnosi non codificata'] }))} />
            </> : null}
            {domain === 'amministrazione' ? <Records id="patient-administration-title" title="Esenzioni" empty={<p>Nessuna esenzione registrata.</p>}
                items={!readEncryptedList(patient.exemptions) || (!exemptions.length && !readEncryptedList(patient.exemptionDetails)) ? null
                    : exemptions.map(code => ({ name: code.trim().toUpperCase(), details: [detailByCode.get(code.trim().toUpperCase()) || 'Esenzione registrata nel profilo paziente.'] }))} /> : null}
        </div>
    );
}
