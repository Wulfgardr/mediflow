import assert from 'node:assert/strict';
import test from 'node:test';
import { voiceIdentityConflict } from './review-text';

const chart = { firstName: 'Anna', lastName: 'Bianchi', birthDate: new Date('1951-03-12') };

test('segnala la frase discordante e la destinazione senza scegliere un’altra persona', () => {
    const text = 'Medico: Mi chiamo Mario Neri.\nPaziente: Mi chiamo Anna Bianche. Sono nata il 12 marzo 1951.';
    assert.deepEqual(voiceIdentityConflict(text, chart), { phrase: 'Mi chiamo Anna Bianche', patient: 'Bianchi Anna · 12/03/1951' });
    assert.equal(voiceIdentityConflict(text.replace('Bianche', 'Bianchi'), chart), null);
    assert.equal(voiceIdentityConflict('Cognome Rossi. Nome Anna.', chart)?.phrase, 'Cognome Rossi');
    assert.equal(voiceIdentityConflict('Mi chiamo Anna Bianchi. Sono nata il 13 marzo del 1951.', chart)?.phrase, 'nata il 13 marzo del 1951');
    assert.equal(voiceIdentityConflict('Sono nata il 13/03/1951.', { firstName: 'Anna', lastName: 'Bianchi', birthYear: 1951 }), null);
});

test('un dato coincidente non copre il conflitto successivo e non si usano i dati di medico o familiare', () => {
    const transcript = 'Medico: Mi chiamo Luca Verdi.\nPaziente: Sono Anna. Mia madre si chiama Maria Rossi. Mi chiamo Anna Bianchi. Sono nata il 12 marzo 1951.';
    assert.equal(voiceIdentityConflict(transcript, { ...chart, lastName: 'BIANCHI' }), null);
    assert.equal(voiceIdentityConflict(transcript + '\nPaziente: Mi chiamo Sara Corsi.', chart)?.phrase, 'Mi chiamo Sara Corsi');
    for (const others of ['i figli', 'i mariti', 'il genero', 'la vicina']) {
        assert.equal(voiceIdentityConflict(`Sono presenti ${others}. Nome Marco, cognome Verdi.`, chart), null, others);
    }
    assert.equal(voiceIdentityConflict('Nessuna presentazione. Pressione 120 su 80.', chart), null);
});

test('la data con apostrofo resta attribuita a chi la pronuncia, anche quando si scambiano le voci', () => {
    const phrase = "Buongiorno, sono Lucia Colombo, sono nata l'8 aprile del 1964, non ho allergie.";
    const transcript = 'Paziente: ' + phrase;
    assert.equal(voiceIdentityConflict('Medico: ' + phrase, chart), null);
    assert.equal(voiceIdentityConflict(transcript, chart)?.phrase, 'sono Lucia Colombo');
    const patient = { ...chart, firstName: 'Lucia', lastName: 'Colombo' };
    assert.equal(voiceIdentityConflict(transcript, patient)?.phrase, "nata l'8 aprile del 1964");
    assert.equal(voiceIdentityConflict('Paziente: Sono nata l’8/4/1964.', patient)?.phrase, 'nata l’8/4/1964');
    assert.equal(voiceIdentityConflict(transcript, { ...patient, birthDate: new Date('1964-04-08') }), null);
});
