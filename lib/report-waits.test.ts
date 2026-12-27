import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { reportWaits } from './report-waits';
import { initializeSqliteSchema } from './sqlite-schema';

function archive() {
    const db = new Database(':memory:');
    initializeSqliteSchema(db);
    db.exec(`
        INSERT INTO ambulatories(id,name) VALUES ('site','Sede'), ('another','Altra sede');
        INSERT INTO patients(id,first_name,last_name,is_archived,deleted_at,tax_code) VALUES
            ('one','Alfa','Prova',0,NULL,'A'), ('two','Alfa','Prova',0,NULL,'B'), ('gone','Via','Prova',0,1,'C'),
            ('archive','Storia','Prova',1,NULL,'D'), ('other','Fuori','Prova',0,NULL,'E');
        INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) SELECT id,'site' FROM patients WHERE id<>'other';
        INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES ('other','another');
        INSERT INTO service_prescriptions(id,patient_id,prescribed_at,scheduled_at,report_received_at,status,service_name,version) SELECT id,id,unixepoch('2026-06-01T23:59:00Z'),NULL,NULL,'prescribed','Vecchio '||id,1 FROM patients;
        INSERT INTO service_prescription_items(id,patient_id,prescription_id,status,service_name,scheduled_at) VALUES
            ('a','one','one','booked','Esame A',NULL), ('b','one','one','performed','Esame B',NULL),
            ('today','one','one','prescribed','Recente',unixepoch('2026-06-29')),
            ('tomorrow','one','one','booked','Futuro',unixepoch('2026-07-03'));
        INSERT INTO observations(id,patient_id,service_prescription_item_id,code_system,code,display,unit_system,unit_code,value,observed_at)
            VALUES ('foreign','other','a','test','x','Test','unit','x','1',10);
    `);
    const data = drizzle({ client: db });
    const read = (site = 'site', generation = 'generation') => data.transaction(tx =>
        reportWaits(tx, site, generation, new Date('2026-07-01T16:00:00Z')));
    return { db, read };
}

test('il referto chiude un solo esame e la rimozione fa riapparire lo stesso riferimento', t => {
    const { db, read } = archive();
    t.after(() => db.close());
    const [first] = read();
    assert.ok(first?.complete);
    const rows = first.waits;
    assert.deepEqual(rows.map(row => row.exam).sort(), ['Esame A', 'Esame B', 'Vecchio two']);
    assert.equal(first.recent, 1);
    assert.equal(new Set(rows.map(row => row.wait_ref)).size, 3);
    for (const row of rows) {
        assert.equal(row.since, '2026-06-02');
        assert.match(row.wait_ref, /^wt_[0-9a-f]{64}$/u);
    }
    assert.deepEqual(read('another')[0]?.waits.map(row => row.exam), ['Vecchio other']);
    assert.notEqual(read('site', 'changed')[0]?.waits[0]?.wait_ref, rows[0]?.wait_ref);
    db.exec(`INSERT INTO observations(id,patient_id,service_prescription_item_id,code_system,code,display,unit_system,unit_code,value,observed_at)
        VALUES ('report','one','a','test','x','Test','unit','x','1',10)`);
    assert.deepEqual(read()[0]?.waits, rows.filter(row => row.exam !== 'Esame A'));
    db.exec("UPDATE observations SET deleted_at = 10 WHERE patient_id='one'");
    assert.deepEqual(read()[0]?.waits, rows);
    db.exec("UPDATE service_prescriptions SET report_received_at = 10 WHERE patient_id='two'");
    assert.deepEqual(read()[0]?.waits, rows.filter(row => row.exam !== 'Vecchio two'));
});

test('un archivio incoerente o troppo grande non dà mai una lista parziale per completa', t => {
    const { db, read } = archive();
    t.after(() => db.close());
    db.exec("UPDATE service_prescription_items SET patient_id='two' WHERE id='a'");
    assert.deepEqual(read(), []);
    db.exec("UPDATE service_prescription_items SET patient_id='one' WHERE id='a'");
    db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<501)
        INSERT INTO service_prescription_items(id,patient_id,prescription_id,status,service_name)
        SELECT 'item'||n,'one','one','booked','Altro' FROM ids`);
    assert.deepEqual(read(), []);
});

for (const [label, sql] of [
    ['persona di un’altra sede', "UPDATE service_prescription_items SET patient_id='other' WHERE id='a'"],
    ['stato sconosciuto', "UPDATE service_prescription_items SET status='altro' WHERE id='a'"],
    ['data illeggibile', "UPDATE service_prescriptions SET prescribed_at='illeggibile' WHERE id='two'"],
    ['ricetta senza nome', "UPDATE service_prescriptions SET service_name='' WHERE id='two'"],
    ['vecchia ricetta con stato ignoto', "UPDATE service_prescriptions SET status='vecchio' WHERE id='two'"],
] as const) test('una lettura incompleta si ferma per ' + label, t => {
    const { db, read } = archive();
    t.after(() => db.close());
    db.exec(sql);
    assert.deepEqual(read(), []);
});

test('le vecchie ricette chiuse non oscurano l’unico referto atteso', t => {
    const { db, read } = archive();
    t.after(() => db.close());
    db.exec(`UPDATE service_prescription_items SET status='cancelled';
        WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10001)
        INSERT INTO service_prescriptions(id,patient_id,prescribed_at,status,service_name,version)
        SELECT 'chiusa'||n,'one',123,'report_received','Storico',1 FROM ids`);
    assert.deepEqual(read()[0]?.waits.map(row => row.exam), ['Vecchio two']);
});

test('per un esame già eseguito conta la data di esecuzione anche con una vecchia prenotazione futura', t => {
    const { db, read } = archive();
    t.after(() => db.close());
    db.exec("UPDATE service_prescription_items SET scheduled_at=unixepoch('2026-07-20'),performed_at=unixepoch('2026-06-06') WHERE id='b'");
    const since = () => read()[0]?.waits.find(row => row.exam === 'Esame B')?.since;
    assert.equal(since(), '2026-06-06');
    db.exec("UPDATE service_prescription_items SET performed_at=NULL WHERE id='b'");
    assert.equal(since(), '2026-06-02');
});
