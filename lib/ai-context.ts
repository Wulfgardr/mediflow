import { patientAgeLabel } from './patient-identity';
import { db, type Attachment, type Diagnosis, type DocumentInsight } from '@/lib/db';
import { estimateAIInsightComplexityScore, getAIInsightRuntimeSettings } from '@/lib/ai-insight-settings';
import { compactText, joinWithin, labelled, normalizeComparableText, renderDocumentEvidencePackContext, truncateWithin, uniqueBy } from '@/lib/domain/documents/document-evidence-pack';
import { documentExcerpt, evidenceNovelty, retrieveEvidence, type EvidenceSource } from '@/lib/domain/documents/smart-retrieval';
import { compareClinicalDatesDesc as compareDatesDesc, parseClinicalDate } from './clinical-date';
import { clinicalRelevanceRank, hasClinicalContent, stripDocumentProvenance } from './clinical-statement-text';
import { readPatientDatedRecords } from '@/lib/patient-structured-fields';
import { UNREADABLE_LIST_SUMMARY } from '@/lib/encrypted-list';
import { dedupeDocumentInsightsForContext } from '@/lib/domain/documents/document-insight-context';
import { normalizeDocumentInput } from '@/lib/domain/documents/document-input-normalization';
import { parseDocumentParseEvidenceArtifactSnapshot, projectDocumentInsightFromArtifact } from '@/lib/domain/documents/document-parse-evidence-artifact';
import {
    MEDIFLOW_EVIDENCE_QUEUE_SCHEMA_VERSION, buildEvidenceQueue, getIncludedEvidenceQueueItems, type EvidenceQueueCitation,
} from '@/lib/domain/documents/evidence-queue-contract';
import { clinicalRichTextToPlainText } from '@/lib/clinical-rich-text';
import { scaleInterpretationVersionLabel } from '@/lib/scale-history';
import { classifyObservationRange, formatReferenceRange, UNCERTAIN_NUMBER } from '@/lib/observation-range';

const FLAG_WORDS = { alto: 'sopra range', basso: 'sotto range', 'da verificare': `${UNCERTAIN_NUMBER},` };

interface PatientInsightSourceLine {
    promptLine: string;
    versionSignature?: string;
    evidenceSourceId?: string;
    evidenceSchemaVersion?: typeof MEDIFLOW_EVIDENCE_QUEUE_SCHEMA_VERSION;
    citation?: EvidenceQueueCitation | undefined;
}

export interface PatientInsightSourceRef extends PatientInsightSourceLine {
    id: string;
    section: string;
    label: string;
}

export interface PatientInsightContextSnapshot {
    prompt: string;
    sourceRefs: PatientInsightSourceRef[];
    limitations: string[];
    outputMaxTokens: number;
    patientName: { firstName: string; lastName: string };
    contextHash: string;
}

function computeContextHash(sourceRefs: PatientInsightSourceRef[]): string {
    const signature = sourceRefs
        .map((ref) => [ref.id, ref.promptLine, ref.evidenceSourceId, ref.versionSignature].join('|'))
        .join('\n');
    let hash = 0x811c9dc5;
    for (let i = 0; i < signature.length; i += 1) hash = Math.imul(hash ^ signature.charCodeAt(i), 0x01000193);
    return (hash >>> 0).toString(16).padStart(8, '0');
}

const MAX_SECTION_ITEMS = 5;
const MAX_ATTACHMENT_TEXT_RECOVERY = 2;
const CONTAMINATED_NOTE = /\*\*(?:quadro attuale|attenzioni|prossimi passi|gap da chiarire|fonti usate per i claim|limiti noti|riassunto clinico):\*\*|\[(?:s\d+|dati-incompleti)(?:,\s*(?:s\d+|dati-incompleti))*\]/iu;
const LOW_SIGNAL_ATTACHMENT_SUMMARIES = new Set([
    '',
    'nessuna informazione rilevante trovata.',
    'allegato alla visita',
    'documento allegato (analizzato)',
    'sintesi clinica documento disabilitata localmente.',
    'analisi completata (nessuna diagnosi esplicita rilevata)',
]);

