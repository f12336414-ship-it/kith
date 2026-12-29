# Goal model connection release gate

A connection record, a configured adapter, a protocol handshake, an authenticated
account, an exact model and a physically isolated business execution are different
facts. Passing one layer does not certify another. The browser must expose the
same distinction as the registry and actual execution selector.

## Mandatory release evidence

Run `npm run verify:sandbox` on the **exact release candidate tree**. It builds and
records the reviewed immutable OpenCode image, requires an actual Chromium binary,
and sets `KITH_GOAL_REQUIRE_ONBOARDING_MATRIX=1`. The following tests in
`tests/goal-production-ui.test.mjs` must run and pass, not skip:

- **Actual Goal homepage**: start with an empty model catalog; pair the browser;
  create two direct API connections through the real settings UI; reject the
  invalid synthetic key; probe, save, assign Main and Task; complete a real Goal
  with the synthetic API; verify model pins and persona boundaries; reopen the
  actual application and check persisted configuration.
- **Actual ACP directory, image required / configured but not qualified**: seed a
  synthetic historical AGY connection (not a credential), show the exact
  independent backend state of each native provider, preserve all historical
  connection and route facts, and keep native account enrollment and probes
  blocked. ACP discovery and API selection must remain usable independently of
  OAuth. Switch away from a genuine in-flight API probe and verify that the
  response cannot enable directory verification or save, leak a key, or reuse a
  validation token. The native CLI and Docker sentinels must not run.
- **Actual bridge configuration and loss (no Docker claimed)**: a synthetic upstream
  validates the API, a real browser saves the explicit task-only transport and
  assigns it, and restarting without the image verifies that no API fallback,
  Attempt or sandbox launch occurs. An image-shaped sentinel is not isolation proof.
- **Actual ACP bridge onboarding on Docker**: from an empty catalog through the
  real browser, add a Main direct API and Task-only explicit ACP API bridge,
  probe/save both, reject direct Main assignment of the required bridge, assign
  both lanes and execute/independently accept the real Goal using the pinned
  image and synthetic upstream. Verify Worker and planner/verifier auxiliary
  route records, immutable image ID, actual enforcement and stop evidence, and
  independently check physical container absence on the same Docker daemon.
  Restart, verify the exact saved pins and completed Run are retained without
  model replay, and remove image configuration to prove the Task stays blocked
  rather than silently executing through direct API.

An ordinary local run without Docker or Chromium can test other layers; it is
**not** release evidence for the skipped onboarding paths. Record candidate commit
and tree, platform, actual image and daemon identity and test results. Do not
replace a release test with a screenshot, a serialized mock response, a process
exit code without business verification, or a passing test with an unverified
`unavailable` inspection result.

## Claims and qualification matrix

| Connection path | Permitted claim after the mandatory gate | Additional evidence required before stronger claims |
| --- | --- | --- |
| OpenAI-compatible direct API | UI onboarding, owner authorization, exact local synthetic protocol/credentials, business workflow and persistence validated | Actual endpoint/account/model validation for a specific remote service |
| OpenAI / Google / Anthropic API | Configurable API adapters; exact credential/model probe determines account-specific usability | Provider-specific real endpoint/model/account evidence, through an authorized isolated fixture or explicit real-account check; the compatible fixture does not certify all remote providers |
| Managed OpenCode ACP API bridge | Separate Task-only path for reviewed immutable image and supported OpenAI/compatible API credentials; actual synthetic upstream, physical Docker execution and restart verified only when the bridge test runs | Live upstream account/endpoint/model evidence, where claimed; no claim from a directory/configured marker alone |
| Native Codex | Reviewed adaptation exists; image/configuration, isolated login and model proof remain separate; no automatic new-account enrollment | Target platform `setup-goal-native-codex.mjs --selftest --require-ready IMAGE`, then explicit owner-authorized isolated login, exact-model enrollment/probe/save/assignment, real Main and Task prompts and restart recovery. A selftest reporting unavailable must not count as ready |
| Native AGY | Qualification required; historical protocol-only observation and retained connection record | Reviewed artifact, independent inner-isolation/credential and controlled egress proof, qualified official private login, fixed model, complete actual UI enrollment and real execution/recovery. Do not ask the user to rebind an old account to compensate for missing qualification |
| Native Gemini, Claude, OpenCode, arbitrary/custom ACP | Unsupported as native production adapters unless individually qualified | The same full end-to-end qualification and onboarding gate per newly reviewed native provider |

The provider directory assertion intentionally enumerates every advertised native provider
and its expected state. Any addition or upgrade of a native provider requires
changing the matrix and adding the corresponding full onboarding/execution/restart
case, not merely marking it configured or enabling a button. User credentials,
auth codes, private OAuth URLs and arbitrary host commands are not CI inputs.
A permitted one-off official free provider smoke test is useful supplemental evidence,
not proof of owner account enrollment or completion of the UI workflow.
