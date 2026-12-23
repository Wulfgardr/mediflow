import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOrdinaryBrowserSettings } from './ordinary-browser';
import { type OrdinaryFunction } from '../chatgpt-product/ordinary-wire';

const ids: OrdinaryFunction[] = ['patient_insight','smart_import','document_synthesis','treatment_reasoning'];
function settings() { return {schema:'mediflow.chatgpt-ordinary-settings.v1',revision:'sha256_'+'a'.repeat(64),enabled:true,retention:'chatgpt_service_terms_apply',preferences:Object.fromEntries(ids.map(id=>[id,{use:'local',model:null as string|null,effort:null as string|null}])),lanes:Object.fromEntries(ids.map(id=>[id,'enabled']))}; }

test('bad settings contracts fail closed; ephemeral options cannot enter preference record',()=>{
    assert.throws(()=>parseOrdinaryBrowserSettings({...settings(),approved:true}));
    assert.throws(()=>parseOrdinaryBrowserSettings({...settings(),retention:'zero'}));
    const s=settings();assert.throws(()=>parseOrdinaryBrowserSettings({...s,preferences:{...s.preferences,smart_import:{use:'chatgpt_subscription',model:'m',effort:'medium',optionId:'leak'}}}));
});

test('le preferenze valide mantengono revisione e permessi', () => {
    const valid = settings();
    const result = parseOrdinaryBrowserSettings(valid);
    assert.deepEqual({ schema: valid.schema, ...result }, valid);
});

test('le preferenze delle funzioni escludono oggetti ereditati, valori non testuali e proprietà calcolate', () => {
    const valid = settings();
    const invalid = { ...valid.preferences.smart_import, use: 'chatgpt_subscription', model: '  ', effort: 'minimal' };
    assert.throws(() => parseOrdinaryBrowserSettings({ ...valid, preferences: { ...valid.preferences, smart_import: invalid } }));
    let read = false;
    const lanes = Object.defineProperty({}, 'smart_import', { enumerable: true, get: () => { read = true; return 'enabled'; } });
    for (const bad of [lanes, Object.create({ smart_import: 'enabled' }), { [Symbol('hidden')]: true }, { other: 'enabled' }, { ['__proto__']: {} }, { smart_import: true }]) {
        assert.throws(() => parseOrdinaryBrowserSettings({ ...valid, lanes: bad }));
    }
    assert.equal(read, false);
    assert.deepEqual(parseOrdinaryBrowserSettings({ ...valid, lanes: { smart_import: 'enabled' } }).lanes, { smart_import: 'enabled' });
});

for (const field of ['code', 'revision']) test('il testo privato non passa nel messaggio né nei metadati per ' + field, () => {
    assert.throws(() => parseOrdinaryBrowserSettings({ ...settings(), [field]: 'PRIVATE_ERROR_SENTINEL' }), error => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE_ERROR_SENTINEL/);
        return true;
    });
});
