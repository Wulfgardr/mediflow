'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { UserPlus } from 'lucide-react';
import type { ListedPatient } from '@/lib/agent-incoming';
import type { AgentPatientIdentity, NewAgentPatientReview } from '@/lib/agent-visit-review';
import { findTaxCodeNames, findTaxCodePassage, type IdentityPassage } from '@/lib/domain/documents/dossier-identity';
import { isPatientNamesake, nameMatchesTaxCode, patientDisplayName, seenChart, taxCodeBirthDetails } from '@/lib/patient-identity';
import surface from '@/components/record-surface.module.css';
import { Button } from '@/components/ui/button';
import { tooltipProps } from '@/lib/ui/tooltip';
import css from './da-decidere.module.css';

const normalCode = (value: string) => value.trim().toUpperCase();
const sameCode = (patient: ListedPatient, identity: AgentPatientIdentity) => Boolean(patient.taxCode) && normalCode(patient.taxCode) === normalCode(identity.taxCode);
const similarCharts = (patients: readonly ListedPatient[], identity: AgentPatientIdentity) =>
    patients.filter(patient => sameCode(patient, identity) || isPatientNamesake(identity, patient));

export function namesakeBlock(patients: readonly ListedPatient[], identity: AgentPatientIdentity): string | undefined {
    const charts = similarCharts(patients, identity);
    if (charts.some(patient => sameCode(patient, identity))) return 'Il codice fiscale è già in un’altra scheda.';
    return charts.some(patient => !identity.namesakes?.includes(seenChart(patient))) ? 'Controlla le schede con un nome simile.' : undefined;
}

function Passage({ id, passage, label }: { id?: string; passage: IdentityPassage; label(name: string): string }) {
    return <div id={id} className={css.identityPassage}>
        <blockquote className={css.quote}>{passage.text}</blockquote>
        <span className={css.correctionNote}>{passage.document === null ? 'Trascrizione' : label(passage.document)}</span>
        {passage.relative && <strong className={css.itemBlocker}>La frase nomina un familiare o un accompagnatore.</strong>}
    </div>;
}

function TaxCodeReading({ id, code, birth, sources, identity, onName, disabled, documentLabel }: {
    id: string; code: string; birth: NonNullable<ReturnType<typeof taxCodeBirthDetails>>; sources: NewAgentPatientReview['sources']; identity: AgentPatientIdentity;
    onName(name: Pick<AgentPatientIdentity, 'firstName' | 'lastName'>): void; disabled: boolean; documentLabel(name: string): string;
}) {
    const names = useMemo(() => findTaxCodeNames(sources, code), [sources, code]);
    const passage = useMemo(() => findTaxCodePassage(sources, code), [sources, code]);
    const named = [identity.firstName, identity.lastName].every(name => name.trim());
    const mismatch = named && !nameMatchesTaxCode(identity, code);
    return <>
        <p className={css.correctionNote}>{birth.sex === 'M' ? 'Dal codice: uomo, nato il ' : 'Dal codice: donna, nata il '}
            {[birth.day, birth.month, birth.yearSuffix].map(part => String(part).padStart(2, '0')).join('/')}</p>
        {passage ? <Passage passage={passage} label={documentLabel} /> : <p className={css.correctionNote}>Il codice non è scritto nel dettato né nei documenti.</p>}
        <p role="status" className={css.identityStatus}>{names.length ? 'Nomi che corrispondono al codice' : 'Nel dettato e nei documenti non c’è un nome che corrisponde al codice.'}</p>
        {names.length > 0 && <ul className={css.identityOptions}>{names.map(({ firstName, lastName, passage: written }, index) => {
            const passageId = `${id}-nome-${index}`;
            return <li key={passageId}>
                <Button {...tooltipProps('Scrive questo nome nella nuova scheda')} variant="secondary" disabled={disabled} aria-describedby={passageId}
                    aria-pressed={identity.firstName === firstName && identity.lastName === lastName}
                    onClick={() => onName({ firstName, lastName })}>{patientDisplayName({ firstName, lastName })}</Button>
                <Passage id={passageId} passage={written} label={documentLabel} />
            </li>;
        })}</ul>}
        <p role="status" className={mismatch ? css.itemBlocker : css.identityStatus}>{mismatch ? 'Nome e codice fiscale non coincidono: controlla.'
            : named && 'Il nome corrisponde al codice: verifica che sia il paziente.'}</p>
    </>;
}

