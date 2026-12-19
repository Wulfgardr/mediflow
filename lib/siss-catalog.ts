import type { SissAction } from './siss-actions';
import { SISS_ACTION_URLS } from './siss-urls';

export type SissActionGroup = 'prescription' | 'clinical' | 'certificates' | 'portal';

export type SissActionDescriptor = {
    action: SissAction;
    label: string;
    shortLabel: string;
    menuSubtitle: string;
    group: SissActionGroup;
    requiresFiscalCode: boolean;
    url: string;
    tooltip: string;
    openedTitle: string;
    handoffMessage: string;
    inPrescribeMenu: boolean;
    inCommandPalette: boolean;
};

const COPIED_HINT = 'Codice fiscale copiato negli appunti: incolla con ⌘V nel portale regionale.';

export const SISS_ACTION_CATALOG: Record<SissAction, SissActionDescriptor> = {
    'prescription.create': {
        action: 'prescription.create',
        label: 'Prescrittivo Regionale (PRREG)',
        shortLabel: 'Farmaci e prestazioni · PRREG',
        menuSubtitle: 'Ricette farmaceutiche e specialistiche',
        group: 'prescription',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['prescription.create'],
        tooltip: 'Copia il codice fiscale e apre il Prescrittivo Regionale in una nuova scheda',
        openedTitle: 'PRREG aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'prosthetics.open': {
        action: 'prosthetics.open',
        label: 'Protesic@-RL',
        shortLabel: 'Ausili e ossigeno · Protesic@-RL',
        menuSubtitle: 'Prescrizioni protesiche e collaudi',
        group: 'prescription',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['prosthetics.open'],
        tooltip: 'Copia il codice fiscale e apre Protesic@-RL in una nuova scheda',
        openedTitle: 'Protesic@-RL aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'sickness.open': {
        action: 'sickness.open',
        label: 'Certificati di malattia (INPS)',
        shortLabel: 'Certificato di malattia · INPS',
        menuSubtitle: 'Malattia e inizio ricovero INPS',
        group: 'certificates',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['sickness.open'],
        tooltip: 'Copia il codice fiscale e apre i certificati di malattia INPS',
        openedTitle: 'Certificati INPS aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'fse.lookup': {
        action: 'fse.lookup',
        label: 'Fascicolo Sanitario (FSE)',
        shortLabel: 'Fascicolo sanitario · FSE',
        menuSubtitle: 'Consultazione referti e documenti FSE',
        group: 'clinical',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['fse.lookup'],
        tooltip: 'Copia il codice fiscale e apre il Fascicolo Sanitario Elettronico (OpeFseIE)',
        openedTitle: 'FSE aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'sgdt.lookup': {
        action: 'sgdt.lookup',
        label: 'SGDT Territorio',
        shortLabel: 'Percorsi territoriali · SGDT',
        menuSubtitle: 'ADI, C-DOM e transizioni COT',
        group: 'clinical',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['sgdt.lookup'],
        tooltip: 'Copia il codice fiscale e apre SGDT sulla ricerca paziente',
        openedTitle: 'SGDT aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'vaccination.lookup': {
        action: 'vaccination.lookup',
        label: 'Vaccinazioni (ARVAX)',
        shortLabel: 'Vaccinazioni · ARVAX',
        menuSubtitle: 'Ricerca cittadino e somministrazioni',
        group: 'clinical',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['vaccination.lookup'],
        tooltip: 'Copia il codice fiscale e apre ARVAX sulla ricerca cittadino',
        openedTitle: 'ARVAX aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'registry.lookup': {
        action: 'registry.lookup',
        label: 'Anagrafe cittadino (NICCE)',
        shortLabel: 'Anagrafe cittadino · NICCE',
        menuSubtitle: 'Verifica anagrafica, medico ed esenzioni',
        group: 'clinical',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['registry.lookup'],
        tooltip: 'Copia il codice fiscale e apre l’anagrafe regionale NICCE',
        openedTitle: 'Anagrafe NICCE aperta in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: true,
        inCommandPalette: true,
    },
    'consent.open': {
        action: 'consent.open',
        label: 'Consenso FSE',
        shortLabel: 'Consenso al trattamento FSE',
        menuSubtitle: 'Consultazione e conferma consensi',
        group: 'clinical',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['consent.open'],
        tooltip: 'Copia il codice fiscale e apre il portale dei consensi FSE',
        openedTitle: 'Consenso FSE aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: false,
        inCommandPalette: false,
    },
    'injury.open': {
        action: 'injury.open',
        label: 'Certificati infortunio (INAIL)',
        shortLabel: 'Certificato di infortunio · INAIL',
        menuSubtitle: 'Invio e consultazione INFOINAIL',
        group: 'certificates',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['injury.open'],
        tooltip: 'Copia il codice fiscale e apre i certificati di infortunio INAIL',
        openedTitle: 'Certificati INAIL aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: false,
        inCommandPalette: false,
    },
    'infectious.open': {
        action: 'infectious.open',
        label: 'Malattie infettive (SMI)',
        shortLabel: 'Segnalazione malattie infettive · SMI',
        menuSubtitle: 'Notifiche regionali SMI',
        group: 'certificates',
        requiresFiscalCode: true,
        url: SISS_ACTION_URLS['infectious.open'],
        tooltip: 'Copia il codice fiscale e apre il sistema malattie infettive SMI',
        openedTitle: 'SMI aperto in una nuova scheda',
        handoffMessage: COPIED_HINT,
        inPrescribeMenu: false,
        inCommandPalette: false,
    },
    'menu.open': {
        action: 'menu.open',
        label: 'Menu SISS',
        shortLabel: 'Menu SISS',
        menuSubtitle: 'Elenco completo dei portali regionali',
        group: 'portal',
        requiresFiscalCode: false,
        url: SISS_ACTION_URLS['menu.open'],
        tooltip: 'Apri il Menu SISS dalla sessione browser attiva',
        openedTitle: 'Menu SISS aperto in una nuova scheda',
        handoffMessage: 'Menu SISS aperto nella sessione browser attiva.',
        inPrescribeMenu: false,
        inCommandPalette: false,
    },
};

export const SISS_ACTION_LIST: readonly SissActionDescriptor[] = Object.values(SISS_ACTION_CATALOG);

export const SISS_GROUP_LABELS: Record<Exclude<SissActionGroup, 'portal'>, string> = {
    prescription: 'Prescrizione',
    clinical: 'Consultazione e territorio',
    certificates: 'Certificati e segnalazioni',
};

export function getSissActionDescriptor(action: SissAction): SissActionDescriptor {
    return SISS_ACTION_CATALOG[action];
}

export function getSissActionLabel(action: string): string {
    return SISS_ACTION_LIST.find((item) => item.action === action)?.label ?? action;
}
