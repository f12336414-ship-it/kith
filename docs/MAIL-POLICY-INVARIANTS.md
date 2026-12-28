# Controlled SMTP: trust, attenuation and recovery

This is the **first migrated operation**, not a replacement for Kith's browser, shell or sandbox boundaries.
For the operator workflow see [Mail mandates](MAIL-MANDATES.md). A generic `kith_action_reserve` is a
deduplication entry, not permission to send or evidence that anything was sent.

## Who decides

* An authenticated owner reviews a structured snapshot and confirms it. Mail mandates are immutable.
  Revoking increments the version; widening requires a new preview and a new mandate ID. A settings
  `allowAll`, legacy positive mail rule, model response, remote memory extraction or previous email
  is **not** a mandate. Revocation and an explicit local ban are different: revoking one mandate
  does not revoke other independently signed mandates; pause mail globally or within a scope to stop all.
* When a task is created, its requested mailbox capability is intersected with the persisted mandate,
  the host-controlled task scope/ceiling and, for delegated tasks, the parent's persisted grant. Task
  and grant are created in the same transaction. The allowed address subset cannot be widened by
  editing the payload or quoting another grant at execution. Siblings share the mandate's quota.
* At the actual email handler the **adapter**, not a model-provided evidence object, resolves the
  real bound account and normalizes the mailboxes. The exact action includes account ID and sender,
  To, Cc, Bcc, Reply-To, subject, plain text and HTML. A grant names allowed destinations; a
  one-off consent binds the complete payload including the role of each address. Plain mailbox
  addresses only; no lists hidden in a display name, attachments, scripts or arbitrary headers.
* Execution rechecks hard limits, trusted local user policy, scheduler/generation/stop flags,
  task state and live grant at reservation **and** SMTP admission. A missing root grant or
  unverified soft criteria requests explicit consent to one message, never a task/scope wildcard.
  A revoked/expired grant, exceeded quota, mismatched sender or destination, explicit ban,
  discovery/preview/read-only task or child without a grant is refused, not offered for override.
  A once approval does not inherit or widen the grant. Only the paired Web app can approve a
  one-off email: the complete mandate ID/version and all soft criteria, the full canonical envelope
  and both message bodies are visible as escaped text. A truncated notification/title is not the review.
  An IM summary cannot grant consent; it can still reject. Recognized credentials that Kith would
  redact from this preview are blocked rather than silently sent. This is not a general DLP guarantee.
  Workstations limited to draft/manual
  mode never auto-send even with a grant.
* Time windows use ISO weekdays and an IANA zone: start inclusive, end exclusive. Midnight is
  represented by endMinute=1440; overnight windows must be split, not silently interpreted.
  DST folds are the same local date and bucket. Approval waits do not freeze the clock.

## Transaction and outcome

SQLite v27 adds `mail_mandates`, `mail_task_grants` and `mail_reservations` in the task/action
database. The existing external action ledger still provides durable idempotency and verified
receipts. The mandate counter is **not** an in-memory read-then-write: while holding an existing
`BEGIN IMMEDIATE` reservation transaction, check the live mandate/day and insert the debit with
the action. Any failure rolls both back. Each one-off approval ID can fund only one reservation.
The same connection checks the quota, ban, scope and owner receipt. A second short transaction,
directly before invoking the transport, rechecks live state and atomically claims the reservation
by stamping `started_at`. If day or policy changed, SMTP is not invoked.

| Exposed dispatchPhase | Meaning after a restart |
| --- | --- |
| reserved | Not committed to SMTP. Recovery can prove no send and mark failed_safe, releasing the debit. |
| sending | Committed to dispatch. A crash may mean the SMTP server accepted zero, some or all recipients. Recovery marks unknown, retaining the debit. |
| confirmed | The adapter saw a nonempty SMTP message ID and acceptance of **every** envelope recipient with no rejections. This is not evidence of inbox delivery. |
| unknown | Lost acknowledgement, partial/missing recipient evidence or unconfirmed in-flight send. Do not resend. |
| failed_safe | No dispatch started, or a human has verified nonacceptance. A dispatch that already started still consumes that day's original allowance. |

The legacy ledger exposes `reserved` for both pre-dispatch phases and `uncertain` for `unknown`;
use `dispatchPhase` on action inspection for the fine distinction. An unknown result blocks new
sends by the same mailbox in that scope, even through another task with changed text, until the
owner checks and records the outcome. This hold is scoped, not a global exactly-once guarantee.
If only some recipients were accepted, do not mark the entire message “not sent” or repeat the
original envelope; reconcile **each recipient** against SMTP/provider records. A model's claim,
URL, or retry cannot release this hold.
Different mandates are independent budgets, not one implicit global sending cap.

**No claim of exactly-once external delivery.** SQLite and SMTP share no atomic commit or undo.
Revocation prevents future dispatch commitments; it cannot recall a message already in flight.
The design intentionally accepts conservative unknown outcomes rather than risk a second send.
The quota/receipt ledger stores hashes and references without message bodies or Bcc addresses;
access to the separately persisted control-plane approval detail must still be restricted.

## Compatibility and verification

Non-mail tools retain their existing policy gates. SQLite v28 adds an exact mailbox-target
field to the existing local execution policy store. At boot, obsolete settings mail rule keys
(accepted only by the disk reader, never the live settings API) are removed: positive legacy
rules are discarded, while explicit ask/deny rules retain their exact global/scope/mailbox
restriction. An equivalent scope-level and email-platform restriction is one policy. Existing
chat-origin constraints retain their applicable policy semantics. Explicit deny always beats ask.
The legacy notification preference is retained without granting authority, and changing its delivery
mode is owner-only. Historic journal entries remain readable but cannot be replayed as generic
permissions or used to recommend mail authorization. The paired mail page now manages both mandates
and mail-specific restrictions; local policy revocation uses the existing audited owner route.

The upgrade first validates the complete cleaned settings, inserts restrictions with deterministic
source IDs, then atomically renames the updated settings file. A storage or rename failure cannot
remove the only old restriction: the scheduler does not start, and restarting safely retries
without duplicating imported rows or reviving already-revoked restrictions. No task or mail receipt
is rewritten. A missing local policy checker, mail store or sender identity rejects the request without a legacy
approval fallback. Stop an older
binary before upgrading, back up the SQLite workspace (including WAL using an appropriate SQLite
backup), and never re-run a pre-mandate binary on the same live workspace: it lacks these guards.
No current migration retrofits consent onto existing queued/running tasks.

Run `npm run typecheck`, `npm run check:arch`, `npm run build`, then
`node --test tests/legacy-mail-migration.test.mjs tests/mail-mandate-e2e.test.mjs tests/mail-mandate-policy.test.mjs tests/mail-mandate-management.test.mjs tests/external-action-guard.test.mjs`.
The integration uses temporary SQLite state and synthetic/fake SMTP only, including a real local MCP
connection. The broader `npm test` and `npm run verify:memory-gate` exercise adjacent boundaries.
