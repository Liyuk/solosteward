---
name: solosteward
description: SoloSteward setup, steering, inspection, and triage for a git repository. Defines the 1:1 boundary between the interactive agent session and the background supervisor, 4 standard playbooks, and the v0.4 CLI/MCP reference.
metadata:
  version: "0.4.0"
---

# SoloSteward

This skill drives the `solosteward` CLI (alias `steward`) and `solosteward mcp` server. All runtime logic, prompts, and state live in the `solosteward` package.

If `solosteward` is not on `PATH`, say so and stop; do not reimplement its behavior.

## Role Boundary

Keep a strict separation between the **interactive agent session** and the **background SoloSteward supervisor**:

- **Interactive agent session (you)**: The user's strategist and control console. Onboard repos, shape requirements into well-scoped `Files:` issues labeled `ss:go`, inspect progress and steer the supervisor via MCP or CLI, and triage daemon/lane failures.
- **Background supervisor + parallel worktree lanes**: Own routine coding, testing, PR creation, CI verification, review, fixes, and merges.
- **Rule**: Do not bypass the pipeline with ad-hoc manual code edits in the target repository unless the user explicitly asks you to make the change directly.

## Default 1:1 Scoping

When invoked inside a repository workspace:

1. Run `solosteward supervisor list --json` first to identify the supervisor bound to this repository.
2. Scope `status`, `chat`, and `inbox` actions to that repo's bound supervisor (`--supervisor <name>` or MCP `supervisor` argument) by default.
3. Only manage multiple supervisors (`1:N`) when the user explicitly requests machine-wide onboarding or overview.

## 4 Standard Playbooks

### 1. Onboarding a Repo

1. **Check macOS TCC-protected directories**: Verify the repo path (and log/state paths) are outside `~/Documents`, `~/Desktop`, and `~/Downloads`. If inside one, warn the user to move it (e.g. to `~/src` or `~/.solosteward`) so `launchd` is not blocked or prompted repeatedly. For TCC denial inspection on macOS:
   `log show --predicate 'subsystem == "com.apple.TCC"' --last 10m`
2. **Pick a `.solosteward.yml` preset**: Choose `pi`, `claude`, or `codex` (templates live in `docs/examples/solosteward-pi.yml`, `docs/examples/solosteward-claude.yml`, and `docs/examples/solosteward-codex.yml`). Note optional overrides:
   - Budget circuit breakers (defaults: 12 invocations/lane, 200/day, 10M tokens/day): `maxLaneInvocations`, `maxLaneTokens`, `maxDailyInvocations`, `maxDailyTokens`.
   - `fallbackChain`: ordered fallback harness/model candidates when a provider hits quota or transient failure.
3. **Choose supervisor topology**: Ask the user whether to create a dedicated named supervisor (1:1 recommended) via `solosteward supervisor add <name>` or reuse an existing supervisor.
4. **Register, validate, and generate service unit**:
   - `solosteward add <repo-path-or-owner/repo> [--supervisor <name>]`
   - `solosteward doctor [--workspace <path>]`
   - macOS: `solosteward launchd-plist --global --log-dir <dir> [--releases <dir>]` (or `--workspace <ws>`)
   - Linux: `solosteward systemd-unit --global --log-dir <dir> [--releases <dir>]`

### 2. Steering & Queuing Work

Turn user goals into clean, parallelizable GitHub issues:

- Keep each issue non-overlapping with a clear `Files:` list and label it `ss:go` for immediate lane pickup.
- Use `ss:requirement` for large or ambiguous specs that need the `splitter` role to decompose into smaller issues.
- Use `ss:complex` to route difficult work to the `deep` profile.
- Confirm that queued issues do not collide on the same target files before launching parallel work.

### 3. Inspecting & Messaging

Prefer MCP tools when `solosteward mcp` is connected:

- `solosteward_status` (`supervisor?`): inspect registry, active lanes, and supervisor session status.
- `solosteward_queue` (`supervisor?`): inspect queue snapshot, active lanes, candidates, stalled lanes, and open blockers.
- `solosteward_inbox_send` (`text`, `supervisor?`, `channel?`, `sender?`, `externalId?`, `issue?`, `slug?`): send a deduplicated inbound notice (default channel: `mcp`).
- `solosteward_chat` (`message`, `supervisor?`, `workspace?`, `harness?`, `model?`, `effort?`): send a message to the persistent supervisor session and execute returned directives.

If MCP is unavailable, use the scoped CLI equivalents:

