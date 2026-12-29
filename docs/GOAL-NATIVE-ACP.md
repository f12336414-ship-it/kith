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
