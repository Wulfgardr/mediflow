import assert from 'node:assert/strict';
import test from 'node:test';
import { PROVIDER_EGRESS_DENIALS } from './provider-egress-denials.ts';
import { DENIAL_LABELS, ORIGIN_NOTICES, resultMessage } from './provider-egress-messages.ts';

test('ogni diniego dice che nulla è partito e ha un motivo proprio', () => {
    const messages = PROVIDER_EGRESS_DENIALS.map((code) => resultMessage({ outcome: 'denied', code }));
    for (const message of messages) assert.match(message ?? '', /^Nulla è stato inviato\. \S/u);
    assert.equal(new Set(messages).size, PROVIDER_EGRESS_DENIALS.length);
    assert.deepEqual(Object.keys(DENIAL_LABELS).sort(), [...PROVIDER_EGRESS_DENIALS].sort());
    assert.equal(resultMessage({ outcome: 'denied', code: 'credential_missing' }),
        'Nulla è stato inviato. Su questo Mac manca la chiave API del provider. Aggiungila e prepara una nuova anteprima.');
});

test('un fallimento dice se la richiesta è partita', () => {
    assert.equal(resultMessage({ outcome: 'provider_failed', sent: false }), 'Nulla è stato inviato: la configurazione del provider su questo Mac è incompleta.');
    assert.equal(resultMessage({ outcome: 'provider_failed', sent: true }), 'Il provider non ha dato una risposta valida.');
});

test('impostazioni non autentiche o da un ripristino si dichiarano spente', () => {
    assert.equal(ORIGIN_NOTICES.authentic, null);
    assert.match(ORIGIN_NOTICES.unattested ?? '', /valgono come spente e senza dichiarazione/u);
    assert.match(ORIGIN_NOTICES.restored ?? '', /ripristino: valgono come spente e senza dichiarazione/u);
});
