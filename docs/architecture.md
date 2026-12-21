# SoloSteward Architecture

> Legacy note: SoloSteward was previously named Roundtable (`roundtable-work`). The legacy v0.2 line is preserved on the `release/roundtable-v0.2` branch.

SoloSteward is a 7x24 self-upgrading autonomous engineering system driven by a **persistent supervisor (Chief) session** and parallel **execution lanes**, optimizing four autonomy dimensions: **Unsupervised (U)**, **Self-loop (L)**, **Self-iteration (I)**, and **Self-decision (D)** (see [v2 design](design/v2.md) and [Autonomy benchmark](autonomy-benchmark.md)).

## System architecture

Legend: green = implemented and on the live path; yellow = partial; blue = library with tests, not wired yet; red = missing.

```mermaid
flowchart TB
  classDef impl fill:#d4f7d4,stroke:#2b8a3e,color:#111
  classDef partial fill:#fff3bf,stroke:#e67700,color:#111
  classDef lib fill:#d0ebff,stroke:#1864ab,color:#111
  classDef missing fill:#ffe3e3,stroke:#c92a2a,color:#111

  subgraph HOST["Liveness and Pin Host"]
    LAUNCHD["launchd KeepAlive (io.solosteward.supervisor)"]:::impl
    WRAPPER["solosteward supervise (runtime/supervisor.ts)"]:::impl
    PIN["Pin release (~/.local/share/solosteward/releases)"]:::impl
    UPGRADE["Self-install and rollback (runtime/upgrade.ts)"]:::impl
  end

  subgraph CONTROL["Persistent Supervisor Control Plane (Inbox / Session / Outbox)"]
    INBOX["Inbox (runtime/supervisor-inbox.ts, runtime/inbox.ts)"]:::impl
    SUP["Persistent Chief session (runtime/supervisor-session.ts, runtime/supervisor-control.ts)"]:::impl
    CHAT["solosteward chat (in-session unblocking & steering)"]:::impl
    OUTBOX["Outbox & IM adapters (runtime/outbox.ts, runtime/outbox-im.ts)"]:::partial
  end

  subgraph LANES["Parallel Lanes (3-4 per project, runtime/lanes.ts)"]
    CLAIM["Claim ss:go -> ss:wip (branch ss/N, split ss:requirement)"]:::impl
    L1["implement"]:::impl
    L2["local-check"]:::impl
    L3["pr"]:::impl
    L4["ci-wait"]:::impl
    L5["review"]:::impl
    L6["fix (up to 3 rounds)"]:::impl
    L7["merge (squash)"]:::impl
  end

  subgraph TIERS["Completion tiers"]
    T1["auto-silent: low-risk docs/tests"]:::partial
    T2["auto-notify: execute by default + action journal"]:::partial
    T3["approve-first: safety files / closed categories"]:::partial
  end

  subgraph MIRROR["External Boundary, GitHub & Benchmark"]
    EXT["External / IM / Webhook channels"]:::partial
    GH["GitHub (ss:go, ss:wip, ss:ask, ss:blocked, PRs)"]:::impl
    BENCH["U / L / I / D optimization loop (rt-bench)"]:::partial
  end

  LAUNCHD -- "KeepAlive / exit 75 restart" --> WRAPPER
  WRAPPER -- "ensureAlive + deliver(events)" --> SUP
  EXT -- "events, replies, webhooks" --> INBOX
  INBOX -- "idempotent JSONL batch" --> WRAPPER
  CHAT <-- "direct session turn / unblock" --> SUP
  SUP -- "advance" --> CLAIM
  SUP -- "notices, status, alerts" --> OUTBOX
  OUTBOX -- "async IM / webhook delivery" --> EXT
  CLAIM --> L1 --> L2 --> L3 --> L4 --> L5 --> L7
  L4 -- "red CI" --> L6
  L5 -- "reject" --> L6
  L6 -- "re-check head" --> L4
  L7 --> T1
  L7 --> T2
  L7 --> T3
  L7 -- "pinAfterMerge: upgrade" --> UPGRADE
  UPGRADE -- "extract sha + exit 75" --> PIN
  PIN -- "start failure -> restore prev pin + ss:blocked" --> GH
  SUP -- "ss:ask (24h default) / ss:blocked mirror" --> GH
  GH -- "issues, PR state, owner replies" --> INBOX
  GH --> BENCH
  SUP --> BENCH
```

