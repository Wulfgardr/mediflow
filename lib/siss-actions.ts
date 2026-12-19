export const SISS_ACTIONS = [
    'menu.open',
    'prescription.create',
    'prosthetics.open',
    'fse.lookup',
    'registry.lookup',
    'sgdt.lookup',
    'vaccination.lookup',
    'sickness.open',
    'injury.open',
    'infectious.open',
    'consent.open',
] as const;

export type SissAction = (typeof SISS_ACTIONS)[number];
