---- MODULE CassetteReviewExpiry ----
CONSTANTS RequireCurrentForReview, CheckReviewAuthority, CheckDepositTerm
VARIABLES closed, term, agent, doctor, evidence, decision, write
vars == <<closed, term, agent, doctor, evidence, decision, write>>
Init == /\ closed = FALSE /\ term = "valid" /\ agent = "active" /\ doctor = "current"
        /\ evidence \in {"verified","unverified"} /\ decision = "pending" /\ write = "pending"
Close == /\ ~closed /\ term = "valid" /\ agent = "active" /\ closed' = TRUE
         /\ UNCHANGED <<term, agent, doctor, evidence, decision, write>>
Expire == /\ term = "valid" /\ term' = "expired" /\ UNCHANGED <<closed,agent,doctor,evidence,decision,write>>
Revoke == /\ agent = "active" /\ agent' = "revoked" /\ UNCHANGED <<closed,term,doctor,evidence,decision,write>>
EndSession == /\ doctor = "current" /\ doctor' = "ended" /\ UNCHANGED <<closed,term,agent,evidence,decision,write>>
Qualified == closed /\ evidence = "verified" /\ agent = "active" /\ doctor = "current"
Review(channel) ==
    /\ decision = "pending"
    /\ LET needsTerm == channel = "native" \/ RequireCurrentForReview
           allowed == (~CheckReviewAuthority \/ Qualified) /\ (~needsTerm \/ term = "valid")
       IN decision' = IF allowed
                      THEN IF Qualified /\ (channel # "native" \/ term = "valid")
                           THEN IF term = "expired" THEN "reviewedExpired" ELSE "reviewed"
                           ELSE "unauthorized"
                      ELSE IF Qualified /\ channel # "native" /\ term = "expired" THEN "lostReview"
                           ELSE IF closed /\ term = "expired" /\ agent = "revoked" THEN "revokedDenied" ELSE "denied"
    /\ UNCHANGED <<closed,term,agent,doctor,evidence,write>>
Deposit == /\ write = "pending"
           /\ write' = IF ~closed /\ agent = "active" /\ (~CheckDepositTerm \/ term = "valid")
                        THEN IF term = "valid" THEN "written" ELSE "late"
                        ELSE IF closed /\ term = "expired" THEN "closedDenied" ELSE "denied"
           /\ UNCHANGED <<closed,term,agent,doctor,evidence,decision>>
Next == Close \/ Expire \/ Revoke \/ EndSession \/ Deposit \/ (\E c \in {"whole","item","native"}: Review(c))
Spec == Init /\ [][Next]_vars
ExplicitReviewSurvives == decision # "lostReview"
QualifiedReviewOnly == decision # "unauthorized"
NoExpiredDeposit == write # "late"
NoExpiredReviewWitness == ~(decision = "reviewedExpired" /\ write = "closedDenied")
NoRevokedDenialWitness == ~(closed /\ term = "expired" /\ agent = "revoked" /\ decision = "revokedDenied")
NoLiveDepositWitness == ~(write = "written" /\ decision = "reviewed")
====
