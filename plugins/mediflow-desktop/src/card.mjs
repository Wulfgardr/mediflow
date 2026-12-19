export const CARD_PROTOCOL = '2026-01-26';
export const UNAVAILABLE = 'Operazione non disponibile. Verifica la richiesta nella scheda MediFlow.';
export const IDLE_LIMIT_MS = 5 * 60_000;

const alias = value => typeof value === 'string' && /^[a-f0-9]{32}$/u.test(value);
const OPERATIONS = { history: 'Storia clinica', diagnoses: 'Diagnosi', therapies: 'Terapie', measurements: 'Misure ed esami',
  checkups: 'Controlli', document: 'Documento', reviewed_visit: 'Visita rivista', recorded_visit: 'Visita registrata' };
const KIND = { diagnoses: 'diagnosis', therapies: 'therapy', measurements: 'measurement', checkups: 'checkup' };
const MEASURES = { '8480-6': 'Pressione arteriosa sistolica', '8462-4': 'Pressione arteriosa diastolica', '8867-4': 'Frequenza cardiaca',
  '59408-5': 'Saturazione O2 (SpO2)', '8310-5': 'Temperatura corporea', '29463-7': 'Peso corporeo' };
const MEASURE_UNITS = {
  '8480-6': ['mm[Hg]', 400], '8462-4': ['mm[Hg]', 300], '8867-4': ['/min', 400],
  '59408-5': ['%', 100], '8310-5': ['Cel', 50], '29463-7': ['kg', 700],
};
const DOSE_UNITS = ['mg', 'g', 'ug', 'mL', '[iU]'];
const STATUS = {
  diagnosis: { present: 'presente', absent: 'assente', uncertain: 'incerta' },
  therapy: { active: 'in corso', stopped: 'sospesa o conclusa', uncertain: 'stato incerto' },
  checkup: { planned: 'programmato', completed: 'completato', cancelled: 'annullato', uncertain: 'con stato incerto' },
};
const REPORTERS = { caregiver: 'familiare o caregiver', clinician: 'clinico' };
export const ROUTINGS = Object.freeze([
  ['history', 'Anamnesi'], ['findings', 'Reperti'], ['assessment', 'Valutazione'], ['plan', 'Piano'],
  ['tangent', 'Digressione'], ['third_party', 'Altra persona'], ['interruption', 'Interruzione'], ['phone_call', 'Telefonata'],
]);
const SECTIONS = ['history', 'findings', 'assessment', 'plan'];
const DEFAULT_ROUTING = { diagnosis: 'assessment', therapy: 'plan', checkup: 'plan', measurement: 'findings' };

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const known = (map, key) => typeof key === 'string' && Object.hasOwn(map, key);
const keys = (value, expected) => plain(value) && Object.keys(value).length === expected.length && expected.every(key => known(value, key));
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000 && value === Number(value.toFixed(3));
const day = value => Number.isInteger(value) && value >= -3650 && value <= 365;

function factValue(value) {
  if (!plain(value)) return false;
  if (value.kind === 'diagnosis') return keys(value, ['kind', 'icd11', 'status']) && typeof value.icd11 === 'string'
    && /^[A-Z0-9]{4}(?:\.[A-Z0-9]{1,3})?$/u.test(value.icd11) && known(STATUS.diagnosis, value.status);
  if (value.kind === 'therapy') return keys(value, ['kind', 'atc', 'status', 'dose', 'unit']) && typeof value.atc === 'string'
    && /^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$/u.test(value.atc) && known(STATUS.therapy, value.status)
    && ((value.dose === null && value.unit === null) || (amount(value.dose) && value.dose > 0 && DOSE_UNITS.includes(value.unit)));
  if (value.kind === 'measurement') return keys(value, ['kind', 'loinc', 'value', 'unit']) && known(MEASURES, value.loinc)
    && amount(value.value) && value.unit === MEASURE_UNITS[value.loinc][0] && value.value <= MEASURE_UNITS[value.loinc][1];
  return value.kind === 'checkup' && keys(value, ['kind', 'status']) && known(STATUS.checkup, value.status);
}

function releasedFact(item) {
  return keys(item, ['fact', 'reporters', 'dayOffset', 'value']) && alias(item.fact) && day(item.dayOffset)
    && Array.isArray(item.reporters) && item.reporters.length <= 4
    && item.reporters.every(reporter => keys(reporter, ['role', 'alias']) && known(REPORTERS, reporter.role) && alias(reporter.alias))
    && factValue(item.value);
}

