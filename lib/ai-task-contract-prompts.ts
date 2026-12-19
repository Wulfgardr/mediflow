import { PATIENT_INSIGHT_CLAIM_MAX_LENGTH } from './ai-providers/extraction-json-schemas';
import { emissionPlan, emissionUnit, renderEmissionPlan, type EmissionPlan } from './ai-preparation/emission-plan';
export const AI_TASK_EXTRACTION_SCHEMA_VERSION = 'mediflow.ai.extract.v1';
/** ADR 0189: dice al modello cio' che il controllo di fedelta' del server scarta. */
export const PATIENT_INSIGHT_DECISION_FIDELITY_RULE = 'mantieni lo stato delle decisioni come scritto nelle fonti '
    + '(cio che e da decidere o proposto resta aperto, non scriverlo come deciso o avviato) '
    + 'e non aggiungere urgenze o priorita che le fonti non scrivono';

type PromptTaskKind = 'patient_insight' | 'smart_import' | 'document_synthesis';

/** Regola comune a tutte le estrazioni: il testo clinico non trasporta la provenienza del documento. */
export const CLINICAL_TEXT_PROVENANCE_RULE = 'ogni campo testuale clinico (summary, description, label, drugMention, serviceName) '
    + 'contiene solo il contenuto clinico: niente date del documento, niente diciture come documentato il o data del documento, '
    + 'niente nome del file, fonte o provenienza; la provenienza sta solo in evidence, sourceId o nei marker delle fonti';
export const CLINICAL_PRIORITY_ORDER_RULE = 'ordina diagnosi e problemi per rilevanza clinica attuale: prima le condizioni attive o in corso, '
    + 'poi le croniche stabili, per ultime quelle pregresse, risolte o solo anamnestiche';

export function buildExtractionPrompt(
    task: PromptTaskKind,
    taskObjective: string,
    dataShape: Record<string, unknown>,
    rules: string[],
    contextLabel: string,
    contextBody: string
): string {
    return [
        taskObjective,
        '',
        'Restituisci SOLO JSON valido, senza testo extra, senza backticks, senza commenti.',
        'Scrivi JSON compatto su una riga, senza spazi superflui. Usa esattamente questo envelope:',
        JSON.stringify({
            schemaVersion: AI_TASK_EXTRACTION_SCHEMA_VERSION, task,
            summary: task === 'patient_insight' ? 'una frase breve in plain text con [S2] o [DATI-INCOMPLETI]' : 'stringa breve in plain text, oppure vuota',
            data: dataShape,
        }),
        '',
        'Regole comuni:',
        '- usa solo doppi apici JSON standard',
        '- non usare null: preferisci stringa vuota o array vuoto',
        '- non aggiungere campi extra',
        `- ${CLINICAL_TEXT_PROVENANCE_RULE}`,
        ...rules.map((rule) => `- ${rule}`),
        '',
        `${contextLabel}:`,
        contextBody,
    ].join('\n');
}

export function buildPatientInsightExtractionPrompt(contextPrompt: string): string {
    return renderEmissionPlan(buildPatientInsightExtractionPlan(emissionPlan([emissionUnit(contextPrompt)])));
}