function samePersonHint(patient: ListedPatient, depositedCode: boolean) {
    if (!depositedCode || patient.taxCode) return 'Se è la stessa persona, la visita non si collega: è stata depositata con un altro codice fiscale.';
    return `Se è la stessa persona, ${patient.isArchived ? 'riattiva la scheda e scrivi il suo codice fiscale' : 'scrivi il codice fiscale nella sua scheda'}: la visita si collega da sola.`;
}

export function NewPatient({ id, review, patients, identity, onChange, disabled, documentLabel }: {
    id: string; review: NewAgentPatientReview; patients: readonly ListedPatient[]; identity: AgentPatientIdentity;
    onChange(identity: AgentPatientIdentity): void; disabled: boolean; documentLabel(name: string): string;
}) {
    const code = normalCode(identity.taxCode);
    const birth = code === review.physicianTaxCode ? null : taxCodeBirthDetails(code);
    const change = (fields: Partial<AgentPatientIdentity>) => onChange({ ...identity, namesakes: undefined, ...fields });
    const charts = similarCharts(patients, identity);
    const declared = identity.namesakes ?? [];
    return <section className={surface.island} aria-labelledby={id}>
        <div className={surface.islandHeader}>
            <span className={surface.islandIcon} aria-hidden="true"><UserPlus size={15} /></span>
            <h3 id={id}>Nuova scheda</h3>
        </div>
        <fieldset className={css.newPatient} disabled={disabled} aria-labelledby={id}>
            {([['taxCode', 'Codice fiscale', 16], ['firstName', 'Nome', 120], ['lastName', 'Cognome', 120]] as const).map(([field, label, maxLength]) => <label key={field}>{label}
                <input className="mf-input" value={identity[field]} maxLength={maxLength} onChange={event => change({ [field]: event.target.value })} />
            </label>)}
        </fieldset>
        {birth && <TaxCodeReading id={id} code={code} birth={birth} sources={review.sources} identity={identity} onName={change} disabled={disabled} documentLabel={documentLabel} />}
        {charts.length > 0 && <fieldset className={css.namesakes} disabled={disabled}>
            <legend>Schede con un nome simile</legend>
            <ul className={css.identityOptions}>{charts.map(patient => {
                const detailsId = `${id}-simile-${patient.id}`, seen = seenChart(patient);
                return <li key={patient.id}>
                    <div id={detailsId} className={css.identityPassage}>
                        <strong>{patientDisplayName(patient)}</strong>
                        <span className={css.correctionNote}>{[patient.birthDate && new Date(patient.birthDate).toLocaleDateString('it-IT', { timeZone: 'UTC' }),
                            patient.birthYear && `anno stimato ${patient.birthYear}`, patient.taxCode || 'senza codice fiscale', patient.isArchived && 'archiviata'].filter(Boolean).join(' · ')}</span>
                    </div>
                    <Link {...tooltipProps('Apre la scheda con il nome simile')} href={`/patients/${patient.id}/modules`} className={surface.islandAction} aria-describedby={detailsId}>Apri scheda</Link>
                    {sameCode(patient, identity) ? <span className={css.itemBlocker}>Ha lo stesso codice fiscale.</span> : <label>
                        <input type="checkbox" aria-describedby={detailsId} checked={declared.includes(seen)}
                            onChange={event => onChange({ ...identity, namesakes: event.target.checked ? [...declared, seen] : declared.filter(value => value !== seen) })} />
                        È un’altra persona
                    </label>}
                    <p className={css.correctionNote}>{samePersonHint(patient, birth !== null && code === review.proposed.taxCode)}</p>
                </li>;
            })}</ul>
        </fieldset>}
    </section>;
}