export interface PatientInsightContextBuildOptions {
    recoverAttachmentText?: (attachment: Attachment) => Promise<string>;
}

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();
const formatDate = (value: unknown) => parseClinicalDate(value)?.toLocaleDateString('it-IT') ?? '';
const attachmentSummary = (attachment: Attachment) => (typeof attachment.summarySnapshot === 'string' ? attachment.summarySnapshot.trim() : '');
const isLowSignalSummary = (summary: string) => LOW_SIGNAL_ATTACHMENT_SUMMARIES.has(collapse(summary).toLowerCase());

function versionSignature(name: string, at: unknown, record: object): string {
    const { updatedAt } = { updatedAt: null, ...record };
    return [[name, at], ['updated', updatedAt]].map(([key, value]) => `${key}:${parseClinicalDate(value)?.toISOString() ?? ''}`).join('|');
}

/** Diagnosi lette per il modello: solo l'enunciato clinico, una volta sola, prima le attive e poi le pregresse. */
function prioritizeDiagnoses(records: readonly Diagnosis[]): Diagnosis[] {
    const ranked = records
        .map((diagnosis) => {
            const description = stripDocumentProvenance(compactText(diagnosis.description, 140));
            const code = compactText(diagnosis.code, 32).toUpperCase();
            const statement = hasClinicalContent(description) ? description : '';
            return { diagnosis: { ...diagnosis, code, description: statement }, rank: clinicalRelevanceRank(statement), key: code || statement.toLowerCase() };
        })
        .filter(({ key }) => Boolean(key))
        .sort((left, right) => left.rank - right.rank || compareDatesDesc(left.diagnosis.date, right.diagnosis.date));
    return uniqueBy(ranked, ({ key }) => key).map(({ diagnosis }) => diagnosis);
}

function documentSource(sourceId: string, name: string, documentDate: unknown, rendered: string, evidence: string = rendered, claims: string = evidence): EvidenceSource {
    const fileName = compactText(name, 80), date = formatDate(documentDate);
    const label = fileName ? `${fileName}${labelled(' (', date, ')')}` : date;
    return { sourceId, label, documentDate, text: `- ${labelled('', label, ': ')}${rendered}`, context: `${fileName} ${evidence}`, claims };
}

function renderDocumentInsightContext(insight: DocumentInsight, maxChars: number): EvidenceSource[] {
    const diagnoses = insight.extractedData?.diagnoses ?? [], medications = insight.extractedData?.medications ?? [];
    const structured = [...diagnoses.map((diagnosis) => diagnosis.description), ...medications].map(normalizeComparableText).filter(Boolean);
    const documented = insight.evidencePack
        ? renderDocumentEvidencePackContext(insight.evidencePack, Math.min(320, maxChars)).split(' | ')
        : Object.entries({
            'Diagnosi documentate': diagnoses.slice(0, 3).map((diagnosis) => `${diagnosis.system} ${diagnosis.code}: ${compactText(diagnosis.description, 70)}`),
            'Terapie documentate': medications.slice(0, 4).map((medication) => compactText(medication, 80)).filter(Boolean),
        }).map(([title, items]) => labelled(`${title}: `, items.join('; ')));
    const highlights = documentExcerpt(insight.rawMarkdown || '', Math.min(260, maxChars)).split(' | ').map((line) => line.trim())
        .filter((line) => {
            const normalized = normalizeComparableText(line);
            return normalized && !structured.some((value) => normalized.includes(value) || value.includes(normalized));
        })
        .sort((left, right) => evidenceNovelty(right) - evidenceNovelty(left))
        .map((line, index) => (index ? line : `Estratto: ${line}`));
    const parts = [...documented, ...highlights, labelled('Sintesi: ', compactText(insight.summary, 150))].filter(Boolean);
    const bounded = parts.length && parts[0]!.length > maxChars ? [truncateWithin(parts[0], maxChars), ...parts.slice(1)] : parts;
    const rendered = joinWithin(bounded, maxChars) || truncateWithin(parts[0], maxChars);
    return rendered ? [documentSource(insight.id, insight.fileName, insight.date, rendered, rendered, [rendered, ...medications].join('\n'))] : [];
}

