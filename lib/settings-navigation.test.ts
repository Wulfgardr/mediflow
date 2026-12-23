import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import {
    CHANGE_PIN_ANCHOR,
    DEVICES_ANCHOR,
    DICTATION_ANCHOR,
    SETTINGS_ADVANCED_ID,
    SETTINGS_NAV_ENTRIES,
    SETTINGS_OVERVIEW,
    SETTINGS_SECTIONS,
    isSettingsItemActive,
    isSettingsSectionOpen,
    searchSettingsNav,
    settingsPageHeading,
    settingsReturnTarget,
    settingsRoutePath,
} from './settings-navigation';
import { LEGACY_SETTINGS_MOVES, LEGACY_SETTINGS_SEARCH_TERMS, legacySettingsOwner } from './settings-navigation.test-support.ts';

const items = SETTINGS_NAV_ENTRIES.map(entry => entry.item);
const advanced = SETTINGS_SECTIONS.find(section => section.id === SETTINGS_ADVANCED_ID);

test('the first view has everyday sections plus Repertori and Analisi, with Avanzate last', () => {
    assert.equal(SETTINGS_SECTIONS.length, 9);
    assert.deepEqual(SETTINGS_SECTIONS.map(section => section.label), [
        'Profilo', 'Sedi e ambulatori', 'Accesso e dispositivi', 'Backup', 'Aspetto', 'Intelligenza e riservatezza', 'Repertori', 'Analisi', 'Avanzate',
    ]);
    assert.deepEqual(SETTINGS_SECTIONS.map(section => section.href), [
        '/settings/profilo', '/settings/ambulatories', '/settings/accesso', '/settings/backup', '/settings/aspetto', '/settings/intelligenza', '/settings/repertori', '/analytics', '/settings/avanzate',
    ]);
});

test('Avanzate lists eight entries in order with the initial reset last and alone in danger tone', () => {
    assert.ok(advanced?.children);
    assert.deepEqual(advanced.children.map(item => item.label), [
        'Conservazione dei fascicoli', 'Modelli sul Mac', 'Regolazioni delle funzioni', 'Verifiche dei modelli',
        'Privacy e norme', 'Stato del sistema', 'Strumenti di collaudo', 'Ripristino della configurazione iniziale',
    ]);
    assert.deepEqual(items.filter(item => item.tone === 'danger').map(item => item.id), ['zona-pericolo']);
    assert.equal(advanced.children.at(-1)?.id, 'zona-pericolo');
});

test('every nav item points to a valid route and has unique, searchable metadata', () => {
    assert.equal(new Set(items.map(item => item.id)).size, items.length);
    assert.equal(new Set(items.map(item => item.href)).size, items.length);
    for (const item of items) {
        assert.ok(item.href.startsWith('/settings') || item.href === '/analytics', `${item.id} href valid`);
        assert.ok(item.keywords.length > 0, `${item.id} has keywords`);
        assert.ok(item.description.length > 0, `${item.id} has a description`);
    }
});

test('every navigation href resolves to a settings route page', () => {
    for (const item of items) {
        const routePage = path.join(process.cwd(), 'app', ...settingsRoutePath(item).split('/').filter(Boolean), 'page.tsx');
        assert.ok(existsSync(routePage), `${item.href} resolves to ${routePage}`);
    }
});

test('no existing address disappears: every route of the previous navigation is still listed', () => {
    const routes = new Set(items.map(settingsRoutePath));
    for (const route of Object.keys(LEGACY_SETTINGS_SEARCH_TERMS)) assert.ok(routes.has(LEGACY_SETTINGS_MOVES[route] ?? route), route);
    assert.equal(Object.keys(LEGACY_SETTINGS_SEARCH_TERMS).length, 18);
});

test('every previous label and keyword is still a search term of the same page and finds it', () => {
    const normalized = (value: string) => value.toLowerCase();
    for (const [route, terms] of Object.entries(LEGACY_SETTINGS_SEARCH_TERMS)) {
        for (const term of terms) {
            const owner = legacySettingsOwner(route, term);
            const owners = items.filter(item => settingsRoutePath(item) === owner);
            const listed = (item: (typeof items)[number]) => [item, ...(item.anchors ?? [])]
                .some(target => normalized(target.label) === normalized(term) || target.keywords.includes(normalized(term)));
            assert.ok(owners.some(listed),
                `«${term}» is still listed on ${route}`);
            assert.ok(searchSettingsNav(term, 20).some(match => settingsRoutePath(match.item) === owner),
                `«${term}» finds ${owner}`);
        }
    }
});

