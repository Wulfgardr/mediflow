export interface DossierIdentityProposal { field: 'taxCode' | 'firstName' | 'lastName' | 'birthDate'; value: string; excerpt: string }

const LABEL_WORD = String.raw`(?:Nome|Cognome|Data|Codice|Nato|Nata|CF|Sesso|Indirizzo|Residenza)\b`;
const NAME_TOKEN = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+(?:\s+(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+){0,2}`;
const SURNAME = new RegExp(String.raw`\b[Cc]ognome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
function birthReader(article: string) {
    const cue = String.raw`\b(?:nat[oa]\s+${article}|data\s+di\s+nascita\s*[:.]?)\s*(\d{1,2})`;
    const digits = new RegExp(String.raw`${cue}[/.-](\d{1,2})[/.-](\d{4})\b`, 'iu');
    const words = new RegExp(String.raw`${cue}°?\s+(${MONTHS.join('|')})\s+(?:del\s+)?(\d{4})\b`, 'iu');
    return (text: string): DossierIdentityProposal | null => {
        const numeric = digits.exec(text);
        const [excerpt, day, month, year] = numeric ?? words.exec(text) ?? [];
        if (!excerpt || !day || !month || !year) return null;
        const m = numeric ? month : String(MONTHS.indexOf(month.toLowerCase()) + 1);
        const iso = `${year}-${m.padStart(2, '0')}-${day.padStart(2, '0')}`;
        return new Date(`${iso}T00:00:00Z`).toJSON()?.startsWith(iso) ? { field: 'birthDate', value: iso, excerpt: excerpt.trim() } : null;
    };
}
const spokenBirth = birthReader("(?:il|l['’])");
export const documentBirth = birthReader('il');

const SPOKEN_CUE = String.raw`(?:\s*[:,]\s*|\s+(?:è|fa)\s+|\s+)`;
const SPOKEN_SURNAME = new RegExp(String.raw`\b[Cc]ognome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const SPOKEN_GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const NAME_WORD = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+`;
const SPOKEN_CALLED = new RegExp(String.raw`\b[Mm]i\s+chiamo\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const SPOKEN_REFERENT_CALLED = new RegExp(String.raw`(?<=\b(?:[Ll]a\s+(?:signora|paziente)|[Ii]l\s+(?:signore|signor|paziente))\s+)si\s+chiama\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const SPOKEN_INTRO = new RegExp(String.raw`^(?:[Ii]o\s+)?[Ss]ono\s+(?!Dottor(?:e|essa)?\b)(${NAME_WORD})\s+(${NAME_WORD})(?=\s*,|$)`, 'u');
const RELATIVE = /\b(?:moglie|marit[oi]|figli[oae]?|madre|padre|mamma|papà|genitori|fratell[oi]|sorell[ae]|nonn[oai]|zi[oa]|nipot[ei]|cugin[oai]|compagn[oa]|fidanzat[oa]|suocer[oa]|cognat[oa]|genero|nuora|badante|vicin[oa]|amic[oa]|parente)\b/iu;
const FIRST_PERSON = /\b(?:mi\s+chiamo|sono\s+nat[oa]|(?:il\s+)?mio\s+(?:cognome|nome)|io)\b/iu;
const SPEAKER_TURN = /(?:^|\n|\s)(Medico|Paziente):\s*/gu;
const SENTENCE_END = /[!?;]+|\.(?=\s|$)/u;

function* spokenTurns(text: string) {
    let speaker: string | undefined;
    let from = 0;
    for (const match of text.matchAll(SPEAKER_TURN)) {
        yield { speaker, body: text.slice(from, match.index) };
        speaker = match[1];
        from = match.index + match[0].length;
    }
    yield { speaker, body: text.slice(from) };
}

function patientIntroduction(sentence: string, next?: string) {
    const statement = sentence.replace(/^(?:buongiorno|buonasera|salve)[,\s]+/iu, '');
    const intro = SPOKEN_INTRO.exec(statement);
    if (!intro) return null;
    const after = statement.slice(intro[0].length).replace(/^\s*,\s*/u, '') || next || '';
    return /^sono\s+nat[oa]\b/iu.test(after) && spokenBirth(after) ? intro : null;
}

export function proposeSpokenIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const offer = (field: DossierIdentityProposal['field'], value: string, excerpt: string) => {
        proposals.push({ field, value: value.trim(), excerpt: excerpt.trim() });
    };
    for (const { speaker, body } of spokenTurns(text)) {
        const sentences = body.replace(/\s+/gu, ' ').split(SENTENCE_END).map((part) => part.trim()).filter(Boolean);
        let relativeNamed = false;
        for (const [index, sentence] of sentences.entries()) {
            if (RELATIVE.test(sentence)) { relativeNamed = true; continue; }
            if (FIRST_PERSON.test(sentence) ? speaker === 'Medico' : relativeNamed) continue;
            const surname = SPOKEN_SURNAME.exec(sentence);
            if (surname?.[1]) offer('lastName', surname[1], surname[0]);
            const given = SPOKEN_GIVEN.exec(sentence);
            if (given?.[1]) offer('firstName', given[1], given[0]);
            const called = SPOKEN_CALLED.exec(sentence) ?? SPOKEN_REFERENT_CALLED.exec(sentence)
                ?? (speaker === 'Paziente' ? patientIntroduction(sentence, sentences[index + 1]) : null);
            if (called?.[1]) {
                offer('firstName', called[1], called[0]);
                if (called[2]?.trim()) offer('lastName', called[2], called[0]);
            }
            const birth = spokenBirth(sentence);
            if (birth) offer(birth.field, birth.value, birth.excerpt);
        }
    }
    return proposals;
}

export function proposeIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const surname = SURNAME.exec(text); const given = GIVEN.exec(text); const birth = documentBirth(text);
    if (surname?.[1]) proposals.push({ field: 'lastName', value: surname[1].trim(), excerpt: surname[0].trim() });
    if (given?.[1]) proposals.push({ field: 'firstName', value: given[1].trim(), excerpt: given[0].trim() });
    if (birth) proposals.push(birth);
    return proposals;
}

export function sameIdentityValue(a: string, b: string): boolean {
    const normal = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleUpperCase('it-IT');
    return normal(a) === normal(b);
}
