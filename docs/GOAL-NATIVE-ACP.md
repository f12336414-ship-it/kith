# Native ACP provider qualification

Native ACP is a provider-neutral execution kind. A source-reviewed provider descriptor binds an immutable
guest image, provider identity, adapter revision, required ACP session mode, exact managed gateway tool-name
encodings, a dedicated credential volume, and a reviewed network policy. Only trusted registered backend
profiles may be selected. A configured profile is not a login or isolation attestation.

Existing Codex execution records and credential volume identities use `native-codex` and the historical
`/home/kith/codex` mount. New reviewed providers share `native-acp` and a fixed `/home/kith/native-auth`
credential-volume destination, mapped by their trusted guest image. No host HOME, host token, arbitrary
command, arbitrary mount, or automatic provider substitution is supported. Recovery uses the original
durable Docker daemon, image, container and credential mount, not the current provider registry.
Historical launch refs are not rewritten. A changed backend implementation produces a fresh launch pin.

## AGY: historical protocol preflight, not execution qualification

Parent project audit observed a single authentic Google Antigravity CLI initialization on the target Mac
Docker engine (Linux ARM64), 2026-12-29 14:34 Beijing time.

- Artifact: official ACP Registry 1.6.2, Linux ARM64 archive SHA256
  `857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69`.
- The one-time probe image: `sha256:c248a86fe9e3e1702d60f1aff9886deaf0038bf428106ffb631d948c835fef69`.
  This is an audit fixture identity, **not** a reviewed production image or deployment allowlist.
- Command: `antigravity acp --process-per-session --sandbox --disable-telemetry`.
- Conditions: outer Docker network none, read-only root, nonroot user, capabilities dropped,
  no host mounts, CPU/memory bounds.
- Observed: ACP initialize v1 with empty client capabilities, Antigravity ACP Server 1.6.2,
  HTTP MCP support, advertised oauth-personal/gemini-api-key/agent-platform methods, exit status 0,
  container removed.
- The first probe did not call session/new. A second credential-free, similarly restricted probe using
  `--include-default-customizations=false` called initialize then session/new with
  `cwd=/work` and an empty MCP list. The real server returned ACP error -32000 Authentication required,
  no sessionId/model/mode/config options, then was stopped and cleaned.
- Neither probe called authenticate or prompt, used a subscription, or accessed real account credentials.
  No public unauthenticated deterministic inner-sandbox self-test/effective-tool-list was found; the
  terminal sandbox flag alone may be ineffective on an unsupported host.

The AGY descriptor remains `qualification_required` and cannot emit a launch profile, reserve execution
capacity, or start authorization/probe through the retired host runtime. Protocol compatibility is a
necessary but insufficient observation. Before production eligibility, a reviewed immutable AGY guest
must prove the actual inner tool and credential boundary, exact authorized egress, fixed model and mode
negotiation, controlled gateway-only execution, resource/descendant stop and restart recovery, and
official isolated account authentication. The existing account metadata is retained; it is not proof
of current login, nor permission to copy host credentials into a guest.

## Preserving the existing account without claiming credential portability

The old Kith host implementation had two different paths:

- A named OAuth profile resolved to `workspace/auth-profiles/agy/<profileId>`.
  The old OAuth manager copied only the declared token file and settings file from its local
  login staging directory and wrote separate metadata. The legacy engine reused that directory
  as its HOME/XDG environment. It did not request another login each execution.
- For an ordinary/default CLI home, the legacy managed-home mechanism made a symlink to
  the declared auth file. This is host configuration isolation, not an OS sandbox. The old
  AGY 1.6.1 macOS implementation explicitly selected a file fallback with SSH_TTY.

The legacy file-existence test cannot prove that a token is valid, portable, or for the intended
account. Reading only the saved connection's preset, profile identifier, selected model IDs, and
optional profile metadata can establish the existing configuration, not current credentials.
No user token has been read or copied for this design.

