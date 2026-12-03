export type FinderKind = 'diagnosis' | 'drug' | 'exemption' | 'prosthetic';

export const FINDER_TITLE: Record<FinderKind, string> = {
    diagnosis: 'Aggiungi una diagnosi',
    drug: 'Aggiungi un farmaco',
    exemption: 'Aggiungi un’esenzione',
    prosthetic: 'Aggiungi un presidio',
};

export const ADD_KINDS: { kind: FinderKind; label: string }[] = [
    { kind: 'diagnosis', label: 'Diagnosi' },
    { kind: 'drug', label: 'Farmaco' },
    { kind: 'prosthetic', label: 'Presidio' },
    { kind: 'exemption', label: 'Esenzione' },
];
