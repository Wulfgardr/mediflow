import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { completeSissPortalHandoff, isAllowedSissHandoffUrl, prepareSissPortalWindow } from './siss';
import { SISS_ACTION_URLS, SISS_URLS } from './siss-urls';

type PopupStub = {
    opener: unknown;
    location: { href: string };
    blurCalls: number;
    focusCalls: number;
    blur: () => void;
    focus: () => void;
};

function createPopupStub(): PopupStub {
    return {
        opener: { source: 'test' },
        location: { href: '' },
        blurCalls: 0,
        focusCalls: 0,
        blur() {
            this.blurCalls += 1;
        },
        focus() {
            this.focusCalls += 1;
        },
    };
}

function replaceGlobal(name: 'window' | 'navigator' | 'document', value: unknown): () => void {
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, name);
    const previous = globalThis[name];

    Object.defineProperty(globalThis, name, {
        value,
        configurable: true,
        writable: true,
    });

    return () => {
        if (hadOwn) {
            Object.defineProperty(globalThis, name, {
                value: previous,
                configurable: true,
                writable: true,
            });
            return;
        }

        Reflect.deleteProperty(globalThis, name);
    };
}

function muteConsoleWarn(): () => void {
    const original = console.warn;
    console.warn = () => undefined;
    return () => {
        console.warn = original;
    };
}

function captureConsoleError(): {
    calls: unknown[][];
    restore: () => void;
} {
    const original = console.error;
    const calls: unknown[][] = [];
    console.error = (...args: unknown[]) => {
        calls.push(args);
    };
    return {
        calls,
        restore: () => {
            console.error = original;
        },
    };
}

test('prepareSissPortalWindow detaches opener on pre-opened popup', () => {
    const popup = createPopupStub();
    let localFocusCalls = 0;
    const restoreWindow = replaceGlobal('window', {
        open: () => popup,
        focus: () => {
            localFocusCalls += 1;
        },
    });

    try {
        const prepared = prepareSissPortalWindow();
        assert.equal(prepared, popup as unknown as Window);
        assert.equal(popup.opener, null);
        assert.equal(popup.blurCalls, 1);
        assert.equal(localFocusCalls, 1);
    } finally {
        restoreWindow();
    }
});

test('completeSissPortalHandoff reuses provided popup without opening a second window', async () => {
    const popup = createPopupStub();
    let openCalls = 0;
    let copiedText: string | null = null;

    const restoreWindow = replaceGlobal('window', {
        open: () => {
            openCalls += 1;
            return popup;
        },
    });
    const restoreNavigator = replaceGlobal('navigator', {
        clipboard: {
            writeText: async (value: string) => {
                copiedText = value;
            },
        },
    });
    const restoreDocument = replaceGlobal('document', {
        createElement: () => {
            throw new Error('fallback not expected');
        },
        body: {
            appendChild: () => undefined,
            removeChild: () => undefined,
        },
        execCommand: () => true,
    });

    try {
        const result = await completeSissPortalHandoff({
            handoffUrl: SISS_URLS.PRESCRITTIVO_REGIONALE,
            clipboardText: demoIdentifier(11).toLowerCase(),
            popupWindow: popup as unknown as Window,
        });

        assert.equal(openCalls, 0);
        assert.equal(copiedText, demoIdentifier(11));
        assert.doesNotMatch(result.message, /CF_TEST_00000011/i);
        assert.doesNotMatch(result.message, new RegExp(demoIdentifier(11), 'i'));
        assert.equal(popup.location.href, SISS_URLS.PRESCRITTIVO_REGIONALE);
        assert.equal(popup.focusCalls, 1);
        assert.deepEqual(result, {
            success: true,
            opened: true,
            message: 'Codice fiscale copiato negli appunti: incolla con ⌘V nel portale regionale.',
        });
    } finally {
        restoreDocument();
        restoreNavigator();
        restoreWindow();
    }
});

test('completeSissPortalHandoff reports blocked popup when pre-open fails', async () => {
    const restoreWindow = replaceGlobal('window', {
        open: () => null,
    });

    try {
        const result = await completeSissPortalHandoff({
            handoffUrl: SISS_URLS.PRESCRITTIVO_REGIONALE,
        });

        assert.deepEqual(result, {
            success: false,
            opened: false,
            message: 'Il browser ha bloccato l\'apertura del portale SISS. Consenti i popup e riprova.',
        });
    } finally {
        restoreWindow();
    }
});

