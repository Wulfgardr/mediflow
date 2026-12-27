'use client';

import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { UserPlus, UserRoundSearch, type LucideIcon } from 'lucide-react';
import type { ListedPatient } from '@/lib/agent-incoming';
import { AGENT_NAME_NEEDED, newAgentPatientBlock, type AgentPatientIdentity, type AgentRecipientChoice, type AgentVisitRecipient, type NewAgentPatientReview } from '@/lib/agent-visit-review';
import { findSpokenBirths, findTaxCodeNames, findTaxCodePassage, spokenPerson, type IdentityPassage, type WrittenTaxCode } from '@/lib/domain/documents/dossier-identity';
import { foldPatientName, isPatientNamesake, nameMatchesTaxCode, patientDisplayName, seenChart, taxCodeBirthDetails } from '@/lib/patient-identity';
import { getSissActionLabel } from '@/lib/siss-catalog';
import { useTerritorialPacks } from '@/lib/territorial-pack-client';
import surface from '@/components/record-surface.module.css';
import { Button } from '@/components/ui/button';
import { formatCountLabel } from '@/lib/format-count';
import { tooltipProps } from '@/lib/ui/tooltip';
import css from './da-decidere.module.css';

export function IslandHeader({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
    return <div className={surface.islandHeader}>
        <span className={surface.islandIcon} aria-hidden="true"><Icon size={15} /></span>
        {children}
    </div>;
}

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

const NAME_SEARCHES = [
    { portal: '', label: 'No, lo scrivo io' },
    { portal: 'fse.lookup', label: getSissActionLabel('fse.lookup') },
    { portal: 'sgdt.lookup', label: getSissActionLabel('sgdt.lookup') },
];
const focusSteps = (steps: HTMLElement | null) => steps?.focus();

function NameSearch(search: { id: string; disabled: boolean }) {
    const { lombardy, capability } = useTerritorialPacks();
    return lombardy ? <PortalSearch key={capability?.revision} {...search} />
        : <p className={css.correctionNote}>Chiedi nome e cognome al paziente o leggili su un suo documento.</p>;
}
function PortalSearch({ id, disabled }: { id: string; disabled: boolean }) {
    const [{ portal, confirmed }, setSearch] = useState({ portal: '', confirmed: false });
    return <>
        <fieldset className={css.statusChoice} disabled={disabled}>
            <legend>Vuoi cercare nome e cognome fuori da MediFlow?</legend>
            {NAME_SEARCHES.map(search => <label key={search.portal}>
                <input type="radio" name={`${id}-ricerca`} checked={portal === search.portal}
                    onChange={() => setSearch({ portal: search.portal, confirmed: false })} />
                {search.label}
            </label>)}
        </fieldset>
        {portal && (confirmed
            ? <p ref={focusSteps} tabIndex={-1} className={css.notice}>
                Apri {getSissActionLabel(portal)} con il tuo accesso, cerca questo codice fiscale e scrivi nome e cognome nei campi qui sopra.
                MediFlow apre il portale solo da una scheda già creata.
            </p> : <>
            <p id={`${id}-ricerca`} className={css.correctionNote}>La ricerca la fai tu nel portale: solo questo codice fiscale, solo nome e cognome per questa scheda.</p>
            <Button {...tooltipProps('Mostra come cercare, senza aprire il portale né copiare il codice')} variant="secondary" disabled={disabled}
                aria-describedby={`${id}-ricerca`} onClick={() => setSearch({ portal, confirmed: true })}>Confermo: mostra come cercare</Button>
        </>)}
    </>;
}

function TaxCodeReading({ id, code, birth, sources, identity, nameNeeded, onName, disabled, documentLabel }: {
    id: string; code: string; birth: NonNullable<ReturnType<typeof taxCodeBirthDetails>>; sources: NewAgentPatientReview['sources']; identity: AgentPatientIdentity;
    nameNeeded: boolean; onName(name: Pick<AgentPatientIdentity, 'firstName' | 'lastName'>): void; disabled: boolean; documentLabel(name: string): string;
}) {
    const names = useMemo(() => findTaxCodeNames(sources, code), [sources, code]);
    const passage = useMemo(() => findTaxCodePassage(sources, code), [sources, code]);
    const named = [identity.firstName, identity.lastName].every(name => name.trim());
    const mismatch = named && !nameMatchesTaxCode(identity, code);
    return <>
        <p className={css.correctionNote}>{birth.sex === 'M' ? 'Dal codice: uomo, nato il ' : 'Dal codice: donna, nata il '}
            {[birth.day, birth.month, birth.yearSuffix].map(part => String(part).padStart(2, '0')).join('/')}</p>
        {passage && <Passage passage={passage} label={documentLabel} />}
        <p role="status" className={css.identityStatus}>{names.length ? 'Nomi che corrispondono al codice' : 'Nessun nome trovato che corrisponda al codice.'}</p>
        {nameNeeded && !names.length && <NameSearch key={JSON.stringify([code, sources])} id={id} disabled={disabled} />}
        <ul className={css.identityOptions}>{names.map(({ firstName, lastName, passage: written }, index) => {
            const passageId = `${id}-nome-${index}`;
            return <li key={passageId}>
                <Button {...tooltipProps('Scrive questo nome nella nuova scheda')} variant="secondary" disabled={disabled} aria-describedby={passageId}
                    aria-pressed={identity.firstName === firstName && identity.lastName === lastName}
                    onClick={() => onName({ firstName, lastName })}>{patientDisplayName({ firstName, lastName })}</Button>
                <Passage id={passageId} passage={written} label={documentLabel} />
            </li>;
        })}</ul>
        <p role="status" className={mismatch ? css.itemBlocker : css.identityStatus}>{mismatch ? 'Nome e codice fiscale non coincidono: controlla.'
            : named && 'Il nome corrisponde al codice: verifica che sia il paziente.'}</p>
    </>;
}

type ShownChart = Omit<ListedPatient, 'birthDate' | 'birthYear'> & { birthDate?: Date | undefined; birthYear?: number | null | undefined };
const birthDay = ({ birthDate }: Pick<ShownChart, 'birthDate'>) => birthDate && new Date(birthDate).toLocaleDateString('it-IT', { timeZone: 'UTC' });

const visibleData = (patient: ShownChart) => JSON.stringify([patientDisplayName(patient), birthDay(patient), patient.birthYear, Boolean(patient.isArchived)]);
const looksLike = (patient: ShownChart) => (other: ListedPatient) => other.id !== patient.id && other.taxCode === patient.taxCode && visibleData(other) === visibleData(patient);

export function ChartDetails({ id, patient, patients }: { id: string; patient: ShownChart; patients: readonly ListedPatient[] }) {
    return <div id={id} className={css.identityPassage}>
        <strong className={css.chartName}>{patientDisplayName(patient)}</strong>
        <span className={css.correctionNote}>{[birthDay(patient), patient.birthYear && `anno stimato ${patient.birthYear}`,
            patient.taxCode || 'senza codice fiscale', patient.isArchived && 'archiviata'].filter(Boolean).join(' · ')}</span>
        {patients.some(looksLike(patient)) && <span className={css.itemBlocker}>Un’altra scheda ha gli stessi dati. Aprile entrambe per distinguerle.</span>}
    </div>;
}

export function NewChartDetails({ id, identity: { birthDate, ...identity } }: { id: string; identity: AgentPatientIdentity }) {
    return <ChartDetails id={id} patients={[]} patient={{ ...identity, id: '', version: 0, birthDate: birthDate ? new Date(birthDate) : undefined }} />;
}

function BirthFields({ id, sources, identity, onBirth, documentLabel }: {
    id: string; sources: NewAgentPatientReview['sources']; identity: AgentPatientIdentity; onBirth(birth: Pick<AgentPatientIdentity, 'birthDate' | 'birthYear'>): void; documentLabel(name: string): string;
}) {
    const births = useMemo(() => findSpokenBirths(sources), [sources]);
    return <>
        <label>Data di nascita
            <input type="date" className="mf-input" value={identity.birthDate ?? ''} onChange={event => onBirth({ birthDate: event.target.value, birthYear: undefined })} />
        </label>
        <label>Oppure anno stimato
            <input inputMode="numeric" className="mf-input" maxLength={4} value={identity.birthYear ?? ''} onChange={event => onBirth({ birthDate: undefined, birthYear: Number(event.target.value) || undefined })} />
        </label>
        <ul className={css.identityOptions} aria-label="Nascite lette">{births.map(({ passage, birthDate, birthYear }, index) => <li key={index}>
            <Button {...tooltipProps('Scrive questa nascita nella nuova scheda')} variant="secondary" aria-describedby={`${id}-nascita-${index}`}
                aria-pressed={identity.birthDate === birthDate && identity.birthYear === birthYear} onClick={() => onBirth({ birthDate, birthYear })}>
                {birthDate ? birthDay({ birthDate: new Date(birthDate) }) : `Anno ${birthYear}`}</Button>
            <Passage id={`${id}-nascita-${index}`} passage={passage} label={documentLabel} />
        </li>)}</ul>
    </>;
}

function ChartRow({ id, patient, patients, identity, onChange, children }: {
    id: string; patient: ListedPatient; patients: readonly ListedPatient[]; identity: AgentPatientIdentity; onChange(identity: AgentPatientIdentity): void; children: ReactNode;
}) {
    const detailsId = `${id}-simile-${patient.id}`, seen = seenChart(patient), declared = identity.namesakes ?? [];
    return <li>
        <ChartDetails id={detailsId} patient={patient} patients={patients} />
        {children}
        <Link {...tooltipProps('Apre la scheda del paziente')} href={`/patients/${patient.id}/modules`} className={surface.islandAction} aria-describedby={detailsId}>Apri scheda</Link>
        {sameCode(patient, identity) ? <span className={css.itemBlocker}>Ha lo stesso codice fiscale.</span> : isPatientNamesake(identity, patient) && <label>
            <input type="checkbox" aria-describedby={detailsId} checked={declared.includes(seen)}
                onChange={event => onChange({ ...identity, namesakes: event.target.checked ? [...declared, seen] : declared.filter(value => value !== seen) })} />
            È un’altra persona
        </label>}
    </li>;
}

const searchable = (value: string) => foldPatientName(value).split(/[^\p{L}\d]+/u).filter(Boolean);
export function findCharts(patients: readonly ListedPatient[], query: string): ListedPatient[] {
    const words = searchable(query);
    return words.length ? patients.filter(patient => {
        const written = searchable([patient.lastName, patient.firstName, birthDay(patient), patient.birthYear, patient.taxCode].join(' ')).join('');
        return words.every(word => written.includes(word));
    }) : [];
}
const SHOWN_CHARTS = 20;
export function listCharts(patients: readonly ListedPatient[], query: string, identity: AgentPatientIdentity) {
    const similar = similarCharts(patients, identity), found = findCharts(patients, query);
    const charts = [...new Set([...similar, ...found.slice(0, SHOWN_CHARTS)])], total = new Set([...similar, ...found]).size;
    return { charts, count: total > charts.length ? `Prime ${charts.length} schede su ${total}: aggiungi un’altra parola.`
        : total ? formatCountLabel(total, 'scheda', 'schede') : 'Nessuna scheda in questo ambulatorio' };
}

export function ChartOwner({ id, code: { taxCode, passage }, choice, onChoose, documentLabel }: {
    id: string; code: WrittenTaxCode; choice: AgentRecipientChoice; onChoose(choice: AgentRecipientChoice): void; documentLabel(name: string): string;
}) {
    const passageId = `${id}-${taxCode}`;
    return <>
        <Passage id={passageId} passage={passage} label={documentLabel} />
        <fieldset className={css.statusChoice} aria-describedby={passageId}>
            <legend>Di chi è {taxCode}?</legend>
            {([['patient', 'È del paziente'], ['other', 'È di un’altra persona']] as const).map(([owner, label]) => <label key={owner}>
                <input type="radio" name={passageId} checked={choice.owners[taxCode] === owner} onChange={() => onChoose({ chartId: '', owners: { ...choice.owners, [taxCode]: owner } })} />
                {label}
            </label>)}
        </fieldset>
    </>;
}

const NOBODY: AgentPatientIdentity = { taxCode: '', firstName: '', lastName: '' };
export function ChartChoice({ id, recipient: { choice, codes, names }, patients, identity = NOBODY, canCreate, onIdentity, onChoose, disabled, documentLabel }: {
    id: string; recipient: AgentVisitRecipient; patients: readonly ListedPatient[]; identity: AgentPatientIdentity | undefined; canCreate: boolean; disabled: boolean;
    onIdentity(identity: AgentPatientIdentity): void; onChoose(choice: AgentRecipientChoice): void; documentLabel(name: string): string;
}) {
    const [query, setQuery] = useState('');
    const [moved, setMoved] = useState(false);
    const choose = (chartId: string) => { setMoved(true); onChoose({ ...choice, chartId }); };
    const chosen = patients.find(patient => patient.id === choice.chartId);
    const { charts, count } = useMemo(() => listCharts(patients, query, identity), [patients, query, identity]);
    return <section className={surface.island} aria-labelledby={id}>
        <IslandHeader icon={UserRoundSearch}><h3 id={id}>Scheda del paziente</h3></IslandHeader>
        <fieldset className={css.chartChoice} disabled={disabled} aria-labelledby={id}>
            {codes.map(code => <ChartOwner key={code.taxCode} id={id} code={code} choice={choice} onChoose={onChoose} documentLabel={documentLabel} />)}
            {codes.every(({ taxCode }) => choice.owners[taxCode] === 'other') && (chosen ? <div className={css.chosenChart}>
                <ChartDetails id={`${id}-scelta`} patient={chosen} patients={patients} />
                <Button {...tooltipProps('Torna all’elenco delle schede')} autoFocus={moved} onFocus={() => setMoved(false)} variant="secondary" onClick={() => choose('')}>Cambia scheda</Button>
            </div> : <>
                <ul className={css.identityOptions} aria-label="Nomi letti">{names.map(({ name, passage }, index) => { const person = canCreate && spokenPerson({ name, passage }); return <li key={name}>
                    <Button {...tooltipProps('Cerca questo nome fra le schede')} variant="secondary" aria-describedby={`${id}-nome-${index}`} aria-pressed={query === name}
                        onClick={() => setQuery(name)}>{name}</Button>
                    <Passage id={`${id}-nome-${index}`} passage={passage} label={documentLabel} />
                    {person && <Button {...tooltipProps('Scrive nome e cognome nella nuova scheda')} variant="text" aria-describedby={`${id}-nome-${index}`}
                        onClick={() => { setQuery(name); onIdentity({ ...identity, ...person, namesakes: undefined }); }}>Usa per una nuova scheda</Button>}
                </li>; })}</ul>
                <label>Cerca fra le schede
                    <input autoFocus={moved} onFocus={() => setMoved(false)} type="search" className="mf-input" autoComplete="off" value={query} onChange={event => setQuery(event.target.value)} />
                </label>
                <p role="status" className={css.identityStatus}>{query.trim() && count}</p>
                <ul className={css.identityOptions} aria-label="Schede">{charts.map(patient => <ChartRow key={patient.id} id={id} patient={patient} patients={patients} identity={identity} onChange={onIdentity}>
                    {choice.owners[normalCode(patient.taxCode)] ? <span className={css.itemBlocker}>Hai indicato che il codice è di un’altra persona.</span>
                        : !patient.isArchived && <Button {...tooltipProps('Collega la visita a questa scheda')} variant="secondary" aria-describedby={`${id}-simile-${patient.id}`}
                            onClick={() => choose(patient.id)}>È questa persona</Button>}
                </ChartRow>)}</ul>
            </>)}
        </fieldset>
    </section>;
}

function samePersonHint(patient: ListedPatient, depositedCode: boolean, chosenCode: boolean) {
    if (!depositedCode || patient.taxCode) return `Se è la stessa persona, la visita non si collega: ${chosenCode ? 'hai indicato' : 'è stata depositata con'} un altro codice fiscale.`;
    return `Se è la stessa persona, ${patient.isArchived ? 'riattiva la scheda e scrivi il suo codice fiscale' : 'scrivi il codice fiscale nella sua scheda'}: la visita si collega da sola.`;
}

export function NewPatient({ id, review, patients, identity, blocked, onChange, disabled, documentLabel }: {
    id: string; review: NewAgentPatientReview; patients: readonly ListedPatient[]; identity: AgentPatientIdentity;
    blocked: boolean; onChange(identity: AgentPatientIdentity): void; disabled: boolean; documentLabel(name: string): string;
}) {
    const code = normalCode(identity.taxCode);
    const birth = code === review.physicianTaxCode ? null : taxCodeBirthDetails(code);
    const change = (fields: Partial<AgentPatientIdentity>) => onChange({ ...identity, namesakes: undefined, ...fields });
    const charts = similarCharts(patients, identity);
    return <section className={surface.island} aria-labelledby={id}>
        <IslandHeader icon={UserPlus}><h3 id={id}>Nuova scheda</h3></IslandHeader>
        <fieldset className={css.newPatient} disabled={disabled} aria-labelledby={id}>
            {([['taxCode', 'Codice fiscale', 16], ['firstName', 'Nome', 120], ['lastName', 'Cognome', 120]] as const).map(([field, label, maxLength]) => <label key={field}>{label}
                <input className="mf-input" value={identity[field]} maxLength={maxLength} onChange={event => change({ [field]: event.target.value })} />
            </label>)}
            {review.otherTaxCodes && (!birth || identity.birthDate || identity.birthYear) && <BirthFields id={id} sources={review.sources} identity={identity}
                onBirth={value => onChange({ ...identity, ...value })} documentLabel={documentLabel} />}
        </fieldset>
        {birth && <TaxCodeReading id={id} code={code} birth={birth} sources={review.sources} identity={identity} onName={change}
            nameNeeded={!blocked && (namesakeBlock(patients, identity) ?? newAgentPatientBlock(review, identity)) === AGENT_NAME_NEEDED} disabled={disabled} documentLabel={documentLabel} />}
        {charts.length > 0 && <fieldset className={css.namesakes} disabled={disabled}>
            <legend>Schede con un nome simile</legend>
            <ul className={css.identityOptions}>{charts.map(patient => <ChartRow key={patient.id} id={id} patient={patient} patients={patients} identity={identity} onChange={onChange}>
                <p className={css.correctionNote}>{samePersonHint(patient, birth !== null && code === review.proposed.taxCode, Boolean(review.otherTaxCodes))}</p>
            </ChartRow>)}</ul>
        </fieldset>}
    </section>;
}
