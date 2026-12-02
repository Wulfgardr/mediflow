---- MODULE ArchiveMaintenance ----
EXTENDS Naturals
CONSTANTS Drain, Fence, RequireAbsent
VARIABLES phase, leases, owner, retired, archive, request, written
Participants == {1,2}
vars == <<phase, leases, owner, retired, archive, request, written>>
Init == /\ phase = "open" /\ leases = {} /\ owner = [i \in Participants |-> "absent"]
        /\ retired = FALSE /\ archive = 1 /\ request = 0 /\ written = 0
Open(i) == /\ phase \in {"open","done"} /\ i \notin leases /\ leases' = leases \cup {i}
           /\ owner' = [owner EXCEPT ![i] = "live"]
           /\ UNCHANGED <<phase, retired, archive, request, written>>
CanUse(i) == i \in leases /\ owner[i] \in {"live","unknown"}
Admit == /\ CanUse(1) /\ request = 0 /\ request' = archive
         /\ UNCHANGED <<phase, leases, owner, retired, archive, written>>
Close(i) == /\ CanUse(i) /\ leases' = leases \ {i} /\ owner' = [owner EXCEPT ![i] = "absent"]
            /\ UNCHANGED <<phase, retired, archive, request, written>>
Observe(i, state) == /\ i \in leases /\ owner' = [owner EXCEPT ![i] = state]
                     /\ UNCHANGED <<phase, leases, retired, archive, request, written>>
OwnerChange(i) == \/ /\ owner[i] # "absent" /\ Observe(i, "absent")
                  \/ /\ owner[i] = "live" /\ Observe(i, "unknown")
                  \/ /\ owner[i] = "absent" /\ Observe(i, "reused")
Retire(i) == /\ phase = "pending" /\ i \in leases /\ (~RequireAbsent \/ owner[i] = "absent")
             /\ leases' = leases \ {i} /\ retired' = TRUE
             /\ UNCHANGED <<phase, owner, archive, request, written>>
Intent == /\ phase = "open" /\ phase' = "pending" /\ UNCHANGED <<leases, owner, retired, archive, request, written>>
Enter == /\ phase = "pending" /\ (~Drain \/ leases = {}) /\ phase' = "exclusive"
         /\ UNCHANGED <<leases, owner, retired, archive, request, written>>
Swap == /\ phase = "exclusive" /\ phase' = "installed" /\ archive' = 2
        /\ UNCHANGED <<leases, owner, retired, request, written>>
Finish == /\ phase = "installed" /\ phase' = "done" /\ UNCHANGED <<leases, owner, retired, archive, request, written>>
Write == /\ CanUse(1) /\ request # 0 /\ written = 0
         /\ written' = IF Fence /\ request # archive THEN 3 ELSE archive
         /\ UNCHANGED <<phase, leases, owner, retired, archive, request>>
Next == (\E i \in Participants: Open(i) \/ Close(i) \/ OwnerChange(i) \/ Retire(i)) \/ Admit \/ Intent \/ Enter \/ Swap \/ Finish \/ Write
Spec == Init /\ [][Next]_vars
Exclusive == phase \in {"exclusive","installed"} => leases = {}
ProtectedLease == \A i \in Participants: owner[i] # "absent" => i \in leases
BoundWrite == written \in {1,2} => written = request
NoDraining == ~(phase = "pending" /\ leases = {1,2} /\ request = 1)
NoReplacement == ~(phase = "done" /\ archive = 2 /\ written = 2)
NoStaleDenial == ~(phase = "done" /\ request = 1 /\ written = 3)
NoSwapAfterRetirement == ~(phase = "done" /\ retired)
====