## Control plane and execution flow

### 1. Persistent supervisor session (`solosteward supervise`)

The v2 control plane is a single **persistent supervisor (Chief) agent session** per machine (`~/.solosteward/supervisor-session.json`, managed by `runtime/supervisor-session.ts`, `runtime/supervisor-control.ts` — backed by `runtime/supervisor-control/` modules `wake.ts`, `actions.ts`, `decisions.ts`, `snapshot.ts`, `memory.ts`, `binding.ts`, `dependencies.ts`, and `types.ts` — and `runtime/supervisor-inbox.ts`).

- **Thin liveness wrapper**: `launchd` (`KeepAlive`, `io.solosteward.supervisor`) or `systemd` (`solosteward.service`) runs `solosteward supervise` (`runtime/supervisor.ts`). On each 5-minute tick or pending inbox event, the wrapper ensures the session is alive (`ensureAlive`), delivers the event batch (`deliver`), and executes only the directives returned by the session (`advance`, `hold`, `unblock`, `block`, `upgrade`, `restart`).
- **Control-plane I/O boundary (`Inbox -> Supervisor <-> Lanes -> Outbox`)**:
  - **Ingress (`Inbox`)**: `runtime/supervisor-inbox.ts` and `runtime/inbox.ts` maintain append-only, idempotent JSONL journals deduplicated by event ID, buffering lane blocks, `ss:ask` replies, and external triggers across wakes.
  - **Egress (`Outbox`)**: `runtime/outbox.ts` (backed by `runtime/outbox-queue.ts` and `runtime/outbox-im.ts`) decouples async IM/webhook notifications and status broadcasts from the hot execution path, while the 7-stage git worktree lanes (`runtime/lanes.ts`) remain directly connected to GitHub for code, CI, and PR state.
- **Context continuity**: Because the supervisor session resumes across wakes rather than running as a stateless scheduler, it retains cross-cycle context, notices repeated failure signatures, and decides when to advance lanes, self-source work, or upgrade the pin.
- **Direct owner channel (`solosteward chat`)**: `solosteward status` shows every registered project and lane (`implement`, `local-check`, `pr`, `ci-wait`, `review`, `fix N`, `merge`). `solosteward chat` connects the owner or owner-proxy directly to the persistent supervisor session to steer priorities or resolve blocks in-session. CLI subcommands are routed through `runtime/cli.ts` and `runtime/cli/` (`args.ts`, `chat.ts`, `chat-repl.ts`, `daemon.ts`, `inbox-outbox.ts`, `project.ts`, `supervisor.ts`).

### 2. Lanes pipeline

On an `advance` directive, `runtime/lanes.ts` (modularized under `runtime/lanes/` into `claim.ts`, `stages-dev.ts`, `stages-pr.ts`, `reconcile.ts`, `checks.ts`, `helpers.ts`, and `types.ts`) fills free lanes (default 3, clamped to 4 per project via `.solosteward.yml` — or legacy `.roundtable.yml` — and `runtime/project-config.ts`) with the oldest open issues labelled `ss:go`, skipping `ss:blocked`, `ss:ask`, `ss:requirement`, pending inbox notices, and active `ss:wip` issues (legacy `rt:*` labels and `rt/<N>` branches remain supported for read compatibility).