test('completeSissPortalHandoff keeps the popup open when clipboard copy fails', async () => {
    const popup = createPopupStub();
    const restoreConsoleWarn = muteConsoleWarn();
    const restoreWindow = replaceGlobal('window', {
        open: () => popup,
    });
    const restoreNavigator = replaceGlobal('navigator', {
        clipboard: {
            writeText: async () => {
                throw new Error('clipboard denied');
            },
        },
    });
    const restoreDocument = replaceGlobal('document', {
        createElement: () => {
            throw new Error('fallback denied');
        },
        body: {
            appendChild: () => undefined,
            removeChild: () => undefined,
        },
        execCommand: () => false,
    });

    try {
        const result = await completeSissPortalHandoff({
            handoffUrl: SISS_URLS.FSE,
            clipboardText: demoIdentifier(11).toLowerCase(),
            popupWindow: popup as unknown as Window,
        });

        assert.equal(popup.location.href, SISS_URLS.FSE);
        assert.doesNotMatch(result.message, /CF_TEST_00000011/i);
        assert.doesNotMatch(result.message, new RegExp(demoIdentifier(11), 'i'));
        assert.equal(popup.focusCalls, 1);
        assert.deepEqual(result, {
            success: false,
            opened: true,
            message: 'Portale SISS aperto, ma copia negli appunti non riuscita. Copia il codice fiscale dall’intestazione della scheda.',
        });
    } finally {
        restoreDocument();
        restoreNavigator();
        restoreWindow();
        restoreConsoleWarn();
    }
});

test('SISS: the code stays out of clipboard errors and the fallback leaves no text field', async t => {
    const id = demoIdentifier(11);
    const warnings: unknown[][] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args); });
    t.after(replaceGlobal('window', { open: createPopupStub, focus() {} }));
    const restoreNavigator = replaceGlobal('navigator', {
        clipboard: { writeText: async (text: string) => { throw new Error('Denied ' + text); } },
    });
    let attached = false;
    const remove = () => { attached = false; };
    const restoreDocument = replaceGlobal('document', {
        hasFocus: () => true,
        createElement: () => ({ setAttribute() {}, style: {}, select() {}, focus() {}, remove }),
        body: { appendChild() { attached = true; }, removeChild: remove },
        execCommand: () => attached,
    });
    try {
        const result = await completeSissPortalHandoff({
            handoffUrl: SISS_URLS.FSE, clipboardText: id,
        });
        assert.deepEqual([result.success, attached], [true, false]);
        assert.deepEqual(warnings, [['SISS clipboard write unavailable', 'error']]);
        assert.doesNotMatch(warnings.flat().map(String).join(' '), new RegExp(id, 'i'));
    } finally {
        restoreDocument();
        restoreNavigator();
    }
});

test('completeSissPortalHandoff skips clipboard writes when the document is not focused', async () => {
    const popup = createPopupStub();
    let writeCalls = 0;
    const capturedErrors = captureConsoleError();
    const restoreWindow = replaceGlobal('window', {
        open: () => popup,
    });
    const restoreNavigator = replaceGlobal('navigator', {
        clipboard: {
            writeText: async () => {
                writeCalls += 1;
                throw new Error('clipboard should not be called');
            },
        },
    });
    const restoreDocument = replaceGlobal('document', {
        hasFocus: () => false,
        createElement: () => {
            throw new Error('fallback should not be called');
        },
        body: {
            appendChild: () => undefined,
            removeChild: () => undefined,
        },
        execCommand: () => false,
    });

    try {
        const result = await completeSissPortalHandoff({
            handoffUrl: SISS_URLS.PRESCRITTIVO_REGIONALE,
            clipboardText: demoIdentifier(11).toLowerCase(),
            popupWindow: popup as unknown as Window,
        });

        assert.equal(writeCalls, 0);
        assert.equal(capturedErrors.calls.length, 0);
        assert.equal(popup.location.href, SISS_URLS.PRESCRITTIVO_REGIONALE);
        assert.equal(popup.focusCalls, 1);
        assert.deepEqual(result, {
            success: false,
            opened: true,
            message: 'Portale SISS aperto, ma copia negli appunti non riuscita. Copia il codice fiscale dall’intestazione della scheda.',
        });
    } finally {
        restoreDocument();
        restoreNavigator();
        restoreWindow();
        capturedErrors.restore();
    }
});

