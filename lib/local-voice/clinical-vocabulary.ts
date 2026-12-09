import words from './clinical-words.json' with { type: 'json' };

export const AMBULATORY_DRUGS: readonly string[] = words.drugs;
export const COMMON_ITALIAN_WORDS: ReadonlySet<string> = new Set(words.common);

export function buildLocalVoiceVocabulary(patientTerms: readonly string[]): string[] {
    const terms = [...patientTerms, ...AMBULATORY_DRUGS].map((term) => term.trim()).filter(Boolean);
    return terms.filter((term, index) => terms.findIndex((other) => other.toLowerCase() === term.toLowerCase()) === index);
}
