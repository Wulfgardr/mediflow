export interface DossierIdentityProposal { field: 'taxCode' | 'firstName' | 'lastName' | 'birthDate'; value: string; excerpt: string }

const LABEL_WORD = String.raw`(?:Nome|Cognome|Data|Codice|Nato|Nata|CF|Sesso|Indirizzo|Residenza)\b`;
const NAME_TOKEN = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+(?:\s+(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+){0,2}`;
const SURNAME = new RegExp(String.raw`\b[Cc]ognome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const BIRTH = /\b(?:nat[oa]\s+il|data\s+di\s+nascita\s*[:.]?)\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/iu;
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const SPOKEN_BIRTH = new RegExp(String.raw`\b(?:nat[oa]\s+il|data\s+di\s+nascita\s*[:.]?)\s*(\d{1,2})°?\s+(${MONTHS.join('|')})\s+(?:del\s+)?(\d{4})\b`, 'iu');

function birthMatch(text: string): [string, string, string, string] | null {
    const numeric = BIRTH.exec(text);
    if (numeric?.[1] && numeric[2] && numeric[3]) return [numeric[0], numeric[1], numeric[2], numeric[3]];
    const spoken = SPOKEN_BIRTH.exec(text);
    if (!spoken?.[1] || !spoken[2] || !spoken[3]) return null;
    return [spoken[0], spoken[1], String(MONTHS.indexOf(spoken[2].toLowerCase()) + 1), spoken[3]];
}

function birthProposal(text: string): DossierIdentityProposal | null {
    const birth = birthMatch(text);
    if (!birth) return null;
    const [excerpt, d, m, y] = birth;
    const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    const date = new Date(`${iso}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? { field: 'birthDate', value: iso, excerpt: excerpt.trim() } : null;
}

const SPOKEN_CUE = String.raw`(?:\s*[:,]\s*|\s+(?:è|fa)\s+|\s+)`;
const SPOKEN_SURNAME = new RegExp(String.raw`\b[Cc]ognome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const SPOKEN_GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const NAME_WORD = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+`;
const SPOKEN_CALLED = new RegExp(String.raw`\b[Mm]i\s+chiamo\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const SPOKEN_REFERENT_CALLED = new RegExp(String.raw`(?<=\b(?:[Ll]a\s+(?:signora|paziente)|[Ii]l\s+(?:signore|signor|paziente))\s+)si\s+chiama\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const RELATIVE = /\b(?:moglie|marit[oi]|figli[oae]?|madre|padre|mamma|papà|genitori|fratell[oi]|sorell[ae]|nonn[oai]|zi[oa]|nipot[ei]|cugin[oai]|compagn[oa]|fidanzat[oa]|suocer[oa]|cognat[oa]|genero|nuora|badante|vicin[oa]|amic[oa]|parente)\b/iu;
const FIRST_PERSON = /\b(?:mi\s+chiamo|sono\s+nat[oa]|(?:il\s+)?mio\s+(?:cognome|nome)|io)\b/iu;
const SPEAKER_TURN = /(?:^|\n|\s)(Medico|Paziente):\s*/gu;
const SENTENCE_END = /[!?;]+|\.(?=\s|$)/u;

function spokenTurns(text: string): Array<{ doctor: boolean; sentences: string[] }> {
    const turns: Array<{ doctor: boolean; body: string }> = [];
    let speaker: string | null = null;
    let from = 0;
    for (const match of text.matchAll(SPEAKER_TURN)) {
        turns.push({ doctor: speaker === 'Medico', body: text.slice(from, match.index) });
        speaker = match[1] ?? null;
        from = match.index + match[0].length;
    }
    turns.push({ doctor: speaker === 'Medico', body: text.slice(from) });
    return turns.map(({ doctor, body }) => ({ doctor, sentences: body.replace(/\s+/gu, ' ').split(SENTENCE_END).map((part) => part.trim()).filter(Boolean) }));
}

export function proposeSpokenIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const offer = (field: DossierIdentityProposal['field'], value: string, excerpt: string) => {
        proposals.push({ field, value: value.trim(), excerpt: excerpt.trim() });
    };
    for (const turn of spokenTurns(text)) {
        let relativeNamed = false;
        for (const sentence of turn.sentences) {
            if (RELATIVE.test(sentence)) { relativeNamed = true; continue; }
            if (FIRST_PERSON.test(sentence) ? turn.doctor : relativeNamed) continue;
            const surname = SPOKEN_SURNAME.exec(sentence);
            if (surname?.[1]) offer('lastName', surname[1], surname[0]);
            const given = SPOKEN_GIVEN.exec(sentence);
            if (given?.[1]) offer('firstName', given[1], given[0]);
            const called = SPOKEN_CALLED.exec(sentence) ?? SPOKEN_REFERENT_CALLED.exec(sentence);
            if (called?.[1]) {
                offer('firstName', called[1], called[0]);
                if (called[2]?.trim()) offer('lastName', called[2], called[0]);
            }
            const birth = birthProposal(sentence);
            if (birth) offer(birth.field, birth.value, birth.excerpt);
        }
    }
    return proposals;
}

export function proposeIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const surname = SURNAME.exec(text); const given = GIVEN.exec(text); const birth = birthProposal(text);
    if (surname?.[1]) proposals.push({ field: 'lastName', value: surname[1].trim(), excerpt: surname[0].trim() });
    if (given?.[1]) proposals.push({ field: 'firstName', value: given[1].trim(), excerpt: given[0].trim() });
    if (birth) proposals.push(birth);
    return proposals;
}

export function sameIdentityValue(a: string, b: string): boolean {
    const normal = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleUpperCase('it-IT');
    return normal(a) === normal(b);
}