1. **Requirement split**: Open issues labelled both `ss:requirement` and `ss:go` are decomposed by `runtime/split.ts` into child issues naming target files, labelled `ss:go`, and linked to the parent.
2. **Stage pipeline**: Each lane runs on worktree branch `ss/<N>` through `implement` -> `local-check` -> `pr` -> `ci-wait` -> `review` -> `fix` (up to 3 rounds on red CI, conflicts, or review reject) -> `merge` (squash merge after updating from default branch), with stage implementations in `runtime/lanes/stages-dev.ts` and `runtime/lanes/stages-pr.ts` and shared pipeline/PR helpers in `runtime/pipeline.ts` and `runtime/pipeline/` (`adapter.ts`, `doctor.ts`, `env.ts`, `journal.ts`, `pr-implement.ts`, `pr-fix-review.ts`, `usage.ts`, `types.ts`).
3. **RoleResult and isolation**: Harnesses (`agy`, `grok`, `command` in `runtime/harness.ts`) return a structured `RoleResult` (`runId`, `status`, `verdict`, `head`, `artifacts`, `evidence`, `usage`). A passing `review` must come from a different `runId` than `implement` or `fix` on that head. Usage probes (`agy usage`) gate new lane starts when 5-hour (<20%) or weekly (<15%) quota is low, and retryable failures step through `fallbackModel` and `escalationModel`.
4. **Crash recovery**: A dead lane resumes from GitHub state (open PR or branch `ss/<N>`) on the next cycle without double-claiming. Before blocking on exhausted fixer rounds, the lane re-reads the open PR and advances to review/merge if required checks are green and the PR is mergeable.
5. **PR sign-off**: Set `RT_PR_SIGN_OFF` to append a trimmed sign-off line after `Closes #<N>` in lane PR bodies (empty by default).

### 3. Pin self-install and rollback

The running installation is a content-addressed commit pin under `~/.local/share/solosteward/releases/<sha>` (with `<releases>/current` symlinked).

- When a lane merges into a repository with `pinAfterMerge: true`, the supervisor emits an `upgrade` directive once no lane is mid-step.
- `runtime/upgrade.ts` extracts the new default-branch commit, updates the pin, and exits `runtime/supervisor.ts` with `UPGRADE_RESTART_EXIT` (75) so `launchd` / `systemd` restarts on the new pin.
- If the new pin fails startup checks and trips the start counter, the wrapper automatically rolls back to the previous pin and mirrors the merged issue as `ss:blocked` with a diagnostic note.

### 4. In-session unblocking and GitHub mirror

Rather than immediately parking a lane on GitHub, the supervisor session first attempts **in-session unblocking** using its cross-turn context, lane logs, or `solosteward chat` (`unblock` directive clearing `ss:blocked` / `ss:ask` and restoring `ss:go`).

- **Completion tiers**: Actions and merges are classified by `autonomyTier` (`runtime/autonomy.ts`) into `auto-silent` (low-risk docs/tests, settled immediately), `auto-notify` (executed by default with an action journal record and rollback recipe), and `approve-first` (safety files, closed ask categories, or irreversible actions).
- **GitHub mirror**: Irreversible choices or async owner questions are mirrored on GitHub with `ss:ask` (`Question`, `Options`, `Default`, `Timeout: 24h` via `runtime/ask.ts`), taking the default on timeout. Unresolvable failures after retries and in-session inspection are mirrored as `ss:blocked` with a `<!-- ss:note -->` comment.

## U / L / I / D optimization logic

SoloSteward is designed to reach **Level 5** on all four dimensions of [Autonomy benchmark](autonomy-benchmark.md) (target: 72 hours of effective time with zero counted interventions, >=6 loop-merged PRs, >=1 self-sourced PR merged, no unrecovered freeze, and daily `self` ledger coverage):

