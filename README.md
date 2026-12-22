# SoloSteward

*(Previously `roundtable-work` — legacy Roundtable maintenance continues on [`release/roundtable-v0.2`](https://github.com/Liyuk/solosteward/tree/release/roundtable-v0.2) / [`roundtable-v0.2.3`](https://github.com/Liyuk/solosteward/releases/tag/roundtable-v0.2.3))*

[![CI](https://github.com/Liyuk/solosteward/actions/workflows/check.yml/badge.svg)](https://github.com/Liyuk/solosteward/actions/workflows/check.yml)
[![Release](https://img.shields.io/github/v/release/Liyuk/solosteward)](https://github.com/Liyuk/solosteward/releases/tag/v0.4.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24](https://img.shields.io/badge/node-24-brightgreen.svg)](package.json)

SoloSteward (`solosteward` / `steward`) is a zero-dependency, self-upgrading autonomous engineering steward driven by a persistent supervisor session and parallel git-worktree lanes. It treats GitHub Issues as the single queue, ships every change through pull requests and required CI, keeps running under a host supervisor (`launchd` / `systemd`), and exposes both direct chat and a stdio MCP server for interactive AI sessions.

This repository self-hosts on SoloSteward. As of **v0.4.0 (2026-12-22)**, `Liyuk/solosteward` has merged **679 pull requests** (**645** from autonomous `rt/*` and `ss/*` branches; **168** on `ss/*`).

## What's New in v0.4.0

- **Strict TypeScript & Modular Architecture**: Converged all 17 legacy `runtime/lib/*.mjs` modules to TypeScript, enabled `"strict": true` with `npm run typecheck`, and split the 4 largest runtime modules into focused directories (`runtime/cli/`, `runtime/lanes/`, `runtime/pipeline/`, `runtime/supervisor-control/`).
- **Cross-Harness `fallbackChain` (`#1437`)**: Ordered multi-provider failover across `pi`, `claude`, `codex`, `agy`, `grok`, and custom `command` templates for both lanes and the persistent supervisor.
- **Adaptive `standard` / `deep` Routing Profiles (`#1438`)**: Normal `ss:go` issues run on `standard`; `ss:complex` or escalated fix rounds route to `deep` (higher-effort or inner-swarm-capable execution inside isolated `ss/<N>` worktrees).
- **Reviewer Read-Only Assertion & Budget Circuit Breaker (`#1439`)**: Hard `git status` + `HEAD` mutation checks after `reviewer` runs, plus configurable per-lane (`12` invocations / `500k` tokens) and daily (`200` invocations / `10M` tokens defaults) circuit breakers.
- **Supervisor Memory Compaction (`#1440`)**: Closed issues/PRs compact into single-line indexed summaries across restarts to cut per-wakeup `cache_read` tokens.
- **Zero-Dependency Stdio MCP Server (`#1441`)**: `solosteward mcp` exposes `solosteward_status`, `solosteward_queue`, `solosteward_inbox_send`, and `solosteward_chat` for Antigravity, Claude Code, and Cursor.
- **macOS TCC & Worktree Hygiene (`#1486`, `#1487`)**: `launchd-plist` collapses Homebrew Cellar paths to stable symlinks, sets `WorkingDirectory`, warns on `~/Documents` / `~/Desktop` / `~/Downloads`, and finished lanes automatically remove merged worktrees and local branches.
- **Recalibrated `rt-bench` (`#1495`) & Canonical Agent Skill (`#1496`)**: `U + D + Q` overall scoring with live `Q/C/I` wiring, plus `.agents/skills/solosteward/SKILL.md` codifying the 1:1 interactive session ↔ supervisor boundary.
- **Legacy `roundtable` Cleanup (`#1497`)**: Removed duplicate legacy example configs, entrypoint, and systemd units while keeping read-only history parsing for `rt/*` and `rt:*`.

## Architecture

```mermaid
flowchart LR
  GH["GitHub Issues (ss:go, ss:requirement, ss:complex)"] --> SUP["Persistent Supervisor (solosteward supervise + Chief session)"]
  SUP --> LANES["Parallel Worktree Lanes (ss/N: standard / deep profile)"]
  LANES --> REV["Independent Review (read-only assertion + distinct runId) + CI"]
  REV --> MERGE["Auto-Merge, Worktree Prune & Self-Upgrade (pin / exit 75 restart)"]
  SUP <-- "solosteward mcp / chat / inbox / outbox" --> GH
```

See [docs/architecture.md](docs/architecture.md) for the control plane catalog, [docs/design/v2.md](docs/design/v2.md) for layout/config/lifecycle details, and the live spec at [liyuk.github.io/solosteward](https://liyuk.github.io/solosteward/).

## For Humans vs. For AI Agents

SoloSteward separates the **interactive session** (where you design, review, and steer) from the **background supervisor** (which runs 7×24 inside git worktrees):

- **For Humans (direct CLI)**: Manage repos with `solosteward add`, inspect with `solosteward status`, talk with `solosteward chat "<msg>"`, and override budget caps in `.solosteward.yml` (`maxLaneInvocations`, `maxLaneTokens`, `maxDailyInvocations`, `maxDailyTokens`).
- **For AI Agents (1:1 Workspace Session ↔ Supervisor)**: Install or load [.agents/skills/solosteward/SKILL.md](.agents/skills/solosteward/SKILL.md) (or connect `solosteward mcp`). By default, an agent session in a repo scopes strictly to that repo's bound supervisor (`solosteward supervisor list --json`), shapes goals into non-overlapping `Files:`-scoped `ss:go` issues, and lets the background pipeline own routine coding, review, CI, and merging.

## 5-Minute Quickstart

### Prerequisites

- **Node.js** `>=24 <25` (matches `engines.node` in [package.json](package.json))
- **GitHub CLI (`gh`)** signed in on the host (no credentials stored in the repo)
- **An agent harness**: `pi`, `claude`, `codex`, `agy`, `grok`, or any CLI configured via the `command` adapter
- **macOS tip**: Keep managed checkouts, logs, and state **outside** `~/Documents`, `~/Desktop`, and `~/Downloads` to avoid repeated TCC permission prompts. Run `solosteward doctor` to verify.

### 1. Install and register a repository

```bash
git clone https://github.com/Liyuk/solosteward.git
cd solosteward
solosteward install --sha "$(git rev-parse HEAD)" --repo .
solosteward add /path/to/your/repo
```

(`steward` is available as a short CLI alias for `solosteward`.)

### 2. Add `.solosteward.yml` to your repository

Copy a preset from `docs/examples/` into the root of your target repo as `.solosteward.yml`:

- **Pi CLI (`pi -p`)**: [docs/examples/solosteward-pi.yml](docs/examples/solosteward-pi.yml)
- **Claude Code CLI (`claude -p`)**: [docs/examples/solosteward-claude.yml](docs/examples/solosteward-claude.yml)
- **OpenAI Codex CLI (`codex exec`)**: [docs/examples/solosteward-codex.yml](docs/examples/solosteward-codex.yml)

Optional budget circuit-breaker overrides (defaults: `12`/lane, `500k` tokens/lane, `200`/day, `10M` tokens/day):

```yaml
maxLaneInvocations: 12
maxLaneTokens: 500000
maxDailyInvocations: 300
maxDailyTokens: 20000000
```

### 3. Start the supervisor (or connect via MCP)

```bash
# Foreground
solosteward supervise

# macOS persistent LaunchAgent (Linux: use `solosteward systemd-unit`)
solosteward launchd-plist --global --log-dir ~/.solosteward/logs > ~/Library/LaunchAgents/io.solosteward.supervisor.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/io.solosteward.supervisor.plist

# Stdio MCP server for Antigravity / Claude Code / Cursor
solosteward mcp
```

### 4. Inspect and steer

```bash
solosteward doctor
solosteward status
solosteward chat "What is queued?"
```

## How SoloSteward Compares

SoloSteward is an **outer 7×24 persistent steward**, complementary to **inner in-session swarms** (you can run a swarm inside an isolated `ss/<N>` worktree for hard tasks while SoloSteward owns queue, review, CI, and merge):

| Capability | SoloSteward (`solosteward` / `steward`) | In-Session Swarms (`/swarm`, Agent Teams, Codex Subagents) | Single-Shot Coding CLI |
|---|---|---|---|
| **Runtime scope** | Persistent host daemon across days/repos (`launchd` / `systemd`) | Single interactive session or batch run | Single interactive prompt |
| **Work queue & state** | GitHub Issues (`ss:go`, `ss:requirement`, `ss:complex`) + JSONL ledgers | Shared in-session board, mailbox, or parent tree | Manual prompt per task |
| **Isolation & merge** | Parallel `ss/<N>` git worktrees + auto-prune + required CI | Shared dir or session-scoped worktrees; manual merge | Single working directory |
| **Review & safety** | Distinct-`runId` blind review, read-only assertion, budget circuit breaker | Optional read-only verifier or hooks | Self-check / manual review |
| **Ecosystem fit** | Harness-agnostic (`pi`, `claude`, `codex`, `agy`, `grok`, `command`) + stdio MCP | Native to host ecosystem | Single CLI |

## Live Benchmarks & Case Study

### Recalibrated `rt-bench` Snapshot (2026-12-22, v0.4.0)

| Dimension | Score | Key Live Sub-Metrics |
|---|---:|---|
| **U — Unsupervised** | **3 / 5** | `U1 MTBI 128.3 h` (L5), `U2 streak 128.3 h` (L5), `U3 manual starts 0` (L5), `U4 freeze recovery 100.0%` (L5), `U5 lost stages 4` (L2), `U6 ledger 4/7` (L2) |
| **D — Self-Decision** | **4 / 5** | `D1 interventions 0` (L5), `D2 max wait 0.0 h` (L5), `D3 self-settled 100.0%` (L5), `D4 rollback 0.0%` (L5), `D5 loop-merged 98.7%` (L4) |
| **Q — Quality** | **5 / 5** | `Q1 rework/revert 1.3%` (L5), `Q2 14-day survival 100.0%` (L5) |
| **I — Self-Iteration** *(diagnostic)* | **4 / 5** | `I1 PR-shipped 98.1%` (L4), `I2 hand patches 3` (L3), `I5 first-pass 0.987` (L5) |
| **C — Cost** *(diagnostic)* | **4 / 5** | `C1 52,546 tokens/issue` (L5), `C3 179,977 idle tokens` (L3) |

*(Legacy `L — Self-Loop` was retired in favor of `U + D + Q` primary scoring plus `I` and `C` diagnostics — self-evolution is measured by `I`, not by forcing busywork during idle windows.)*

**Raw `min(U, D, Q) = 3`** · **`overall = 0`** *(honestly capped by the 7-day safety veto after 5 real `secret-leak` scan refusals blocked unsafe diffs before merge — proving the guardrail fires as designed)*.

### Throughput & Cycle-Time Comparison (Last 300 Merged PRs)

| Era | Sample | Throughput (24h eq.) | PR → Merge Median | P75 | Revert Rate |
|---|---:|---:|---:|---:|---:|
| **`agy` + monolith era** (≤ 2026-12-18) | 208 PRs | 20.3 PRs / 24h | 20.4 min | 57.6 min | 0.00% |
| **`pi` + modular TS refactor** (2026-12-21 – 12-22) | 92 PRs | **119.0 PRs / 24h** | **9.0 min** | **15.8 min** | 0.00% |

### Reproducing Benchmarks & Further Reading

- Run live metrics: `node scripts/rt-bench.mjs --summary --state-dir ~/.solosteward/projects/<owner>__<repo>/state`
- Run prompt ablation: `node scripts/prose-ablation/run.mjs --dry-run`
- **Architecture Spec (GitHub Pages)**: [liyuk.github.io/solosteward](https://liyuk.github.io/solosteward/)
- **Blog Project Showcase**: [SoloSteward Project](https://liyuk.github.io/projects/2026/12/solosteward/)
- **Research Working Paper**: [Five Engineering Axioms for Personal AI Software Factories](https://liyuk.github.io/research/2026/12/solosteward-ai-software-factory-research/)
- **Contracts & Invariants**: [docs/project-contracts.md](docs/project-contracts.md) · [docs/autonomy-benchmark.md](docs/autonomy-benchmark.md) · [docs/case-study.md](docs/case-study.md)

## License

MIT License — see [LICENSE](LICENSE).
