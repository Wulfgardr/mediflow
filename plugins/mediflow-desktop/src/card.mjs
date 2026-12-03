export const CARD_PROTOCOL = '2026-01-26';
export const UNAVAILABLE = 'Operazione non disponibile. Verifica la richiesta nella scheda MediFlow.';
export const IDLE_LIMIT_MS = 5 * 60_000;

const ALIAS = /^[a-f0-9]{32}$/u;
const OPERATIONS = { history: 'Storia clinica', diagnoses: 'Diagnosi', therapies: 'Terapie', measurements: 'Misure ed esami',
  checkups: 'Controlli', document: 'Documento', reviewed_visit: 'Visita rivista', recorded_visit: 'Visita registrata' };
const MEASURES = { '8480-6': 'Pressione arteriosa sistolica', '8462-4': 'Pressione arteriosa diastolica', '8867-4': 'Frequenza cardiaca',
  '59408-5': 'Saturazione O2 (SpO2)', '8310-5': 'Temperatura corporea', '29463-7': 'Peso corporeo' };
const MEASURE_UNITS = ['mm[Hg]', '/min', '%', 'Cel', 'kg'];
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
const keys = (value, expected) => plain(value) && Object.keys(value).sort().join() === [...expected].sort().join();
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000;
const day = value => Number.isInteger(value) && value >= -3650 && value <= 365;

function factValue(value) {
  if (!plain(value)) return false;
  if (value.kind === 'diagnosis') return keys(value, ['kind', 'icd11', 'status']) && typeof value.icd11 === 'string'
    && /^[A-Z0-9]{4}(?:\.[A-Z0-9]{1,3})?$/u.test(value.icd11) && Object.hasOwn(STATUS.diagnosis, value.status);
  if (value.kind === 'therapy') return keys(value, ['kind', 'atc', 'status', 'dose', 'unit']) && typeof value.atc === 'string'
    && /^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$/u.test(value.atc) && Object.hasOwn(STATUS.therapy, value.status)
    && (value.dose === null || amount(value.dose)) && (value.unit === null || DOSE_UNITS.includes(value.unit));
  if (value.kind === 'measurement') return keys(value, ['kind', 'loinc', 'value', 'unit']) && Object.hasOwn(MEASURES, value.loinc)
    && amount(value.value) && MEASURE_UNITS.includes(value.unit);
  return value.kind === 'checkup' && keys(value, ['kind', 'status']) && Object.hasOwn(STATUS.checkup, value.status);
}

function releasedFact(item) {
  return keys(item, ['fact', 'reporters', 'dayOffset', 'value']) && ALIAS.test(item.fact) && day(item.dayOffset)
    && Array.isArray(item.reporters) && item.reporters.length <= 4
    && item.reporters.every(reporter => keys(reporter, ['role', 'alias']) && Object.hasOwn(REPORTERS, reporter.role) && ALIAS.test(reporter.alias))
    && factValue(item.value);
}

function projection(value) {
  return keys(value, ['version', 'operation', 'returnType', 'patient', 'source', 'revision', 'coverage', 'facts']) && value.version === 1
    && Object.hasOwn(OPERATIONS, value.operation) && ['visit_note', 'therapy', 'checkup', 'diagnosis'].includes(value.returnType)
    && [value.patient, value.source, value.revision].every(reference => ALIAS.test(reference))
    && ['complete', 'partial'].includes(value.coverage) && Array.isArray(value.facts) && value.facts.length <= 100
    && value.facts.every(releasedFact);
}

