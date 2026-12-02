----------------------- MODULE CompactingLocalOperation -----------------------
EXTENDS Naturals, TLC
CONSTANTS UnsafePreparation, AutomaticEnabled, UnsafeDispatch, ForgetCompleted
VARIABLES state, pack, authority, possible, flight, effects, receipt, recorded,
          badPreparation, actCount, changes, manual, observationClosed,
          present, completedIds, totalActCount, creations, online,
          compacted, crashedAfterCompact, restartedAfterCompact, replayDenied

Core == INSTANCE LocalOperation
coreVars == <<state, pack, authority, possible, flight, effects, receipt, recorded,
              badPreparation, actCount, changes, manual, observationClosed>>
journalVars == <<present, completedIds, totalActCount, creations, online,
                 compacted, crashedAfterCompact, restartedAfterCompact, replayDenied>>
vars == <<coreVars, journalVars>>
OperationId == "same-operation"

Init == /\ Core!Init
        /\ present = TRUE /\ completedIds = {} /\ totalActCount = 0
        /\ creations = 1 /\ online = TRUE /\ compacted = FALSE
        /\ crashedAfterCompact = FALSE /\ restartedAfterCompact = FALSE
        /\ replayDenied = FALSE

CoreStep == /\ online /\ present /\ Core!Next
            /\ totalActCount' = totalActCount + (actCount' - actCount)
            /\ UNCHANGED <<present, completedIds, creations, online, compacted,
                           crashedAfterCompact, restartedAfterCompact, replayDenied>>

CompactConfirmed == /\ online /\ present /\ state = "confirmed"
                    /\ ~flight /\ receipt /\ observationClosed /\ recorded
                    /\ present' = FALSE /\ compacted' = TRUE
                    /\ completedIds' = IF ForgetCompleted THEN completedIds
                                       ELSE completedIds \cup {OperationId}
                    /\ UNCHANGED <<coreVars, totalActCount, creations, online,
                                   crashedAfterCompact, restartedAfterCompact, replayDenied>>

CreateSameId == /\ online /\ ~present /\ OperationId \notin completedIds
                /\ creations < 2
                /\ state' = "prepared" /\ possible' = FALSE /\ flight' = FALSE
                /\ effects' = 0 /\ receipt' = FALSE /\ recorded' = FALSE
                /\ badPreparation' = FALSE /\ actCount' = 0
                /\ manual' = FALSE /\ observationClosed' = FALSE
                /\ present' = TRUE /\ creations' = creations + 1
                /\ UNCHANGED <<pack, authority, changes, completedIds, totalActCount, online, compacted,
                               crashedAfterCompact, restartedAfterCompact, replayDenied>>

RejectCompletedId == /\ online /\ ~present /\ OperationId \in completedIds
                     /\ restartedAfterCompact
                     /\ ~replayDenied /\ replayDenied' = TRUE
                     /\ UNCHANGED <<coreVars, present, completedIds, totalActCount,
                                    creations, online, compacted,
                                    crashedAfterCompact, restartedAfterCompact>>

Crash == /\ online /\ ~present /\ online' = FALSE
         /\ crashedAfterCompact' = (crashedAfterCompact \/ compacted)
         /\ UNCHANGED <<coreVars, present, completedIds, totalActCount, creations,
                        compacted, restartedAfterCompact, replayDenied>>
Restart == /\ ~online /\ online' = TRUE
           /\ restartedAfterCompact' = (restartedAfterCompact \/ crashedAfterCompact)
           /\ UNCHANGED <<coreVars, present, completedIds, totalActCount, creations,
                          compacted, crashedAfterCompact, replayDenied>>

Next == CoreStep \/ CompactConfirmed \/ CreateSameId \/ RejectCompletedId \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars
NoRepeatedAct == totalActCount <= 1
NoForgottenConfirmation == recorded => (present \/ OperationId \in completedIds)
NoTerminalReopen == OperationId \in completedIds => ~present
NoFalseCompletion == OperationId \in completedIds => (recorded /\ effects = 1)
CoreSafety == present => (Core!NoUnreconciledPreparation /\ Core!ConfirmedHasReceipt
                          /\ Core!NoDispatchBeforeMarker /\ Core!NoEffectBeforeDispatch)
NoCompactWitness == ~(compacted /\ totalActCount = 1 /\ restartedAfterCompact /\ replayDenied)
=============================================================================
