export type AIProvider = 'ollama';

export type AiLane =
    | 'patient_insight'
    | 'smart_import'
    | 'document_synthesis'
    | 'ocr'
    | 'treatment_reasoning';

export type AuthorityPlane = 'clinical_application' | 'engineering_operator';

export interface AIStats {
    latency: number;
    tokensIn: number;
    tokensOut: number;
    // true quando il provider ha chiuso la risposta per il tetto di token (Ollama: done_reason "length").
    truncated?: boolean;
}

export interface AIChatOptions {
    responseFormat?: 'json' | 'document_synthesis_v2' | 'patient_insight' | 'smart_import' | 'dossier_step_entries' | 'patient_summary_synthesis';
    // Solo con smart_import: id delle fonti inviate nel prompt, diventano l'enum di sourceId nello schema (ADR 0012).
    sourceIds?: ReadonlyArray<string>;
    numCtx?: number;
}

export interface ChatMessage {
    role: string;
    content: string | ChatMessageContent[];
}

export interface ChatMessageContent {
    type: 'text' | 'image_url';
    text?: string;
    image_url?: { url: string };
}

export interface AIModel {
    name: string;
    size: number;
    details: Record<string, unknown>;
}

export interface ProviderAdapter {
    readonly id: string;
    readonly kind: 'local' | 'lan' | 'cloud';
    readonly capabilities: {
        vision: boolean;
        jsonMode: boolean;
        pull: boolean;
        thinkingToggle: boolean;
    };
    getBaseUrl(): string;
    getModel(): string;
    chat(
        messages: ChatMessage[],
        signal?: AbortSignal,
        maxTokens?: number,
        options?: AIChatOptions,
    ): Promise<{ content: string; stats: AIStats }>;
    listModels(): Promise<AIModel[]>;
    pullModel?(modelName: string, onProgress?: (status: string, progress: number) => void): Promise<void>;
}
