-------------------------- MODULE PartialRecipient --------------------------
EXTENDS Naturals

CONSTANTS CheckVersion, CheckReview, CheckMissing

VARIABLES version, expected, identityEdit, gap, reviewed, committed
vars == <<version, expected, identityEdit, gap, reviewed, committed>>

Init ==
    /\ version = 1 /\ expected = 1
    /\ identityEdit = FALSE /\ gap = FALSE
    /\ reviewed = 0 /\ committed = FALSE

Change(kind) ==
    /\ ~committed /\ version < 3
    /\ version' = version + 1
    /\ identityEdit' = (identityEdit \/ kind = "identity")
    /\ gap' = (gap \/ kind = "unknown")
    /\ UNCHANGED <<expected, reviewed, committed>>

Reread ==
    /\ ~committed /\ expected # version
    /\ expected' = version
    /\ UNCHANGED <<version, identityEdit, gap, reviewed, committed>>

Review ==
    /\ ~committed /\ (identityEdit \/ gap)
    /\ expected' = version /\ reviewed' = version
    /\ UNCHANGED <<version, identityEdit, gap, committed>>

Deliver ==
    /\ ~committed
    /\ (~CheckVersion \/ expected = version)
    /\ (~CheckReview \/ ~identityEdit \/ reviewed = version)
    /\ (~CheckMissing \/ ~gap \/ reviewed = version)
    /\ committed' = TRUE
    /\ UNCHANGED <<version, expected, identityEdit, gap, reviewed>>

Next == Reread \/ Review \/ Deliver \/ \E kind \in {"identity", "unknown", "other"} : Change(kind)
Spec == Init /\ [][Next]_vars

CurrentPlan == committed => expected = version
ReviewedIdentity == committed /\ identityEdit => reviewed = version
ReviewedGap == committed /\ gap /\ ~identityEdit => reviewed = version
NoRenewedReviewWitness == ~(committed /\ identityEdit /\ version = 3 /\ reviewed = 3)
NoUnrelatedEditWitness == ~(committed /\ version = 2 /\ reviewed = 0)
=============================================================================