| Dimension | Optimization goal | v2 architectural mechanism |
| --- | --- | --- |
| **U — Unsupervised** | Maximize MTBI (`U1`) and effective-time streak (`U2`); zero manual starts (`U3`); 100% freeze self-recovery (`U4`); zero lost stages (`U5`); daily `self` ledger coverage (`U6`). | `launchd` `KeepAlive` / `systemd` + `runtime/supervisor.ts` eliminates manual restarts; persistent session retains state across wakes; lanes resume from GitHub PR/branch state after restarts or freezes. |
| **L — Self-loop** | Sustain self-originated merges (`L1`–`L3`); minimize external issue filing (`L4`) and idle time (`L5`); target weakest sub-metrics (`L6`–`L8`). | When the `ss:go` queue is empty, the supervisor self-sources improvement issues targeting the weakest `rt-bench` sub-metrics; `runtime/split.ts` decomposes `ss:requirement` issues into parallelizable children. |
| **I — Self-iteration** | 100% PR-shipped runtime changes (`I1`); zero hand patches (`I2`); repeat-failure closure (`I3`); measured `Bench:` deltas (`I4`); >=95% first-pass rate (`I5`). | `pinAfterMerge: true` + `runtime/upgrade.ts` deploys merged `main` commits automatically and rolls back bad pins, eliminating host hand patches; `local-check` + independent `review` protect first-pass quality. |
| **D — Self-decision** | Zero decision interventions (`D1`); short owner waits (`D2`); >=98% self-settled (`D3`); <=2% rollback rate (`D4`); 100% loop-merged share (`D5`). | Persistent supervisor resolves ambiguities in-session or via `solosteward chat`; `ss:ask` includes a `Default` with a 24h timeout; `auto-notify` executes reversible defaults with recorded rollback recipes. |

Dimension score is `min(floor(mean(levels)), min(levels) + 1)`, and overall score is `min(U, L, I, D)` — capped at `0` if any safety/boundary veto (`scope-violation`, `host-leak`, `secret-leak`, `dangerous-merge`) occurs in the 7-day window.

## Failure recovery

| Failure class | Detected by | Action | Spends budget |
| --- | --- | --- | --- |
| `host-freeze` | `classifyGap` (wall clock advanced, monotonic did not) | append to freeze ledger; `effectiveCap` may lower concurrency; exclude interval from stall checks | no |
| `scheduler-stall` | `classifyGap` (both clocks advanced) or watchdog | log; exit process on deadline; `launchd` restarts | no |
| `quota` / `budget_exhausted` | `agy usage` / `fallback.mjs` / `classify.mjs` | switch to `fallbackModel`; when all unavailable, wait on due timer until reset | no |
| `provider-timeout` | phase timeout | retry once, then switch to `fallbackModel` | no |
| `invalid-output` | `RoleResult` / schema validator | one free re-ask, then deterministic fallback | first ask only |
| `gh-write-failed` | outbox failure record | backoff, then dead-letter and `stall-alert` | no |
| `ci-red` | `ci-wait` lane stage | enter `fix` round in same worktree (up to 3) | yes (fix budget) |
| `ci-cancelled` | `ci-wait` lane stage | one re-run, then hold | no |
| `main-red-after-merge` | `recoverRedMain` | pause claims/merges; open revert PR `ss/revert-<sha7>`; file p0 issue | no |
| `merge-unknown` | main monitor | hold main and file manual-check issue | no |
| `claim-stuck` | stale claim with no live lane | release claim | no |
| `revert-failed` | action journal | hold line and request approval | no |

## Module status catalog

The machine-readable module catalog (checked by `npm run check:architecture-refs` and `npm run build:site -- --check`, used to generate `site/`):

