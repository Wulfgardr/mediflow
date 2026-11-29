export function installSearchObservation(selectors, browser = window) {
  const { document, performance, MutationObserver } = browser;
  let patientId = null;
  let observer;
  const observation = {
    sample: null,
    arm(id) {
      observer?.disconnect();
      observation.sample = null;
      patientId = id;
    },
  };
  document.addEventListener('input', event => {
    if (!patientId || !event.target?.matches?.(selectors.input)) return;
    const start = performance.now();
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
      observation.sample = { ms: performance.now() - start };
      observer.disconnect();
    });
    observer.observe(worklist, { childList: true, characterData: true, subtree: true, attributes: true });
  }, { capture: true });
  browser.searchObservation = observation;
}
