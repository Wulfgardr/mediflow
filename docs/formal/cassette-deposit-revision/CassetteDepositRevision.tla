---- MODULE CassetteDepositRevision ----
EXTENDS Naturals, FiniteSets
CONSTANTS Increment, CheckRevision, CheckOpen
VARIABLES items, revision, closed, queued, closeAt, audits, late, replay
vars == <<items, revision, closed, queued, closeAt, audits, late, replay>>
Ids == {1,2}
Requested == Ids \cup {3}
PermittedOnly == items \subseteq Ids
Init == /\ items = {} /\ revision = 1 /\ closed = FALSE /\ queued = [i \in Ids |-> 0]
        /\ closeAt = 0 /\ audits = 0 /\ late = "none" /\ replay = FALSE
Prepare(i) == /\ queued[i] # revision /\ queued' = [queued EXCEPT ![i] = revision]
              /\ UNCHANGED <<items,revision,closed,closeAt,audits,late,replay>>
Deliver(i) ==
    /\ queued[i] > 0
    /\ IF i \in items THEN /\ replay' = TRUE /\ UNCHANGED <<items,revision,audits,late>>
       ELSE IF (~CheckOpen \/ ~closed) /\ (~CheckRevision \/ queued[i] = revision)
            THEN /\ items' = items \cup {i} /\ revision' = revision + Increment /\ audits' = audits + 1
                 /\ late' = IF closed THEN "closedWrite" ELSE IF queued[i] # revision THEN "staleWrite" ELSE "none"
                 /\ UNCHANGED replay
            ELSE /\ late' = (IF closed THEN "closedDenied" ELSE "staleDenied") /\ UNCHANGED <<items,revision,audits,replay>>
    /\ UNCHANGED <<queued,closed,closeAt>>
PrepareClose == /\ ~closed /\ items # {} /\ closeAt # revision /\ closeAt' = revision
                /\ UNCHANGED <<items,revision,closed,queued,audits,late,replay>>
Close == /\ ~closed /\ closeAt = revision /\ closed' = TRUE /\ revision' = revision + 1
         /\ UNCHANGED <<items,queued,closeAt,audits,late,replay>>
Next == PrepareClose \/ Close \/ (\E i \in Requested: i \in Ids /\ (Prepare(i) \/ Deliver(i)))
Spec == Init /\ [][Next]_vars
OneRevisionPerItem == revision = 1 + Cardinality(items) + (IF closed THEN 1 ELSE 0) /\ audits = Cardinality(items)
StaleDeliveryInert == late # "staleWrite"
ClosedCassetteFrozen == late # "closedWrite"
NoStaleWitness == ~(late = "staleDenied" /\ ~closed)
NoClosedWitness == ~(late = "closedDenied" /\ closed)
NoTwoDepositsWitness == ~(items = Ids /\ closed /\ replay)
====
