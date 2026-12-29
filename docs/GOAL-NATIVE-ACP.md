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

## Unauthenticated authorization metadata and one-time private owner handoff

The official docs do not establish exact OAuth client/redirect values. Do not trust a live account's
first observed URL merely because it contains accounts.google.com. For an already reviewed immutable
qualification-only image, an additional host-only controller stage, `authorization_metadata`, may
attempt the fixed no-browser login guest using a **new synthetic volume**, never the user's cache.
All model, MCP and network relay requests are denied, including the otherwise allowed login domains;
no owner callback, browser opening, authorization code or OAuth exchange is permitted. Docker's
network-none boundary remains in place. The guest is stopped immediately after the first bounded
complete URL event. A digest of the stable URL request fields is returned only on physical stop
confirmation. It includes the exact client ID, redirect URI, OAuth route, code response type,
scope, and other stable request parameters; dynamic state, nonce and PKCE challenge are deliberately
not retained. An unknown or duplicated field that represents a token/code or invalid framing fails
closed. No full URL is retained or printed, even in a diagnostic log.

Run that stage twice on independently prepared fresh synthetic volumes using the same audited image
and exact reviewed daemon. Require both `authorization_metadata_observed` with
`stopped=confirmed`, identical metadata digests, distinct volume profiles, and no unresolved
resource/volume lease. The account-free protocol selftest must also have succeeded on a third
distinct synthetic volume with the same image and daemon. This is an observable, pinned-artifact
basis for the exact URL metadata only, not an authenticated provider/inner-isolation proof. It is
an optional qualification experiment: if the actual CLI requires network before it can emit its
authorization URL or its stable metadata changes between these isolated runs, stop. Do not
enable live OAuth network just to discover the application's expected metadata.

There is no installed executable that admits actual owner login. A separately source-reviewed
owner-local launcher can use `agyOwnerLoginScope(review, proxyUrl)` and
`runAgyOwnerLoginAtLocalTerminal(options)` after the above actual proof and **explicit owner
authorization** for the exact existing connection. The trusted review includes immutable local image,
official artifact/base/build manifest digests, review digest, exact daemon ID, the three independent
proof receipts, existing connection ID/revision/profile ID, and the newly prepared stable dedicated
volume profile. This is not a generic user-supplied JSON readiness receipt. The reviewer must
independently verify these fields against actual evidence. The local private SQLite ticket table
records only a digest of the one user decision and the exact reviewed scope, its approval/expiry
times (at most 15 minutes), and consumption time. Issue once after a verified user instruction;
atomic compare-and-set consumption occurs immediately before container admission. Changing any
review evidence, connection metadata, target volume, daemon or image invalidates the scope; a
consumed decision is never refunded or reissued on failure or restart.

Before either the metadata experiment or actual owner login, the required nonroot ownership of a
fresh empty named volume must be established by a separately approved, auditable bootstrap,
without mounting any real profile or host directory. Do not use an arbitrary privileged
container or an unreviewed host path as a workaround. The runner does not initialize or copy
credentials, and verifies the volume labels, absence of other container consumers and outstanding
resource claims. Cleanup of any interrupted prior operation requires independent owner-stop proof
and verified physical container absence; unresolved state blocks the new setup.

The user must personally run the reviewed local launcher on their own Mac terminal, not in a
tool-captured terminal/browser session or screen sharing. The private terminal edge rejects
noninteractive, SSH and multiplexed terminal use, opens only the controlling /dev/tty, requires
the user to confirm LOGIN, and writes the validated authorization URL only there. The owner opens
that exact URL locally and pastes the code at the private no-echo, bounded, single-line input.
The code is never a command argument, environment variable, stdout event, DB field, or recorded
message. A TTY check is not a guarantee of human identity or absence of screen recording; the
caller must honor this operational boundary. Ctrl-C, signal handling and normal input completion
restore terminal mode and trigger bounded controller cleanup; a forced kill can only be
recovered through the durable physical-stop journal. The launcher must emit only the controller's
fixed result fields, not arbitrary error strings. A consumed login ticket requires a new verified
owner decision; never run automatic real-account retries or copy the historical profile on failure.

These edges are synthetic-test-qualified only. The reviewed immutable image preflight, offline
URL observation, bootstrap, official login interaction and post-restart status of the actual
isolated cache still need real target-host evidence. Even a local-authenticated status remains
`qualification_required`, with no production registration, model prompt, tools, or worker admission.

### Login-only network gate

Reviewed local owner launchers must read the current Kith network route together with the connection
metadata. Pass the explicit route (empty string = direct) to `agyOwnerLoginScope(review, proxyUrl)`,
to `runAgyOwnerLoginAtLocalTerminal({..., proxyUrl, currentConnection})`, and re-read it inside
`currentConnection` alongside the account's ID, revision and profile. Missing or changed routes,
including changed proxy credentials, do not match the ticket. Old network-unbound tickets do not work.
Only the scope digest is stored; do not log or persist the proxy URL in the ticket, receipts or launcher.

