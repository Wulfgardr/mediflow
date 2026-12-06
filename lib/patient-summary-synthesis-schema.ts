export const PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS = Object.freeze(['none', 'nothing_to_summarize'] as const);
export type PatientSummarySynthesisAbstention = (typeof PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS)[number];

export const PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES = 20;
export const PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCE_CHARS = 600;
export const PATIENT_SUMMARY_SYNTHESIS_MAX_CITATIONS = 24;

const lineNumbers = Object.freeze({ type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: PATIENT_SUMMARY_SYNTHESIS_MAX_CITATIONS });

export const PATIENT_SUMMARY_SYNTHESIS_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        abstention: { type: 'string', enum: [...PATIENT_SUMMARY_SYNTHESIS_ABSTENTIONS] },
        sentences: {
            type: 'array',
            maxItems: PATIENT_SUMMARY_SYNTHESIS_MAX_SENTENCES,
            items: {
                type: 'object',
                properties: { text: { type: 'string' }, lines: { ...lineNumbers, minItems: 1 } },
                required: ['text', 'lines'],
                additionalProperties: false,
            },
        },
        declaredMissing: lineNumbers,
    },
    required: ['abstention', 'sentences', 'declaredMissing'],
    additionalProperties: false,
});
