---- MODULE CassetteReviewExpiry ----
CONSTANTS RequireCurrentForReview, CheckReviewAuthority, CheckDepositTerm, RequireActiveForReview, CheckDepositAgent
VARIABLES closed, term, agent, doctor, evidence, decision, write
vars == <<closed, term, agent, doctor, evidence, decision, write>>
Init == /\ closed = FALSE /\ term = "valid" /\ agent = "active" /\ doctor = "current"
        /\ evidence \in {"verified","unverified"} /\ decision = "pending" /\ write = "pending"
Close == /\ ~closed /\ term = "valid" /\ agent = "active" /\ closed' = TRUE
         /\ UNCHANGED <<term, agent, doctor, evidence, decision, write>>
Expire == /\ term = "valid" /\ term' = "expired" /\ UNCHANGED <<closed,agent,doctor,evidence,decision,write>>
Revoke == /\ agent = "active" /\ agent' = "revoked" /\ UNCHANGED <<closed,term,doctor,evidence,decision,write>>
EndSession == /\ doctor = "current" /\ doctor' = "ended" /\ UNCHANGED <<closed,term,agent,evidence,decision,write>>
Qualified == closed /\ evidence = "verified" /\ doctor = "current"
Live == term = "valid" /\ agent = "active"
Review(channel) ==
    /\ decision = "pending"
    /\ LET explicit == channel # "native"
           allowed == (~CheckReviewAuthority \/ Qualified)
                      /\ ((explicit /\ ~RequireCurrentForReview) \/ term = "valid")
                      /\ ((explicit /\ ~RequireActiveForReview) \/ agent = "active")
       IN decision' = IF allowed
                      THEN IF ~Qualified \/ (~explicit /\ ~Live) THEN "unauthorized"
                           ELSE IF agent = "revoked" THEN "reviewedDisconnected"
                           ELSE IF term = "expired" THEN "reviewedExpired" ELSE "reviewed"
                      ELSE IF Qualified /\ explicit THEN IF agent = "revoked" THEN "lostDisconnectedReview" ELSE "lostReview"
                           ELSE "denied"
    /\ UNCHANGED <<closed,term,agent,doctor,evidence,write>>
Deposit(fresh) ==
    /\ write = "pending"
    /\ write' = IF (fresh \/ ~closed) /\ (~CheckDepositAgent \/ agent = "active") /\ (~CheckDepositTerm \/ term = "valid")
                THEN IF agent = "revoked" THEN "revokedWrite" ELSE IF term = "valid" THEN "written" ELSE "late"
                ELSE IF fresh /\ agent = "revoked" THEN "revokedDenied"
                ELSE IF closed /\ term = "expired" THEN "closedDenied" ELSE "denied"
    /\ UNCHANGED <<closed,term,agent,doctor,evidence,decision>>
Next == Close \/ Expire \/ Revoke \/ EndSession \/ (\E fresh \in BOOLEAN: Deposit(fresh)) \/ (\E c \in {"whole","item","native"}: Review(c))
Spec == Init /\ [][Next]_vars
ExplicitReviewSurvives == decision # "lostReview"
DisconnectedReviewSurvives == decision # "lostDisconnectedReview"
QualifiedReviewOnly == decision # "unauthorized"
NoExpiredDeposit == write # "late"
NoRevokedDeposit == write # "revokedWrite"
NoExpiredReviewWitness == ~(decision = "reviewedExpired" /\ write = "closedDenied")
NoDisconnectedReviewWitness == ~(decision = "reviewedDisconnected" /\ write = "revokedDenied")
NoLiveDepositWitness == ~(write = "written" /\ decision = "reviewed")
====
