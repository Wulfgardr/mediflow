------------------------ MODULE DurableTherapyCommand ------------------------
EXTENDS Naturals
CONSTANTS ReplayOnce, CheckBinding, CheckHistory
Clients == {1, 2}
Ids == {1, 2}
Target(c) == IF c = 1 THEN "suspended" ELSE "completed"
Empty == [kind |-> "absent", expected |-> 0, target |-> "none"]
VARIABLES secondId, client, ledger, effects, audits, version, status, origin
vars == <<secondId, client, ledger, effects, audits, version, status, origin>>
Id(c) == IF c = 1 THEN 1 ELSE secondId
Record(c, outcome) == [kind |-> outcome, expected |-> client[c].expected,
                        target |-> IF outcome = "closed" THEN "none" ELSE Target(c)]
Digest(c) == <<client[c].expected, Target(c)>>
Mismatch(c, r) == IF r.kind = "closed" THEN r.expected # client[c].expected
                  ELSE <<r.expected, r.target>> # Digest(c)
StableStore == UNCHANGED <<ledger, effects, audits, version, status>>
StableContext == UNCHANGED <<secondId, origin>>
Init == /\ secondId \in Ids
        /\ client = [c \in Clients |-> [phase |-> "ready", expected |-> 0, marker |-> FALSE,
                                      visible |-> "none", observed |-> [receipt |-> Empty, origin |-> "local", version |-> 1, status |-> "active"]]]
        /\ ledger = [i \in Ids |-> Empty]
        /\ effects = [i \in Ids |-> 0] /\ audits = effects
        /\ version = 1 /\ status = "active" /\ origin = "local"

Confirm(c) == /\ client[c].phase = "ready"
              /\ client' = [client EXCEPT ![c].phase = "claimed", ![c].expected = version, ![c].marker = TRUE]
              /\ StableStore /\ StableContext
FailBeforeSend(c) == /\ client[c].phase = "claimed"
                     /\ client' = [client EXCEPT ![c].phase = "notSent", ![c].marker = FALSE]
                     /\ StableStore /\ StableContext
Send(c) == /\ client[c].phase = "claimed" /\ client[c].marker
           /\ client' = [client EXCEPT ![c].phase = "sent"] /\ StableStore /\ StableContext
Retry(c) == /\ client[c].phase = "lost" /\ client[c].marker /\ origin = "local"
            /\ client' = [client EXCEPT ![c].phase = "resent"] /\ StableStore /\ StableContext

Apply(c) == /\ version' = version + 1 /\ status' = Target(c)
            /\ ledger' = [ledger EXCEPT ![Id(c)] = Record(c,"applied")]
            /\ effects' = [effects EXCEPT ![Id(c)] = @ + 1]
            /\ audits' = [audits EXCEPT ![Id(c)] = @ + 1]
Commit(c) ==
    LET r == ledger[Id(c)]
        different == r.kind # "absent" /\ Mismatch(c,r)
        denied == different /\ CheckBinding
        invalid == r.kind = "absent" /\ version = client[c].expected /\ status = "completed" /\ Target(c) = "suspended"
    IN /\ client[c].phase \in {"sent", "resent"} /\ origin = "local"
       /\ client' = [client EXCEPT ![c].phase = CASE denied -> "collision" [] invalid -> "denied"
                         [] client[c].phase = "resent" -> "replayed" [] OTHER -> "reply"]
       /\ IF invalid THEN StableStore ELSE IF r.kind = "absent"
             THEN IF version = client[c].expected THEN Apply(c)
                  ELSE /\ ledger' = [ledger EXCEPT ![Id(c)] = Record(c,"rejected")]
                       /\ UNCHANGED <<version, status, effects, audits>>
             ELSE IF ~denied /\ r.kind = "applied" /\ ~ReplayOnce THEN Apply(c) ELSE StableStore
       /\ UNCHANGED <<secondId, origin>>
LoseReply(c) == /\ client[c].phase \in {"reply", "replayed"}
                /\ client' = [client EXCEPT ![c].phase = "lost"] /\ StableStore /\ StableContext