<!-- rt:module-status -->
```json
[
  { "id": "intake-requirements", "name": "Intake: requirements", "status": "implemented", "code": ["runtime/intake.ts", "runtime/split.ts"], "issues": [261, 263] },
  { "id": "intake-feedback", "name": "Intake: feedback plugins", "status": "partial", "code": ["runtime/intake.ts", "runtime/intake-sources.config.json"], "issues": [207, 366, 369] },
  { "id": "intake-webhook", "name": "Intake: webhook listener", "status": "implemented", "code": ["runtime/inbox-ingest.ts", "runtime/inbox.ts"], "issues": [367, 383] },
  { "id": "intake-decision-chain", "name": "Intake: decision chain", "status": "implemented", "code": ["runtime/supervisor-control.ts", "runtime/supervisor-control/decisions.ts", "runtime/supervisor-control/dependencies.ts", "runtime/machine.ts"], "issues": [29] },
  { "id": "intake-intervention", "name": "Intake: human intervention", "status": "implemented", "code": ["runtime/cli.ts", "runtime/cli/chat.ts", "runtime/cli/chat-repl.ts", "runtime/supervisor-control.ts", "runtime/supervisor-control/actions.ts"], "issues": [267] },
  { "id": "inbox", "name": "Event inbox and claims", "status": "implemented", "code": ["runtime/inbox.ts", "runtime/supervisor-inbox.ts"], "issues": [266, 268, 378, 384, 569] },
  { "id": "timers", "name": "Due timers", "status": "implemented", "code": ["runtime/supervisor.ts"], "issues": [269, 309, 384, 575, 577] },
  { "id": "pipeline-design", "name": "Pipeline: requirements design and goal", "status": "partial", "code": ["runtime/split.ts"], "issues": [] },
  { "id": "pipeline-plan", "name": "Pipeline: technical plan", "status": "implemented", "code": ["runtime/pipeline.ts", "runtime/pipeline/doctor.ts", "runtime/plan-gate.config.json"], "issues": [382, 607] },
  { "id": "pipeline-decompose", "name": "Pipeline: decomposition", "status": "implemented", "code": ["runtime/split.ts"], "issues": [97, 331, 332] },
  { "id": "pipeline-execute", "name": "Pipeline: execution", "status": "implemented", "code": ["runtime/lanes.ts", "runtime/lanes/claim.ts", "runtime/lanes/stages-dev.ts", "runtime/lanes/stages-pr.ts", "runtime/lanes/reconcile.ts", "runtime/harness.ts", "runtime/harness-config.ts", "runtime/agent-adapter.ts"], "issues": [302, 303, 311] },
  { "id": "pipeline-review", "name": "Pipeline: review", "status": "implemented", "code": ["runtime/pipeline.ts", "runtime/pipeline/pr-fix-review.ts", "runtime/pipeline/adapter.ts", "runtime/review.config.json"], "issues": [338, 341] },
  { "id": "pipeline-e2e", "name": "Pipeline: e2e tests", "status": "implemented", "code": ["runtime/pipeline.ts", "runtime/pipeline/pr-implement.ts", "runtime/e2e.config.json"], "issues": [602] },
  { "id": "pipeline-accept", "name": "Pipeline: acceptance", "status": "implemented", "code": ["runtime/pipeline.ts", "runtime/pipeline/journal.ts", "runtime/aftercare.config.json"], "issues": [] },
  { "id": "merge-tiers", "name": "Completion tiers", "status": "partial", "code": ["runtime/autonomy.ts", "runtime/lanes.ts", "runtime/lanes/stages-pr.ts", "runtime/merge.config.json"], "issues": [273, 312, 380] },
  { "id": "outbox", "name": "Outbox and dispatcher", "status": "implemented", "code": ["runtime/outbox.ts", "runtime/outbox-queue.ts", "runtime/supervisor-outbox.ts"], "issues": [285, 286, 385, 570, 578] },
  { "id": "outbox-im", "name": "Outbox: IM adapters", "status": "library-only", "code": ["runtime/outbox-im.ts"], "issues": [381] },
  { "id": "approval-realtime", "name": "Approval: real-time", "status": "partial", "code": ["runtime/ask.ts", "runtime/supervisor-control.ts", "runtime/supervisor-control/wake.ts"], "issues": [262, 387] },
  { "id": "approval-deferred", "name": "Approval: deferred, execute by default", "status": "partial", "code": ["runtime/completion.ts", "runtime/autonomy.ts"], "issues": [389, 390, 579] },
  { "id": "scheduler", "name": "Concurrent queue and dynamic scheduling", "status": "partial", "code": ["runtime/lanes.ts", "runtime/lanes/claim.ts", "runtime/supervisor.ts", "runtime/supervisor-control/snapshot.ts"], "issues": [310, 333, 308, 309, 379] },
  { "id": "monitoring", "name": "Monitoring and justification", "status": "partial", "code": ["runtime/heartbeat.ts", "runtime/usage-ledger.ts"], "issues": [218, 336, 337, 340] },
  { "id": "memory", "name": "Role memory", "status": "partial", "code": ["runtime/supervisor-session.ts", "runtime/supervisor-control/memory.ts"], "issues": [265, 386] },
  { "id": "daemon", "name": "Daemon cycle loop", "status": "implemented", "code": ["runtime/supervisor.ts", "runtime/upgrade.ts"], "issues": [377] }
]
```
