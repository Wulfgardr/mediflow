import fs from 'node:fs';
import { reviewAgentFact } from '../../lib/agent-visit-facts.ts';
import { parsePreparedExtraction, preparedDossierFacts, preparedPatientKey } from '../../lib/domain/documents/dossier-prepared.ts';
import { clinicalFactContext, contextReview, isHistoricalTherapy } from '../../lib/domain/documents/clinical-context-lexicon.ts';
import { dictatedCheckup } from '../../lib/domain/documents/dictated-checkup.ts';
import { dictatedTherapy } from '../../lib/domain/documents/therapy-evidence.ts';
import { collectDossierTaxCodes, splitDossierUnits } from '../../lib/domain/documents/dossier-import.ts';

const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const additions = new Map();
for (const source of payload.extraction.sources) {
  const added = Object.groupBy(source.facts, fact => ['allergy', 'checkup'].includes(fact.kind) ? fact.kind : 'prepared');
  additions.set(source.sha256, added);
  source.facts = added.prepared ?? [];
}
const parsed = parsePreparedExtraction(JSON.stringify(payload.extraction));
if (!parsed.ok) throw Error(parsed.error);
const counts = { verified: 0, approximate: 0, rifiutati: 0 };
const reasons = [];
if (parsed.warnings.length || parsed.value.sources.length !== payload.files.length) throw Error('Fonti o fatti ignorati dal parser');
function uniqueQuote(text, quote) {
  if (!quote) return null;
  const escaped = quote.trim().split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('\\s+');
  const matches = new RegExp('(?<![\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'giu');
  const found = matches.exec(text);
  return found && !matches.test(text) ? found : null;
}
const visitDate = parsed.value.sources.find(source => source.fileName === 'nota-visita.pdf')?.documentDate ?? '9999-12-31';
function checkupRefusal({ values, quote }, text, readable, spoken) {
  const match = uniqueQuote(text, quote);
  const supported = match && uniqueQuote(readable, quote) && dictatedCheckup(values, text, match.index, match.index + match[0].length, visitDate, spoken);
  return supported ? undefined : 'CONTROLLO_SOLO_IN_NOTA: ' + values.title;
}
function count(refused, check) {
  if (refused) { counts.rifiutati++; reasons.push(refused); }
  else counts[check]++;
}

for (const source of parsed.value.sources) {
  const file = payload.files.find(f => f.sha256 === source.sha256);
  if (!file) throw Error('sha256 non abbinato');
  if (preparedPatientKey(source.patient, file.text) !== `cf:${payload.cf}`) throw Error('CF non presente nella fonte');
  const codes = collectDossierTaxCodes(file.text);
  if (codes.some(code => code.value !== payload.cf && !payload.physicianCodes.includes(code.value) && !code.explicitProfessional)) {
    throw Error('CF estraneo o ambiguo nel PDF');
  }
  if (source.fileName === 'nota-visita.pdf' && !codes.some(code => code.value === payload.cf && code.role === 'patient_cf')) {
    throw Error('CF nota non riconosciuto come paziente');
  }
  const fromTranscript = source.fileName === 'trascrizione-visita.pdf';
  const text = fromTranscript ? payload.transcript : file.text;
  const result = preparedDossierFacts({ source, text, units: splitDossierUnits(text, null).units, documentDate: null, parserFacts: [], now: new Date() });
  if (result.facts.length !== source.facts.length) throw Error('Fatti persi o sintesi non prevista');
  const { allergy = [], checkup = [] } = additions.get(source.sha256);
  for (const fact of checkup) count(checkupRefusal(fact, text, file.text, fromTranscript), 'verified');
  for (const [index, fact] of [...result.facts, ...allergy].entries()) {
    if (fact.kind === 'diagnosis' || fact.kind === 'allergy') {
      const { values, quote } = source.facts[index] ?? fact;
      const review = reviewAgentFact(fact.kind, values, file.text, quote ?? '', source.fileName);
      const accepted = fact.kind === 'allergy' || ['verified', 'approximate', 'subject_conflict'].includes(fact.values.preparedCheck);
      const refused = !review ? 'not_found' : review.excluded ? 'negata_o_di_altri' : review.reviewBlockers[0] ?? (accepted ? undefined : fact.values.preparedCheck);
      count(refused, fact.values.preparedCheck === 'approximate' ? 'approximate' : 'verified');
      continue;
    }
    let reason = fact.negated ? 'negation' : fact.values.contextReview;
    if (fromTranscript && !reason) {
      const input = source.facts[index];
      const match = uniqueQuote(text, input.quote);
      if (!match || !uniqueQuote(file.text, input.quote)) reason = 'citazione_non_univoca_o_non_leggibile';
      else {
        const [start, end] = [match.index, match.index + match[0].length];
        const context = clinicalFactContext(input.kind, input.values, dictatedTherapy(input.kind, source.fileName, input.values, text, start, end), start, end);
        reason = contextReview(context, input.kind === 'therapy' && isHistoricalTherapy(input.values.status));
      }
    }
    const check = fact.values.preparedCheck;
    count(reason || (['verified', 'approximate'].includes(check) ? undefined : check), check);
  }
}
process.stdout.write(JSON.stringify({ ...counts, motivi: reasons }) + '\n');
process.exitCode = counts.rifiutati ? 1 : 0;
