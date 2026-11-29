------------------------ MODULE CredentialGeneration ------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS WholeBundle, PreserveKey, CheckCurrent
Clients == {"change", "recover"}
Slot(g,k) == [generation |-> g, key |-> k]
Bundle(g,k) == [normal |-> Slot(g,k), backup |-> Slot(g,k), verifier |-> g,
                 recoveryVerifier |-> g, salt |-> g, recoverySalt |-> g]
Initial == Bundle("g0","K")
Candidate(c) == Bundle(c, IF PreserveKey THEN "K" ELSE "other")
VARIABLES durable, phase, prepared, winners, observed
vars == <<durable, phase, prepared, winners, observed>>
Init == /\ durable = Initial /\ phase = [c \in Clients |-> "idle"]
        /\ prepared = [c \in Clients |-> Initial] /\ winners = {}
        /\ observed = [c \in Clients |-> Initial]

Prepare(c) == /\ phase[c] = "idle" /\ durable = Initial
              /\ phase' = [phase EXCEPT ![c] = "preparing"]
              /\ UNCHANGED <<durable, prepared, winners, observed>>
Seal(c) == /\ phase[c] = "preparing"
           /\ prepared' = [prepared EXCEPT ![c] = Candidate(c)]
           /\ phase' = [phase EXCEPT ![c] = "ready"]
           /\ UNCHANGED <<durable, winners, observed>>
Rotate(c) ==
    LET evidence == IF c = "change" THEN durable.verifier ELSE durable.recoveryVerifier
        admitted == ~CheckCurrent \/ evidence = "g0"
    IN /\ phase[c] = "ready"
       /\ durable' = IF ~admitted THEN durable ELSE IF WholeBundle THEN prepared[c]
                      ELSE [prepared[c] EXCEPT !.backup = durable.backup]
       /\ winners' = IF admitted THEN winners \cup {c} ELSE winners
       /\ phase' = [phase EXCEPT ![c] = IF admitted THEN "committed" ELSE "conflict"]
       /\ UNCHANGED <<prepared, observed>>
Reply(c) == /\ phase[c] = "committed" /\ phase' = [phase EXCEPT ![c] = "acknowledged"]
            /\ UNCHANGED <<durable, prepared, winners, observed>>
Interrupt(c) == /\ phase[c] \in {"preparing","ready","committed"}
                /\ phase' = [phase EXCEPT ![c] = IF @ = "committed" THEN "lost" ELSE "stopped"]
                /\ UNCHANGED <<durable, prepared, winners, observed>>
Resume(c) == /\ phase[c] \in {"lost","stopped","acknowledged","conflict"}
             /\ observed' = [observed EXCEPT ![c] = durable]
             /\ phase' = [phase EXCEPT ![c] = IF @ = "lost" THEN "readAfterLoss" ELSE "read"]
             /\ UNCHANGED <<durable, prepared, winners>>
Next == \E c \in Clients : Prepare(c) \/ Seal(c) \/ Rotate(c) \/ Reply(c) \/ Interrupt(c) \/ Resume(c)
Spec == Init /\ [][Next]_vars
Snapshots == {durable} \cup {observed[c] : c \in Clients}
OneGeneration == \A b \in Snapshots : {b.normal.generation,b.backup.generation,b.verifier,
                                       b.recoveryVerifier,b.salt,b.recoverySalt} = {b.verifier}
OpensCorpus == \A b \in Snapshots : b.normal.key = "K" /\ b.backup.key = "K"
OneWinner == Cardinality(winners) <= 1
NoChange == ~(phase["change"] = "read" /\ observed["change"].verifier = "change")
NoRecovery == ~(phase["recover"] = "read" /\ observed["recover"].verifier = "recover")
NoOldRead == ~(\E c \in Clients : phase[c] = "read" /\ observed[c] = Initial)
NoLostCommit == ~(\E c \in Clients : phase[c] = "readAfterLoss" /\ observed[c].verifier = c)
NoConflict == ~(\E c \in Clients : phase[c] = "conflict")
============================================================================
