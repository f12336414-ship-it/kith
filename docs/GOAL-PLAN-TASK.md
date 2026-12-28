# Goal → Plan → Task: authority, evidence and lifecycle

Kith exposes goals and execution resources as separate work surfaces. See [Worker pool](WORKER-POOL.md). A goal is the long-lived responsibility the person delegates; permission to perform real-world actions is still governed by the existing Mandate / TaskGrant / exact-once approval boundary. Goal text, a worker result, or a plan is never a new authority grant.

## Responsibilities (one existing orchestration path per workflow)

- **Goal**: a Workstream stores the long-term objective, constraints and current coordinator-authored step in its project document and authoritative SQL controls. A standalone finite Mission also represents a finite goal. The paired-owner `GET /api/goals` is a read-only projection of these existing data sources, not a second goal database. Long-term progress counts durable completed-fragment receipts, not a made-up percentage. Linked missions appear beneath their origin goal. A mail mandate is a permission to send under defined bounds, not proof of progress.
- **Plan**: the main coordinator maintains the workstream's next step and registered monitors/timers; the existing WorkstreamRuntime, WorkstreamSchedule and `workstream_actions` handle triggers, bounded continuation and safe recovery. The existing MissionOrchestrator and persisted dependency graph handle multi-step finite plans. No second planner/scheduler runs; this refactor does not add an autonomous replanning model. The coordinator/main conversation can revise the plan; a worker cannot. A completed recurring fragment does not close its goal. If no next step or timer has actually been decided, Kith waits for the coordinator/person to decide rather than inventing one.
- **Task**: TaskLane still owns a single admitted execution attempt, resource locks, model routing, exact permission, artifacts and receipts. A workstream dispatch freezes an execution slice (goal scope, plan body revision, objective and acceptance criteria). Mission nodes persist local criteria in SQLite and hand off only verified existing artifacts from completed dependencies. Workers receive only their assigned slice and pertinent evidence, not the complete plan/graph or global controls.

```text
Paired owner / main coordinator
  -> Workstream goal + regular plan  |  Mission finite DAG
  -> existing scheduler / orchestrator (durable state & dispatch)
  -> TaskStore / TaskLane (frozen fragment, permission, actual execution)
  -> durable task receipt + artifact and external-action ledger
  -> existing coordinator settlement / graph convergence
  -> goal read projection (progress, next, decision)
```

The worker may arrange local tool calls to execute a fragment. It returns a `kith-result` observation (completed, incomplete, blocked) with actual output/evidence and honest limitations. The host persists that observation in the task receipt; it is not an external verification. New execution contracts require the bounded `kith-result` format; missing, malformed or old-format output is a blocked observation, not a completion. Historical `kith-next` blocks are accepted only as observations during upgrade: their proposed future objective and timestamp are discarded. Their completion flag cannot close a long-term goal. A completed task receipt is not automatically business acceptance; unresolved external actions need trusted adapter or owner evidence.

## Safety and restart

Global plan changes (workstream project progress/control, mission creation/cancellation, monitor/subscription and wake changes) are coordinator operations. Plan workers cannot dispatch further work, change global memory, or post their own global status notices. Ordinary non-plan workers retain existing scoped ad hoc delegation without creating a new global plan. The task MCP, provider permission gate and task admission all enforce this using trusted persisted task identity. Plan version or node binding changes invalidate further execution; direct owner management mutations require paired session provenance. Only a paired owner may write into the continuous personal chat or change its scope; a program bearer retains its separate machine-event ingestion, ordinary machine-task and read-only status interfaces. It cannot inject an owner instruction into personal chat. The task layer does not accept a model-supplied plan ID as authority. The actual OS/process isolation limits documented for ACP and generic external MCP still apply.

Unfinished read-only fragments can be rechecked on the same original scope and objective within the existing limits. A worker time blocker cannot set a new timer: only the already-registered coordinator timer is honored. External/unknown effects cannot be silently repeated; Mission review states are durable, no downstream dispatch occurs on incomplete/blocked or unverifiable receipt, and an attempt with a started/confirmed/uncertain effect cannot be retried as if it never happened. After a trusted external-action reconciliation, a paired owner may recheck the original evidence without replaying the action; no forced completion button exists. Runtime/DB compare the current task binding and evidence; control/stop checks remain in place. Existing event replay, action verification and scope locks remain authoritative. Artifact existence and canonical ownership within the assigned node/task artifact directory are validated at handoff (including rejection of symlinks/hard links); artifact content and research factual correctness still need appropriate acceptance review, not a model confidence claim.

## Upgrade

SQLite V30 adds bounded optional mission-node acceptance criteria with safe defaults for existing nodes. The existing mission/workstream schedules and task IDs are retained. Old queued worker-authored continuation summaries are not executed as new goals; a restarted coordinator uses its recorded objective or an explicitly read-only recovery/checkpoint. New dispatches freeze a plan revision and stale fragments stop before further gated execution; read-only verification retains its existing safety authorization. No destructive data rewrite or separate orchestration engine is introduced.
