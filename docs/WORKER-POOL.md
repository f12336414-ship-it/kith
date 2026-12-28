# Long-term goals, triggered runs and reusable workers

The Work page is an independent execution-resource surface; the Goals page owns ongoing responsibilities. A profile is not a job, task or continuously running model process. It represents a reusable role, an enabled/disabled state, compatible task types, capacity and an optional model compatibility filter. Each execution creates and closes its own model session, using the existing TaskLane.

```text
Personal owner / coordinator
  Goal (existing Workstream / finite Mission)
    ├─ objective, current fragment/plan, registered time/event triggers
    ├─ business scope, memory, Mandate, dedup and external receipts
    └─ trigger → durable Task/Run (same scope; frozen model and authority)
                      │
        existing TaskLane admission + resource locks
                      │
           choose compatible enabled WorkerProfile / free slot
                      │
           atomic task claim + immutable assignment history
                      │
         fresh execution session → receipt → goal settlement
```

## Execution, capacity, identity

`worker_profiles` and `worker_runs` are independent durable registries. The existing task row stores the trusted latest worker assignment; each claim also appends an execution-attempt record, including actual worker ID/name/role, profile revision, slot, original pinned connection/model/version, task ID and goal scope. Old tasks without genuine assignment records stay explicitly unassigned in history. No profile holds an objective, trigger, browser account, credential, memory grant, or delegated business permission.

The scheduler chooses enabled profiles compatible with the task's **already pinned** model and its trusted capabilities. Profiles with more specific compatible restrictions and model filters are preferred; ties are deterministic. An unbound profile accepts the assigned task model, not an arbitrary new connection. A fixed model profile accepts only tasks with that actual model/connection. A paired owner can explicitly enable its model offer for tasks with no one-time or goal-specific model choice. The coordinator selects a compatible enabled offer during ordinary task admission and freezes its verified connection/version; explicit one-time and goal-specific routes remain unchanged, and already queued tasks retain their old pin. If no valid offer exists, the existing Models & Connections default and fallback routing apply. The system does not transparently choose a different account, change a pinned credential version, or elevate permissions to make an otherwise incompatible worker fit. There is no silent cross-model failover of a live attempt.

General does not grant any additional permission. Read-only requires an already read-only, effect-free trusted task; specialist requires an already isolated, platform-write-denied temp task of its matching trusted role. Additional task-kind filters can only remove eligibility. Worker profile configuration cannot expand the TaskGrant or change goal/account tags and write roots. The actual model/MCP availability and TaskLane policy checks remain required. If no profile matches, the same task remains queued with a configuration blocker. If all matched slots are occupied, it waits for capacity. The paired owner can change profiles and unblock the existing queue without redispatching the task. Updating/disabling a profile stops new admissions under that revision; active executions drain under their original frozen assignment. Explicit cancellation or emergency stop remain separate.

SQLite compares the claimed slot, live worker revision/enabled state, task pin and capability compatibility in a single transaction with queued→running. Worker-slot resource keys are host-owned and cannot be requested in user/model task payloads. Approval waiting releases ordinary resource locks but retains the worker's occupied capacity, as recorded by TaskLane and the durable attempt. Existing queue-class, connection concurrency and business/browser/resource locks remain authoritative. System probes and direct deterministic sandbox commands are not model workers and do not invent a Worker identity. Work status is actual local admission/active attempts, not a claim that a remote model is online or that every provider/tool is healthy.

## Isolation and recovery

All progress, memory/lesson lookup, grants, deduplication keys and external action records remain attached to the original goal/task scope, irrespective of the worker chosen. Reuse creates a new session and per-task memory lease; no worker-owned conversation cache or credential store is introduced. Worker tools cannot inspect another goal's task/ledger/local lessons or directly access global plan/monitor/mission lists. A direct child task and same goal's historical task evidence remain visible where needed for reconciliation. Provider/shell process isolation continues to have its documented limits, including independently authorized access to local workspace files; structured context, memory and receipt APIs are goal-scoped, not a claim of comprehensive local filesystem isolation or that arbitrary third-party code is sandboxed.

Interrupted attempts are retained in assignment history. The existing startup recovery can requeue a safe task under its original pin and plan scope; its next claim may use another compatible worker and records a new attempt. Unknown or started external effects and prior pending approvals instead follow existing review/receipt reconciliation, never re-run merely because a worker profile was changed. Business deduplication is goal/task/action based, never worker based.

## Upgrade and management

SQLite V31 seeds one default inherited-model/general profile with capacity 7 (the pre-existing total queue-class ceiling) exactly once. It does not mint assignments for previous runs or convert existing workstream goals into worker profiles. Existing model routing and goal scope IDs remain. The default may be disabled like any other worker; edits survive restart. Promotion of a historically successful temporary specialist creates a compatible reusable specialist profile only on paired-owner confirmation, not a new long-term goal, new user permission or copied business memory. Legacy promotion records remain readable without being treated as workers.

The paired-owner Work API lists profiles and actual running/history rows, supports creation and compare-and-set updates, and never returns connection secrets. Goals display the actual assigned worker for current work and links to the corresponding Work profile; unassigned queued tasks show the actual assignment blocker, rather than a fictitious worker. The goal owns persisted calendar triggers, mailbox-monitor plans and registered event subscriptions. A subscription is not proof the event source is connected. Schedule/collector edits do not modify the worker registry.