function projection(value) {
  return keys(value, ['version', 'operation', 'returnType', 'patient', 'source', 'revision', 'coverage', 'facts']) && value.version === 1
    && known(OPERATIONS, value.operation) && ['visit_note', 'therapy', 'checkup', 'diagnosis'].includes(value.returnType)
    && [value.patient, value.source, value.revision].every(reference => alias(reference))
    && ['complete', 'partial'].includes(value.coverage) && Array.isArray(value.facts) && value.facts.length <= 100
    && value.facts.every(item => releasedFact(item) && (!KIND[value.operation] || KIND[value.operation] === item.value.kind))
    && new Set(value.facts.map(item => item.fact)).size === value.facts.length;
}

export function parseResult(result) {
  const unavailable = { kind: 'unavailable' };
  if (!plain(result) || result.isError || !Array.isArray(result.content) || result.content.length !== 1) return unavailable;
  const [block] = result.content;
  if (!plain(block) || block.type !== 'text' || typeof block.text !== 'string' || block.text.length > 65536) return unavailable;
  let value;
  try { value = JSON.parse(block.text); } catch { return unavailable; }
  if (keys(value, ['request', 'status']) && alias(value.request) && value.status === 'awaiting_web_consent') {
    return { kind: 'code', request: value.request };
  }
  if (projection(value)) return { kind: 'facts', projection: value };
  const receipt = plain(value) && Number.isInteger(value.draftRevision) && value.draftRevision >= 1 && value.draftRevision <= 33;
  if (receipt && keys(value, ['draftRevision', 'status']) && ['refined', 'deposited'].includes(value.status)) {
    return { kind: 'receipt', draftRevision: value.draftRevision, status: value.status, items: null };
  }
  if (receipt && keys(value, ['draftRevision', 'status', 'items']) && value.status === 'deposited'
    && Number.isInteger(value.items) && value.items >= 1 && value.items <= 17) {
    return { kind: 'receipt', draftRevision: value.draftRevision, status: 'deposited', items: value.items };
  }
  return unavailable;
}

export function describeDay(days) {
  if (days === 0) return 'oggi';
  if (days === -1) return 'ieri';
  if (days === 1) return 'domani';
  return days < 0 ? Math.abs(days) + ' giorni fa' : 'tra ' + days + ' giorni';
}

const UNITS = { 'mm[Hg]': 'mmHg', Cel: '°C', '[iU]': 'UI', ug: 'microgrammi' };
const quantity = (amount, unit) => String(amount).replace('.', ',') + ' ' + (UNITS[unit] ?? unit);

export function describeFact(value) {
  if (value.kind === 'therapy') return `ATC ${value.atc}, ${STATUS.therapy[value.status]}${value.dose === null ? '' : ', ' + quantity(value.dose, value.unit)}`;
  if (value.kind === 'diagnosis') return `ICD-11 ${value.icd11}, ${STATUS.diagnosis[value.status]}`;
  if (value.kind === 'measurement') return `${MEASURES[value.loinc]}, ${quantity(value.value, value.unit)}`;
  return `Controllo ${STATUS.checkup[value.status]}`;
}

export const defaultRouting = fact => DEFAULT_ROUTING[fact.value.kind];

export function buildProposal(released, routings, draftRevision, action) {
  return { version: 1, type: released.returnType, action, draftRevision,
    patient: released.patient, source: released.source, revision: released.revision,
    items: released.facts.map((item, index) => ({ fact: item.fact,
      routing: SECTIONS.includes(routings[index]) ? { disposition: 'patient_fact', section: routings[index] } : { disposition: routings[index] },
      reporters: item.reporters })) };
}