- `solosteward status --supervisor <name>`
- `solosteward chat "<message>" --supervisor <name>`
- `solosteward inbox send --supervisor <name> --text "<msg>"`

Always return a concise digest (active lanes, blockers, next action) rather than dumping raw JSON.

### 4. Triaging Stalls

Investigate in order: **`status` -> `supervisor.log` -> `doctor`**.

Classify the stall before acting:

- **Budget circuit breaker pause**: Daily or per-lane invocation/token cap hit (e.g. `maxDailyInvocations`, `maxDailyTokens`). Report the limit hit and ask whether to wait for reset or raise the cap in `.solosteward.yml`.
- **`ss:ask` owner decision**: The pipeline paused waiting for human judgment or approval. Surface the exact question and options clearly to the user.
- **`ss:blocked` failure**: A lane hit a hard blocker, failing check, or unrecoverable error. Inspect the issue/PR and `supervisor.log`, summarize the root cause, and propose a fix or unblocking issue.

## v0.4 CLI & MCP Reference

All commands run via `solosteward` (alias `steward`):

- `solosteward mcp [--supervisor <name>] [--workspace <path>]`: run the stdio JSON-RPC 2.0 MCP server (`solosteward_status`, `solosteward_queue`, `solosteward_inbox_send`, `solosteward_chat`).
- `solosteward add <repo-path-or-owner/repo> [--supervisor <name>]`: register a project (optionally bound to a named supervisor).
- `solosteward doctor [--workspace <path>]`: validate configuration, harness, and production dependencies (exit 78 on failure).
- `solosteward run [--workspace <path>]`: run doctor, then start the queue-draining daemon.
- `solosteward supervise`: keep all configured supervisor sessions alive (liveness, crash-restart, pin upgrade).
- `solosteward status [--supervisor <name>]` / `solosteward status [--workspace <path>]`: list projects and lanes or inspect a workspace pin and counters.
- `solosteward supervisor [<message>] [--supervisor <name>] [--status] [--reset] [--stop] [--history]`: interactive TTY supervisor picker/REPL or one-shot action.
- `solosteward supervisor list [--json]`: list registered supervisors and their bound projects.
- `solosteward supervisor add <name> [--harness <name>] [--model <name>] [--effort <level>] [--worktree <path>] [--webhook-url <url>]`: register a named supervisor.
- `solosteward supervisor bind <project> [<supervisor>]` / `solosteward supervisor unbind <project>`: rebind a project to a supervisor (or back to `default`).
- `solosteward chat [<message>] [--supervisor <name>] [--workspace <path>] [--harness <name>] [--model <name>] [--effort <level>] [--reset] [--stop] [--history] [--status]`: open, resume, inspect, or message a supervisor session.
- `solosteward inbox serve [--host <ip>] [--port <n>] [--secret <s|env>]`: run the local HTTP webhook receiver.
- `solosteward inbox send --text <msg> [--supervisor <name>] [--channel <ch>] [--sender <id>] [--external-id <id>] [--issue <n>] [--slug <name>] [--json]`: record a deduplicated inbound notice.
- `solosteward inbox list [--supervisor <name>] [--pending] [--json]`: list supervisor inbox notices.
- `solosteward outbox list [--supervisor <name>] [--status <pending|delivered|dead_letter>] [--channel <ch>] [--json]`: list supervisor outbox entries.
- `solosteward outbox flush [--supervisor <name>] [--channel <ch>]`: deliver pending outbox entries via configured webhooks.
- `solosteward install --sha <sha> --repo <checkout> [--releases <dir>]`: extract a pin and point `current/active` at it (idempotent).
- `solosteward rollback [--workspace <path>]`: restore the previous pin after a failed upgrade.
- `solosteward launchd-plist --workspace <ws> [--releases <dir>]` / `solosteward launchd-plist --global --log-dir <dir> [--releases <dir>]`: print a macOS LaunchAgent plist to stdout (does not call `launchctl`).
- `solosteward systemd-unit --global --log-dir <dir> [--releases <dir>]`: print a Linux `systemd --user` unit to stdout.

## Guardrails

- **Never hand-edit `releases/current`**: Use `solosteward install` or `solosteward rollback` to manage release pins.
- **Avoid macOS TCC-protected directories**: Do not place repos, logs, or state under `~/Documents`, `~/Desktop`, or `~/Downloads`.
- **No legacy v1 setup**: Configure repositories with `.solosteward.yml` and `solosteward add`; legacy v1 `.roundtable/settings.json` / `roundtable init` workflows are deprecated.
