import { withCdaTaxCodes } from './dossier-cda-identity';
import { collectDossierPatientNames, collectDossierTaxCodes, excludedProfessionalCode, type DossierHostExtraction, type DossierTaxCodeEvidence } from './dossier-import';
import { cdaForDossier } from './pdf-cda-source';
import { readDossierStepMap, type DossierStepPage } from './dossier-step-map';

export type DossierOriginEvidence = Readonly<{
    sourceSha256: string;
    origin: 'internal';
    lifecycle: 'draft' | 'final';
}>;

export type DossierSeparationReceipt = Readonly<{
    parentSha256: string;
    parentPages: readonly number[];
    confirmedAt: string;
}>;

export type DossierPageAssignment = Readonly<{ patientCode: string; pages: readonly number[] }>;

export type DossierUnverifiedIdentity = Readonly<{ status: 'unverified'; code: 'identity_unreadable' }>;

const UNVERIFIED_IDENTITY: DossierUnverifiedIdentity = { status: 'unverified', code: 'identity_unreadable' };

export type DossierAdmission =
    | { status: 'admitted' }
    | DossierUnverifiedIdentity
    | { status: 'excluded'; code: 'internal_draft' }
    | { status: 'blocked'; code: 'source_changed' | 'admission_unavailable' | 'identity_conflict' | 'physician_profile_required' | 'separation_identity' | 'shared_page' | 'separate_originals_required' }
    | { status: 'blocked'; code: 'separation_required'; assignments: readonly DossierPageAssignment[] };

export const DOSSIER_ADMISSION_LABEL = {
    internal_draft: 'Bozza interna esclusa. La provenienza è stata verificata.',
    source_changed: 'Il file è cambiato dopo la lettura. Selezionalo di nuovo.',
    admission_unavailable: 'Verifica del documento non disponibile. Riprova.',
    identity_unreadable: 'Identità dell’assistito non leggibile.',
    identity_conflict: 'L’identità dell’assistito è incerta o discordante. Carica originali distinti se il documento riguarda più persone.',
    physician_profile_required: 'Manca il tuo codice fiscale nel Profilo. Inseriscilo per verificare il prescrittore e ripeti la lettura.',
    separation_identity: 'Ogni originale separato deve identificare una sola scheda. Verifica le anagrafiche.',
    shared_page: 'Una pagina riguarda più assistiti. Carica originali distinti.',
    separate_originals_required: 'Il documento riguarda più assistiti. Carica originali distinti per ciascuno.',
    separation_required: 'Il documento riguarda più assistiti. Verifica a chi appartengono le pagine e conferma la separazione.',
} satisfies Record<Exclude<DossierAdmission, { status: 'admitted' }>['code'], string>;

const SUBJECT = String.raw`(?:paziente|assistit[oa]|cittadin[oa]|intestatari[oa])`;
const OTHER_PERSON = String.raw`(?:medico(?:[ \t]+(?:prescrittore|refertante))?|prescrittore|specialista|familiare|caregiver|delegat[oa]|genitore|madre|padre|figli[oa]|coniug[ei]|tutore|accompagnat(?:ore|rice))`;
const CF = String.raw`(?:codice[ \t]+fiscale|c\.?[ \t]*f\.?)`;
const CODE = String.raw`(?:(?:STP|ENI)\d{13}|[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z])`;
const BARCODE_FIELD = new RegExp(String.raw`^\s*(?:codice[ \t]+a[ \t]+barre|barcode)[ \t]*[:=]?[ \t]*(${CODE})?\s*$`, 'iu');
const NAME_FIELD = /^(?:nominativo|nome(?: e cognome)?|cognome(?: e nome)?)\s*[:.]\s*\S/iu;
const STAMP_CUE = /^(?:timbro|firma)(?: del medico)?\s*:\s*(?:dott|medico|prescrittore)/imu;
const INLINE_SUBJECT_CF = new RegExp(String.raw`^${SUBJECT}[ \t]*:[ \t]*.{0,100}?\b${CF}[ \t]*[:=]?[ \t]*(${CODE})\b`, 'iu');
const BARE_CODE = new RegExp(String.raw`^${CODE}$`, 'iu');
const HEADING = new RegExp(String.raw`^(?:dati(?:[ \t]+anagrafici)?[ \t]+(?:dell['’][ \t]*|del(?:la|lo)?[ \t]+))?(${SUBJECT}|${OTHER_PERSON})(?:[ \t]*:[ \t]*(.*))?$`, 'iu');
const CODE_FIELD = new RegExp(String.raw`^${CF}(?:[ \t]+(?:dell['’][ \t]*|del(?:la|lo)?[ \t]+)?(${SUBJECT}|${OTHER_PERSON}))?[ \t]*[:=]?[ \t]*(${CODE})?$`, 'iu');
const ROLE_VALUE = new RegExp(String.raw`^(${SUBJECT}|${OTHER_PERSON})[ \t]*[:=]?[ \t]+(${CODE})$`, 'iu');
const INLINE_FIELD = new RegExp(String.raw`(\b${CODE}\b)[ \t|;]+(?=(?:${CF}|(?:${SUBJECT}|${OTHER_PERSON})[ \t:,-]+${CF})\b)`, 'giu');
const NAMED_SUBJECT = new RegExp(String.raw`^${SUBJECT}$`, 'iu');
const NAME_ROW = /^\p{Lu}[\p{L}'’.-]+(?:[ \t]+\p{Lu}[\p{L}'’.-]+){1,6}$/u;