test('everyday words from the proposal find the right page first', () => {
    const expectations: Array<[string, string]> = [
        ['tema scuro', 'aspetto'], ['cambiare pin', 'accesso'], ['sede predefinita', 'ambulatori'],
        ['copia dell’archivio', 'backup'], ['spegnere l’intelligenza', 'intelligenza'], ['esce dal mac', 'intelligenza'],
        ['iphone', 'accesso'], ['ollama', 'ai-modelli'], ['come il sistema', 'aspetto'],
    ];
    for (const [query, id] of expectations) assert.equal(searchSettingsNav(query)[0]?.item.id, id, query);
});

test('technical words removed from titles still lead to their page', () => {
    const expectations: Array<[string, string]> = [
        ['fabric', '/settings/intelligenza'], ['repertori', '/settings/repertori'], ['governance', '/settings/ai/governance'],
        ['zona pericolo', '/settings/zona-pericolo'], ['home-base', `/settings/accesso#${DEVICES_ANCHOR}`], ['agenti', '/settings/agenti'],
        ['Claude', '/settings/agenti'], ['Claude.app', '/settings/agenti'], ['ChatGPT.app', '/settings/agenti'], ['Codex in ChatGPT', '/settings/agenti'],
        ['mandato', '/settings/agenti'], ['diagnostica', '/settings/diagnostica'], ['sviluppo', '/settings/sviluppo'],
        ['compliance', '/settings/compliance'],
    ];
    for (const [query, href] of expectations) assert.equal(searchSettingsNav(query)[0]?.href, href, query);
});

test('results inside Avanzate and Intelligenza show their path', () => {
    assert.equal(searchSettingsNav('repertori')[0]?.trail, 'Repertori');
    assert.equal(searchSettingsNav('analisi')[0]?.trail, 'Analisi');
    assert.equal(searchSettingsNav('zona pericolo')[0]?.trail, 'Avanzate › Ripristino della configurazione iniziale');
    assert.equal(searchSettingsNav('chatgpt')[0]?.trail, 'Intelligenza e riservatezza › ChatGPT (servizio esterno)');
    assert.equal(searchSettingsNav('pin')[0]?.trail, 'Accesso e dispositivi › Cambio PIN');
    assert.equal(searchSettingsNav('iphone')[0]?.trail, 'Accesso e dispositivi › iPhone e iPad');
    assert.equal(searchSettingsNav('dettatura')[0]?.trail, 'Intelligenza e riservatezza › Dettatura');
});

test('searching "pin", "backup", "tema" and "conformita" surfaces the expected page first', () => {
    assert.equal(searchSettingsNav('pin')[0]?.item.id, 'accesso');
    assert.equal(searchSettingsNav('backup')[0]?.item.id, 'backup');
    assert.equal(searchSettingsNav('tema')[0]?.item.id, 'aspetto');
    assert.equal(searchSettingsNav('accessibilita')[0]?.item.id, 'aspetto');
    assert.equal(searchSettingsNav('conformita')[0]?.item.id, 'compliance-evidence');
    for (const query of ['AIFA', 'esenzioni', 'WHO', 'OMS', 'ICD-11', 'codifiche']) {
        assert.equal(searchSettingsNav(query)[0]?.item.href, '/settings/repertori', query);
    }
});

test('fuzzy subsequence matching still finds kill switches', () => {
    assert.ok(searchSettingsNav('kll swtch').some(match => match.item.id === 'intelligenza'));
});

test('empty query lists the overview and the first view before nested pages, nonsense yields nothing', () => {
    assert.deepEqual(searchSettingsNav('').map(match => match.item.id), [SETTINGS_OVERVIEW.id, ...SETTINGS_SECTIONS.map(section => section.id)]);
    assert.equal(searchSettingsNav('', 12).length, 12);
    assert.equal(searchSettingsNav('', 100).length, items.length);
    assert.equal(searchSettingsNav('zzzqqqxxx').length, 0);
});

test('only the exact settings page is current; anchored entries never claim the page', () => {
    for (const target of items.filter(item => !item.href.includes('#'))) {
        assert.deepEqual(items.filter(item => isSettingsItemActive(item, target.href)).map(item => item.id), [target.id], target.href);
    }
    for (const pathname of ['/settings/unknown', '/settings/backup/details', '/settings-other']) {
        assert.equal(items.filter(item => isSettingsItemActive(item, pathname)).length, 0);
    }
});

test('a branch opens on its own page and on each of its pages, and nowhere else', () => {
    assert.ok(advanced);
    assert.ok(isSettingsSectionOpen(advanced, '/settings/avanzate'));
    assert.ok(isSettingsSectionOpen(advanced, '/settings/zona-pericolo'));
    assert.ok(!isSettingsSectionOpen(advanced, '/settings/profilo'));
    assert.ok(!isSettingsSectionOpen(advanced, '/settings'));
});

