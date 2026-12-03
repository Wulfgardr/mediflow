export const LEGACY_SETTINGS_SEARCH_TERMS: Record<string, string[]> = {
    '/settings': ['Panoramica', 'panoramica', 'postazione', 'stato locale', 'home-base'],
    '/settings/profilo': ['Profilo', 'nome medico', 'nome ambulatorio', 'intestazione ricette', 'profilo', 'account', 'personalizzazione territoriale', 'lombardia', 'siss'],
    '/settings/aspetto': ['Aspetto', 'tema', 'tema chiaro', 'tema scuro', 'riduci movimento', 'accessibilità', 'privacy mode', 'lettura'],
    '/settings/ambulatories': ['Ambulatori', 'sedi', 'ambulatori', 'reparti', 'sede predefinita', 'ambiente di test'],
    '/settings/agenti': ['Agenti', 'agenti', 'mandato', 'visite'],
    '/settings/accesso': ['Accesso', 'pin', 'cambio pin', 'sblocco', 'sessione', 'sicurezza accesso'],
    '/settings/backup': ['Backup e ripristino', 'backup', 'ripristino', 'restore', 'schedulazione backup', 'export dati', 'archivio cifrato'],
    '/settings/conservazione': ['Conservazione', 'conservazione', 'retention', 'scarto', 'massimario', 'legal hold', 'blocco', 'contenzioso', 'fascicoli chiusi'],
    '/settings/compliance': ['Evidenze e conformità', 'conformità', 'conformita', 'compliance', 'gdpr', 'ai act', 'privacy', 'evidenze tecniche', 'dpo'],
    '/settings/repertori': ['Repertori', 'farmaci', 'aifa', 'esenzioni', 'repertori', 'import csv', 'database farmaci', 'who', 'oms', 'icd', 'icd11', 'icd-11', 'terminologia', 'codifiche', 'pacchetti', 'candidati', 'prestazioni ricorrenti'],
    '/settings/ai/fabric': ['Intelligence Fabric', 'fabric', 'intelligence fabric', 'capability', 'capacità ai', 'venue', 'dove gira', 'connettori', 'connessioni', 'egress', 'uscita dati', 'provenienza', 'daemon locale', 'home base', 'registro capability'],
    '/settings/ai/modelli': ['Modelli e hardware', 'modelli ai', 'ollama', 'profilo hardware', 'download modelli', 'url provider', 'docker', 'test connessione', 'ocr', 'reasoning'],
    '/settings/ai/chatgpt': ['OpenAI · ChatGPT', 'openai', 'chatgpt', 'account chatgpt', 'abbonamento chatgpt', 'sintesi demo', 'prova openai', 'accesso openai', 'consenso demo'],
    '/settings/ai/funzioni': ['Funzioni cliniche', 'kill switch', 'interruttore', 'patient insight', 'document synthesis', 'smart import', 'budget insight', 'treatment reasoning', 'ocr'],
    '/settings/ai/governance': ['Governance e rollout', 'governance', 'parliament', 'rollout readiness', 'prontezza', 'rilascio', 'guard', 'controllo modelli'],
    '/settings/diagnostica': ['Diagnostica', 'diagnostica', 'stato servizi', 'architettura', 'aggiornamenti', 'manutenzione', 'rete'],
    '/settings/sviluppo': ['Sviluppo', 'dati demo', 'dati dimostrativi', 'app nativa', 'shell macos', 'sviluppo'],
    '/settings/zona-pericolo': ['Zona Pericolo', 'reset onboarding', 'reset configurazione', 'zona pericolo', 'azioni irreversibili'],
};

export const LEGACY_SETTINGS_MOVES: Readonly<Record<string, string>> = {
    '/settings/ai/fabric': '/settings/intelligenza',
    '/settings/ai/funzioni': '/settings/intelligenza',
};

const LEGACY_SETTINGS_TERM_MOVES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    '/settings': { 'home-base': '/settings/accesso' },
};

export function legacySettingsOwner(route: string, term: string): string {
    return LEGACY_SETTINGS_TERM_MOVES[route]?.[term] ?? LEGACY_SETTINGS_MOVES[route] ?? route;
}