After private owner confirmation and eligibility checks, the host checks the TLS certificate and
hostname of the three exact reviewed login hosts through the selected route; it sends no HTTP request,
OAuth parameters, codes, model calls or account credentials. A configured upstream proxy may receive
its own proxy authentication; the guest receives none. If that preflight fails, no guest/log-in starts
and the unused ticket retains its original expiry. A successful preflight is not authentication and
does not guarantee a later connection will work. The ticket is still consumed exactly once before
the login container can start; failures after consumption do not refund it.

Native ACP, remote API and ACP relay accept HTTP, HTTPS, SOCKS5 and SOCKS5H upstreams. Both SOCKS
spellings send domain-name targets to the proxy rather than resolving provider names on the host.
Proxy failure is not permission to fall back to a direct connection. Browser launches use Chromium's
SOCKS5 spelling; embedded proxy credentials are not supported for Chromium and are never put on its command line.

Arbitrary public-page discovery cannot safely validate proxy-resolved names without leaking host DNS.
It refuses such HTTP(S)/SOCKS requests before lookup, including redirects; its private-IP guard remains in force.
Likewise, dynamically added Goal browser sites without an independently reviewed origin cannot
use a configured proxy until an owner-reviewed browser origin is available; this performs no host
DNS lookup. Existing reviewed CSDN/X origins and the direct-network public-address checks are unchanged.

A proxy requires both authentication fields or neither; partial credentials are rejected, not
silently omitted by individual adapters. The legacy Drive login connector only accepts HTTP(S)
proxies and fails before spawning if SOCKS is configured. Local Chromium refuses authenticated
proxy URLs, binds launch proof to exact CDP browser identity, profile and selected route, and
uses an explicit direct flag when no route is configured. A pre-existing process with no launch
proof or one under an obsolete route is not reused; the user may close that dedicated browser
safely and reopen it without losing its profile. An already active operator is not interrupted.
For WSL Windows host Chrome, explicit Windows-side proxy configuration is required when a
Kith proxy is configured; WSL loopback is not automatically reused.

SOCKS5/SOCKS5H support proxy names or IPv4 proxy addresses. Literal IPv6 SOCKS upstreams
are rejected because the installed model relay's SOCKS driver cannot connect to bracketed
IPv6 proxy addresses. No component silently switches to direct. Legacy ACP/OAuth CLI
launch paths have no verified SOCKS support and reject those choices before spawning;
use the isolated native/relay path for SOCKS. Legacy settings, browser verification, network
probe and authorization routes require a paired owner session; embedded proxy credentials
are masked in settings views, and saving the mask preserves the existing secret.

Goal browser reads and site-cookie verification both require current launch proof. An external
standalone Chromium/noVNC container started by the legacy shell script does not provide that
proof and is not admitted for Goal Workers or cookie verification. An unverified browser is
reported offline; Kith does not close it, inspect its cookies, or update login badges.
A fresh local browser's launch proof additionally requires a blank-target challenge through
the child-owned DevTools pipe, and the exact same target in the fixed TCP browser's own CDP
session. A port race or unrelated live PID cannot be stamped as the managed browser. WSL
Windows launch paths which cannot provide both channels are unavailable until separately
qualified; the existing external/browser-container profile is preserved, not silently adopted.
An interrupted, unverified launch has a private profile-level pending marker. Kith closes
the private pipe and stops only the exact child process it just created, never an unknown
browser on the port; if that exit cannot be verified the marker blocks further starts.
After a host crash, an unresolved pending marker must be reconciled against the dedicated
profile's process by the local owner/administrator; do not kill a saved PID or remove
the marker while an unverified process may still be running.

On POSIX local launches the dedicated detached process group's absence must also be proven.
Windows host/WSL process-tree absence is not assumed from a wrapper exit. The pending
marker is named `.kith-browser-launch-pending` within the dedicated browser profile.

Browser identity v2 no longer uses a cookie sentinel or writes to site login data. Once the
private pipe proves the exact browser-level TCP websocket with a blank-target challenge, it
creates one empty browser context (no pages; persists across CDP transport detach). The same
browser websocket must list its exact context ID. The atomic host receipt binds the context,
browser identity, selected route, canonical profile path and local directory device/inode.
Only the exact still-running process/context can reuse the receipt; a missing marker,
profile replacement, route mismatch, unresolved launch or old v1 receipt all fail closed.
Old sentinel files/cookies remain untouched; safely close the dedicated browser once and
reopen to obtain v2 proof. No Keychain permissions are needed for identity.
Site login verification remains separate: unavailable cookie metadata reports login unverified
even when browser identity is valid, without changing historical login records or claiming login.
