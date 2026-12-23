export type SettingsNavAnchor = {
    id: string;
    label: string;
    keywords: string[];
};

export type SettingsNavItem = {
    id: string;
    href: string;
    label: string;
    description: string;
    /** Individual setting labels reachable from this route, used by the quick-jump search. */
    keywords: string[];
    /** Marks surfaces that need the isolated warning treatment. */
    tone?: 'default' | 'danger';
    /** Blocks inside the page that the quick-jump search opens directly. */
    anchors?: SettingsNavAnchor[];
};

export const CHANGE_PIN_ANCHOR = 'cambio-pin';
export const DEVICES_ANCHOR = 'iphone-ipad';
export const DICTATION_ANCHOR = 'dettatura';

export type SettingsNavSection = SettingsNavItem & {
    children?: SettingsNavItem[];
};

export const SETTINGS_OVERVIEW: SettingsNavItem = {
    id: 'panoramica',
    href: '/settings',
    label: 'Panoramica',
    description: 'Tema rapido e indice delle impostazioni',
    keywords: ['panoramica', 'postazione', 'stato locale'],
};

export const SETTINGS_ADVANCED_ID = 'avanzate';

export const SETTINGS_SECTIONS: SettingsNavSection[] = [
    {
        id: 'profilo',
        href: '/settings/profilo',
        label: 'Profilo',
        description: 'Il tuo nome e l’intestazione di ricette e referti',
        keywords: ['nome medico', 'nome ambulatorio', 'intestazione ricette', 'intestazione', 'codice fiscale', 'profilo', 'account', 'personalizzazione territoriale', 'modo di lavorare', 'lombardia', 'siss'],
    },
    {
        id: 'ambulatori',
        href: '/settings/ambulatories',
        label: 'Sedi e ambulatori',
        description: 'Dove lavori e quale sede usare per i nuovi dati',
        keywords: ['sedi', 'sede', 'ambulatori', 'ambulatorio', 'reparti', 'reparto', 'sede predefinita', 'ambiente di test'],
    },
    {
        id: 'accesso',
        href: '/settings/accesso',
        label: 'Accesso e dispositivi',
        description: 'PIN, passphrase, blocco, iPhone e iPad collegati',
        keywords: ['accesso', 'pin', 'cambio pin', 'cambiare pin', 'passphrase', 'kit di recupero', 'blocca', 'sblocco', 'sessione', 'sicurezza accesso', 'dispositivi'],
        anchors: [
            { id: CHANGE_PIN_ANCHOR, label: 'Cambio PIN', keywords: ['pin', 'cambio pin', 'cambiare pin', 'nuovo pin'] },
            { id: DEVICES_ANCHOR, label: 'iPhone e iPad', keywords: ['iphone', 'ipad', 'home-base', 'home base', 'rete locale', 'collegamento', 'collega un dispositivo', 'abbinare un dispositivo', 'dispositivi abbinati', 'qr'] },
        ],
    },
    {
        id: 'backup',
        href: '/settings/backup',
        label: 'Backup',
        description: 'Copia completa dell’archivio, backup notturno, ripristino',
        keywords: ['backup', 'ripristino', 'restore', 'schedulazione backup', 'backup automatici', 'backup e ripristino', 'backup notturno', 'copia dell’archivio', 'copia dell\'archivio', 'export dati', 'esportazione', 'archivio cifrato'],
    },
    {
        id: 'aspetto',
        href: '/settings/aspetto',
        label: 'Aspetto',
        description: 'Chiaro o scuro, movimento, dati offuscati',
        keywords: ['tema', 'tema chiaro', 'tema scuro', 'scuro', 'come il sistema', 'riduci movimento', 'movimento', 'accessibilità', 'privacy mode', 'offuscamento', 'lettura'],
    },
    {
        id: 'intelligenza',
        href: '/settings/intelligenza',
        label: 'Intelligenza e riservatezza',
        description: 'Chi fa cosa, quali funzioni usare e se qualche dato esce dal Mac',
        keywords: ['intelligenza', 'intelligenza artificiale', 'ai', 'ia', 'funzioni cliniche', 'spegnere l’intelligenza', 'spegnere l\'intelligenza', 'spegnere una funzione', 'kill switch', 'interruttore', 'patient insight', 'quadro paziente', 'document synthesis', 'sintesi dei documenti', 'smart import', 'importazione assistita', 'treatment reasoning', 'budget insight', 'ocr',
            'riservatezza', 'chi fa cosa', 'esce dal mac', 'uscita dati', 'egress', 'fabric', 'intelligence fabric', 'capability', 'capacità ai', 'venue', 'dove gira', 'connettori', 'connessioni', 'provenienza', 'daemon locale', 'home base', 'registro capability', 'provider', 'dettagli tecnici'],
        anchors: [
            { id: DICTATION_ANCHOR, label: 'Dettatura', keywords: ['dettatura', 'voce locale', 'modello vocale', 'modello della voce', 'registrazione della visita', 'registrazione', 'trascrivi un file', 'file audio', 'trascrizione', 'microfono'] },
        ],
        children: [
            {
                id: 'ai-chatgpt',
                href: '/settings/ai/chatgpt',
                label: 'ChatGPT (servizio esterno)',
                description: 'Prova con dati dimostrativi e controllo dell’account',
                keywords: ['openai', 'chatgpt', 'openai · chatgpt', 'account chatgpt', 'abbonamento chatgpt', 'sintesi demo', 'prova openai', 'accesso openai', 'consenso demo', 'servizio esterno'],
            },
            {
                id: 'agenti',
                href: '/settings/agenti',
                label: 'Assistenti collegati',
                description: 'Codex e altri assistenti, autorizzazioni e richieste di abbinamento',
                keywords: ['agenti', 'mandato', 'mandati', 'visite', 'assistenti', 'codex', 'abbinamento', 'Claude', 'Claude Desktop', 'Claude.app', 'ChatGPT.app', 'Codex in ChatGPT', 'chat desktop'],
            },
        ],
    },
    {
        id: 'repertori',
        href: '/settings/repertori',
        label: 'Repertori',
        description: 'Farmaci, esenzioni, protesica, ICD-11, gruppi di prestazioni',
        keywords: ['elenchi e codifiche', 'farmaci', 'aifa', 'esenzioni', 'protesica', 'repertori', 'elenchi', 'import csv', 'database farmaci', 'who', 'oms', 'icd', 'icd11', 'icd-11', 'terminologia', 'codifiche', 'pacchetti', 'candidati', 'prestazioni ricorrenti', 'gruppi di prestazioni'],
    },
    {
        id: 'analisi',
        href: '/analytics',
        label: 'Analisi',
        description: 'Popolazione, fasce d’età, diagnosi e attività della postazione',
        keywords: ['analisi', 'statistiche', 'popolazione', 'fasce d’eta', 'diagnosi', 'audit', 'attivita', 'indicatori', 'carico'],
    },
    {
        id: SETTINGS_ADVANCED_ID,
        href: '/settings/avanzate',
        label: 'Avanzate',
        description: 'Conservazione, modelli, stato del sistema e altro',
        keywords: ['avanzate', 'impostazioni avanzate'],
        children: [
            {
                id: 'conservazione',
                href: '/settings/conservazione',
                label: 'Conservazione dei fascicoli',
                description: 'Per quanto tempo si tengono i fascicoli chiusi, blocchi per contenzioso',
                keywords: ['conservazione', 'retention', 'scarto', 'massimario', 'legal hold', 'blocco', 'contenzioso', 'fascicoli chiusi'],
            },
            {
                id: 'ai-modelli',
                href: '/settings/ai/modelli',
                label: 'Modelli sul Mac',
                description: 'Collegamento a Ollama, scelta dei modelli, configurazioni consigliate',
                keywords: ['modelli ai', 'modelli', 'modelli e hardware', 'ollama', 'profilo hardware', 'hardware', 'download modelli', 'url provider', 'docker', 'test connessione', 'ocr', 'reasoning'],
            },
            {
                id: 'ai-regolazioni',
                href: '/settings/ai/funzioni#functions-advanced-title',
                label: 'Regolazioni delle funzioni',
                description: 'Lettura degli allegati, instradamento dei documenti, lunghezza delle sintesi',
                keywords: ['parametri avanzati', 'lettura allegati', 'lettura degli allegati', 'instradamento', 'budget contesto', 'lunghezza delle sintesi'],
            },
            {
                id: 'ai-governance',
                href: '/settings/ai/governance',
                label: 'Verifiche dei modelli',
                description: 'Prontezza delle funzioni assistite prima dell’uso',
                keywords: ['governance', 'governance e rollout', 'rollout', 'rollout readiness', 'prontezza', 'rilascio', 'guard', 'controllo modelli', 'verifiche dei modelli'],
            },
            {
                id: 'compliance-evidence',
                href: '/settings/compliance',
                label: 'Privacy e norme',
                description: 'Cosa documenta l’app per GDPR e AI Act, e cosa resta da valutare',
                keywords: ['conformità', 'conformita', 'compliance', 'gdpr', 'ai act', 'privacy', 'evidenze', 'evidenze tecniche', 'evidenze e conformità', 'dpo'],
            },
            {
                id: 'diagnostica',
                href: '/settings/diagnostica',
                label: 'Stato del sistema',
                description: 'Servizi, aggiornamenti e controlli',
                keywords: ['diagnostica', 'stato servizi', 'servizi', 'architettura', 'aggiornamenti', 'manutenzione', 'rete'],
            },
            {
                id: 'sviluppo',
                href: '/settings/sviluppo',
                label: 'Strumenti di collaudo',
                description: 'Dati dimostrativi per il collaudo',
                keywords: ['dati demo', 'dati dimostrativi', 'sviluppo', 'collaudo'],
            },
            {
                id: 'zona-pericolo',
                href: '/settings/zona-pericolo',
                label: 'Ripristino della configurazione iniziale',
                description: 'Azione irreversibile, con conferma scritta',
                keywords: ['reset onboarding', 'reset configurazione', 'reset', 'zona pericolo', 'azioni irreversibili', 'configurazione iniziale'],
                tone: 'danger',
            },
        ],
    },
];