const SECURE = 'https:';
const PLAIN = 'http:';

test('the SISS popup only ever navigates to a canonical page of the regional portal', async () => {
    for (const handoffUrl of [
        'javascript:alert(document.cookie)',
        ' JavaScript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        `${PLAIN}//operatorisiss.servizirl.it/fse/`,
        `${SECURE}//operatorisiss.servizirl.it.attacker.example/fse/`,
        `${SECURE}//user:secret@operatorisiss.servizirl.it/fse/`,
        `${SECURE}//attacker.example/`,
        `${SECURE}//operatorisiss.servizirl.it/fse/`,
        `${SECURE}//operatorisiss.servizirl.it/prescrittivoRegionale/pages/dashboard`,
        `${SISS_URLS.PRESCRITTIVO_REGIONALE}?x=1`,
        `${SISS_URLS.FSE}#cf`,
        `${SISS_URLS.FSE}extra`,
        SISS_URLS.EROGAZIONE_AMBULATORIALE,
        '/api/patients',
        '',
    ]) {
        assert.equal(isAllowedSissHandoffUrl(handoffUrl), false, handoffUrl);
        const popup = { ...createPopupStub(), closed: false, close() { this.closed = true; } };
        const result = await completeSissPortalHandoff({ handoffUrl, popupWindow: popup as unknown as Window });
        assert.equal(result.success, false, handoffUrl);
        assert.equal(result.opened, false, handoffUrl);
        assert.equal(popup.location.href, '', handoffUrl);
        assert.equal(popup.closed, true, handoffUrl);
    }
    const canonical = Object.values(SISS_ACTION_URLS);
    assert.equal(canonical.length, 11);
    for (const handoffUrl of [...canonical, ` ${SISS_URLS.FSE} `]) {
        assert.equal(isAllowedSissHandoffUrl(handoffUrl), true, handoffUrl);
    }
});

for (const when of ['prima della richiesta', 'in attesa degli appunti']) test('SISS non tenta una nuova copia al cambio di persona ' + when, async t => {
    const controller = new AbortController();
    const popup = createPopupStub();
    let writes = 0, fallback = 0, opened = 0, closed = 0;
    Object.assign(popup, { close() { closed++; } });
    const restore = [
        replaceGlobal('window', { open: () => { opened++; return popup; }, focus() {} }),
        replaceGlobal('navigator', { clipboard: { writeText: async () => {
            writes++;
            controller.abort();
            throw new Error('Copia interrotta');
        } } }),
        replaceGlobal('document', { hasFocus: () => true, createElement() { fallback++; throw new Error('Cambio di persona'); } }),
    ];
    t.after(() => restore.forEach(reset => reset()));
    t.mock.method(console, 'warn', () => {});
    if (when === 'prima della richiesta') controller.abort();
    const result = await completeSissPortalHandoff({ handoffUrl: SISS_URLS.FSE, clipboardText: demoIdentifier(11), signal: controller.signal });
    assert.equal(opened, when === 'prima della richiesta' ? 0 : 1);
    assert.equal(closed, opened);
    assert.deepEqual({ writes, fallback, opened: result.opened, url: popup.location.href },
        { writes: when === 'prima della richiesta' ? 0 : 1, fallback: 0, opened: false, url: '' });
});

for (const ignored of [true, false]) test('SISS separa la finestra dalla scheda, operazione ' + (ignored ? 'ignorata' : 'negata'), t => {
    const popup = createPopupStub();
    let closed = false;
    Object.defineProperty(popup, 'opener', ignored ? { get: () => ({}), set() {} } : { writable: false });
    Object.assign(popup, { close() { closed = true; } });
    t.after(replaceGlobal('window', { open: () => popup, focus() {} }));
    t.mock.method(console, 'warn', () => {});
    assert.equal(prepareSissPortalWindow(), null);
    assert.equal(closed, true);
});
