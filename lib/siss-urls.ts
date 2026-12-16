import type { SissAction } from './siss-actions';

export const SISS_URLS = {
    MENU: 'https://operatorisiss.servizirl.it/menusiss/',
    PRESCRITTIVO_REGIONALE: 'https://operatorisiss.servizirl.it/prescrittivoRegionale/',
    PROTESICA_RL: 'https://operatorisiss.servizirl.it/assistantrl/',
    FSE: 'https://operatorisiss.servizirl.it/opefseie/',
    ANAGRAFE: 'https://operatorisiss.servizirl.it/nicce/pannelloHtml/index.html',
    SGDT: 'https://operatorisiss.servizirl.it/sgdt/',
    ARVAX: 'https://operatorisiss.servizirl.it/arvax/auth/search-citizens',
    CERTIFICATI_MALATTIA: 'https://operatorisiss.servizirl.it/CertificatidiMalattia/',
    CERTIFICATI_INAIL: 'https://operatorisiss.servizirl.it/infoinail/',
    MALATTIE_INFETTIVE: 'https://operatorisiss.servizirl.it/SMI/',
    CONSENSO_FSE: 'https://operatorisiss.servizirl.it/opeconsenso/',
    EROGAZIONE_AMBULATORIALE: 'https://operatorisiss.servizirl.it/erogazioni-spec/',
    SCREENUP: 'https://operatorisiss.servizirl.it/sol',
    MALATTIE_PROFESSIONALI: 'https://operatorisiss.servizirl.it/stp/',
    SIPRL: 'https://operatorisiss.servizirl.it/SIPRL/',
    GPOPE: 'https://operatorisiss.servizirl.it/gpope/',
    DDCL: 'https://operatorisiss.servizirl.it/ddcl/',
} as const;

export const SISS_ACTION_URLS: Record<SissAction, string> = {
    'menu.open': SISS_URLS.MENU,
    'prescription.create': SISS_URLS.PRESCRITTIVO_REGIONALE,
    'prosthetics.open': SISS_URLS.PROTESICA_RL,
    'fse.lookup': SISS_URLS.FSE,
    'registry.lookup': SISS_URLS.ANAGRAFE,
    'sgdt.lookup': SISS_URLS.SGDT,
    'vaccination.lookup': SISS_URLS.ARVAX,
    'sickness.open': SISS_URLS.CERTIFICATI_MALATTIA,
    'injury.open': SISS_URLS.CERTIFICATI_INAIL,
    'infectious.open': SISS_URLS.MALATTIE_INFETTIVE,
    'consent.open': SISS_URLS.CONSENSO_FSE,
} as const;

export const SISS_SECONDARY_PORTALS = [
    { id: 'outpatient', label: 'Erogazione ambulatoriale', url: SISS_URLS.EROGAZIONE_AMBULATORIALE, tooltip: 'Apri il portale di erogazione delle ricette specialistiche' },
    { id: 'screening', label: 'ScreenUp (Screening)', url: SISS_URLS.SCREENUP, tooltip: 'Apri la piattaforma regionale di screening' },
    { id: 'occupational', label: 'Malattie professionali', url: SISS_URLS.MALATTIE_PROFESSIONALI, tooltip: 'Apri SistemaPerson@ per segnalazioni di malattie professionali' },
    { id: 'psychiatry', label: 'SIPRL (Psichiatria)', url: SISS_URLS.SIPRL, tooltip: 'Apri il Sistema Informativo della Psichiatria regionale' },
    { id: 'booking', label: 'Prenotazioni GPOPE', url: SISS_URLS.GPOPE, tooltip: 'Apri la gestione prenotazioni GPOPE' },
    { id: 'codified', label: 'Dati codificati (DDCL)', url: SISS_URLS.DDCL, tooltip: 'Apri il repertorio regionale dei dati codificati' },
] as const;
