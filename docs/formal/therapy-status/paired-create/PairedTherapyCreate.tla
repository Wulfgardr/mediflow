------------------------- MODULE PairedTherapyCreate -------------------------
EXTENDS Naturals
CONSTANTS ConfirmReplay, CheckBinding, AuditReplay
VARIABLES phase, request, stored, version, audits, reply, lostCreate
vars == <<phase, request, stored, version, audits, reply, lostCreate>>

Requests == [device : {1, 2}, body : {1, 2}]
Init == /\ phase = "ready" /\ request = [device |-> 1, body |-> 1]
        /\ stored = request /\ version = 0 /\ audits = 0
        /\ reply = 0 /\ lostCreate = FALSE

Submit(r) == /\ phase = "ready" /\ phase' = "sent" /\ request' = r
             /\ UNCHANGED <<stored, version, audits, reply, lostCreate>>

Handle == /\ phase = "sent" /\ phase' = "reply"
          /\ IF version = 0
                THEN /\ stored' = request /\ version' = 1 /\ audits' = audits + 1
                     /\ reply' = 201
                ELSE LET replay == ConfirmReplay /\ version = 1
                                   /\ (request = stored \/ ~CheckBinding)
                     IN /\ UNCHANGED <<stored, version>>
                        /\ reply' = IF replay THEN 200 ELSE 409
                        /\ audits' = IF replay /\ AuditReplay THEN audits + 1 ELSE audits
          /\ UNCHANGED <<request, lostCreate>>

Deny == /\ phase = "sent" /\ phase' = "reply" /\ reply' = 403
        /\ UNCHANGED <<request, stored, version, audits, lostCreate>>

Finish(lost) == /\ phase = "reply" /\ phase' = "ready" /\ reply' = 0
                /\ lostCreate' = (lostCreate \/ (lost /\ reply = 201))
                /\ UNCHANGED <<request, stored, version, audits>>

Edit == /\ phase = "ready" /\ version = 1 /\ version' = 2
        /\ UNCHANGED <<phase, request, stored, audits, reply, lostCreate>>

Next == (\E r \in Requests : Submit(r)) \/ Handle \/ Deny
        \/ (\E lost \in BOOLEAN : Finish(lost)) \/ Edit

SingleCreationAudit == audits = IF version = 0 THEN 0 ELSE 1
ExactRetryConfirmed == (reply = 409) => (version # 1 \/ request # stored)
ReceiptBound == (reply = 200) => (version = 1 /\ request = stored)
NoLostCreateReplayed == ~(lostCreate /\ reply = 200)
NoChangedVersionConflict == ~(version = 2 /\ request = stored /\ reply = 409)
=============================================================================
