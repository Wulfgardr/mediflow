---- MODULE FirstVisitRecipient ----
EXTENDS Naturals
CONSTANTS CheckRecipient, CheckGeneration

VARIABLES phase, reviewed, selected, session, generation, version,
          shown, writtenPatient, writtenGeneration

vars == <<phase, reviewed, selected, session, generation, version,
          shown, writtenPatient, writtenGeneration>>

Init == /\ phase = "reviewed" /\ reviewed \in [patient : {1, 2}, session : {1}, generation : {1}, version : {1}]
        /\ selected = reviewed.patient
        /\ session = 1 /\ generation = 1 /\ version = 1
        /\ shown = 0 /\ writtenPatient = 0 /\ writtenGeneration = 0

Select == /\ phase \in {"reviewed", "shown"}
          /\ selected' = 3 - selected
          /\ UNCHANGED <<phase, reviewed, session, generation, version, shown, writtenPatient, writtenGeneration>>

Show == /\ phase = "reviewed"
        /\ IF CheckRecipient /\ selected # reviewed.patient
              THEN /\ phase' = "identityConflict" /\ UNCHANGED shown
              ELSE /\ phase' = "shown" /\ shown' = selected
        /\ UNCHANGED <<reviewed, selected, session, generation, version, writtenPatient, writtenGeneration>>

Replace == /\ phase = "shown" /\ generation = 1
           /\ generation' = 2 /\ version' = 1
           /\ UNCHANGED <<phase, reviewed, selected, session, shown, writtenPatient, writtenGeneration>>

EndSession == /\ phase = "shown" /\ session = 1 /\ session' = 2
              /\ UNCHANGED <<phase, reviewed, selected, generation, version, shown, writtenPatient, writtenGeneration>>

Edit == /\ phase = "shown" /\ version = 1 /\ version' = 2
        /\ UNCHANGED <<phase, reviewed, selected, session, generation, shown, writtenPatient, writtenGeneration>>

Commit == /\ phase = "shown"
          /\ IF CheckGeneration /\ generation # reviewed.generation
                THEN /\ phase' = "archiveConflict" /\ UNCHANGED <<writtenPatient, writtenGeneration>>
                ELSE IF session # reviewed.session \/ version # reviewed.version
                       THEN /\ phase' = "stale" /\ UNCHANGED <<writtenPatient, writtenGeneration>>
                       ELSE /\ phase' = "committed" /\ writtenPatient' = shown /\ writtenGeneration' = generation
          /\ UNCHANGED <<reviewed, selected, session, generation, version, shown>>

Next == Select \/ Show \/ Replace \/ Edit \/ EndSession \/ Commit
Spec == Init /\ [][Next]_vars
FirstRecipient == phase = "committed" => writtenPatient = reviewed.patient
OriginalArchive == phase = "committed" => writtenGeneration = reviewed.generation
NoWriteOnConflict == phase # "committed" => writtenPatient = 0 /\ writtenGeneration = 0
NoValidCommitWitness == ~(phase = "committed" /\ selected # reviewed.patient)
NoVersionConflictWitness == ~(phase = "stale" /\ session = 1 /\ generation = 1)
NoReplacementConflictWitness == ~(phase = "archiveConflict" /\ session = reviewed.session /\ version = reviewed.version)
====