export function mount(view, host) {
  const page = view.document;
  const title = page.getElementById('title'), status = page.getElementById('status'), content = page.getElementById('content');
  const pending = new Map();
  let sequence = 0, epoch = 0, request = null, released = null, routings = [], draftRevision = 0, idle = null, busy = false;
  let accepting = true, gone = false, review;

  const post = message => host.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const ask = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = view.setTimeout(() => { pending.delete(id); reject(new Error('timeout')); }, 20_000);
    pending.set(id, { resolve, reject, timer });
    post({ id, method, params });
  });
  const element = (tag, text, className) => {
    const node = page.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const action = (label, run, primary) => {
    const button = element('button', label, primary ? 'primary' : undefined);
    button.type = 'button';
    button.addEventListener('click', event => { if (event.isTrusted && !busy) void run(); });
    return button;
  };
  const resized = () => post({ method: 'ui/notifications/size-changed',
    params: { width: page.documentElement.scrollWidth, height: page.documentElement.scrollHeight } });

  function show(heading, message, nodes = [], focus = false, step = '') {
    page.documentElement.dataset.step = step;
    content.setAttribute('aria-busy', 'false');
    title.textContent = heading;
    status.textContent = message;
    content.replaceChildren(...nodes);
    if (focus) title.focus();
    resized();
  }
  function forget() {
    epoch++; review = null; request = null; released = null; routings = []; draftRevision = 0; busy = false;
    view.clearTimeout(idle);
  }
  function close(heading, message, focus = false) { accepting = false; forget(); show(heading, message, [], focus); }
  const unavailable = focus => close('Non disponibile', UNAVAILABLE, focus);
  function touch() {
    if (!released) return;
    view.clearTimeout(idle);
    idle = view.setTimeout(() => close('Vista chiusa', 'Richiedi di nuovo i dati nella chat.'), IDLE_LIMIT_MS);
  }

  async function open() {
    const current = epoch;
    busy = true;
    try {
      const result = await ask('tools/call', { name: 'mediflow_apri', arguments: { intent: 'search' } });
      if (current !== epoch) return;
      status.textContent = result?.isError ? 'MediFlow non risponde. Aprilo e riprova.' : 'Continua in MediFlow.';
    } catch { if (current === epoch) status.textContent = 'MediFlow non risponde. Aprilo e riprova.'; }
    finally { if (current === epoch) busy = false; }
  }
  const openMediFlow = () => action('Apri MediFlow', open);

  function updateReview() {
    const { summary, revision, selects, refine, finish } = review;
    const count = routings.filter(id => SECTIONS.includes(id)).length;
    summary.textContent = 'Nella nota ' + count + ' · Esclusi ' + (routings.length - count);
    revision.textContent = draftRevision ? 'Bozza ' + draftRevision : 'Bozza iniziale';
    for (const field of selects) field.disabled = busy;
    finish.disabled = busy || count === 0;
    refine.disabled = finish.disabled || draftRevision >= 32;
    content.setAttribute('aria-busy', String(busy));
  }

  async function send(kind) {
    const current = epoch;
    busy = true;
    updateReview();
    status.textContent = kind === 'finish' ? 'Deposito in corso…' : 'Aggiornamento in corso…';
    try {
      const outcome = parseResult(await ask('tools/call', { name: 'mediflow_bozza_visita',
        arguments: { request, proposal: buildProposal(released, routings, draftRevision, kind) } }));
      if (current !== epoch) return;
      if (outcome.kind !== 'receipt' || outcome.draftRevision !== draftRevision + 1 || outcome.status !== (kind === 'finish' ? 'deposited' : 'refined')) return unavailable(true);
      if (kind === 'finish') return deposited(outcome, true);
      draftRevision = outcome.draftRevision; busy = false;
      for (const [index, select] of review.selects.entries()) {
        if (['third_party', 'interruption', 'phone_call'].includes(routings[index])) select.firstElementChild.disabled = true;
      }
      updateReview();
      status.textContent = draftRevision >= 32 ? 'Hai raggiunto il limite di revisioni. Puoi ancora depositare la nota.' : 'Bozza aggiornata.';
      review.finish.focus();
      touch();
    } catch { if (current === epoch) unavailable(true); }
  }

  function deposited(receipt, focus) {
    forget();
    show('Depositata in Da decidere', receipt.items === null ? 'La proposta attende la tua decisione in MediFlow.'
      : receipt.items === 1 ? '1 voce da decidere in MediFlow.' : receipt.items + ' voci da decidere in MediFlow.', [element('p', 'La scheda resterà invariata fino alla conferma.', 'meta'), openMediFlow()], focus, 'deposited');
  }

  function facts(value) {
    released = value;
    routings = value.facts.map(defaultRouting);
    const list = element('ul');
    const nodes = [], selects = [];
    if (value.coverage === 'partial') nodes.push(element('p', 'Lettura parziale. Apri la scheda per controllare gli altri dati della fonte.', 'notice'));
    if (!routings.length) {
      accepting = false; forget();
      return show(OPERATIONS[value.operation], 'Nessun fatto disponibile in questa selezione.', [...nodes, openMediFlow()]);
    }
    if (value.returnType !== 'visit_note') request = null;
    if (request) nodes.push(element('p', 'Scegli la sezione per ogni fatto. Escludi telefonate, interruzioni e dati di altre persone.', 'guide'));
    for (const [index, item] of value.facts.entries()) {
      const row = element('li'), label = element(request ? 'label' : 'div');
      const text = element('span', describeFact(item.value) + ' · ' + describeDay(item.dayOffset));
      label.append(text);
      if (request) {
        const select = element('select');
        const include = element('optgroup'), exclude = element('optgroup');
        include.label = 'Nella nota'; exclude.label = 'Escludi dalla nota';
        for (const [id, name] of ROUTINGS) {
          const option = element('option', name);
          option.value = id; option.selected = id === routings[index];
          (SECTIONS.includes(id) ? include : exclude).append(option);
        }
        select.append(include, exclude);
        select.addEventListener('change', () => {
          if (busy) return;
          routings[index] = select.value;
          row.dataset.excluded = String(!SECTIONS.includes(select.value));
          status.textContent = routings.some(id => SECTIONS.includes(id)) ? 'Modifiche da rivedere.' : 'Scegli almeno un fatto da includere nella nota.';
          updateReview(); touch(); resized();
        });
        selects.push(select); label.append(select);
      }
      row.append(label);
      if (item.reporters.length) row.append(element('p', 'Riferito da ' + item.reporters.map(reporter => REPORTERS[reporter.role]).join(', '), 'meta'));
      list.append(row);
    }
    nodes.push(list);
    if (request) {
      const actions = element('div', undefined, 'actions'), footer = element('div', undefined, 'review');
      const counts = element('div', undefined, 'counts');
      const revision = element('span'), summary = element('strong');
      summary.setAttribute('aria-live', 'polite');
      counts.append(revision, summary);
      const refine = action('Aggiorna la bozza', () => send('refine'));
      const finish = action('Deposita in Da decidere', () => send('finish'), true);
      review = { summary, revision, selects, refine, finish };
      actions.append(refine, finish);
      footer.append(counts, actions, element('p', 'Solo la conferma in MediFlow modifica la scheda.', 'meta'));
      nodes.push(footer); updateReview();
    }
    show(OPERATIONS[value.operation], routings.length === 1 ? '1 fatto' : routings.length + ' fatti', nodes, false, 'review');
    touch();
  }

  function result(value) {
    const outcome = parseResult(value);
    if (outcome.kind === 'code') {
      forget();
      const code = element('input', undefined, 'code');
      code.readOnly = true; code.value = outcome.request;
      code.setAttribute('aria-label', 'Codice');
      code.addEventListener('focus', () => code.select());
      idle = view.setTimeout(() => close('Codice scaduto', 'Se non hai aperto l’anteprima, chiedi un nuovo codice nella chat.'), 60_000);
      return show('Codice per MediFlow', 'Apri «Collega questa chat» sotto la trascrizione o dal menu Azioni della scheda.', [
        element('p', 'Incolla il codice nella scheda entro un minuto.', 'guide'), code, openMediFlow(),
        element('p', 'Controlla i dati e autorizza l’invio. Riporta qui il codice di consegna che vedrai in MediFlow.', 'meta'),
      ], false, 'code');
    }
    if (outcome.kind === 'facts') { const origin = request; forget(); request = origin; return facts(outcome.projection); }
    if (outcome.kind === 'receipt' && outcome.status === 'deposited') return deposited(outcome, false);
    if (outcome.kind === 'receipt') return close('Bozza aggiornata', '');
    unavailable(false);
  }

  function theme(context) {
    if (context?.theme === 'dark' || context?.theme === 'light') page.documentElement.dataset.theme = context.theme === 'dark' ? 'grafite' : 'giorno';
  }

  view.addEventListener('message', event => {
    const message = event.data;
    if (event.source !== host || !plain(message) || message.jsonrpc !== '2.0') return;
    if (message.method === undefined) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id); view.clearTimeout(waiting.timer);
      if (plain(message.error)) waiting.reject(new Error('refused')); else waiting.resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-input') {
      if (gone) return;
      forget(); accepting = true; show('In attesa di MediFlow', '');
      const reference = message.params?.arguments?.request;
      request = alias(reference) ? reference : null;
    } else if (message.method === 'ui/notifications/tool-result') { if (accepting) { accepting = false; result(message.params); } }
    else if (message.method === 'ui/notifications/tool-cancelled') { accepting = false; close('Richiesta annullata', 'Ripeti la richiesta nella chat.'); }
    else if (message.method === 'ui/notifications/host-context-changed') theme(message.params);
    else if (message.method === 'ui/resource-teardown') { gone = true; accepting = false; close('Vista chiusa', ''); post({ id: message.id, result: {} }); }
    else if (message.method === 'ping') post({ id: message.id, result: {} });
    else if (message.id !== undefined) post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  });
  for (const type of ['pointerdown', 'keydown']) page.addEventListener(type, touch, { passive: true });
  view.addEventListener('pagehide', () => { gone = true; close('Vista chiusa', ''); });

  ask('ui/initialize', { protocolVersion: CARD_PROTOCOL, appInfo: { name: 'mediflow-desktop-card', version: '1.0.0' }, appCapabilities: {} })
    .then(initialized => { theme(initialized?.hostContext); post({ method: 'ui/notifications/initialized' }); resized(); })
    .catch(() => unavailable(false));
}

if (typeof window !== 'undefined' && window.parent !== window) mount(window, window.parent);