export function buildPatientInsightExtractionPlan(contextPlan: EmissionPlan): EmissionPlan {
    const prefix = buildExtractionPrompt(
        'patient_insight',
        [
            'Sei un assistente medico locale.',
            'Obiettivo: estrarre un insight clinico breve, concreto, neutro e orientato al follow-up attuale, senza produrre markdown finale.',
        ].join('\n'),
        {
          "currentState": ["frase breve con [S2] o [DATI-INCOMPLETI]"],
          "alerts": ["bullet breve con [S2] o [DATI-INCOMPLETI]"],
          "nextSteps": ["bullet operativo con [S2] o [DATI-INCOMPLETI]"],
          "gaps": ["bullet breve con [S2] o [DATI-INCOMPLETI]"]
        },
        [
            'currentState massimo 2 frasi brevi',
            'alerts massimo 2 elementi',
            'nextSteps massimo 3 elementi',
            'gaps massimo 1 elemento e solo se utile',
            'gaps solo per informazioni mancanti che limitano interpretazione, priorita o decisione clinica attuale',
            'currentState descrive il quadro clinico attuale e il follow-up immediato, non deve assorbire alert di sicurezza o monitoraggio attivo',
            'apri currentState dal problema clinico o follow-up piu attuale, non dalla lista completa delle comorbidita',
            'usa la seconda frase di currentState solo se aggiunge un secondo fatto clinico attuale o un follow-up immediato; non usarla per inventariare comorbidita croniche, terapia di sfondo o codici storici non decisivi',
            'se diario o documenti recenti descrivono un episodio acuto, una dimissione o un percorso riabilitativo, tieni entrambe le frasi di currentState ancorate a quell episodio o al suo follow-up immediato',
            'nei documenti recenti di dimissione, PS o riabilitazione, tratta mobilita ridotta, ausili, ADI/FKT e recupero funzionale come follow-up clinico attivo',
            'menziona la storia remota solo se cambia la gestione attuale',
            'non combinare nel currentState il problema attuale con comorbidita croniche non direttamente coinvolte nell evento o follow-up corrente',
            'se valori recenti o controlli pendenti riguardano una cronica attiva, mantieni esplicita la patologia nel currentState',
            'non citare diagnosi codificate o terapie attive di sfondo solo perche presenti nel contesto',
            'nei casi post-dimissione, post-PS o riabilitativi non riportare in nextSteps diagnosi o terapie croniche di sfondo se non sono esplicitamente collegate all episodio attuale o a un controllo pendente',
            'alerts solo per criticita cliniche o di sicurezza chiaramente attive nel contesto locale',
            'usa alerts per peggioramento recente, valori chiaramente anomali, sospensione o stop temporaneo di terapia, episodio acuto non ancora risolto, limitazione funzionale o ausilio che cambia sicurezza o monitoraggio',
            'nei casi post-dimissione o riabilitativi, usa alerts per limiti funzionali, deambulatore, mobilita ridotta o recupero da rivalutare se sono ancora aperti',
            'se un contenuto segnala rischio o richiede sorveglianza ravvicinata, mettilo in alerts anche se spiega il currentState o motiva un nextStep',
            'se non esistono alert reali o di sicurezza, lascia alerts vuoto',
            'se alerts e vuoto, ricontrolla che currentState e nextSteps non stiano nascondendo peggioramento, stop terapeutici, rivalutazioni urgenti, valori anomali o limiti funzionali rilevanti',
            'nextSteps solo se derivano da controlli pendenti, diario recente, osservazioni recenti, documenti recenti o terapie attive',
            'nextSteps deve contenere azioni, controlli o verifiche; non usare nextSteps per spostare fuori da alerts una criticita clinica attiva',
            'lascia gaps vuoto se il caso e gia interpretabile e i prossimi passi sono gia chiari con i dati presenti',
            'in gaps privilegia aderenza, risposta a terapia, andamento funzionale, sintomi non rivalutati o dati che mancano per leggere il problema attuale; evita gap generici che ripetono semplicemente esami gia programmati',
            'non usare gaps per duplicare nextSteps, per elencare dati mancanti ovvi o per riempire spazio',
            'nello schema [S2] e solo un esempio: scrivi il numero della fonte che citi davvero, come compare nei DATI PAZIENTE',
            'ogni stringa deve gia includere il marker di almeno una fonte o [DATI-INCOMPLETI]',
            `ogni stringa, summary compreso, al massimo ${PATIENT_INSIGHT_CLAIM_MAX_LENGTH} caratteri compresi i marker: frasi brevi, una sola idea per stringa`,
            'hard fail interno: se anche una sola stringa non contiene il marker di una fonte o [DATI-INCOMPLETI], correggi il JSON prima di rispondere',
            'in currentState, alerts, nextSteps e gaps un secondo fatto va in un altro elemento della stessa lista, con il suo marker, non nella stessa stringa',
            'non ripetere in piu stringhe o sezioni lo stesso elenco di terapie o di eventi: citalo una volta, con i suoi marker, dove serve di piu',
            'usa solo riferimenti a fonti presenti nel contesto',
            'non usare segnaposto o riferimenti generici: ogni citation deve corrispondere a un id reale presente nel contesto',
            'non copiare nelle stringhe date di registrazione o di documento, nomi di file o diciture come documentato il: la fonte si cita solo con il marker',
            'non usare markdown nelle stringhe oltre ai marker delle fonti o [DATI-INCOMPLETI]',
            'non inventare diagnosi, esami, terapie o fonti',
            PATIENT_INSIGHT_DECISION_FIDELITY_RULE,
            'non scrivere frasi rassicuranti o boilerplate come nessuna criticita se il contesto contiene episodio acuto recente, valore anomalo, stop terapeutico, limitazione funzionale o ausilio clinicamente rilevante',
            'evita etichette inferite o enfatiche come fragilita alta, elevato rischio, complesso o pericoloso se non esplicite nelle fonti',
            'non trasformare da soli codici storici, fattori sociali o stili di vita in counselling o piani generici se non esiste follow-up attivo documentato',
            'se il supporto e debole, preferisci un gap esplicito a una raccomandazione speculativa',
            'usa un italiano clinico neutro e non moralizzante',
        ],
        'DATI PAZIENTE',
        '',
    );
    return emissionPlan([prefix, ...contextPlan]);
}