test('pages inside Avanzate return to the Avanzate index, the others to the overview', () => {
    assert.deepEqual(settingsReturnTarget('/settings/conservazione'), { href: '/settings/avanzate', label: 'Torna ad Avanzate' });
    assert.deepEqual(settingsReturnTarget('/settings/zona-pericolo'), { href: '/settings/avanzate', label: 'Torna ad Avanzate' });
    for (const pathname of ['/settings/avanzate', '/settings/profilo', '/settings/repertori', '/settings/ai/chatgpt']) {
        assert.deepEqual(settingsReturnTarget(pathname), { href: '/settings', label: 'Torna alle impostazioni' });
    }
});

test('the page title is the index label and the path names only the parent page', () => {
    assert.deepEqual(settingsPageHeading('/settings'), { title: 'Impostazioni' });
    assert.deepEqual(settingsPageHeading('/settings/unknown'), { title: 'Impostazioni' });
    for (const section of SETTINGS_SECTIONS) assert.deepEqual(settingsPageHeading(section.href), { title: section.label }, section.href);
    for (const { item, parent } of SETTINGS_NAV_ENTRIES.filter(entry => entry.parent)) {
        assert.deepEqual(settingsPageHeading(settingsRoutePath(item)), { title: item.label, parent: { href: parent!.href, label: parent!.label } }, item.href);
    }
    assert.equal(settingsPageHeading('/settings/ai/funzioni').title, 'Regolazioni delle funzioni');
});

test('every keyword of the proposal opens its page, and the block inside it when there is one', () => {
    const expectations: Array<[string, string]> = [
        ['tema scuro', '/settings/aspetto'], ['cambiare pin', `/settings/accesso#${CHANGE_PIN_ANCHOR}`], ['pin', `/settings/accesso#${CHANGE_PIN_ANCHOR}`],
        ['sede predefinita', '/settings/ambulatories'], ['copia dell’archivio', '/settings/backup'], ['copia dell\'archivio', '/settings/backup'],
        ['spegnere l’intelligenza', '/settings/intelligenza'], ['esce dal mac', '/settings/intelligenza'],
        ['iphone', `/settings/accesso#${DEVICES_ANCHOR}`], ['ipad', `/settings/accesso#${DEVICES_ANCHOR}`], ['home-base', `/settings/accesso#${DEVICES_ANCHOR}`],
        ['file audio', `/settings/intelligenza#${DICTATION_ANCHOR}`], ['trascrivi un file', `/settings/intelligenza#${DICTATION_ANCHOR}`],
        ['microfono', `/settings/intelligenza#${DICTATION_ANCHOR}`], ['registrazione', `/settings/intelligenza#${DICTATION_ANCHOR}`],
        ['collega un dispositivo', `/settings/accesso#${DEVICES_ANCHOR}`], ['dettatura', `/settings/intelligenza#${DICTATION_ANCHOR}`],
        ['voce locale', `/settings/intelligenza#${DICTATION_ANCHOR}`], ['ollama', '/settings/ai/modelli'], ['fabric', '/settings/intelligenza'],
        ['repertori', '/settings/repertori'], ['zona pericolo', '/settings/zona-pericolo'], ['accesso', '/settings/accesso'],
        ['parametri avanzati', '/settings/ai/funzioni#functions-advanced-title'], ['governance', '/settings/ai/governance'],
        ['conservazione', '/settings/conservazione'], ['diagnostica', '/settings/diagnostica'], ['sviluppo', '/settings/sviluppo'],
        ['chatgpt', '/settings/ai/chatgpt'], ['mandato', '/settings/agenti'], ['compliance', '/settings/compliance'],
    ];
    for (const [query, href] of expectations) assert.equal(searchSettingsNav(query)[0]?.href, href, query);
});

test('every keyword of every page and block finds that page in the first results', () => {
    for (const { item } of SETTINGS_NAV_ENTRIES) {
        for (const keyword of item.keywords) {
            assert.ok(searchSettingsNav(keyword, 20).some(match => match.item.id === item.id), `«${keyword}» → ${item.id}`);
        }
        for (const anchor of item.anchors ?? []) {
            const href = `${settingsRoutePath(item)}#${anchor.id}`;
            for (const keyword of [anchor.label, ...anchor.keywords]) {
                assert.ok(searchSettingsNav(keyword, 20).some(match => match.href === href), `«${keyword}» → ${href}`);
            }
        }
    }
});

test('the anchors the search opens exist on their page', () => {
    const sources: Array<[string, string]> = [
        ['app/settings/accesso/page.tsx', 'id={CHANGE_PIN_ANCHOR}'],
        ['components/settings/devices-section.tsx', 'id={DEVICES_ANCHOR}'],
        ['app/settings/intelligenza/page.tsx', 'id={DICTATION_ANCHOR}'],
    ];
    for (const [file, marker] of sources) assert.ok(readFileSync(path.join(process.cwd(), file), 'utf8').includes(marker), `${file} ${marker}`);
});
