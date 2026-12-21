# Host patch inventory

Versioned inventory of the host patch tag classes (issue #334, input to #290). Each row gives the
behavior in one line, then one of:

- `runtime/<file>` + `test/<file>` :: test name — the rule is ported and this test covers it;
- `not ported: <reason> #<n>` — the rule has no runtime counterpart yet; the row names its tracking issue;
- `not needed after cutover: <reason>` — the rule has no runtime counterpart and none is needed after cutover;
- `superseded by <rule/issue>` — the rule is replaced by a newer single source.

Note: the v1 `test/runtime/host-patch-inventory.test.mjs` check was removed in v2 along with the v1 modules below.

| Tag class | Behavior | Mapping |
|---|---|---|
| codex | Model routing was pinned per harness and tag class. | superseded by config.env single routing source (#303) |
| escalate | A disputed decision escalates to a route, and a persisted attempt is retried on a later run. | not needed after cutover: v1 decisions.mjs removed in v2 |
| limit | During a usage-limit wait the loop waits and then probes again. | not needed after cutover: v1 fallback.mjs removed in v2 |
| limitmain | Main health and revert checks keep running during a usage-limit wait. | not needed after cutover: v1 fallback.mjs removed in v2 |
| budget | Budget exhaustion (budget_exhausted, 402) counts as a quota limit, not a block. | superseded by #288 rule 10 |
| nofunds | A balance error (402) on the primary model switches to the fallback model. | superseded by config.env single routing source (#303) |
| routing | Each work type routes through one configured model; unknown or malformed routes are rejected. | `runtime/routing.ts` + `test/runtime/routing.test.mjs` :: routes each work type through its configured model |
| allpi | Routing preset that sent every role to the pi harness. | superseded by config.env single routing source (#303) |
| luna | Routing preset for the luna model family. | superseded by config.env single routing source (#303) |
| w6 | Routing preset for the w6 model family. | superseded by config.env single routing source (#303) |
| migrate | One-off routing migration preset. | superseded by config.env single routing source (#303) |
| author | Commit author identity for merges. | not needed after cutover: the runtime does not set a commit author; commit metadata is only screened for host identifiers |
| ac | Delivered diffs stay inside the acceptance scope; an out-of-scope path is rejected. | not needed after cutover: v1 accept.mjs removed in v2 |
| gate | Gates run in order; a failed gate blocks later gates and the merge. | not needed after cutover: v1 gates.mjs removed in v2 |
| lenient | A thin Gate 1 rationale requires a Gate 2 cross-check. | not needed after cutover: v1 gate2-triggers.mjs removed in v2 |
| review / reviewer | An unavailable reviewer is retried once; then only ready-to-merge is labeled. | not needed after cutover: v1 gates.mjs removed in v2 |
| skills | Skill selection for delegated work. | not ported: skill selection is an agent-side workflow with no runtime counterpart; tracked by #428 |
| followup | Follow-up items are queued after a ticket. | not ported: the scheduler rule (rt-sched/rt-work) is not in this repository; tracked by #428 |
| blockedrtm | Scheduler rule for blocked RTM items. | not ported: the scheduler rule (rt-sched) is not in this repository; tracked by #428 |
| series | Series key is the full tag minus its trailing letter; the series is waited on as a unit. | not ported: pending #310 |
| utf8 | State readers decode with replacement and never throw on a truncated multi-byte sequence; writers that truncate text cut on a code-point boundary. | not needed after cutover: v1 ci-classifier.mjs removed in v2 |
| waitguard | Bounded wait with a cycle-gap WARN. | not ported: pending #333 [RT-O-3] |
| tmpclean | Prune leaked test temp and lock directories. | not needed after cutover: v1 prune.mjs removed in v2 |
| cirerun | Re-run only cancelled required CI, then hold. | not needed after cutover: v1 gates.mjs removed in v2 |
| mainrerun | Main-red CI re-run goes through the real gh; success is logged only when the re-run is accepted. | not needed after cutover: host/ deleted in #842; v2 reverts red default branch (#854) |
| ciwait | Only pending required CI is a resumable hold; every other not-green answer fails closed. | not needed after cutover: v1 gates.mjs removed in v2 |
| mergelock | Only one holder at a time may own the merge lock. | not needed after cutover: v1 epoch lock removed in #1047 |
| nopr-close | Close an issue that has no pull request. | not ported: no close-without-PR path in the runtime (parent-close covers decomposition parents only); tracked by #428 |
| recordretry | Read-back retry for a safety record. | not needed after cutover: v1 gates.mjs removed in v2 |
| safetyfmt | Format of the safety record. | not ported: the rule lives in the rt-work script, which is not in this repository; tracked by #428 |
| subretry | Sub-issue create retry with a duplicate check. | not ported: pending #332 [RT-O-2] |
| syncbudget | Budget sync rule. | not ported: the rule lives in the rt-work script, which is not in this repository; tracked by #428 |
| trim | Trimming of queue.txt. | not ported: queue.txt trimming is a scheduler rule; the runtime reads the queue through queue.mjs only; tracked by #428 |
| dated snapshots 20261112/20261113 | Dated copies of prompt, policy, and config files. | not ported: dated snapshot files are agent-side artifacts with no runtime counterpart; tracked by #428 |