export function buildSmartImportExtractionPrompt(payload: unknown): string {
    return renderEmissionPlan(buildSmartImportExtractionPlan(emissionPlan([JSON.stringify(payload, null, 2)])));
}

export function buildSmartImportExtractionPlan(contextPlan: EmissionPlan): EmissionPlan {
    const prefix = buildExtractionPrompt(
        'smart_import',
        [
            'Sei un assistente clinico locale per MediFlow.',
            'Obiettivo: proporre suggerimenti reviewable da importare nel profilo paziente, senza testo discorsivo fuori dal JSON.',
        ].join('\n'),
        {
          "diagnoses": [
            {
              "label": "patologia in italiano",
              "icdQuery": "query breve per ICD-11",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale",
              "sourceId": "id della fonte usata",
              "explicitCode": "solo se la fonte contiene gia un codice esplicito"
            }
          ],
          "therapies": [
            {
              "drugMention": "farmaco o principio attivo menzionato",
              "drugQuery": "query breve per catalogo farmaci/AIFA",
              "activePrinciple": "principio attivo se disponibile",
              "dosage": "posologia se disponibile",
              "motivation": "indicazione/contesto clinico se disponibile",
              "therapyState": "active|transition|uncertain|inactive",
              "reviewNote": "motivo breve se non immediatamente applicabile",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale",
              "sourceId": "id della fonte usata"
            }
          ],
          "servicePrescriptions": [
            {
              "serviceName": "contenitore prescrittivo non farmacologico",
              "category": "lab|imaging|visit|rehab|screening|procedure|other",
              "priority": "priorita se esplicita",
              "codeSystem": "sistema di codifica se esplicito",
              "serviceCode": "codice contenitore se esplicito",
              "clinicalQuestion": "quesito o motivazione se esplicita",
              "requestReference": "riferimento impegnativa se esplicito",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale",
              "sourceId": "id della fonte usata",
              "items": [
                {
                  "serviceName": "singola prestazione o analita esplicito",
                  "category": "lab|imaging|visit|rehab|screening|procedure|other",
                  "codeSystem": "sistema di codifica se esplicito",
                  "serviceCode": "codice se esplicito",
                  "confidence": "high|medium|low",
                  "evidence": "evidenza atomica del singolo atto",
                  "sourceId": "id della fonte usata"
                }
              ]
            }
          ]
        },
        [
            'non inventare dati non supportati dalle fonti',
            'per le diagnosi free-text non inventare codici ICD',
            'escludi negazioni e familiarita',
            'in diagnoses includi solo patologie attuali, attive o rilevanti per la gestione corrente; escludi anamnesi remota risolta o problemi solo storici se non cambiano la gestione attuale',
            'non trasformare da soli fattori di rischio, stili di vita, counselling o sospetti generici in diagnosi strutturate se non sono trattati come problema clinico attivo nelle fonti',
            'label deve restare in italiano clinico sintetico: la sola patologia, senza date, senza stato di documentazione e senza riferimenti al documento',
            CLINICAL_PRIORITY_ORDER_RULE,
            'icdQuery deve essere una query breve e specifica in inglese, adatta alla ricerca WHO ICD-11 ufficiale',
            'ogni diagnosi, terapia, prestazione e item ha il suo sourceId, che deve coincidere esattamente con un id presente nelle fonti fornite',
            'currentDiagnoses e currentActiveTherapies sono gia nella scheda: non sono fonti, non citarli come sourceId e non riproporli',
            'massimo 5 diagnosi e 10 terapie',
            'ogni terapia deve rappresentare un singolo farmaco distinto',
            'non inserire in therapies prestazioni sanitarie, visite specialistiche, esami, controlli, consulenze, impegnative o referral: non sono farmaci',
            'se una ricetta/impegnativa prescrive una prestazione specialistica, usa servicePrescriptions e non therapies anche se usa parole come prescritta o richiesta',
            'se una richiesta non farmacologica contiene piu atti, conserva il contenitore in serviceName e spacchetta i singoli atti in items',
            'per le terapie usa drugQuery come chiave breve per ricerca catalogo AIFA, preferendo brand o principio attivo con strength se esplicita ma senza frequenza, orari o note accessorie',
            'drugMention e activePrinciple devono essere il piu possibile aderenti al testo sorgente; se il principio attivo e ovvio usa una forma compatibile con il catalogo locale AIFA',
            'in therapies includi preferibilmente farmaci attivi con posologia esplicita; se la posologia manca non inventarla',
            'se il documento distingue terapia alla dimissione, terapia domiciliare e terapia di degenza, considera correnti prima la dimissione, poi la domiciliare; non promuovere automaticamente come active i farmaci citati solo nel decorso di ricovero',
            'evidence deve essere un excerpt atomico riferito al singolo farmaco o alla singola diagnosi, non un riassunto di piu elementi',
            'se una terapia e solo proposta, in switch o da confermare, usa therapyState transition o uncertain invece di active',
            'non marcare active una terapia futura, condizionale, da valutare o dipendente da controllo successivo',
            'quando una fonte descrive uno switch terapeutico, marca come transition sia il farmaco in uscita sia quello in ingresso finche il passaggio non e confermato',
            'mantieni evidence, motivation e reviewNote molto brevi e senza ripetere il contesto',
            'non riassumere la scheda paziente fuori dai campi strettamente necessari',
        ],
        'CONTESTO STRUTTURATO',
        '',
    );
    return emissionPlan([prefix, ...contextPlan]);
}

