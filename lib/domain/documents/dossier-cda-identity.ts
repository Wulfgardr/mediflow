import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';
import { patientNameWords, type DossierIdentityEvaluation, type DossierPatientIdentity, type DossierTaxCodeEvidence } from './dossier-import';
import type { DossierCda } from './pdf-cda-source';

const FISCAL_CODE_AUTHORITIES = new Set(['2.16.840.1.113883.2.9.4.3.2', '2.16.840.1.113883.2.9.2.4.3.2']);
const normalizedCode = (value: string) => value.trim().toUpperCase();

type Patient = DossierPatientIdentity & { birthDate?: string };
type Source = { cda?: DossierCda; taxCodes: readonly DossierTaxCodeEvidence[]; patientNames?: ReadonlyArray<readonly string[]> };

function cdaTaxCodes(cda: DossierCda | undefined): string[] {
    return cda?.status === 'structured' ? [...new Set(cda.patient.identifiers
        .filter(({ root }) => FISCAL_CODE_AUTHORITIES.has(root))
        .map(({ extension }) => normalizedCode(extension)))] : [];
}

export function withCdaTaxCodes(cda: DossierCda | undefined, textCodes: DossierTaxCodeEvidence[]): DossierTaxCodeEvidence[] {
    return [...textCodes, ...cdaTaxCodes(cda).map((value): DossierTaxCodeEvidence => ({
        value, role: 'patient_cf', checksumValid: isValidItalianTaxCodeChecksum(value),
    }))];
}

const exactName = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && [...left].sort().join(' ') === [...right].sort().join(' ');

export function cdaIdentityBlock(sources: readonly Source[], patients: readonly Patient[], linkedId: string | null, physicianTaxCode?: string | null): DossierIdentityEvaluation | null {
    const linked = linkedId ? patients.find(({ id }) => id === linkedId) : undefined;
    function block(message: string, documentPatientCodes: string[] = [], status: 'discordant' | 'mixed' = 'discordant'): DossierIdentityEvaluation {
        return { status, blocking: true, confirmationRequired: true, documentPatientCodes, candidatePatientIds: [], message };
    }
    for (const { cda, taxCodes, patientNames } of sources) {
        if (!cda) continue;
        if (cda.status === 'abstained') return block('Il CDA2 richiede una verifica dell’originale.');
        const codes = cdaTaxCodes(cda);
        const [code] = codes;
        if (codes.length !== 1 || !code || !isValidItalianTaxCodeChecksum(code) || normalizedCode(physicianTaxCode ?? '') === code) {
            return block('Nel CDA2 serve un solo codice fiscale valido del paziente.', codes, 'mixed');
        }
        const { firstName, lastName, birthTime } = cda.patient;
        const names = firstName && lastName ? patientNameWords({ firstName, lastName }) : [];
        const foreignTextCode = taxCodes.some((item) => item.role === 'patient_cf' && normalizedCode(item.value) !== code);
        const foreignTextName = names.length > 0 && patientNames?.some((name) => !exactName(name, names));
        if (foreignTextCode || foreignTextName) return block('PDF e CDA2 indicano pazienti diversi.', codes);
        if (patients.filter((patient) => normalizedCode(patient.taxCode) === code).length > 1) {
            return block('Più schede hanno il codice fiscale indicato nel CDA2.', codes, 'mixed');
        }
        if (!linkedId) continue;
        const birthDate = birthTime?.match(/^\d{8}(?=\d{0,6}(?:[+-]\d{4})?$)/u)?.[0];
        if (!linked || normalizedCode(linked.taxCode) !== code
            || names.length > 0 && !exactName(patientNameWords(linked), names)
            || birthDate && linked.birthDate && linked.birthDate.replaceAll('-', '') !== birthDate) {
            return block('I dati del paziente nel CDA2 non corrispondono alla scheda scelta.', codes);
        }
    }
    return null;
}
