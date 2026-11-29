---- MODULE ArchiveSwapRecovery ----
EXTENDS Naturals
CONSTANTS FollowMarker, KeepSnapshot, KeepLive
VARIABLES step, live, snapshot, candidate, committed, outcome, journal
vars == <<step, live, snapshot, candidate, committed, outcome, journal>>
Init == /\ journal = "absent" /\ step = "start" /\ live = "old" /\ snapshot = FALSE /\ candidate = TRUE /\ committed = FALSE /\ outcome = "none"
Create == /\ step = "start" /\ step' = "building" /\ journal' = "partial"
          /\ UNCHANGED <<live, snapshot, candidate, committed, outcome>>
Prepare == /\ step = "building" /\ journal' = "ready" /\ step' = "prepared" /\ snapshot' = TRUE
           /\ UNCHANGED <<live, candidate, committed, outcome>>
Retire == /\ step = "prepared" /\ step' = "retired" /\ live' = "none" /\ snapshot' = KeepSnapshot
          /\ UNCHANGED <<candidate, committed, outcome, journal>>
Install == /\ step = "retired" /\ step' = "installed" /\ live' = "new" /\ candidate' = FALSE
           /\ UNCHANGED <<snapshot, committed, outcome, journal>>
Validate == /\ step = "installed" /\ step' = "validated" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal>>
Commit == /\ step = "validated" /\ journal' = "marked" /\ committed' = TRUE /\ step' = "committed"
          /\ UNCHANGED <<live, snapshot, candidate, outcome>>
Crash == /\ step \in {"start","building","prepared","retired","installed","validated","committed","cleaning","unmarked","done"}
         /\ step' = "restart" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal>>
Recover == /\ step = "restart" /\ journal # "partial" /\ step' = "selected"
           /\ IF journal \in {"marked","absent"} \/ (~FollowMarker /\ live = "new") THEN /\ live' = live /\ outcome' = live
              ELSE /\ (snapshot \/ live = "old") /\ live' = "old" /\ outcome' = "old"
           /\ UNCHANGED <<snapshot, candidate, committed, journal>>
Clean == /\ step \in {"selected","committed"} /\ step' = "cleaning"
         /\ live' = IF KeepLive THEN live ELSE "none"
         /\ snapshot' = FALSE /\ candidate' = FALSE /\ journal' = "marked" /\ UNCHANGED <<committed, outcome>>
Unmark == /\ step = "cleaning" /\ step' = "unmarked" /\ journal' = "partial"
          /\ UNCHANGED <<live, snapshot, candidate, committed, outcome>>
Finish == /\ step = "unmarked" /\ step' = "done" /\ journal' = "absent" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome>>
Hold == /\ step = "restart" /\ journal = "partial" /\ step' = "hold"
        /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal>>
Next == Create \/ Prepare \/ Retire \/ Install \/ Validate \/ Commit \/ Crash \/ Recover \/ Clean \/ Unmark \/ Finish \/ Hold
Spec == Init /\ [][Next]_vars
MarkerChoice == outcome # "none" => outcome = (IF committed THEN "new" ELSE "old")
OriginalAvailable == ~committed /\ live # "old" => snapshot
Survivor == live # "none" \/ snapshot \/ candidate
NoRollback == ~(outcome = "old" /\ step = "selected" /\ journal = "ready" /\ snapshot /\ ~candidate)
NoRollForward == ~(outcome = "new" /\ step = "selected")
NoPartialCleanup == ~(step = "hold" /\ live = "new" /\ committed /\ ~snapshot)
====
