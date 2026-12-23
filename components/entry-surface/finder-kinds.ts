export type FinderKind = 'diagnosis' | 'drug' | 'exemption' | 'prosthetic' | 'vaccination';

export const FINDER_TITLE: Record<FinderKind, string> = {
    diagnosis: 'Aggiungi una diagnosi',
    drug: 'Aggiungi un farmaco',
    exemption: 'Aggiungi un’esenzione',
    prosthetic: 'Aggiungi un presidio',
    vaccination: 'Aggiungi una vaccinazione',
};

export const ADD_KINDS: { kind: FinderKind; label: string }[] = [
    { kind: 'diagnosis', label: 'Diagnosi' },
    { kind: 'drug', label: 'Farmaco' },
    { kind: 'prosthetic', label: 'Presidio' },
    { kind: 'exemption', label: 'Esenzione' },
    { kind: 'vaccination', label: 'Vaccinazione' },
];
