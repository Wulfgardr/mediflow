---- MODULE DesktopChatRelease ----
EXTENDS Naturals
CONSTANTS CheckPreparation, CheckConsumption, CheckPatient, CheckArchive,
          CheckReturnRevision, CheckRecipient, CheckDraftRevision
VARIABLES phase, sends, draft, patient, archive, revision, effect

hosts == {"claude", "codex"}
vars == <<phase, sends, draft, patient, archive, revision, effect>>
event(kind, active, sameHost, expectedDraft) ==
    [kind |-> kind, active |-> active, sameHost |-> sameHost, patient |-> patient,
     archive |-> archive, revision |-> revision, expectedDraft |-> expectedDraft]

Init ==
    /\ phase = [h \in hosts |-> "new"]
    /\ sends = [h \in hosts |-> 0]
    /\ draft = [h \in hosts |-> 0]
    /\ patient = 0 /\ archive = 0 /\ revision = 0
    /\ effect = event("none", TRUE, TRUE, TRUE)

bound == (~CheckPatient \/ patient = 0) /\ (~CheckArchive \/ archive = 0)

Begin(h) ==
    /\ phase[h] = "new" /\ bound
    /\ phase' = [phase EXCEPT ![h] = "preparing"]
    /\ UNCHANGED <<sends, draft, patient, archive, revision, effect>>

Complete(h) ==
    /\ phase[h] \in {"preparing", "cancelled-read"} /\ bound /\ revision = 0
    /\ ~CheckPreparation \/ phase[h] = "preparing"
    /\ phase' = [phase EXCEPT ![h] = "preview"]
    /\ effect' = event("preview", phase[h] = "preparing", TRUE, TRUE)
    /\ UNCHANGED <<sends, draft, patient, archive, revision>>

Confirm(h) ==
    /\ phase[h] = "preview" /\ bound /\ revision = 0
    /\ phase' = [phase EXCEPT ![h] = "confirmed"]
    /\ UNCHANGED <<sends, draft, patient, archive, revision, effect>>

Consume(h) ==
    /\ phase[h] \in {"confirmed", "delivered"} /\ bound /\ revision = 0
    /\ ~CheckConsumption \/ phase[h] = "confirmed"
    /\ sends[h] < 2
    /\ phase' = [phase EXCEPT ![h] = "delivered"]
    /\ sends' = [sends EXCEPT ![h] = @ + 1]
    /\ effect' = event("delivery", TRUE, TRUE, TRUE)
    /\ UNCHANGED <<draft, patient, archive, revision>>

Return(h, aliasHost, expected, final) ==
    /\ phase[h] = "delivered" /\ sends[aliasHost] > 0 /\ bound
    /\ ~CheckReturnRevision \/ revision = 0
    /\ ~CheckRecipient \/ h = aliasHost
    /\ ~CheckDraftRevision \/ expected = draft[h]
    /\ final \/ draft[h] = 0
    /\ phase' = [phase EXCEPT ![h] = IF final THEN "closed" ELSE "delivered"]
    /\ draft' = [draft EXCEPT ![h] = @ + 1]
    /\ effect' = event("return", TRUE, h = aliasHost, expected = draft[h])
    /\ UNCHANGED <<sends, patient, archive, revision>>

Revoke(h) ==
    /\ phase[h] \notin {"closed", "cancelled-read"}
    /\ phase' = [phase EXCEPT ![h] = IF @ = "preparing" THEN "cancelled-read" ELSE "closed"]
    /\ UNCHANGED <<sends, draft, patient, archive, revision, effect>>

ChangePatient == /\ patient = 0 /\ patient' = 1
                 /\ UNCHANGED <<phase, sends, draft, archive, revision, effect>>
ChangeArchive == /\ archive = 0 /\ archive' = 1
                 /\ UNCHANGED <<phase, sends, draft, patient, revision, effect>>
ChangeRevision == /\ revision = 0 /\ revision' = 1
                  /\ UNCHANGED <<phase, sends, draft, patient, archive, effect>>

Terminal == /\ \A h \in hosts : phase[h] \in {"closed", "cancelled-read"}
            /\ UNCHANGED vars

Next == \/ ChangePatient \/ ChangeArchive \/ ChangeRevision
        \/ \E h \in hosts : Begin(h) \/ Complete(h) \/ Confirm(h) \/ Consume(h) \/ Revoke(h)
        \/ \E h, peer \in hosts, v \in 0..1, final \in BOOLEAN : Return(h, peer, v, final)
        \/ Terminal

PreparedWhileActive == effect.kind = "preview" => effect.active
SingleDelivery == \A h \in hosts : sends[h] <= 1
OriginalPatient == effect.patient = 0
OriginalArchive == effect.archive = 0
CurrentRevision == effect.kind = "return" => effect.revision = 0
SameRecipient == effect.kind = "return" => effect.sameHost
CurrentDraft == effect.kind = "return" => effect.expectedDraft
NoTwoRecipientsWitness == ~(\A h \in hosts : sends[h] = 1)
NoRefinedFinishWitness == ~(\E h \in hosts : draft[h] = 2 /\ phase[h] = "closed")
====
