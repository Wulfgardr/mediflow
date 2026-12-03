---- MODULE ArchiveSwapRecovery ----
EXTENDS Naturals
CONSTANTS FollowMarker, KeepSnapshot, KeepLive, CheckOwner, RecognizeRetiredIntent
VARIABLES step, live, snapshot, candidate, committed, outcome, journal, intent, owner
vars == <<step, live, snapshot, candidate, committed, outcome, journal, intent, owner>>
InFlight == {"start","building","prepared","retired","installed","validated","committed","cleaning","unmarked","done"}
Init == /\ journal = "absent" /\ step = "start" /\ live = "old" /\ snapshot = FALSE /\ candidate = TRUE /\ committed = FALSE /\ outcome = "none"
        /\ intent \in {"present","absent"} /\ owner = "alive"
Create == /\ step = "start" /\ step' = "building" /\ journal' = "partial"
          /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, intent, owner>>
Prepare == /\ step = "building" /\ journal' = "ready" /\ step' = "prepared" /\ snapshot' = TRUE
           /\ UNCHANGED <<live, candidate, committed, outcome, intent, owner>>
Retire == /\ step = "prepared" /\ step' = "retired" /\ live' = "none" /\ snapshot' = KeepSnapshot
          /\ UNCHANGED <<candidate, committed, outcome, journal, intent, owner>>
Install == /\ step = "retired" /\ step' = "installed" /\ live' = "new" /\ candidate' = FALSE
           /\ UNCHANGED <<snapshot, committed, outcome, journal, intent, owner>>
Validate == /\ step = "installed" /\ step' = "validated" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal, intent, owner>>
Commit == /\ step = "validated" /\ journal' = "marked" /\ committed' = TRUE /\ step' = "committed"
          /\ UNCHANGED <<live, snapshot, candidate, outcome, intent, owner>>
Crash == /\ step \in InFlight /\ step' = "restart" /\ owner' = "dead"
         /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal, intent>>
Recover == /\ \/ step = "restart"
              \/ ~CheckOwner /\ step \in InFlight
           /\ journal \in {"ready","marked"} /\ step' = "selected"
           /\ IF journal = "marked" \/ (~FollowMarker /\ live = "new") THEN /\ live' = live /\ outcome' = live
              ELSE /\ (snapshot \/ live = "old") /\ live' = "old" /\ outcome' = "old"
           /\ intent' = IF intent = "present" THEN "retired" ELSE intent
           /\ UNCHANGED <<snapshot, candidate, committed, journal, owner>>
Clean == /\ step \in {"selected","committed"} /\ step' = "cleaning"
         /\ live' = IF KeepLive THEN live ELSE "none"
         /\ snapshot' = FALSE /\ candidate' = FALSE /\ journal' = "marked" /\ UNCHANGED <<committed, outcome, intent, owner>>
Unmark == /\ step = "cleaning" /\ step' = "unmarked" /\ journal' = "partial"
          /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, intent, owner>>
Finish == /\ step = "unmarked" /\ step' = "done" /\ journal' = "absent" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, intent, owner>>
Ambiguous == journal = "partial" \/ (intent = "present" /\ journal = "absent")
Hold == /\ step = "restart" /\ Ambiguous /\ step' = "hold"
        /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal, intent, owner>>
OpenClean == /\ step = "restart" /\ journal = "absent"
             /\ (intent = "absent" \/ (RecognizeRetiredIntent /\ intent = "retired"))
             /\ step' = "open" /\ UNCHANGED <<live, snapshot, candidate, committed, outcome, journal, intent, owner>>
RecoveryDecision == Recover \/ Hold \/ OpenClean
AwaitInput == /\ step \in {"hold","open"} /\ UNCHANGED vars
Next == Create \/ Prepare \/ Retire \/ Install \/ Validate \/ Commit \/ Crash \/ RecoveryDecision \/ Clean \/ Unmark \/ Finish \/ AwaitInput
Spec == Init /\ [][Next]_vars /\ WF_vars(RecoveryDecision)
RecoverableRestartSelects == (step = "restart" /\ journal \in {"ready","marked"}) ~> (step = "selected")
AmbiguousRestartHolds == (step = "restart" /\ Ambiguous) ~> (step = "hold")
CleanRestartOpens == (step = "restart" /\ journal = "absent" /\ intent # "present") ~> (step = "open")
MarkerChoice == outcome # "none" => outcome = (IF committed THEN "new" ELSE "old")
OriginalAvailable == ~committed /\ live # "old" => snapshot
Survivor == live # "none" \/ snapshot \/ candidate
OwnerTerminated == outcome # "none" \/ intent = "retired" => owner = "dead"
NoRollback == ~(outcome = "old" /\ step = "selected" /\ journal = "ready" /\ snapshot /\ ~candidate)
NoRollForward == ~(outcome = "new" /\ step = "selected")
NoPartialCleanup == ~(step = "hold" /\ live = "new" /\ committed /\ ~snapshot)
NoRetiredIntent == ~(step = "selected" /\ intent = "retired" /\ live = "old" /\ ~candidate)
NoIntentWithoutJournal == ~(step = "hold" /\ intent = "present" /\ journal = "absent" /\ committed)
NoRecoverableRestart == ~(step = "restart" /\ journal = "ready" /\ live = "none")
NoAmbiguousRestart == ~(step = "restart" /\ Ambiguous /\ committed)
NoRetiredCleanRestart == ~(step = "restart" /\ journal = "absent" /\ intent = "retired")
NoRetiredCleanOpen == ~(step = "open" /\ intent = "retired" /\ live = "old")
====
