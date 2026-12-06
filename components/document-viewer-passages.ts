import type { DossierStepBounds } from '@/lib/domain/documents/dossier-step-map';

export type DocumentPassage = Readonly<{
    page: number;
    stepId: string;
    bounds: DossierStepBounds;
    field: string;
}>;

export type DocumentPassages = Readonly<{
    passages: readonly DocumentPassage[];
    fields: Readonly<Record<string, string>>;
    initialPage?: number;
    issue?: string;
}>;