const SSN_ADDRESS = new RegExp(String.raw`^indirizzo[ \t]*:[^*\r\n]*\*${CODE}\*$`, 'iu');

function roleText(text: string): string {
    const lines = text.replace(INLINE_FIELD, '$1\n').split(/\r?\n/u)
        .map(line => line.trim().replace(/\u00a0/gu, ' '))
        .map(line => SSN_ADDRESS.test(line) ? line : line.replace(/^[\s#>*_]+|[*_]+$/gu, '').trim());
    let role: string | undefined;
    const projected: string[] = [];
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const next = lines[index + 1] ?? '';
        const barcode = BARCODE_FIELD.exec(line);
        if (barcode) {
            const followingCode = !barcode[1] && BARE_CODE.test(next);
            const value = barcode[1] ?? (followingCode ? next : '');
            if (value) projected.push(`Barcode: ${value}`);
            if (followingCode) index += 1;
            role = undefined;
            continue;
        }
        const field = CODE_FIELD.exec(line);
        const roleValue = ROLE_VALUE.exec(line);
        if (roleValue) {
            projected.push(`Codice fiscale del ${roleValue[1]}: ${roleValue[2]}`);
            role = undefined;
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading) {
            role = heading[1];
            if (!heading[2] && NAMED_SUBJECT.test(role) && NAME_ROW.test(next) && !CODE_FIELD.test(next)) {
                projected.push(`${role}: ${next}`);
                index += 1;
            } else projected.push(line);
        } else if (field) {
            const followingCode = !field[2] && BARE_CODE.test(next);
            const value = field[2] ?? (followingCode ? next : '');
            const owner = field[1] ?? role;
            if (value && owner) {
                projected.push(`Codice fiscale del ${owner}: ${value}`);
                if (followingCode) index += 1;
            } else if (followingCode) {
                projected.push(`${line}: ${next}`);
                index += 1;
            } else projected.push(line);
            role = undefined;
        } else if (role && NAME_FIELD.test(line)) {
            if (NAMED_SUBJECT.test(role)) projected.push(line);
        } else {
            projected.push(line);
            role = undefined;
        }
    }
    const labelled = new Set(projected.flatMap(line => {
        const field = CODE_FIELD.exec(line);
        return field?.[1] && field[2] ? [field[2].toUpperCase()] : [];
    }));
    return projected.filter(line => {
        const value = BARCODE_FIELD.exec(line)?.[1];
        return !value || !labelled.has(value.toUpperCase());
    }).join('\n');
}

function pageIdentityText(page: DossierStepPage): string {
    const rows: { top: number; height: number; parts: { left: number; text: string }[] }[] = [];
    const unlocated: string[] = [];
    for (const { text, bounds } of page.steps) {
        if (!bounds) { unlocated.push(text); continue; }
        const { x, y, height } = bounds;
        const row = rows.find(row => Math.min(row.top + row.height, y + height) - Math.max(row.top, y)
            >= Math.min(row.height, height) * 0.6 && Math.max(row.height, height) <= Math.min(row.height, height) * 2);
        if (row) row.parts.push({ left: x, text });
        else rows.push({ top: y, height, parts: [{ left: x, text }] });
    }
    rows.sort((a, b) => a.top - b.top);
    const located = rows.flatMap((row, index) => {
        const previous = rows[index - 1];
        const fields: string[] = [];
        const remaining = row.parts.sort((a, b) => a.left - b.left).filter(part => {
            if (!BARE_CODE.test(part.text.trim()) || !previous || row.top - previous.top > 2.5 * Math.max(row.height, previous.height)) return true;
            const aligned = previous.parts.filter(label => Math.abs(part.left - label.left) <= previous.height * 0.6);
            const [label] = aligned;
            if (aligned.length !== 1) return true;
            const field = CODE_FIELD.exec(label.text.trim());
            const heading = HEADING.exec(label.text.trim());
            const owner = field && !field[2] ? field[1] : heading && !heading[2] ? heading[1] : undefined;
            if (!owner) return true;
            fields.push(`Codice fiscale del ${owner}: ${part.text.trim()}`);
            return false;
        });
        return [remaining.map(part => part.text).join(' '), ...fields];
    });
    return roleText([...located, '', ...unlocated].join('\n'));
}

function printedPatientCodes(text: string): Set<string> {
    const result = new Set<string>();
    for (const line of text.split('\n')) {
        const field = CODE_FIELD.exec(line);
        const value = field?.[1] && NAMED_SUBJECT.test(field[1]) ? field[2] : INLINE_SUBJECT_CF.exec(line)?.[1];
        if (value) result.add(value.toUpperCase());
    }
    return result;
}

function distinctNames(text: string): Set<string> {
    return new Set(collectDossierPatientNames(text, true).map(name => name.toSorted().join(' ')));
}

function certainRole(code: DossierTaxCodeEvidence) {
    return code.role === 'patient_cf' || code.role === 'secondary_cf' || excludedProfessionalCode(code);
}

function asIdentityEvidence(layout: string, raw?: string) {
    const positioned = collectDossierTaxCodes(layout);
    const resolved = new Set(positioned.filter(certainRole).map(code => code.value));
    const remaining = raw === undefined ? [] : collectDossierTaxCodes(roleText(raw)).filter(code => !resolved.has(code.value));
    return [...positioned.filter(code => certainRole(code) || !remaining.some(other => other.value === code.value && certainRole(other))), ...remaining];
}

const isSubjectCandidate = (code: DossierTaxCodeEvidence, physicianCode: string) =>
    code.role === 'patient_cf' || (code.checksumValid && code.role !== 'secondary_cf'
        && !excludedProfessionalCode(code) && code.value !== physicianCode);

export function dossierIdentityText(host: DossierHostExtraction, sha256: string): string {
    if (host.status !== 'extracted') return '';
    const raw = roleText(host.markdown);
    const map = readDossierStepMap(host.stepMap, sha256);
    if (map?.kind !== 'paged' || map.coverage === 'partial') return raw;
    const mapped = map.pages.map(pageIdentityText).join('\n\f\n');
    const mappedCodes = new Set(collectDossierTaxCodes(mapped).map(code => code.value));
    const mappedNames = distinctNames(mapped);
    return collectDossierTaxCodes(raw).every(code => mappedCodes.has(code.value))
        && [...distinctNames(raw)].every(name => mappedNames.has(name)) ? mapped : raw;
}

function pageIdentities(page: DossierStepPage, physicianCode: string) {
    const text = pageIdentityText(page);
    const raw = page.steps.map(step => step.text).join('\n');
    const codes = asIdentityEvidence(text, raw);
    return {
        page: page.page,
        codes,
        candidates: new Set(codes.filter(code => isSubjectCandidate(code, physicianCode)).map(code => code.value)),
        names: new Set([...distinctNames(text), ...distinctNames(roleText(raw))]),
        printed: printedPatientCodes(text),
    };
}

export function dossierSeparatedPageMatches(page: DossierStepPage, patientCode: string, physicianCode: string | null) {
    const { candidates, codes, printed } = pageIdentities(page, physicianCode?.trim().toUpperCase() ?? '');
    return page.coverage !== 'partial' && page.steps.length > 0 && page.steps.every(step => step.id.includes(':ocr:'))
        && candidates.size === 1 && printed.has(patientCode) && codes.some(code => code.value === patientCode && code.checksumValid && code.role === 'patient_cf');
}

export function evaluateDossierAdmission(host: DossierHostExtraction, sha256: string, fileName: string,
    physicianTaxCode?: string | null): DossierAdmission {
    if (host.originEvidence?.sourceSha256 === sha256 && host.originEvidence.origin === 'internal'
        && host.originEvidence.lifecycle === 'draft') return { status: 'excluded', code: 'internal_draft' };

    if (host.status === 'failed' && host.detail === 'admission_unavailable') return { status: 'blocked', code: 'admission_unavailable' };
    const text = host.status === 'extracted' ? roleText(host.markdown) : '';
    const cda = cdaForDossier(host.cda, sha256, fileName, text);
    if (cda?.status === 'abstained' && (cda.reason === 'ambiguous_identity' || cda.reason === 'discordant_identity')) {
        return { status: 'blocked', code: 'identity_conflict' };
    }
    const pagedSource = /\.(?:pdf|png|jpe?g|tiff?|webp|heic)$/iu.test(fileName) || host.stepMap?.kind === 'paged' || host.stepMap?.kind === 'unavailable';
    if (host.status === 'failed' && (pagedSource || host.detail === 'image_or_scan' || host.detail === 'resource_limit' || host.detail === 'incomplete_document')) {
        return UNVERIFIED_IDENTITY;
    }
    const physicianCode = physicianTaxCode?.trim().toUpperCase() ?? '';
    const map = readDossierStepMap(host.stepMap, sha256);
    const pages = map?.kind === 'paged' ? map.pages.map(page => pageIdentities(page, physicianCode)) : [];
    const mappedRoles = new Set(pages.flatMap(page => page.codes.filter(certainRole).map(code => code.value)));
    const printed = printedPatientCodes(text);
    const documentCodes = withCdaTaxCodes(cda, collectDossierTaxCodes(text)
        .filter(code => !mappedRoles.has(code.value) || (code.role === 'patient_cf' && printed.has(code.value))));
    const outOfMap = new Set(documentCodes.filter(code => isSubjectCandidate(code, physicianCode)).map(code => code.value));
    const candidates = new Set([...outOfMap, ...pages.flatMap(page => [...page.candidates])]);
    const names = new Set([...distinctNames(text), ...pages.flatMap(page => [...page.names])]);
    if (pages.some(page => page.printed.size > 1 || page.names.size > 1)) return { status: 'blocked', code: 'shared_page' };
    const codedNames = new Set(pages.filter(page => page.candidates.size > 0).flatMap(page => [...page.names]));
    if (candidates.size && pages.some(page => !page.candidates.size && [...page.names].some(name => !codedNames.has(name)))) {
        return { status: 'blocked', code: 'identity_conflict' };
    }
    if (candidates.size < 2 && names.size < 2) {
        if (map?.kind === 'unavailable' || (map?.kind === 'paged' && map.coverage === 'partial')) {
            return UNVERIFIED_IDENTITY;
        }
        return { status: 'admitted' };
    }
    const documentedSubjects = new Set([...documentCodes, ...pages.flatMap(page => page.codes)]
        .filter(code => code.role === 'patient_cf' && code.checksumValid).map(code => code.value));
    if (documentedSubjects.size < 2 && names.size < 2) {
        return { status: 'blocked', code: !physicianCode && STAMP_CUE.test(text) ? 'physician_profile_required' : 'identity_conflict' };
    }
    if (cda || map?.kind !== 'paged' || map.coverage === 'partial') {
        return { status: 'blocked', code: 'separate_originals_required' };
    }

    const byCode = new Map<string, number[]>();
    const pageNames = new Set<string>();
    const namesByCode = new Map<string, Set<string>>();
    for (const { page, codes, candidates, names: onPage, printed } of pages) {
        const [code] = candidates;
        const source = map.pages[page - 1];
        if (candidates.size !== 1 || !printed.has(code) || !codes.some(evidence => evidence.value === code && evidence.checksumValid && evidence.role === 'patient_cf')
            || !source.steps.some(step => step.bounds)) return { status: 'blocked', code: 'separate_originals_required' };
        const group = byCode.get(code) ?? [];
        group.push(page);
        byCode.set(code, group);
        const groupNames = namesByCode.get(code) ?? new Set<string>();
        for (const name of onPage) { pageNames.add(name); groupNames.add(name); }
        namesByCode.set(code, groupNames);
    }
    if (byCode.size < 2 || candidates.size !== byCode.size || [...names].some(name => !pageNames.has(name))
        || [...namesByCode.values()].some(names => names.size > 1)) {
        return { status: 'blocked', code: 'separate_originals_required' };
    }
    return { status: 'blocked', code: 'separation_required', assignments: [...byCode].map(([patientCode, pages]) => ({ patientCode, pages })) };
}

export function readDossierOriginEvidence(value: DossierOriginEvidence | undefined): DossierOriginEvidence | undefined {
    if (value?.origin === 'internal' && /^[a-f0-9]{64}$/u.test(value.sourceSha256)
        && (value.lifecycle === 'draft' || value.lifecycle === 'final')) {
        return { sourceSha256: value.sourceSha256, origin: value.origin, lifecycle: value.lifecycle };
    }
    return undefined;
}
