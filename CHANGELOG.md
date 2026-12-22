# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-22

### Added

- **Cross-Harness `fallbackChain` (`#1437`)**: Ordered failover across `pi`, `claude`, `codex`, `agy`, `grok`, and custom `command` templates for both execution lanes and the persistent supervisor.
- **Adaptive Lane Profiles (`#1438`)**: `standard` vs. `deep` routing in `.solosteward.yml` supporting label-based (`ss:complex`) and escalation-based routing inside isolated `ss/<N>` worktrees.
- **Reviewer Read-Only Assertion & Budget Circuit Breakers (`#1439`)**: Hard `git status` + `HEAD` mutation checks on `reviewer`, plus configurable per-lane (`12` invocations / `500k` tokens) and daily (`200` invocations / `10M` tokens defaults) circuit breakers.
- **Supervisor Memory Compaction (`#1440`)**: Closed issues/PRs compact into single-line indexed summaries across restarts to reduce per-wakeup `cache_read` overhead.
- **Zero-Dependency Stdio MCP Server (`#1441`)**: `solosteward mcp` exposing `solosteward_status`, `solosteward_queue`, `solosteward_inbox_send`, and `solosteward_chat`.
- **Canonical Agent Skill (`#1496`)**: Added `.agents/skills/solosteward/SKILL.md` defining the 1:1 interactive session ↔ supervisor boundary, 4 standard playbooks, and v0.4 CLI/MCP reference (with compatibility pointer at `.agents/skills/roundtable-work/SKILL.md`).
- **Recalibrated `rt-bench` (`#1495`)**: Switched `overall` to `U + D + Q` (plus 7-day safety veto), wired live `Q/C/I` telemetry (`Q=5`, `I=4`, `C=4`), fixed `D2` owner wait scoping (`0.0 h`), and added `ss:self` recognition.

### Changed

- **Strict TypeScript Convergence (`#1299`, `#1300`)**: Enabled `"strict": true` with `npm run typecheck` and migrated all 17 legacy `runtime/lib/*.mjs` modules to TypeScript.
- **Modular Runtime Split (`#1301`, `#1302`, `#1303`)**: Decomposed `cli.ts`, `supervisor-control.ts`, `lanes.ts`, and `pipeline.ts` into focused submodules under `runtime/cli/`, `runtime/supervisor-control/`, `runtime/lanes/`, and `runtime/pipeline/`.
- **Human Docs & Site Rewrite**: Updated `README.md` and `site/` (`gh-pages`) with v0.4.0 capabilities, live `rt-bench` snapshot (`679` merged PRs), and `agy` → `pi` efficiency comparison.

### Fixed

- **macOS TCC & LaunchAgent Hardening (`#1486`)**: Collapsed Homebrew Cellar node paths to stable symlinks, set `WorkingDirectory`, pointed plists to `bin/solosteward.ts`, and added TCC-protected folder warnings to `add` and `doctor`.
- **Automatic Worktree & Branch Pruning (`#1487`)**: Removed finished lane worktrees and merged local branches on merge/close with throttled orphan sweeps.
- **Legacy `roundtable` Cleanup (`#1497`)**: Removed duplicate `roundtable-*.yml` example configs, the legacy roundtable entrypoint, and legacy systemd unit files while preserving read-only compatibility for `rt/*` and `rt:*` history.
- **Budget Default Tuning**: Raised default `maxDailyInvocations` from `100` to `200` (`maxDailyTokens` `5M` → `10M`) and documented overrides in `docs/examples/solosteward-*.yml`.

## [0.3.0] - 2026-12-14

### Added

- `CHANGELOG.md` summarizing v2 architecture, observability, and open-source formalization milestones.
- **SoloSteward Rebrand** *(previously `roundtable-work`; legacy Roundtable maintenance continues on [`release/roundtable-v0.2`](https://github.com/Liyuk/solosteward/tree/release/roundtable-v0.2) / [`roundtable-v0.2.3`](https://github.com/Liyuk/solosteward/releases/tag/roundtable-v0.2.3))*:
  - Support for `.solosteward.yml` config and `SOLOSTEWARD_*` environment variables alongside legacy `.roundtable.yml` / `ROUNDTABLE_*` compatibility (`#1134`).
  - Recognition of `ss/<N>` branches and `ss:self` / `ss:followup` labels in `rt-bench` (`#1135`).
  - Emission of `ss:*` labels (`ss:go`, `ss:wip`, `ss:ask`, `ss:blocked`, `ss:requirement`) and `ss/<N>` branches while keeping legacy `rt:*` / `rt/<N>` read compatibility (`#1141`).
  - SoloSteward example configs in [docs/examples/solosteward-claude.yml](docs/examples/solosteward-claude.yml), [docs/examples/solosteward-codex.yml](docs/examples/solosteward-codex.yml), and [docs/examples/solosteward-pi.yml](docs/examples/solosteward-pi.yml).

### Changed

- Rebranded [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md) to **SoloSteward** (`Liyuk/solosteward`, `solosteward` / `steward` CLI, `.solosteward.yml`, `ss:*` labels, `ss/<N>` branches, `npm run check`).

## [0.2.3]

*(Released as `roundtable-v0.2.3` on [`release/roundtable-v0.2`](https://github.com/Liyuk/solosteward/tree/release/roundtable-v0.2).)*

### Added

- **v2 Supervisor & Parallel Lanes**:
  - Persistent supervisor session (`roundtable supervise`) retaining context across wakes, unblocking lanes in-session, and responding via `roundtable chat`.
  - 1:N supervisor topology managing multiple registered repositories from a single host loop.
  - Parallel git-worktree execution lanes on `rt/<N>` branches progressing through `implement`, `local-check`, `pr`, `ci-wait`, `review`, `fix`, and `merge`.
  - Independent `runId` review enforcement requiring a passing review from a different `runId` than the implementer or fixer for the same head.
  - `pinAfterMerge` self-upgrade lifecycle (`runtime/upgrade.ts`) with automatic rollback if a newly installed pin fails startup checks.
- **Observability & Benchmarking**:
  - `rt-bench` ([scripts/rt-bench.mjs](scripts/rt-bench.mjs)) autonomy benchmark scoring **U** (Unsupervised), **L** (Self-loop), **I** (Self-iteration), **D** (Self-decision), **Q** (Quality / rework-revert), and **C** (Cost / tokens) ledgers (see [docs/autonomy-benchmark.md](docs/autonomy-benchmark.md)).
  - `prose-ablation` ([scripts/prose-ablation/run.mjs](scripts/prose-ablation/run.mjs)) controlled prompt-ablation harness with blinded judge packets.
- **Stage 2 Usability & Open-Source Formalization**:
  - `claude` and `codex` command harness presets with example configs in [docs/examples/solosteward-claude.yml](docs/examples/solosteward-claude.yml) and [docs/examples/solosteward-codex.yml](docs/examples/solosteward-codex.yml) (`#1112`).
  - `roundtable systemd-unit` CLI command and unit templates under `deploy/systemd/` for Linux 7x24 hosting (`#1113`).
  - Open-source community and governance documentation: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (`#1114`).

### Changed

- Upgraded [README.md](README.md) with v2 architecture overview, quickstart, and benchmark commands (`#1116`).
- Added `repository`, `homepage`, `bugs`, `files`, and `keywords` metadata to [package.json](package.json) (`#1115`).

### Fixed

- Resolved symlinks in the `rt-bench` CLI entry guard so symlinked invocations execute as expected (`#1111`).