Close(c) ==
    LET r == ledger[Id(c)] IN
    /\ client[c].phase \in {"sent", "lost"} /\ origin = "local"
    /\ r.kind = "absent" \/ r.expected = client[c].expected
    /\ ledger' = IF r.kind = "absent" THEN [ledger EXCEPT ![Id(c)] = Record(c,"closed")] ELSE ledger
    /\ client' = IF client[c].phase = "lost" THEN [client EXCEPT ![c].phase = "closedAfterLoss"] ELSE client
    /\ UNCHANGED <<version, status, effects, audits>> /\ StableContext

Read(c) ==
    LET r == ledger[Id(c)]
        matches == r.kind = "applied" /\ r.expected + 1 = version /\ r.target = status
        visible == IF r.kind = "absent" THEN "unknown"
                   ELSE IF matches /\ (~CheckHistory \/ origin = "local") THEN "registered" ELSE r.kind
    IN /\ client[c].phase \in {"lost", "sent", "reply", "replayed", "closedAfterLoss"}
       /\ r.kind = "absent" \/ r.expected = client[c].expected
       /\ client' = [client EXCEPT ![c].visible = visible, ![c].observed = [receipt |-> r, origin |-> origin, version |-> version, status |-> status],
                       ![c].marker = (r.kind = "absent"),
                       ![c].phase = CASE r.kind = "absent" -> @ [] @ = "closedAfterLoss" -> "reconciled" [] OTHER -> "seen"]
       /\ StableStore /\ StableContext

Restore == /\ origin = "local" /\ \E c \in Clients : client[c].phase = "lost"
           /\ origin' \in {"imported", "unattested", "oldLocal"}
           /\ UNCHANGED <<secondId, client, ledger, version, status, effects, audits>>
Next == Restore \/ \E c \in Clients :
    Confirm(c) \/ FailBeforeSend(c) \/ Send(c) \/ Commit(c) \/ LoseReply(c) \/ Close(c) \/ Read(c) \/ Retry(c)
Spec == Init /\ [][Next]_vars
SingleEffect == /\ \A i \in Ids : effects[i] = audits[i] /\ effects[i] = (IF ledger[i].kind = "applied" THEN 1 ELSE 0)
                /\ version = 1 + effects[1] + effects[2]
DistinctBinding == [][\A c \in Clients :
    (client[c].phase \in {"sent", "resent"} /\ ledger[Id(c)].kind # "absent" /\ Mismatch(c,ledger[Id(c)])
       /\ client'[c].phase \in {"collision", "reply", "replayed"})
      => (client'[c].phase = "collision" /\ StableStore)]_vars
ExpectedView(o) ==
    CASE o.receipt.kind = "absent" -> "unknown"
      [] o.receipt.kind = "applied" /\ o.origin = "local" /\ o.version = o.receipt.expected + 1
          /\ o.status = o.receipt.target -> "registered"
      [] OTHER -> o.receipt.kind
TruthfulRead == \A c \in Clients :
    client[c].visible # "none" => client[c].visible = ExpectedView(client[c].observed)
NoCompleted == ~(\E c \in Clients : client[c].phase = "seen" /\ client[c].visible = "registered")
NoLostCommit == ~(\E c \in Clients : client[c].phase = "lost" /\ ledger[Id(c)].kind = "applied" /\ client[c].marker)
NoPreSendFailure == ~(\E c \in Clients : client[c].phase = "notSent" /\ ~client[c].marker /\ ledger[Id(c)].kind = "absent")
NoCloseAfterLostCommit == ~(\E c \in Clients : client[c].phase = "reconciled" /\ client[c].visible = "registered")
NoReplay == ~(\E c \in Clients : client[c].phase = "replayed" /\ ledger[Id(c)].kind = "applied")
NoClosedRead == ~(\E c \in Clients : client[c].visible = "closed")
NoCollision == ~(\E c \in Clients : client[c].phase = "collision")
NoHistoricalRead == ~(\E c \in Clients : client[c].visible = "applied" /\ origin # "local")
=============================================================================