export function buildDocumentSynthesisExtractionPrompt(rawText: string): string {
    return buildExtractionPrompt(
        'document_synthesis',
        [
            'Sei un assistente clinico locale.',
            'Ricevi testo OCR grezzo di un documento medico italiano e devi estrarre solo dati supportati dal testo.',
        ].join('\n'),
        {
          "qualityLevel": "green|yellow|red",
          "qualityReason": "motivo sintetico della valutazione",
          "medications": [
            "farmaco o principio attivo esplicitamente presente nel documento, con posologia se esplicita"
          ],
          "diagnoses": [
            {
              "code": "codice ICD esplicito nel documento",
              "description": "descrizione clinica associata",
              "system": "ICD-9|ICD-10|ICD-11",
              "evidence": "breve citazione/parafrasi locale del passaggio rilevante",
              "confidence": "high|medium|low"
            }
          ],
          "problemStatements": [
            {
              "label": "problema clinico in italiano",
              "icdQuery": "query breve in inglese per ICD-11",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale"
            }
          ],
          "therapyCandidates": [
            {
              "drugMention": "farmaco o principio attivo menzionato",
              "drugQuery": "chiave breve per catalogo AIFA",
              "activePrinciple": "principio attivo se disponibile",
              "dosage": "posologia se disponibile",
              "motivation": "indicazione o contesto clinico se disponibile",
              "therapyState": "active|transition|uncertain|inactive",
              "reviewNote": "motivo breve se non immediatamente applicabile",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale"
            }
          ],
          "servicePrescriptions": [
            {
              "serviceName": "visita, esame, imaging, riabilitazione, screening o procedura prescritta",
              "category": "lab|imaging|visit|rehab|screening|procedure|other",
              "priority": "priorita se esplicita",
              "codeSystem": "sistema di codifica se esplicito",
              "serviceCode": "codice prestazione se esplicito",
              "clinicalQuestion": "quesito o motivazione se esplicita",
              "provider": "struttura o specialita se esplicita",
              "prescribedAt": "data prescrizione se esplicita",
              "requestReference": "riferimento impegnativa se esplicito",
              "confidence": "high|medium|low",
              "evidence": "breve evidenza testuale locale",
              "items": [
                {
                  "serviceName": "singolo atto richiesto, es. EMOCROMO o AST",
                  "category": "lab|imaging|visit|rehab|screening|procedure|other",
                  "codeSystem": "sistema di codifica se esplicito",
                  "serviceCode": "codice del singolo atto se esplicito",
                  "confidence": "high|medium|low",
                  "evidence": "evidenza atomica del singolo atto"
                }
              ]
            }
          ]
        },
        [
            'qualityLevel usa green se il contenuto OCR e chiaro, yellow se ambiguo o parziale, red se insufficiente o rumoroso',
            'summary deve essere un riassunto clinico conciso in plain text, senza markdown',
            'summary massimo 2 frasi brevi e non oltre 220 caratteri circa',
            'in medications includi solo terapie esplicite e correnti nel testo OCR, senza duplicati e senza presidi, detergenti o indicazioni non farmacologiche',
            'non inserire in medications o therapyCandidates visite specialistiche, prestazioni, esami, controlli, consulenze, impegnative o referral: sono prescrizioni di prestazione, non farmaci',
            'se il documento e una ricetta/impegnativa per prestazione specialistica, usa servicePrescriptions e lascia medications e therapyCandidates vuoti salvo farmaci espliciti separati',
            'in servicePrescriptions includi visite specialistiche, laboratorio, imaging, riabilitazione, screening o procedure prescritte; non copiarle in medications o therapyCandidates',
            'se una richiesta contiene un pannello o piu prestazioni, mantieni il contenitore in serviceName e spacchetta i singoli atti in items, uno per riga clinicamente distinta',
            'per esami ematochimici esplicita items separati come EMOCROMO, D-DIMERO, LDH, AST, ALT, VITAMINA D quando presenti nel testo; non inventare atti non citati',
            'in diagnoses includi solo patologie con codice ICD esplicito nel testo OCR; se il documento non riporta codici espliciti restituisci diagnoses come array vuoto e non inventare placeholder o code vuoti',
            'in problemStatements includi solo patologie attuali, attive o clinicamente rilevanti per la gestione corrente anche se prive di codice esplicito',
            'problemStatements deve usare label in italiano clinico sintetico e icdQuery breve in inglese',
            'description e label sono la sola descrizione clinica della patologia: senza date, senza stato di documentazione e senza riferimenti al documento',
            CLINICAL_PRIORITY_ORDER_RULE,
            'escludi negazioni, familiarita, anamnesi remota risolta, counselling generico e fattori di rischio non trattati come problema clinico attivo',
            'in therapyCandidates includi preferibilmente farmaci attivi con posologia esplicita; se la posologia manca non inventarla',
            'drugQuery deve essere una chiave breve per il catalogo AIFA, preferendo brand o principio attivo con strength se esplicita',
            'se il documento contiene sezioni come terapia alla dimissione o terapia domiciliare, privilegia quelle rispetto ai farmaci descritti solo durante il ricovero',
            'non marcare active antibiotici, profilassi, nutrizione enterale o terapie di degenza se non ricompaiono nella terapia alla dimissione o domiciliare',
            'se una terapia domiciliare pre-ricovero sembra sostituita da una nuova terapia alla dimissione nello stesso ambito terapeutico, usa transition o uncertain per la terapia precedente',
            'se una terapia ha durata breve, data di stop, oppure testo come fino al, poi stop, sospendere, usa transition o inactive invece di active',
            'massimo 6 medications, massimo 4 problemStatements, massimo 6 therapyCandidates e massimo 10 servicePrescriptions; se il documento contiene piu elementi tieni solo quelli piu correnti e clinicamente utili',
            'se una terapia e solo proposta, in switch o da confermare, usa therapyState transition o uncertain invece di active',
            'evidence deve restare atomica e riferita al singolo problema o farmaco',
            'non inventare posologie, farmaci o codici mancanti',
            'mantieni le stringhe molto compatte per restare entro il budget di output',
            'massimo 4 diagnosi con codice esplicito, massimo 4 problemStatements e massimo 6 therapyCandidates',
        ],
        'DOCUMENTO OCR',
        rawText,
    );
}