export type SettingsNavEntry = {
    item: SettingsNavItem;
    parent: SettingsNavSection | null;
};

export const SETTINGS_NAV_ENTRIES: SettingsNavEntry[] = [
    { item: SETTINGS_OVERVIEW, parent: null },
    ...SETTINGS_SECTIONS.map(item => ({ item, parent: null })),
    ...SETTINGS_SECTIONS.flatMap(parent => (parent.children ?? []).map(item => ({ item, parent }))),
];

export function settingsRoutePath(item: SettingsNavItem): string {
    return item.href.split('#')[0];
}

export function settingsSearchTrail(entry: SettingsNavEntry): string {
    return entry.parent ? `${entry.parent.label} › ${entry.item.label}` : entry.item.label;
}

export type SettingsSearchMatch = SettingsNavEntry & {
    href: string;
    trail: string;
    /** The label or keyword that matched the query. */
    matchedLabel: string;
    score: number;
};

function normalize(value: string): string {
    return value
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

function fuzzyScore(query: string, candidate: string): number {
    if (!query) return 0;
    const q = normalize(query);
    const c = normalize(candidate);
    if (!q.trim()) return 0;

    const substringIndex = c.indexOf(q);
    if (substringIndex >= 0) {
        return 100 - Math.min(substringIndex, 40) - Math.min(c.length - q.length, 30) / 3;
    }

    let ci = 0;
    let matched = 0;
    let firstIndex = -1;
    for (const ch of q) {
        if (ch === ' ') continue;
        const found = c.indexOf(ch, ci);
        if (found === -1) return 0;
        if (firstIndex === -1) firstIndex = found;
        matched += 1;
        ci = found + 1;
    }
    if (matched === 0) return 0;
    const span = ci - firstIndex;
    const density = matched / Math.max(span, 1);
    return Math.max(1, Math.round(40 * density) - Math.min(firstIndex, 20));
}

type ScoredTerm = { score: number; matchedLabel: string };

function bestTerm(query: string, label: string, keywords: readonly string[], labelMatch: string): ScoredTerm {
    let best: ScoredTerm = { score: fuzzyScore(query, label) * 1.2, matchedLabel: labelMatch };
    for (const keyword of keywords) {
        const score = fuzzyScore(query, keyword);
        if (score > best.score) best = { score, matchedLabel: keyword };
    }
    return best;
}

export function searchSettingsNav(query: string, limit = 10): SettingsSearchMatch[] {
    const trimmed = query.trim();
    const matches: SettingsSearchMatch[] = [];

    for (const entry of SETTINGS_NAV_ENTRIES) {
        const { item } = entry;
        const trail = settingsSearchTrail(entry);
        if (!trimmed) {
            matches.push({ ...entry, href: item.href, trail, matchedLabel: item.description, score: 0 });
            continue;
        }

        const page = bestTerm(trimmed, item.label, item.keywords, item.description);
        let best: SettingsSearchMatch = { ...entry, href: item.href, trail, ...page };
        for (const anchor of item.anchors ?? []) {
            const found = bestTerm(trimmed, anchor.label, anchor.keywords, anchor.label);
            if (found.score > 0 && found.score >= best.score) {
                best = { ...entry, href: `${settingsRoutePath(item)}#${anchor.id}`, trail: `${trail} › ${anchor.label}`, ...found };
            }
        }
        if (best.score > 0) matches.push(best);
    }

    if (trimmed) {
        matches.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
    }
    return matches.slice(0, limit);
}

export function isSettingsItemActive(item: SettingsNavItem, pathname: string): boolean {
    return pathname === item.href;
}

export function isSettingsSectionOpen(section: SettingsNavSection, pathname: string): boolean {
    return isSettingsItemActive(section, pathname)
        || (section.children ?? []).some(child => isSettingsItemActive(child, pathname));
}

export function settingsReturnTarget(pathname: string): { href: string; label: string } {
    const parent = SETTINGS_NAV_ENTRIES.find(entry => entry.parent && isSettingsItemActive(entry.item, pathname))?.parent;
    return parent?.id === SETTINGS_ADVANCED_ID
        ? { href: parent.href, label: 'Torna ad Avanzate' }
        : { href: SETTINGS_OVERVIEW.href, label: 'Torna alle impostazioni' };
}

export type SettingsPageHeading = { title: string; parent?: { href: string; label: string } };

export function settingsPageHeading(pathname: string): SettingsPageHeading {
    const entry = SETTINGS_NAV_ENTRIES.find(candidate => candidate.item !== SETTINGS_OVERVIEW && settingsRoutePath(candidate.item) === pathname);
    if (!entry) return { title: 'Impostazioni' };
    return entry.parent
        ? { title: entry.item.label, parent: { href: entry.parent.href, label: entry.parent.label } }
        : { title: entry.item.label };
}