async function attachmentSource(attachment: Attachment, maxChars: number, recover: PatientInsightContextBuildOptions['recoverAttachmentText']) {
    const summary = attachmentSummary(attachment), source = documentSource.bind(null, attachment.id, attachment.name, attachment.createdAt);
    if (!isLowSignalSummary(summary)) return { sources: [source(compactText(summary, maxChars))], recovered: false };
    const text = compactText(normalizeDocumentInput(await recover?.(attachment) ?? '').normalizedText, maxChars * 4);
    const excerpt = documentExcerpt(text, Math.min(320, maxChars)) || compactText(text, Math.min(maxChars, 320));
    return { sources: excerpt ? [source(`Estratto diretto allegato: ${excerpt}`, text)] : [], recovered: Boolean(excerpt) };
}

export async function buildPatientInsightContext(
    patientId: string,
    options: PatientInsightContextBuildOptions = {},
): Promise<PatientInsightContextSnapshot> {
    const patient = await db.patients.get(patientId);
    if (!patientId || patient?.id !== patientId) {
        return {
            prompt: '',
            sourceRefs: [],
            limitations: ['Paziente non trovato nel database locale.'],
            outputMaxTokens: 512,
            patientName: { firstName: '', lastName: '' },
            contextHash: computeContextHash([]),
        };
    }

    const age = patientAgeLabel(patient) ?? 'N/A';
    const readableDiagnoses = readPatientDatedRecords<Diagnosis>(patient.diagnoses);
    const allDiagnoses = prioritizeDiagnoses(readableDiagnoses ?? []);

    const scope = { patientId: patient.id };
    const read = { rejectAuthUnavailable: true };
    const [allEntries, therapies, observations, checkups, attachments] = await Promise.all([
        db.entries.query(scope).filter(entry => entry.patientId === patient.id).toArray(read),
        db.therapies.query(scope).filter(therapy => therapy.patientId === patient.id && therapy.status === 'active').toArray(read),
        db.observations.query(scope).filter(observation => observation.patientId === patient.id).toArray(read),
        db.checkups.query(scope).filter(checkup => checkup.patientId === patient.id && checkup.status !== 'completed' && checkup.status !== 'cancelled').toArray(read),
        db.attachments.query({ ...scope, metadataOnly: !options.recoverAttachmentText }).filter(attachment => attachment.patientId === patient.id).toArray(read),
    ]);
    const activeEntries = allEntries.filter(entry => !entry.deletedAt && entry.content?.trim())
        .sort((left, right) => compareDatesDesc(left.date, right.date));
    therapies.sort((left, right) => compareDatesDesc(left.startDate, right.startDate));
    observations.sort((left, right) => compareDatesDesc(left.observedAt, right.observedAt));
    checkups.sort((left, right) => new Date(left.date).getTime() - new Date(right.date).getTime());
    attachments.sort((left, right) => compareDatesDesc(left.createdAt, right.createdAt));
    const evidenceQueue = buildEvidenceQueue({
        patientId: patient.id,
        generatedAt: new Date(),
        attachments: attachments.map((attachment) => ({
            id: attachment.id,
            patientId: attachment.patientId,
            fileName: attachment.name,
            createdAt: attachment.createdAt,
            parseEvidenceArtifactSnapshot: attachment.parseEvidenceArtifactSnapshot,
            summarySnapshot: attachment.summarySnapshot,
            sourceVersion: attachment.createdAt instanceof Date ? attachment.createdAt.toISOString() : undefined,
        })),
        diaryEntries: activeEntries.map((entry) => ({
            id: entry.id,
            patientId: entry.patientId,
            date: entry.date,
            type: String(entry.type ?? ''),
            title: typeof entry.title === 'string' ? entry.title : undefined,
            content: clinicalRichTextToPlainText(entry.content),
            deletedAt: entry.deletedAt,
            version: (entry as { version?: string | number | null }).version,
        })),
    });

    const readableArchiveInsights = readPatientDatedRecords<DocumentInsight>(patient.documentInsights);
    const archive = dedupeDocumentInsightsForContext((readableArchiveInsights ?? []).sort((left, right) => compareDatesDesc(left.date, right.date)));
    const settings = await getAIInsightRuntimeSettings({
        patientComplexityScore: estimateAIInsightComplexityScore({
            diagnoses: allDiagnoses.length, entries: activeEntries.length, documents: archive.insights.length + attachments.length,
        }),
    });
    const maxChars = settings.maxDocumentSummaryChars;
    const attachmentById = new Map(attachments.map((attachment) => [attachment.id, attachment] as const));
    const archived = archive.insights.map((insight) => ({ insight, attachmentId: typeof insight.attachmentId === 'string' ? insight.attachmentId.trim() : '' }));
    const archivedAttachmentIds = new Set(archived.map(({ attachmentId }) => attachmentId));
    const archiveSources = archived.flatMap(({ insight, attachmentId }) => {
        const artifact = parseDocumentParseEvidenceArtifactSnapshot(attachmentById.get(attachmentId)?.parseEvidenceArtifactSnapshot);
        return renderDocumentInsightContext(artifact ? projectDocumentInsightFromArtifact(artifact) : insight, maxChars);
    });
    const unarchived = attachments.filter((attachment) => !archivedAttachmentIds.has(attachment.id));
    const recoverable = new Set(unarchived.filter((attachment) => attachment.data && isLowSignalSummary(attachmentSummary(attachment))).slice(0, MAX_ATTACHMENT_TEXT_RECOVERY));
    const attachmentSources = await Promise.all(unarchived.map((attachment) => (
        attachmentSource(attachment, maxChars, recoverable.has(attachment) ? options.recoverAttachmentText : undefined))));
    const retrieval = retrieveEvidence([...archiveSources, ...attachmentSources.flatMap(({ sources }) => sources)], {
        maxChars: settings.maxDocumentContextChars, maxDocuments: settings.maxDocuments, order: 'recency',
    });
    const documentLines = retrieval.selected.map(({ text }) => text);
    const omittedFor = new Set(retrieval.omitted.map(({ reason }) => reason));
    const conflicting = retrieval.conflicts.map(({ sourceId, newerSourceId }) => [sourceId, newerSourceId]);
    const selected = new Set(retrieval.selected.map(({ sourceId }) => sourceId));
    const overBudget = new Set(retrieval.omitted.filter(({ reason }) => reason === 'budget_exceeded').map(({ sourceId }) => sourceId));
    const patientNotes = typeof patient.notes === 'string' ? patient.notes.trim() : '';
    const contaminatedNotes = CONTAMINATED_NOTE.test(collapse(patientNotes));
    const limitations = ([
        [!readableDiagnoses, UNREADABLE_LIST_SUMMARY.diagnoses],
        [!readableArchiveInsights, UNREADABLE_LIST_SUMMARY.documentInsights],
        [attachmentSources.some(({ recovered }) => recovered), 'Alcuni allegati senza sintesi clinica strutturata sono stati riletti direttamente dal file per arricchire il contesto AI.'],
        [attachmentSources.some(({ sources }) => !sources.length), 'Gli allegati con snapshot generico o assente non sono stati usati come fonti documentali finche non esiste testo clinico recuperabile.'],
        [omittedFor.has('budget_exceeded'), `Il contesto documentale AI e stato ridotto a ${documentLines.length} documenti per rispettare il budget configurato.`],
        [omittedFor.has('stale_background'), 'Documenti cronici o stale sullo stesso dominio di fonti piu recenti sono stati de-prioritizzati nel contesto AI.'],
        [conflicting.some(pair => pair.every(id => selected.has(id))), 'Documenti in possibile contrasto fra loro sono stati mantenuti nel contesto AI.'],
        [conflicting.some(pair => pair.some(id => overBudget.has(id))), 'Documenti in possibile contrasto con altre fonti restano fuori dal contesto AI per il budget configurato.'],
        [archive.omittedCount > 0, 'Documenti AI sovrapposti sullo stesso episodio sono stati consolidati per ridurre duplicazioni nel contesto.'],
        [contaminatedNotes, 'Le note narrative della scheda sono state escluse dal contesto AI per possibili residui di output automatico.'],
    ] as const).filter(([applies]) => applies).map(([, text]) => text);

    const profileLines = [
        `- Anagrafica clinica: eta ${age}.`,
        `- ADI: ${patient.isAdi ? 'si' : 'no'}.`,
        labelled('- Profilo monitoraggio: ', patient.monitoringProfile, '.'),
        contaminatedNotes ? '' : labelled('- Note scheda: ', compactText(patientNotes)),
    ].filter(Boolean);

    const diagnosisLines = readableDiagnoses ? allDiagnoses.slice(0, MAX_SECTION_ITEMS)
        .map((diagnosis) => {
            const coded = labelled(`${diagnosis.system || 'ICD'} `, diagnosis.code);
            return `- ${[coded, diagnosis.description].filter(Boolean).join(': ')}${labelled(' (registrata il ', formatDate(diagnosis.date), ')')}`;
        }) : [`- ${UNREADABLE_LIST_SUMMARY.diagnoses} [DATI-INCOMPLETI]`];

    const therapyLines = therapies
        .slice(0, MAX_SECTION_ITEMS)
        .map((therapy) => {
            const indication = labelled('; indicazione ', compactText(therapy.diagnosisName, 80));
            return {
                promptLine: `- ${compactText(therapy.drugName, 80)} ${compactText(therapy.dosage, 60)}${indication}`,
                versionSignature: versionSignature('start', therapy.startDate, therapy),
            };
        });

    const observationLines = observations
        .slice(0, MAX_SECTION_ITEMS)
        .map((observation) => {
            const note = labelled('; note ', compactText(observation.notes, 90));
            const flag = classifyObservationRange(observation);
            const outOfRange = flag
                ? ` (${FLAG_WORDS[flag]} rif ${formatReferenceRange(observation.refLow, observation.refHigh, observation.refText)})`
                : '';
            return {
                promptLine: `- ${compactText(observation.display, 90)} (${observation.code}) = ${observation.value} ${observation.unitCode}${outOfRange} [${formatDate(observation.observedAt)}]${note}`,
                versionSignature: versionSignature('observed', observation.observedAt, observation),
            };
        });

    const checkupLines = checkups
        .slice(0, MAX_SECTION_ITEMS)
        .map((checkup) => {
            const note = labelled('; note ', compactText(checkup.notes, 90));
            return `- ${formatDate(checkup.date)}: ${compactText(checkup.title, 120)}${note}`;
        });

    const entriesById = new Map(activeEntries.map((entry) => [entry.id, entry] as const));
    const diaryLines: PatientInsightSourceLine[] = getIncludedEvidenceQueueItems(evidenceQueue)
        .filter((item) => item.source.type === 'diary_entry')
        .slice(0, MAX_SECTION_ITEMS)
        .map((item) => {
            const entryId = item.source.id.replace(/^diary:/, '');
            const entry = entriesById.get(entryId);
            const snippets = Array.from(new Set(
                item.renderableClaims
                    .map((claim) => compactText(claim.citation.snippet, 160))
                    .filter(Boolean),
            ));
            const [rendered, budget] = snippets.length
                ? [snippets.join(' | '), snippets.length * 163 - 3] : [compactText(clinicalRichTextToPlainText(entry?.content ?? '')), 220];
            const interpretationVersion = entry?.type === 'scale'
                ? scaleInterpretationVersionLabel(entry.metadata) : null;
            const versionedRendered = interpretationVersion
                ? compactText(`${interpretationVersion}. ${rendered}`, budget - 2) : rendered;

            return {
                promptLine: `- [${formatDate(entry?.date)}] ${String(entry?.type ?? 'note').toUpperCase()}: ${versionedRendered}`,
                evidenceSourceId: item.source.id,
                evidenceSchemaVersion: evidenceQueue.schemaVersion,
                citation: item.renderableClaims[0]?.citation,
            };
        });

    const sourceRefs: PatientInsightSourceRef[] = [];
    const sections = ([
        ['Profilo strutturato', 'PROFILO STRUTTURATO', profileLines, 'Nessuna informazione strutturata disponibile.'],
        ['Diagnosi codificate', 'DIAGNOSI CODIFICATE', diagnosisLines, 'Nessuna diagnosi codificata registrata.'],
        ['Terapie attive', 'TERAPIE ATTIVE', therapyLines, 'Nessuna terapia attiva registrata.'],
        ['Osservazioni recenti', 'OSSERVAZIONI RECENTI', observationLines, 'Nessuna osservazione recente.'],
        ['Controlli pendenti', 'CONTROLLI PENDENTI', checkupLines, 'Nessun controllo pendente.'],
        ['Diario clinico recente', 'DIARIO CLINICO RECENTE', diaryLines, 'Nessuna nota recente.'],
        ['Documenti recenti', 'DOCUMENTI RECENTI', documentLines, readableArchiveInsights ? 'Nessun documento analizzato.' : `${UNREADABLE_LIST_SUMMARY.documentInsights} [DATI-INCOMPLETI]`],
    ] satisfies [string, string, (string | PatientInsightSourceLine)[], string][]).flatMap(([section, heading, lines, empty]) => {
        const refs = lines.map((line): PatientInsightSourceLine => (typeof line === 'string' ? { promptLine: line } : line))
            .map((line) => ({ ...line, promptLine: line.promptLine.replace(/^-\s+/, '').trim() })).filter((line) => line.promptLine)
            .map((line, offset) => ({ ...line, id: `S${sourceRefs.length + offset + 1}`, section, label: `${section}: ${compactText(line.promptLine, 160)}` }));
        sourceRefs.push(...refs);
        return [`[${heading}]`, refs.map((ref) => `[${ref.id}] ${ref.promptLine}`).join('\n') || empty, ''];
    });

    const prompt = [
        `--- CONTESTO PAZIENTE (ID: ${patient.id}) ---`,
        `DATI BASE: Eta: ${age}`,
        '',
        'REGOLE HARD:',
        '- Ogni claim principale deve terminare con uno o piu riferimenti [Sx] presenti nel contesto oppure [DATI-INCOMPLETI].',
        '- Non usare mai note narrative contaminate da precedenti output AI come fonte clinica.',
        '- Non inventare fonti, nomi di persona o dettagli non presenti.',
        '- Dai priorita clinica a documenti recenti, diario clinico recente, osservazioni recenti e controlli pendenti.',
        '- Usa diagnosi codificate e profilo strutturato come contesto di sfondo: evita cataloghi anamnestici se non cambiano la gestione attuale.',
        '- Considera la sezione TERAPIE ATTIVE come fonte primaria della terapia corrente; le terapie riportate nei documenti recenti sono documentate/storiche finche non trovano conferma nello stato attivo o nel diario clinico recente.',
        '- Se una fonte storica o sociale non e chiaramente attiva o rilevante oggi, omettila oppure marcala come [DATI-INCOMPLETI].',
        '',
        ...sections.slice(0, -1),
        '--- FINE CONTESTO ---',
        'Usa solo queste informazioni per rispondere alla richiesta dell\'utente.',
    ].join('\n');

    return {
        prompt,
        sourceRefs,
        limitations,
        outputMaxTokens: settings.outputMaxTokens,
        patientName: { firstName: patient.firstName, lastName: patient.lastName },
        contextHash: computeContextHash(sourceRefs),
    };
}
