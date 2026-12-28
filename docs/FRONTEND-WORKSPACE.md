# Personal workspace: Task board, AI Worker office, and traceable tasks

Kith's continuous dialogue, long-lived goal coordination, execution resources, and authorization remain separate. The visual redesign does not create new permissions or a second scheduler.

- **Dialogue** is the normal way to give Kith work. Real background tasks and durable task receipts link to the task history.
- **Task 任务** presents a filterable, searchable task board: pending decisions, evidence review, running, queued, failed, long-term follow-up, and completed. Task overview combines existing goals/finite plans with standalone execution; the separate 每次执行 view uses recent recorded runs plus all unresolved execution records. Recent history is bounded to the existing API’s last 50 entries, not all retained history. Failed partial reads have an explicit warning. A single selected-task detail panel exposes actual plan steps, schedules/events, approvals, receipts, pause/retry/review, and execution diagnostics. The technical sandbox trial remains available, but its result appears in the one execution list. Worker assignments come from persisted records, not role labels.
- **Work** is an original 2D office with a single shared floor, windows, furniture, desks, monitor screens, nameplates, and a seat for each persisted Worker profile. Each local SVG character is deterministically derived from the same stable Worker ID as its portrait elsewhere, not a photograph or inferred human trait. Each native keyboard-selectable seat displays actual capacity and the current assigned task title (the remaining count when multiple), and opens one inspector for live assignments, profile settings and durable history. Available means there is capacity, not online presence; a disabled worker may still drain assignments. Characters are static and never simulate work or emotions.
- **Task tracking** is one shared paired-owner dialog, accessible from chat, goals and Work. The backend's bounded structured timeline supplies actual timestamps and source categories. A missing timestamp remains missing; an execution receipt is not business acceptance. Approval opens the existing exact-approval interface rather than granting anything in the timeline. Related attempts and historical assignments retain their real identities; the timeline never displays raw model thoughts, payloads, recipients, credentials, or free-form tool logs.

The frontend uses the existing browser-native HTML/ES modules/CSS. UI/UX Pro Max's internal-application app-shell recommendation informed the neutral layout, readable typography, status cues, and detail panel; it is not a marketing landing page. A neutral slate/white palette and restrained indigo accent are shared across light/dark surfaces. The UI/UX Pro Max app-shell/data-table/detail-panel guidance was combined with the actual published screenshots and documentation of [OpenClaw Office](https://github.com/WW-AI-Lab/openclaw-office) (one workspace and seat detail), [Pixel Agent Office](https://github.com/vmayfuture/pixel-agent-office) (recognizable furniture and characters), and [Mission Control](https://github.com/builderz-labs/mission-control) (operator-first task grouping and evidence). Kith does not copy those projects’ code, assets, animation, or status semantics. Fonts are local/system, avatars are inline SVG, and no external font or animation framework is needed.

## Verification

```sh
npm run typecheck
npm run check:arch
node --test tests/workspace-ui.test.mjs tests/task-board-ui.test.mjs tests/work-view-model-and-chat-dedupe.test.mjs
KITH_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
KITH_TEST_CHROMIUM=/path/to/chromium \
node --test tests/worker-pool-browser.integration.mjs \
            tests/goal-overview-browser.integration.mjs \
            tests/mail-mandate-browser.integration.mjs
```

The browser fixtures use paired local HTTP, real SQLite/TaskLane/goal/worker routing, and synthetic provider responses. They verify stable illustrated identities and four real persisted office seats, actual capacity and assignment, real daily/event dispatch, resource reallocation, task-board filters and selected details, the shared sandbox record, timeline links from all three views, approval and rejection through the existing permission center, unknown outcomes, restarted attempts, error handling, keyboard focus, 390px layouts and actual light/dark text contrast. No external email, publishing, or real account is used.