Google's [authentication documentation](https://antigravity.google/docs/install/) describes reuse of
a valid cached profile in the **same environment**, including the native OS keyring, and
the official `agy login --no-browser` and `agy login --status` commands. The
[ACP guide](https://antigravity.google/docs/ide/extensions/acp/) likewise describes reuse of a
local CLI cache, but explicitly notes that older ACP extension credentials may require signing in once.
No official export/import or macOS-keyring-to-Linux-container migration mechanism was identified.
We therefore retain the existing croa connection, profile identifier and model choices; do not
request a second Kith connection or repeatedly rebind it. If the isolated cache cannot be populated
through a verified official reuse mechanism, use one owner-authorized login into the stable dedicated
volume. The same volume identity is derived independently of reviewed image/revision changes.

## Offline preparation and setup-only controller

Build Kith's TypeScript sources; then the following **offline preparation** commands are available:

```sh
node scripts/prepare-goal-native-agy.mjs --plan linux/arm64
node scripts/prepare-goal-native-agy.mjs --prepare-context linux/arm64 REVIEWED_LOCAL_NODE_BASE_IMAGE_ID VERIFIED_GOOGLE_ARCHIVE.tar.gz NEW_EMPTY_CONTEXT_DIRECTORY
```

The preparer never fetches an archive or starts Docker. It opens the owner-supplied local archive
without following a symlink, copies/hash-checks the same bytes into a new private context, fails
on mismatched pinned SHA256, and writes a qualification-only Dockerfile and file-hash manifest.
The result contains no reviewed image ID and is not a production permit. A separate review and
explicitly authorized local build are still necessary; exact base image provenance/platform and
the candidate Dockerfile/manifest must be checked. No image has been built by this preparer in
the project qualification run.

The candidate guest entry rejects Worker mode, does not forward arbitrary ACP messages, and
its selftest issues only initialize and session/new with empty MCP. This must run in a fresh
synthetic volume separate from the intended account volume, with no network. Its login mode
uses the official CLI login/status commands and accepts only a single bounded owner-pasted
authorization code, with no raw CLI logs passed to the host, no shell command input, no
model prompt, no runtime MCP tool server, and no user HOME binding. The image contains an immutable
qualification-only policy; that policy and this entry do **not** establish the effective tool
allowlist or inner sandbox of a future authenticated AGY agent. The login HOME is the dedicated
volume and may contain CLI state. A future reviewed worker must prove separation from mutable
customizations and credential data rather than treating that HOME as trusted agent policy.

Google's [networking documentation](https://antigravity.google/docs/business/networking/) lists
the OAuth endpoints accounts.google.com, oauth2.googleapis.com and antigravity.google; those
are the initial exact TCP 443 allowlist for **login-only**, not a verified exhaustive personal
CLI login dependency set. The documented consumer model endpoints daily-cloudcode-pa.googleapis.com
and aicode.googleapis.com stay unavailable during login. The published client services
cloudcode-pa.googleapis.com and www.googleapis.com are not presumed necessary for personal login
and remain closed, alongside enterprise/Vertex/SSO-WIF/updates/installers and wildcard network
access. If an actual login later cannot finish with the minimum set, report the bounded failure,
review official evidence and obtain any additional approval before changing the policy; never
bypass TLS validation or substitute a model/API provider.

The setup controller is separate from runtime scheduling. Its reviewed-image and one-time owner
authorization authority is disabled in source. The private owner URL handoff also requires review of
the exact OAuth client ID and redirect URI on the audited image; the accounts.google.com hostname
alone is insufficient. No CLI flag, historical login record or user JSON can qualify an image.
Before a real owner run, a reviewed login-only image must be approved, a fresh dedicated volume
created with the exact provider/profile labels and nonroot ownership under a separately verified
bootstrap/physical-stop procedure, and the qualification journal opened in a fixed private
owner-local directory. The controller intentionally refuses to initialize an unreviewed credential
volume or borrow another process's volume. Setup must occur with no production consumer of that
volume; if a production provider is later enabled, setup and execution must share the same physical
volume exclusivity. First-time provisioning, effective private cache persistence across restart,
and actual interactive headless login behavior are still required target-environment checks.

The separate SQLite qualification journal records only resource/volume identities, host identity,
admission and stop evidence. It retains an exclusive same-daemon volume lease while a physical
resource or dirty tombstone is unresolved; recovery requires the original daemon/container/image/
volume identity, a proved inactive owner, and verified physical stop. It does not store OAuth URLs,
authorization codes, account tokens or raw provider logs.

A successful local status check is only a local authentication observation. The controller result
always stays qualification_required with productionReady=false, even with synthetic credentials
and successful model-free protocol or login-only observations. No automatic real login path is
enabled in the offline preparer. The next owner authorization, trusted image, isolated
credential/tool proof, actual personal egress and exact account/model tests remain separate gates.
