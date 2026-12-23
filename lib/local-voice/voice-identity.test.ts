import assert from 'node:assert/strict';
import test from 'node:test';
import { voiceIdentityConflict } from './review-text';

const chart = { firstName: 'Xone', lastName: 'Zsample', birthDate: new Date('1951-03-12') };

test('segnala la frase discordante e la destinazione senza scegliere un’altra persona', () => {
    const text = 'Medico: Mi chiamo Xdemo Zrow.\nPaziente: Mi chiamo Xone Casoqan. Sono nata il 12 marzo 1951.';
    assert.deepEqual(voiceIdentityConflict(text, chart), { phrase: 'Mi chiamo Xone Casoqan', patient: 'Zsample Xone · 12/03/1951' });
    assert.equal(voiceIdentityConflict(text.replace('Casoqan', 'Zsample'), chart), null);
    assert.equal(voiceIdentityConflict('Cognome Zcase. Nome Xone.', chart)?.phrase, 'Cognome Zcase');
    assert.equal(voiceIdentityConflict('Mi chiamo Xone Zsample. Sono nata il 13 marzo del 1951.', chart)?.phrase, 'nata il 13 marzo del 1951');
    assert.equal(voiceIdentityConflict('Sono nata il 13/03/1951.', { firstName: 'Xone', lastName: 'Zsample', birthYear: 1951 }), null);
});

test('un dato coincidente non copre il conflitto successivo e non si usano i dati di medico o familiare', () => {
    const transcript = 'Medico: Mi chiamo Xset Casoy.\nPaziente: Sono Xone. Mia madre si chiama Xdema Zcase. Mi chiamo Xone Zsample. Sono nata il 12 marzo 1951.';
    assert.equal(voiceIdentityConflict(transcript, { ...chart, lastName: 'ZSAMPLE' }), null);
    assert.equal(voiceIdentityConflict(transcript + '\nPaziente: Mi chiamo Qaqq Casog.', chart)?.phrase, 'Mi chiamo Qaqq Casog');
    for (const others of ['i figli', 'i mariti', 'il genero', 'la vicina']) {
        assert.equal(voiceIdentityConflict(`Sono presenti ${others}. Nome Xlist, cognome Casoy.`, chart), null, others);
    }
    assert.equal(voiceIdentityConflict('Nessuna presentazione. Pressione 120 su 80.', chart), null);
});

test('la data con apostrofo resta attribuita a chi la pronuncia, anche quando si scambiano le voci', () => {
    const phrase = "Buongiorno, sono Xdata Casoqak, sono nata l'8 aprile del 1964, non ho allergie.";
    const transcript = 'Paziente: ' + phrase;
    assert.equal(voiceIdentityConflict('Medico: ' + phrase, chart), null);
    assert.equal(voiceIdentityConflict(transcript, chart)?.phrase, 'sono Xdata Casoqak');
    const patient = { ...chart, firstName: 'Xdata', lastName: 'Casoqak' };
    assert.equal(voiceIdentityConflict(transcript, patient)?.phrase, "nata l'8 aprile del 1964");
    assert.equal(voiceIdentityConflict('Paziente: Sono nata l’8/4/1964.', patient)?.phrase, 'nata l’8/4/1964');
    assert.equal(voiceIdentityConflict(transcript, { ...patient, birthDate: new Date('1964-04-08') }), null);
});
