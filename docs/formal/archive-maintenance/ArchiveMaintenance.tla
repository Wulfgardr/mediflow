---- MODULE ArchiveMaintenance ----
EXTENDS Naturals
CONSTANTS Drain, Fence
VARIABLES phase, leases, archive, request, written
vars == <<phase, leases, archive, request, written>>
Init == /\ phase = "open" /\ leases = {} /\ archive = 1 /\ request = 0 /\ written = 0
Open(i) == /\ phase \in {"open","done"} /\ i \notin leases /\ leases' = leases \cup {i}
           /\ UNCHANGED <<phase, archive, request, written>>
Admit == /\ 1 \in leases /\ request = 0 /\ request' = archive
         /\ UNCHANGED <<phase, leases, archive, written>>
Close(i) == /\ i \in leases /\ leases' = leases \ {i}
            /\ UNCHANGED <<phase, archive, request, written>>
Intent == /\ phase = "open" /\ phase' = "pending" /\ UNCHANGED <<leases, archive, request, written>>
Enter == /\ phase = "pending" /\ (~Drain \/ leases = {}) /\ phase' = "exclusive"
         /\ UNCHANGED <<leases, archive, request, written>>
Swap == /\ phase = "exclusive" /\ phase' = "installed" /\ archive' = 2
        /\ UNCHANGED <<leases, request, written>>
Finish == /\ phase = "installed" /\ phase' = "done" /\ UNCHANGED <<leases, archive, request, written>>
Write == /\ 1 \in leases /\ request # 0 /\ written = 0
         /\ written' = IF Fence /\ request # archive THEN 3 ELSE archive
         /\ UNCHANGED <<phase, leases, archive, request>>
Next == (\E i \in {1,2}: Open(i) \/ Close(i)) \/ Admit \/ Intent \/ Enter \/ Swap \/ Finish \/ Write
Spec == Init /\ [][Next]_vars
Exclusive == phase \in {"exclusive","installed"} => leases = {}
BoundWrite == written \in {1,2} => written = request
NoDraining == ~(phase = "pending" /\ leases = {1,2} /\ request = 1)
NoReplacement == ~(phase = "done" /\ archive = 2 /\ written = 2)
NoStaleDenial == ~(phase = "done" /\ request = 1 /\ written = 3)
====
