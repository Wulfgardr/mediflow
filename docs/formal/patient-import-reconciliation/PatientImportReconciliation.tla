-------------------- MODULE PatientImportReconciliation --------------------
EXTENDS Naturals
CONSTANT RetryAbsent
Rows == 1..2
VARIABLES phase, row, sends, pending, stored, absent
vars == <<phase, row, sends, pending, stored, absent>>
Init == /\ phase = "preview" /\ row = 1 /\ sends = [r \in Rows |-> 0]
        /\ pending = {} /\ stored = {} /\ absent = {}
Confirm == /\ phase = "preview" /\ phase' = "authorized"
           /\ UNCHANGED <<row, sends, pending, stored, absent>>
Send == /\ phase = "authorized" /\ phase' = "sending"
        /\ sends' = [sends EXCEPT ![row] = @ + 1] /\ pending' = pending \cup {row}
        /\ UNCHANGED <<row, stored, absent>>
HostCommit(r) == /\ r \in pending /\ stored' = stored \cup {r} /\ pending' = pending \ {r}
                 /\ UNCHANGED <<phase, row, sends, absent>>
Timeout == /\ phase = "sending" /\ phase' = "unknown"
           /\ UNCHANGED <<row, sends, pending, stored, absent>>
Ack == /\ phase = "sending" /\ row \in stored
       /\ phase' = IF row = 1 THEN "authorized" ELSE "complete"
       /\ row' = IF row = 1 THEN 2 ELSE row
       /\ UNCHANGED <<sends, pending, stored, absent>>
Cancel == /\ phase \in {"preview", "authorized", "unknown"} /\ phase' = "paused"
          /\ UNCHANGED <<row, sends, pending, stored, absent>>
Recover == /\ phase = "paused" /\ sends[row] > 0 /\ phase' = "unknown"
           /\ UNCHANGED <<row, sends, pending, stored, absent>>
ReadAbsent == /\ phase = "unknown" /\ row \notin stored /\ absent' = absent \cup {row}
              /\ phase' = IF RetryAbsent THEN "authorized" ELSE phase
              /\ UNCHANGED <<row, sends, pending, stored>>
ReadPresent == /\ phase = "unknown" /\ row \in stored /\ phase' = "reconciled"
               /\ UNCHANGED <<row, sends, pending, stored, absent>>
Next == Confirm \/ Send \/ Timeout \/ Ack \/ Cancel \/ Recover \/ ReadAbsent \/ ReadPresent
        \/ \E r \in Rows : HostCommit(r)
Spec == Init /\ [][Next]_vars
NoSecondSend == \A r \in Rows : sends[r] <= 1
NoLateCommitWitness == ~(phase = "reconciled" /\ row \in absent /\ row \in stored)
============================================================================
