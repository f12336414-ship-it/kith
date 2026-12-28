# Task tracking

The Work roster shows reusable Worker profiles and actual active/history assignments. A
Worker profile is not a goal, a persistent model conversation or an execution queue. A
task can be triggered independently by a goal and executed by an eligible Worker.
The assignment's recorded revision and display name belong to that run and do not change
when the profile is renamed or another Worker takes a later attempt.

`GET /api/tasks/:id/timeline` is a read-only, paired-owner route (no-store). It projects
existing records without adding a second event log or modifying scheduling, authorization,
goal scope, task recovery or delivery. It binds actions, verifications, worker runs and
events to the requested task and its durable scope; approvals and permission journal
rows use the recorded task ID; related attempts use recorded parent/recovery/mission links.
It does not expose action/approval arguments, email content or addresses, arbitrary tool
output, thought/reasoning text, private trace detail, external URLs or credentials.
The old raw trace route is restricted to paired-owner diagnostics; the normal UI uses
the allowlisted timeline instead.

Sources include actual creation, scheduled/event inbox, worker assignment/history,
permission decisions, approval resolution, external-action ledger and trusted verification,
task receipt and current lane state. Terminal trace observations include only recognized
event types, recognized states and valid recorded timestamps within the latest attempt;
they are diagnostic observations, not proof of business success. Live checkpoint status
does not read earlier attempts' completed traces. Where an old record has no actual
timestamp or Worker assignment the corresponding evidence remains unknown, not reconstructed
from the current time. No claim of precise progress percentage or continuous recording
of every tool action is made. The current task may have had interrupted attempts; their
separate worker-run facts remain visible after a restart. The view is bounded and marks
truncation; historical retention limits still apply.

A completed execution receipt is not automatic acceptance of an entire goal. A
model-reported external result, unknown outcome, missing or mismatched receipt, or incomplete
report cannot be presented as trusted completion. Strict external evidence requires the
same adapter/verified-readonly/user-reconciliation provenance and task/scope binding used
by the mission/goal workflow. A real SMTP send can have an unknown result even after
entering the transport; the timeline reports it as needing review and never resumes it
or authorizes a repeat. An available artifact is only checked for existence and ownership
in the controlled artifact hierarchy. Business correctness still requires its own acceptance.

Tests exercise paired HTTP, scheduling, duplicate occurrences, Worker replacement and
SQLite restart, approval privacy, revocation and the controlled email adapter with a
synthetic final SMTP transport, including the unknown-result case. No real external
action is needed for verification.

The generic artifact endpoint is not an alternative way to fetch a private trace.
The storage adapter resolves a path under the canonical artifacts root, refuses symbolic
link components and hard-linked files, and reserves the canonical `trace.json` filename
for host diagnostics. Ordinary artifact reads, listings, hashes, attachment synchronization
and deliverable checks exclude it. A generic HTTP text, binary or Range response may
read a diagnostic only with a paired-owner session; adding a URL flag cannot grant this.
The dedicated owner diagnostic reader uses an explicit host-only option. Task progress
SSE supplies stage and task identifiers for invalidation, not raw model thought or tool
detail, and the goal activity view records fixed stage descriptions. This is an application
access boundary, not an assurance against an arbitrary external process that can copy data
on the local host filesystem.
