import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { HASH_REQUEST_EVENT, requestHashTarget, subscribeHashArrival } from './use-hash-target.ts';

type Scroll = { id: string; behavior: string; block: string };

function installBrowser(initialHash: string, { reducedMotion = false } = {}) {
    const target = new EventTarget();
    const location = { hash: initialHash };
    const scrolls: Scroll[] = [];
    const browserWindow = Object.assign(target, {
        location,
        matchMedia: (query: string) => ({ matches: reducedMotion && query === '(prefers-reduced-motion: reduce)' }),
    });
    const browserDocument = {
        getElementById: (id: string) => ({
            scrollIntoView: ({ behavior, block }: { behavior: string; block: string }) => scrolls.push({ id, behavior, block }),
        }),
    };
    Object.assign(globalThis, { window: browserWindow, document: browserDocument });
    const navigate = (hash: string) => {
        location.hash = hash;
        target.dispatchEvent(new Event('hashchange'));
    };
    return { location, scrolls, navigate };
}

afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
});

test('l’ancora già nell’URL arriva quando la sezione diventa disponibile, anche dopo una lettura asincrona', () => {
    const browser = installBrowser('#dettatura');
    let arrivals = 0;
    const stop = subscribeHashArrival('dettatura', () => { arrivals += 1; });
    assert.equal(arrivals, 1);
    assert.deepEqual(browser.scrolls, [{ id: 'dettatura', behavior: 'smooth', block: 'start' }]);
    stop();
});

test('con movimento ridotto lo scorrimento verso l’ancora è immediato', () => {
    const browser = installBrowser('#dettatura', { reducedMotion: true });
    const stop = subscribeHashArrival('dettatura', () => {});
    assert.deepEqual(browser.scrolls, [{ id: 'dettatura', behavior: 'auto', block: 'start' }]);
    stop();
});

test('un’ancora diversa nell’URL non scatena l’arrivo', () => {
    const browser = installBrowser('#altro');
    let arrivals = 0;
    const stop = subscribeHashArrival('cambio-pin', () => { arrivals += 1; });
    browser.navigate('#ancora-altro');
    assert.equal(arrivals, 0);
    assert.deepEqual(browser.scrolls, []);
    stop();
});

test('riselezionare l’ancora già nell’URL arriva di nuovo senza cambiare l’hash', () => {
    const browser = installBrowser('');
    let arrivals = 0;
    const stop = subscribeHashArrival('cambio-pin', () => { arrivals += 1; });
    requestHashTarget('#cambio-pin');
    browser.navigate(browser.location.hash);
    assert.equal(arrivals, 1);

    requestHashTarget('#cambio-pin');
    assert.equal(browser.location.hash, '#cambio-pin');
    assert.equal(arrivals, 2);
    assert.equal(browser.scrolls.length, 2);

    stop();
    window.dispatchEvent(new CustomEvent(HASH_REQUEST_EVENT, { detail: '#cambio-pin' }));
    assert.equal(arrivals, 2);
});
