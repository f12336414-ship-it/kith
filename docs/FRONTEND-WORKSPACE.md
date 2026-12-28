# Personal workspace: goals, AI Workers, and traceable tasks

Kith's continuous dialogue, long-lived goal coordination, execution resources, and authorization remain separate. The visual redesign does not create new permissions or a second scheduler.

- **Dialogue** is the normal way to give Kith work. Real background tasks and durable task receipts link to the task history.
- **我交给 Kith 的事** shows existing goals, registered schedules/events, finite plan steps, and actual runs. Worker assignments come from persisted task/assignment records, not from role labels.
- **Work** shows reusable AI Workers. Each local SVG portrait is an original illustration deterministically derived from the stable Worker profile ID, not a photograph, a real person, an inferred demographic trait, a role, or a name. The portrait does not move, express mood, or simulate online presence. Capacity, state, active runs, and history come from the existing scheduler projection.
- **Task tracking** is one shared paired-owner dialog, accessible from chat, goals and Work. The backend's bounded structured timeline supplies actual timestamps and source categories. A missing timestamp remains missing; an execution receipt is not business acceptance. Approval opens the existing exact-approval interface rather than granting anything in the timeline. Related attempts and historical assignments retain their real identities; the timeline never displays raw model thoughts, payloads, recipients, credentials, or free-form tool logs.

The frontend uses the existing browser-native HTML/ES modules/CSS. UI/UX Pro Max's internal-application app-shell recommendation informed the neutral layout, readable typography, status cues, and detail panel; it is not a marketing landing page. A warm neutral palette and restrained teal accent are shared across light/dark surfaces. Fonts are local/system, avatars are inline SVG, and no external font or animation framework is needed.

## Verification

```sh
npm run typecheck
npm run check:arch
node --test tests/workspace-ui.test.mjs
KITH_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
KITH_TEST_CHROMIUM=/path/to/chromium \
node --test tests/worker-pool-browser.integration.mjs \
            tests/goal-overview-browser.integration.mjs \
            tests/mail-mandate-browser.integration.mjs
```

The browser fixtures use paired local HTTP, real SQLite/TaskLane/goal/worker routing, and synthetic provider responses. They verify stable illustrated identities, real daily/event dispatch, resource capacity and reallocation, timeline links from all three views, approval and rejection through the existing permission center, unknown outcomes, restarted attempts, error handling, keyboard focus, and light/dark responsive controls. No external email, publishing, or real account is used.
