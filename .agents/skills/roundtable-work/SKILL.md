---
name: roundtable-work
description: Roundtable Work setup and operation for a git repository. Use when the user asks to set up, check, run, or inspect roundtable for a repo, or to install this skill. Calls the `roundtable` CLI; contains no runtime code.
metadata:
  version: "0.3.0"
---

# Roundtable Work

This skill drives the `roundtable` CLI. All runtime logic, prompts, and state live in the `roundtable` package.

Pass the workspace path with `--workspace <path>` where supported:

- `roundtable init [--workspace <path>] [--e2e-command <cmd>] [--required-check <name>]...`: write `.roundtable/settings.json` and an empty state directory.
- `roundtable add <repo-path-or-owner/repo> [--supervisor <name>]`: register a project (optionally bound to a named supervisor) and migrate settings once.
- `roundtable install --sha <sha> --repo <checkout> [--releases <dir>]`: extract a pin and point `current/active` at it (idempotent).
- `roundtable launchd-plist --workspace <ws> [--releases <dir>]` / `roundtable launchd-plist --global --log-dir <dir> [--releases <dir>]`: print a LaunchAgent plist or the machine supervisor plist to stdout (does not call `launchctl`).
- `roundtable doctor [--workspace <path>]`: validate settings, harness, and production dependencies (exit 78 on failure).
- `roundtable run [--workspace <path>]`: doctor, then the queue-draining daemon.
- `roundtable supervise`: keep all configured supervisor sessions alive (liveness, crash-restart, pin upgrade).
- `roundtable chat [<message>] [--supervisor <name>] [--workspace <path>] [--harness <name>] [--model <name>] [--effort <level>] [--reset] [--stop] [--history] [--status]`: open, resume, inspect, or message a persistent supervisor session.
- `roundtable supervisor [<message>] [--supervisor <name>] [--status] [--reset] [--stop] [--history]`: open an interactive TTY supervisor picker and chat REPL (`/status`, `/history`, `/exit`), or run a one-shot message / status / control action.
- `roundtable supervisor add <name> [--harness <name>] [--model <name>] [--effort <level>] [--worktree <path>] [--webhook-url <url>]`: register a named supervisor and optionally write its config.
- `roundtable supervisor list [--json]`: list registered supervisors and their bound projects.
- `roundtable supervisor bind <project> [<supervisor>]`: bind a registered project to a supervisor (`default` if omitted).
- `roundtable supervisor unbind <project>`: unbind a project back to the `default` supervisor.
- `roundtable inbox serve [--host <ip>] [--port <n>] [--secret <s|env>]`: run the local HTTP webhook receiver for supervisor-inbox.
- `roundtable inbox send --text <msg> [--supervisor <name>] [--channel <ch>] [--sender <id>] [--external-id <id>] [--issue <n>] [--slug <name>] [--json]`: record a deduplicated inbound message in a supervisor inbox.
- `roundtable inbox list [--supervisor <name>] [--pending] [--json]`: list supervisor inbox notices.
- `roundtable outbox list [--supervisor <name>] [--status <pending|delivered|dead_letter>] [--channel <ch>] [--json]`: list supervisor outbox entries.
- `roundtable outbox flush [--supervisor <name>] [--channel <ch>]`: deliver pending supervisor outbox entries via configured webhooks.
- `roundtable rollback [--workspace <path>]`: restore the previous pin after a failed upgrade (oneshot).
- `roundtable status [--supervisor <name>]` / `roundtable status [--workspace <path>]`: list every project and lane (grouped by supervisor, or filtered to one), or print the pinned version, the last journal record, and counters (starts no role).

If `roundtable` is not on `PATH`, say so and stop; do not reimplement its behavior.
