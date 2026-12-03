---- MODULE ManualWebLock ----
EXTENDS Naturals
CONSTANTS ConfirmRetirement, CheckCurrent
VARIABLES phase, session, mandate, request, kind, effect
vars == <<phase, session, mandate, request, kind, effect>>
Init == /\ phase = "active" /\ session = TRUE /\ mandate = TRUE /\ request = "none"
        /\ kind \in {"web","agent"} /\ effect = "none"
Authorized == IF kind = "web" THEN session ELSE mandate
Admit == /\ phase = "active" /\ Authorized /\ request = "none" /\ request' = "admitted"
         /\ UNCHANGED <<phase, session, mandate, kind, effect>>
Start == /\ phase = "active" /\ phase' = "retiring" /\ session' = FALSE
         /\ UNCHANGED <<mandate, request, kind, effect>>
Revoke == /\ phase = "retiring" /\ phase' = "retired" /\ mandate' = FALSE
          /\ UNCHANGED <<session, request, kind, effect>>
Fail == /\ phase = "retiring" /\ phase' = "unconfirmed" /\ UNCHANGED <<session, mandate, request, kind, effect>>
Confirm == /\ (phase = "retired" \/ (~ConfirmRetirement /\ phase = "retiring"))
           /\ phase' = "confirmed" /\ UNCHANGED <<session, mandate, request, kind, effect>>
Consume == /\ request = "admitted" /\ request' = "finished"
           /\ effect' = IF CheckCurrent /\ ~Authorized THEN (IF phase = "confirmed" THEN "lateDenied" ELSE "denied")
                         ELSE IF phase = "confirmed" THEN "late" ELSE "applied"
           /\ UNCHANGED <<phase, session, mandate, kind>>
RetireMandate == Revoke \/ Fail
AwaitInput == /\ phase \in {"confirmed","unconfirmed"} /\ request # "admitted"
              /\ UNCHANGED vars
Next == Admit \/ Start \/ RetireMandate \/ Confirm \/ Consume \/ AwaitInput
Spec == Init /\ [][Next]_vars /\ WF_vars(RetireMandate) /\ WF_vars(Confirm)
LockReturnsReceipt == (phase = "retiring") ~> (phase \in {"confirmed","unconfirmed"})
RetiredIsConfirmed == (phase = "retired") ~> (phase = "confirmed")
RetiredBeforeConfirmation == phase = "confirmed" => ~session /\ ~mandate
NoLateWrite == effect # "late"
NoValidWrite == ~(phase = "confirmed" /\ effect = "applied")
NoWebDenial == ~(phase = "confirmed" /\ kind = "web" /\ effect = "lateDenied")
NoAgentDenial == ~(phase = "confirmed" /\ kind = "agent" /\ effect = "lateDenied")
NoRevocationFailure == ~(phase = "unconfirmed" /\ ~session /\ mandate)
NoPendingRetirement == ~(phase = "retiring" /\ request = "admitted")
NoRetiredPendingReceipt == ~(phase = "retired" /\ request = "admitted")
====
