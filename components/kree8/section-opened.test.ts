import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { test } from 'node:test';
import { jsx, jsxs } from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';

type LoadHook = (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { load: LoadHook }) => void };

registerHooks({
    load(url, context, nextLoad) {
        if (url.endsWith('.module.css')) {
            return { format: 'commonjs', shortCircuit: true, source: 'const names = new Proxy({}, { get: (_target, key) => String(key) }); module.exports = { __esModule: true, default: names };' };
        }
        return nextLoad(url, context);
    },
});

const modules = async () => ({ ...await import('./collapsible-section'), ...await import('./section-opened') });

async function section(props: { keepMounted?: boolean; defaultOpen?: boolean }): Promise<string> {
    const { CollapsibleSection, MountOnSectionOpen } = await modules();
    return renderToStaticMarkup(jsxs(CollapsibleSection, { id: 'sintetica', title: 'Sezione sintetica', ...props, children: [
        jsx('p', { 'data-subito': '', children: 'Conteggio sintetico' }, 'subito'),
        jsx(MountOnSectionOpen, { children: jsx('form', { 'data-differito': '' }) }, 'differito'),
    ] }));
}

test('una sezione keepMounted chiusa monta subito il resto ma non il contenuto differito', async () => {
    const html = await section({ keepMounted: true });
    assert.match(html, /data-subito/u);
    assert.doesNotMatch(html, /data-differito/u);
});

test('una sezione aperta monta il contenuto differito', async () => {
    assert.match(await section({ keepMounted: true, defaultOpen: true }), /data-differito/u);
    assert.match(await section({ defaultOpen: true }), /data-differito/u);
});

test('fuori da una sezione il contenuto differito si monta subito', async () => {
    const { MountOnSectionOpen } = await modules();
    assert.equal(renderToStaticMarkup(jsx(MountOnSectionOpen, { children: jsx('form', {}) })), '<form></form>');
});

test('da chiusa lascia solo il segnaposto delle ancore dichiarate', async () => {
    const { MountOnSectionOpen, SectionOpenedProvider } = await modules();
    const closed = (anchors?: readonly string[]) => renderToStaticMarkup(jsx(SectionOpenedProvider, { opened: false, children: jsx(MountOnSectionOpen, { anchors, children: jsx('form', { id: 'document-insights' }) }) }));
    assert.equal(closed(['document-synthesis', 'document-insights']), '<span hidden="" data-deferred-anchors="document-synthesis document-insights"></span>');
    assert.equal(closed(), '');
});
