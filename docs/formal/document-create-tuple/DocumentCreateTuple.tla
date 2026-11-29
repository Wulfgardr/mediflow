------------------------ MODULE DocumentCreateTuple ------------------------
EXTENDS Naturals
CONSTANTS AtomicPublish, ReplayOnly, CheckReview
Instances == {1,2}
Parts == 1..5
Empty == [p \in Parts |-> 0]
VARIABLES issued, revision, seen, phase, approval, receipt, effects, tx, result, badReview
vars == <<issued, revision, seen, phase, approval, receipt, effects, tx, result, badReview>>
Init == /\ issued = FALSE /\ revision = 0 /\ seen = 0 /\ phase = "new" /\ approval = FALSE
        /\ receipt = "unknown" /\ effects = Empty /\ tx = 0
        /\ result = [i \in Instances |-> "none"] /\ badReview = FALSE
Issue == /\ phase = "new" /\ issued' = TRUE /\ seen' = revision /\ phase' = "issued"
         /\ UNCHANGED <<revision, approval, receipt, effects, tx, result, badReview>>
Revise == /\ tx = 0 /\ revision = 0 /\ revision' = 1
          /\ UNCHANGED <<issued, seen, phase, approval, receipt, effects, tx, result, badReview>>
Preview == /\ phase = "issued" /\ receipt = "unknown" /\ seen = revision
           /\ phase' = "preview" /\ approval' = TRUE
           /\ UNCHANGED <<issued, seen, revision, receipt, effects, tx, result, badReview>>
Send == /\ phase = "preview" /\ approval /\ phase' = "pending"
        /\ UNCHANGED <<issued, seen, revision, approval, receipt, effects, tx, result, badReview>>
Revoke == /\ issued /\ tx = 0 /\ receipt = "unknown"
          /\ receipt' = "retired" /\ phase' = "retired" /\ approval' = FALSE
          /\ UNCHANGED <<issued, seen, revision, effects, tx, result, badReview>>
Begin == /\ phase = "pending" /\ receipt = "unknown" /\ approval
         /\ ~CheckReview \/ seen = revision
         /\ tx' = 1 /\ phase' = "writing"
         /\ UNCHANGED <<issued, seen, revision, approval, receipt, effects, result, badReview>>
DenyStale == /\ tx = 0 /\ phase = "pending" /\ seen # revision /\ CheckReview
             /\ receipt' = "retired" /\ phase' = "stale" /\ approval' = FALSE
             /\ UNCHANGED <<issued, seen, revision, effects, tx, result, badReview>>
Stage == /\ tx \in Parts /\ tx' = tx + 1
         /\ effects' = IF AtomicPublish THEN effects ELSE [effects EXCEPT ![tx] = @ + 1]
         /\ UNCHANGED <<issued, seen, revision, phase, approval, receipt, result, badReview>>
Abort == /\ tx \in 1..6 /\ tx' = 0 /\ phase' = "interrupted" /\ approval' = FALSE
         /\ UNCHANGED <<issued, seen, revision, receipt, effects, result, badReview>>
Commit == /\ tx = 6 /\ tx' = 0 /\ phase' = "committed" /\ approval' = FALSE
          /\ badReview' = (badReview \/ seen # revision)
          /\ effects' = IF AtomicPublish THEN [p \in Parts |-> effects[p] + 1] ELSE effects
          /\ receipt' = "applied"
          /\ UNCHANGED <<issued, seen, revision, result>>
Reply == /\ phase = "committed" /\ phase' = "applied" /\ result' = [result EXCEPT ![1] = receipt]
         /\ UNCHANGED <<issued, seen, revision, approval, effects, tx, receipt, badReview>>
LoseReply == /\ phase = "committed" /\ phase' = "lost"
             /\ UNCHANGED <<issued, seen, revision, approval, effects, tx, receipt, result, badReview>>
Read(i) == /\ issued /\ tx = 0 /\ result' = [result EXCEPT ![i] = receipt]
           /\ phase' = IF phase = "interrupted" /\ i = 2 THEN "rereadInterrupted" ELSE phase
           /\ UNCHANGED <<issued, seen, revision, approval, effects, tx, receipt, badReview>>
Retry(i) == /\ issued /\ tx = 0 /\ receipt \in {"retired", "applied"}
            /\ result' = [result EXCEPT ![i] = receipt]
            /\ effects' = IF ~ReplayOnly /\ receipt = "applied" THEN [p \in Parts |-> effects[p] + 1] ELSE effects
            /\ phase' = IF phase = "lost" /\ i = 2 THEN "replayedBySecond" ELSE phase
            /\ UNCHANGED <<issued, seen, revision, approval, tx, receipt, badReview>>
Next == Issue \/ Revise \/ Preview \/ Send \/ Revoke \/ Begin \/ DenyStale \/ Stage \/ Abort \/ Commit \/ Reply \/ LoseReply
        \/ \E i \in Instances : Read(i) \/ Retry(i)
Spec == Init /\ [][Next]_vars
CompleteTuple == /\ \A p \in Parts : effects[p] = effects[1]
                 /\ (effects[1] > 0) = (receipt = "applied")
AtMostOnce == \A p \in Parts : effects[p] <= 1
ReviewedSource == ~badReview
NoSuccessfulTuple == ~(phase = "applied" /\ effects[1] = 1)
NoReplayAfterLoss == ~(phase = "replayedBySecond" /\ result[2] = "applied")
NoRetiredRead == ~(receipt = "retired" /\ result[2] = "retired" /\ effects = Empty)
NoInterruptedRead == ~(phase = "rereadInterrupted" /\ result[2] = "unknown" /\ effects = Empty)
NoStaleRetirement == ~(phase = "stale" /\ receipt = "retired" /\ effects = Empty)
============================================================================
