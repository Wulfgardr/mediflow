-------------------------- MODULE PartialRecipient --------------------------
EXTENDS Naturals

CONSTANTS CheckVersion, CheckReview, CheckMissing, CheckCode

VARIABLES version, expected, identityEdit, gap, reviewed, code, committed
vars == <<version, expected, identityEdit, gap, reviewed, code, committed>>

Init ==
    /\ version = 1 /\ expected = 1
    /\ identityEdit = FALSE /\ gap = FALSE
    /\ reviewed = 0 /\ code = "original" /\ committed = FALSE

Change(kind) ==
    /\ ~committed /\ version < 3
    /\ version' = version + 1
    /\ (kind = "restore" => code = "different")
    /\ code' = CASE kind = "replace" -> "different"
                 [] kind = "restore" -> "restored"
                 [] OTHER -> code
    /\ identityEdit' = (identityEdit \/ kind \in {"identity", "replace", "restore"})
    /\ gap' = (gap \/ kind = "unknown")
    /\ UNCHANGED <<expected, reviewed, committed>>

Reread ==
    /\ ~committed /\ expected # version
    /\ expected' = version
    /\ UNCHANGED <<version, identityEdit, gap, reviewed, code, committed>>

Review ==
    /\ ~committed /\ (identityEdit \/ gap)
    /\ expected' = version /\ reviewed' = version
    /\ UNCHANGED <<version, identityEdit, gap, code, committed>>

Deliver ==
    /\ ~committed
    /\ (~CheckVersion \/ expected = version)
    /\ (~CheckReview \/ ~identityEdit \/ reviewed = version)
    /\ (~CheckMissing \/ ~gap \/ reviewed = version)
    /\ (~CheckCode \/ code # "different")
    /\ committed' = TRUE
    /\ UNCHANGED <<version, expected, identityEdit, gap, reviewed, code>>

Next == Reread \/ Review \/ Deliver \/ \E kind \in {"identity", "unknown", "other", "replace", "restore"} : Change(kind)
Spec == Init /\ [][Next]_vars

CurrentPlan == committed => expected = version
SameCode == committed => code # "different"
ReviewedIdentity == committed /\ identityEdit => reviewed = version
ReviewedGap == committed /\ gap /\ ~identityEdit => reviewed = version
NoRenewedReviewWitness == ~(committed /\ identityEdit /\ version = 3 /\ reviewed = 3)
NoReturnToOriginalWitness == ~(committed /\ code = "restored")
NoUnrelatedEditWitness == ~(committed /\ version = 2 /\ reviewed = 0)
=============================================================================
