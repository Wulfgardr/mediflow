export function installSearchObservation(selectors, browser = window) {
  const { document, performance, MutationObserver } = browser;
  let patientId = null;
  let observer;
  let generation = 0;
  const observation = {
    sample: null,
    arm(id) {
      generation++;
      observer?.disconnect();
      observation.sample = null;
      patientId = id;
    },
  };
  document.addEventListener('input', event => {
    if (!patientId || !event.target?.matches?.(selectors.input)) return;
    const start = performance.now();
    const current = generation;
    const rowSelector = selectors.row + '[data-patient-id="' + patientId + '"]';
    patientId = null;
    const worklist = document.querySelector(selectors.worklist);
    if (!worklist) throw new Error('Missing search worklist');
    observer = new MutationObserver(() => {
      const row = worklist.querySelector(rowSelector);
      if (!row || row.getBoundingClientRect().height === 0) return;
      const matched = [...worklist.querySelectorAll('span')]
        .some(node => node.textContent?.trim() === '1 risultato' && node.getBoundingClientRect().height > 0);
      if (!matched) return;
      const ms = performance.now() - start;
      observer.disconnect();
      browser.requestAnimationFrame(() => browser.requestAnimationFrame(() => {
        if (generation === current) observation.sample = { ms, frameMs: performance.now() - start };
      }));
    });
    observer.observe(worklist, { childList: true, characterData: true, subtree: true, attributes: true });
  }, { capture: true });
  browser.searchObservation = observation;
}
