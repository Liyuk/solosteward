# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
