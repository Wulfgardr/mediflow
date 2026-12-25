import words from './clinical-words.json' with { type: 'json' };

const WHISPER_PROMPT_UNITS = 223;
const DOSE_PHRASES_UNITS = 23;
const MEASURED_UNITS: ReadonlyMap<string, number> = new Map(Object.entries(words.drugs));
export const AMBULATORY_DRUGS: readonly string[] = [...MEASURED_UNITS.keys()];
export const COMMON_ITALIAN_WORDS: ReadonlySet<string> = new Set(words.common);

export function buildLocalVoiceVocabulary(patientTerms: readonly string[]): string[] {
    const terms = [...patientTerms, ...AMBULATORY_DRUGS].map((term) => term.trim()).filter(Boolean);
    const unique = new Map<string, string>();
    for (const term of terms) if (!unique.has(term.toLowerCase())) unique.set(term.toLowerCase(), term);
    return [...unique.values()];
}

export function recognitionVocabulary(terms: readonly string[]) {
    const names = ['Visita, dose in milligrammi o microgrammi.'];
    let left = WHISPER_PROMPT_UNITS - DOSE_PHRASES_UNITS;
    for (const name of terms) {
        if (name.length > 80) continue;
        left -= MEASURED_UNITS.get(name) ?? new TextEncoder().encode(`, ${name}`).length;
        if (left < 0) break;
        names.push(name);
    }
    return [...names, 'Dose in milligrammi o microgrammi.'];
}