export function parseResult(result) {
  const unavailable = { kind: 'unavailable' };
  if (!plain(result) || result.isError || !Array.isArray(result.content) || result.content.length !== 1) return unavailable;
  const [block] = result.content;
  if (!plain(block) || block.type !== 'text' || typeof block.text !== 'string' || block.text.length > 65536) return unavailable;
  let value;
  try { value = JSON.parse(block.text); } catch { return unavailable; }
  if (keys(value, ['request', 'status']) && ALIAS.test(value.request) && value.status === 'awaiting_web_consent') {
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

export function describeFact(value) {
  if (value.kind === 'therapy') return `ATC ${value.atc}, ${STATUS.therapy[value.status]}${value.dose === null ? '' : ', ' + value.dose + ' ' + value.unit}`;
  if (value.kind === 'diagnosis') return `ICD-11 ${value.icd11}, ${STATUS.diagnosis[value.status]}`;
  if (value.kind === 'measurement') return `${MEASURES[value.loinc]}, ${value.value} ${value.unit}`;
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
  let accepting = true, gone = false;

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

  function show(heading, message, nodes = [], focus = false) {
    title.textContent = heading;
    status.textContent = message;
    content.replaceChildren(...nodes);
    if (focus) title.focus();
    resized();
  }
  function forget() {
    epoch++; request = null; released = null; routings = []; draftRevision = 0; busy = false;
    view.clearTimeout(idle);
  }
  function close(heading, message, focus = false) { forget(); show(heading, message, [], focus); }
  const unavailable = focus => close('Non disponibile', UNAVAILABLE, focus);
  function touch() {
    view.clearTimeout(idle);
    if (released) idle = view.setTimeout(() => close('Vista chiusa', 'Richiedi di nuovo i dati nella chat.'), IDLE_LIMIT_MS);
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

  async function send(kind) {
    const current = epoch;
    busy = true;
    status.textContent = kind === 'finish' ? 'Deposito in corso…' : 'Aggiornamento in corso…';
    try {
      const outcome = parseResult(await ask('tools/call', { name: 'mediflow_bozza_visita',
        arguments: { request, proposal: buildProposal(released, routings, draftRevision, kind) } }));
      if (current !== epoch) return;
      if (outcome.kind !== 'receipt' || outcome.status !== (kind === 'finish' ? 'deposited' : 'refined')) return unavailable(true);
      if (kind === 'finish') return deposited(outcome, true);
      draftRevision = outcome.draftRevision; busy = false;
      status.textContent = 'Bozza aggiornata.';
      touch();
    } catch { if (current === epoch) unavailable(true); }
  }

  function deposited(receipt, focus) {
    forget();
    show('Depositata in Da decidere', receipt.items === null ? 'Decidi le voci in MediFlow.'
      : receipt.items === 1 ? '1 voce da decidere in MediFlow.' : receipt.items + ' voci da decidere in MediFlow.', [openMediFlow()], focus);
  }

  function facts(value) {
    released = value; routings = value.facts.map(defaultRouting); draftRevision = 0;
    const list = element('ul');
    for (const [index, item] of value.facts.entries()) {
      const row = element('li');
      const label = element('label');
      const text = element('span', describeFact(item.value) + ' · ' + describeDay(item.dayOffset));
      const select = element('select');
      for (const [id, name] of ROUTINGS) {
        const option = element('option', name);
        option.value = id; option.selected = id === routings[index];
        select.append(option);
      }
      select.addEventListener('change', () => { routings[index] = select.value; touch(); });
      label.append(text, select);
      row.append(label);
      if (item.reporters.length) row.append(element('p', 'Riferito da: ' + item.reporters.map(reporter => REPORTERS[reporter.role]).join(', '), 'meta'));
      list.append(row);
    }
    const nodes = [];
    if (value.coverage === 'partial') nodes.push(element('p', 'La fonte contiene altri dati, leggibili nella scheda.', 'meta'));
    if (value.facts.length && request) {
      const actions = element('div', undefined, 'actions');
      actions.append(action('Aggiorna la bozza', () => send('refine')), action('Deposita in Da decidere', () => send('finish'), true));
      nodes.push(list, actions, element('p', 'In Da decidere scegli cosa entra in scheda.', 'meta'));
    } else if (value.facts.length) nodes.push(list);
    show(OPERATIONS[value.operation], value.facts.length === 1 ? '1 fatto' : value.facts.length + ' fatti', nodes);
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
      return show('Codice per MediFlow', 'Nella scheda del paziente apri Azioni, poi Collega questa chat, e incolla il codice.', [code, openMediFlow()]);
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
      forget(); accepting = true;
      const reference = message.params?.arguments?.request;
      request = typeof reference === 'string' && ALIAS.test(reference) ? reference : null;
    } else if (message.method === 'ui/notifications/tool-result') { if (accepting) result(message.params); }
    else if (message.method === 'ui/notifications/tool-cancelled') { accepting = false; close('Richiesta annullata', 'Ripeti la richiesta nella chat.'); }
    else if (message.method === 'ui/notifications/host-context-changed') theme(message.params);
    else if (message.method === 'ui/resource-teardown') { gone = true; accepting = false; close('Vista chiusa', ''); post({ id: message.id, result: {} }); }
    else if (message.method === 'ping') post({ id: message.id, result: {} });
    else if (message.id !== undefined) post({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  });
  for (const type of ['pointerdown', 'keydown']) page.addEventListener(type, touch, { passive: true });
  view.addEventListener('pagehide', () => close('Vista chiusa', ''));

  ask('ui/initialize', { protocolVersion: CARD_PROTOCOL, appInfo: { name: 'mediflow-desktop-card', version: '1.0.0' }, appCapabilities: {} })
    .then(initialized => { theme(initialized?.hostContext); post({ method: 'ui/notifications/initialized' }); resized(); })
    .catch(() => unavailable(false));
}

if (typeof window !== 'undefined' && window.parent !== window) mount(window, window.parent);
