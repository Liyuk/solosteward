// Builds site/index.html from docs/design/v2.md and docs/autonomy-benchmark.md.
//
//   node scripts/build-site.mjs          write the generated files into site/
//   node scripts/build-site.mjs --check  exit 1 if site/ differs from a fresh build (no writes)
//
// No dependencies. Also exports parseModuleStatus for scripts/check-architecture-refs.mjs.
// site/styles.css and site/app.js are hand-written static assets.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECTIVES } from '../runtime/supervisor-control.ts';
import { isEntry } from './entry.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const v2DocPath = join(root, 'docs', 'design', 'v2.md');
const benchmarkDocPath = join(root, 'docs', 'autonomy-benchmark.md');
const siteDir = join(root, 'site');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const code = (s) => `<code>${esc(s)}</code>`;

export const MODULE_STATUSES = ['implemented', 'partial', 'library-only', 'missing'];

/** Parses the `rt:module-status` JSON block of docs/architecture.md. Throws when it is missing or malformed. */
export function parseModuleStatus(doc) {
  const match = /<!-- rt:module-status -->\n```json\n([\s\S]*?)```/.exec(doc);
  if (!match) throw new Error('docs/architecture.md has no rt:module-status block');
  const modules = JSON.parse(match[1]);
  const seen = new Set();
  for (const m of modules) {
    if (typeof m.id !== 'string' || !m.id || seen.has(m.id)) throw new Error(`module-status: bad or duplicate id ${m.id}`);
    seen.add(m.id);
    if (typeof m.name !== 'string' || !m.name) throw new Error(`module-status: ${m.id} has no name`);
    if (!MODULE_STATUSES.includes(m.status)) throw new Error(`module-status: ${m.id} has status ${m.status}`);
    if (!Array.isArray(m.code) || !m.code.every((c) => typeof c === 'string')) throw new Error(`module-status: ${m.id} code`);
    if (!Array.isArray(m.issues) || !m.issues.every(Number.isInteger)) throw new Error(`module-status: ${m.id} issues`);
  }
  return modules;
}

/** Extracts core v2 facts from docs/design/v2.md so the site stays aligned with the design doc. */
export function parseV2Doc(doc) {
  const stagesMatch = /stage \(`([^)]+)`\)/.exec(doc);
  const stages = stagesMatch ? stagesMatch[1].split('`, `').map((s) => s.replace(/^fix N$/, 'fix')) : [];
  if (stages.length !== 7) throw new Error('docs/design/v2.md: expected 7 lane stages');

  if (!/`DIRECTIVES`/.test(doc)) throw new Error('docs/design/v2.md: expected reference to DIRECTIVES registry');
  const directives = Object.keys(DIRECTIVES);
  if (directives.length === 0) throw new Error('runtime/supervisor-control.ts: expected non-empty DIRECTIVES registry');

  const roleResultMatch = /type RoleResult = \{([\s\S]*?)\};/.exec(doc);
  if (!roleResultMatch) throw new Error('docs/design/v2.md: missing RoleResult type');
  const roleResultFields = [...roleResultMatch[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]);

  const adaptersMatch = /Shipped adapters are `([^`]+)`, `([^`]+)`, and `([^`]+)`/.exec(doc);
  if (!adaptersMatch) throw new Error('docs/design/v2.md: missing shipped adapters');
  const adapters = [adaptersMatch[1], adaptersMatch[2], adaptersMatch[3]];

  return { stages, directives, roleResultFields, adapters };
}

/** Extracts U/L/I/D baseline profile and dimension scores from docs/autonomy-benchmark.md. */
export function parseBenchmarkDoc(doc) {
  const dims = [];
  for (const id of ['U', 'L', 'I', 'D']) {
    const m = new RegExp(`^\\| ${id} \\| ([^|]+) \\| ([^|]+) \\| \\*\\*(\\d+)\\*\\* \\|$`, 'm').exec(doc);
    if (!m) throw new Error(`docs/autonomy-benchmark.md: missing scoring row for dimension ${id}`);
    dims.push({ id, levels: m[1].trim(), mean: m[2].trim(), score: Number(m[3]) });
  }
  const overallMatch = /\*\*(\d+)\*\* \(profile ([^)]+)\)/.exec(doc);
  if (!overallMatch) throw new Error('docs/autonomy-benchmark.md: missing overall profile');
  return {
    dims,
    overallScore: Number(overallMatch[1]),
    profile: overallMatch[2].trim(),
  };
}

const GROUPS = [
  {
    id: 'control',
    no: '1',
    title: 'Control Plane & I/O',
    cls: 'lane-control',
    items: [
      {
        id: 'inbox-ingress',
        name: 'Inbox (ingress)',
        badge: 'Idempotent JSONL',
        kind: 'control',
        summary: 'Append-only JSONL journals deduplicated by event ID buffer lane blocks, ss:ask replies, and external triggers across wakes.',
        contract: 'Idempotent by event ID; replays unapplied rows on wake without duplicating claims or replies.',
        refs: ['runtime/supervisor-inbox.ts', 'runtime/inbox.ts'],
      },
      {
        id: 'liveness-wrapper',
        name: 'launchd + supervise',
        badge: 'Liveness & upgrade',
        kind: 'control',
        summary: 'Single launchd KeepAlive wrapper per machine. Wakes the supervisor session on inbox events and every 5 minutes, runs ensureAlive then deliver, and executes only directives emitted by the session.',
        contract: 'Exits with UPGRADE_RESTART_EXIT (75) on upgrade or restart; never claims or advances a lane on its own.',
        refs: ['runtime/supervisor.ts'],
      },
      {
        id: 'supervisor-session',
        name: 'Supervisor session',
        badge: 'Persistent Chief',
        kind: 'control',
        summary: 'One persistent Chief agent session per machine that resumes across wakes, retains cross-cycle context, unblocks lanes in-session, and talks directly to the owner.',
        contract: 'Emits directives from the DIRECTIVES registry; never pushes the default branch.',
        refs: ['runtime/supervisor-session.ts', 'runtime/supervisor-control.ts'],
      },
      {
        id: 'cli-surface',
        name: 'status & chat',
        badge: 'CLI surface',
        kind: 'control',
        summary: 'solosteward status prints every registered project, lane id, issue, title, stage, started-at, and last log line. solosteward chat connects the owner or owner-proxy directly to the supervisor session.',
        contract: 'Steers priorities or resolves blocks directly in the persistent supervisor session.',
        refs: ['runtime/cli.ts'],
      },
      {
        id: 'outbox-egress',
        name: 'Outbox & IM adapters',
        badge: 'Async egress',
        kind: 'control',
        summary: 'Pluggable async egress queue decoupling IM, webhook, and notification delivery from the supervisor turn and lane execution loop.',
        contract: 'Isolates external IM/webhook retries and failures from blocking active git worktree lanes.',
        refs: ['runtime/outbox.ts'],
      },
    ],
  },
  {
    id: 'lanes',
    no: '2',
    title: 'Parallel Lanes (3–4)',
    cls: 'lane-pipeline',
    ordered: true,
    items: [
      {
        id: 'lane-claim',
        name: 'Claim & split',
        badge: 'Queue intake',
        kind: 'lane',
        summary: 'On an advance directive, fills free lanes (default 3, clamped to 4) with the oldest open ss:go issues, skipping ss:blocked, ss:ask, ss:requirement, pending inbox notices, and live ss:wip.',
        contract: 'ss:requirement + ss:go splits into child issues that name target files; dead lanes resume from the open PR or ss/<N> branch.',
        refs: ['runtime/lanes.ts'],
      },
      {
        id: 'lane-stages',
        name: '7-stage pipeline',
        badge: 'implement → merge',
        kind: 'lane',
        summary: 'Runs each issue end-to-end in worktree branch ss/<N>: implement (commit, no push), local-check, pr (Closes #N + sign-off), ci-wait, read-only review, up to 3 fix rounds, and squash merge.',
        contract: 'Updates from default branch before merge; re-reads the open PR before blocking if checks are green and mergeable.',
        refs: ['runtime/lanes.ts'],
      },
      {
        id: 'role-result',
        name: 'RoleResult & adapters',
        badge: 'Typed contract',
        kind: 'lane',
        summary: 'Harnesses return a typed RoleResult (runId, status, verdict, head, artifacts, evidence, usage). Shipped adapters are agy, grok, and the configurable command template.',
        contract: 'Passing review requires a different runId than implementer/fixer on that head; usage probe blocks new lanes below 20% 5h or 15% weekly.',
        refs: ['runtime/lanes.ts'],
      },
    ],
  },
  {
    id: 'release',
    no: '3',
    title: 'Pin & Unblocking',
    cls: 'lane-release',
    items: [
      {
        id: 'pin-install',
        name: 'Pin self-install',
        badge: 'Safe upgrade',
        kind: 'release',
        summary: 'Running code lives under releases/<sha> and releases/current via solosteward install --sha. When a lane merges into a pinAfterMerge: true project, the supervisor requests an upgrade.',
        contract: 'Waits until no lane is mid-step, exits 75 for launchd restart, and rolls back to the previous pin (labelling the issue ss:blocked) if startup trips the start counter.',
        refs: ['runtime/supervisor.ts', 'runtime/upgrade.ts'],
      },
      {
        id: 'chat-unblock',
        name: 'Chat unblocking',
        badge: 'GitHub mirror',
        kind: 'release',
        summary: 'The supervisor session attempts in-session unblocking first using logs, lane state, and solosteward chat before parking an issue on GitHub.',
        contract: 'ss:ask mirrors async choices with a 24h default timeout; unblock clears ss:blocked/ss:ask, restores ss:go, and records Resolved: owner or owner-proxy.',
        refs: ['runtime/supervisor-control.ts'],
      },
    ],
  },
  {
    id: 'optimization',
    no: '4',
    title: 'U/L/I/D Optimization',
    cls: 'lane-bench',
    items: [
      {
        id: 'dim-u',
        name: 'U — Unsupervised',
        badge: 'U1–U6',
        kind: 'bench',
        summary: 'Measures unattended operation in effective time (excluding classified host-freeze and idle intervals): MTBI (U1), longest streak (U2), manual starts (U3), freeze self-recovery (U4), lost stages (U5), and 24h self-ledger slices (U6).',
        contract: '72h exit requires 0 counted interventions, no unrecovered freeze, and a self ledger entry in every 24h slice.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-l',
        name: 'L — Self-Loop',
        badge: 'L1–L5 (+L6–L8)',
        kind: 'bench',
        summary: 'Measures self-sourced work from evidence (gate findings, failure signatures, metric breaches): merge days (L1), acceptance (L2), merge share (L3), external issues/day (L4), and idle hours (L5).',
        contract: 'Proposed L6–L8 track targeting of the weakest sub-metric, 24h+ cohort completion, and invalid/duplicate rate.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-i',
        name: 'I — Self-Iteration',
        badge: 'I1–I5',
        kind: 'bench',
        summary: 'Measures PR-shipped runtime changes (I1), zero hand patches (I2), repeat-failure closure within 24h of the 3rd occurrence (I3), 7-day measured changes (I4), and first-pass rate guardrail (I5).',
        contract: 'Every improvement issue names a Bench: <ID> target line and is evaluated 7 days after merge; regressions open a bench:<ID> issue.',
        refs: ['docs/autonomy-benchmark.md'],
      },
      {
        id: 'dim-d',
        name: 'D — Self-Decision',
        badge: 'D1–D5 & Veto',
        kind: 'bench',
        summary: 'Measures decision interventions (D1), longest owner wait (D2), self-settled share (D3), rollback rate (D4), and loop-merged share (D5).',
        contract: 'Overall score = min(U, L, I, D), capped at 0 for 7 days if any scope-violation, host-leak, secret-leak, or dangerous-merge veto occurs.',
        refs: ['docs/autonomy-benchmark.md'],
      },
    ],
  },
];

const KIND_LABELS = {
  control: 'Control plane',
  lane: 'Lane pipeline',
  release: 'Pin & unblocking',
  bench: 'U/L/I/D metric',
};

const DIM_META = {
  U: { name: 'Unsupervised', focus: 'U1 MTBI, U2 streak, U3 manual starts, U4 freeze self-recovery, U5 lost stages, U6 self-ledger slices', target: '≥72 h MTBI & streak, 0 manual starts, 100% recovery, 7/7 slices' },
  L: { name: 'Self-Loop', focus: 'L1 self-merge days, L2 acceptance, L3 merge share, L4 external/day, L5 idle hours', target: '7/7 days, ≥80% acceptance, ≥40% share, ≤3 external/wk, ≤1 h idle' },
  I: { name: 'Self-Iteration', focus: 'I1 PR-shipped %, I2 hand patches, I3 repeat-failure closure, I4 7d measured changes, I5 first-pass', target: '100% PR-shipped, 0 hand patches, 100% closure & measured, ≥0.95 first-pass' },
  D: { name: 'Self-Decision', focus: 'D1 decision interventions, D2 max owner wait, D3 self-settled %, D4 rollback rate, D5 loop-merged %', target: '0 interventions, ≤4 h wait, ≥98% settled, ≤2% rollback, 100% loop-merged' },
};

function renderAbstract() {
  const principles = [
    [
      '1. Deterministic Shell vs. Judgmental Chief',
      'Keep <code>launchd</code> and <code>runtime/supervisor.ts</code> strictly mechanical (liveness, inbox delivery, <code>exit 75</code> pin swap) while prioritization, splitting, and unblocking live in one persistent Chief session.',
    ],
    [
      '2. Externalized Truth for Crash-Safe Recovery',
      'Store workflow truth in GitHub state and append-only JSONL journals (<code>inbox.jsonl</code>, <code>outbox.jsonl</code>, <code>starts.jsonl</code>), never fragile in-memory state, so any crash resumes without double-claiming.',
    ],
    [
      '3. Hard Guardrails Cannot Be Waived by Models',
      'Separate <code>implement</code> and <code>review</code> via distinct <code>runId</code>s on the same <code>head</code>, cap fixer rounds at 3, enforce quota gates (20% 5h / 15% weekly), and apply a 7-day zero-cap safety veto.',
    ],
    [
      '4. Decoupled Control-Plane I/O',
      'Keep 7-stage git worktree lanes directly connected to GitHub while isolating human and IM channels behind idempotent <code>Inbox</code> ingress and async <code>Outbox</code> egress.',
    ],
  ].map(([title, body]) => `<li class="card"><h3>${title}</h3><p>${body}</p></li>`).join('\n');

  return `<section id="abstract" aria-labelledby="abstract-h">
<h2 id="abstract-h"><span class="sec-num" aria-hidden="true">§0</span> Abstract &amp; Core Design Thesis</h2>
<div class="abstract-box">
<p>Unattended autonomous engineering systems fail in four predictable ways: stateless cron or CI agents lose cross-cycle memory and repeat failed actions; single-agent loops self-review their own commits and approve blind spots; self-modifying daemons brick their own host binary during self-upgrade; and human bottlenecks stall execution whenever async questions park work.</p>
<p><strong>Architectural thesis:</strong> SoloSteward v2 separates a <em>persistent Chief control plane</em>—bounded by an idempotent JSONL <code>Inbox</code> at ingress and a pluggable async <code>Outbox</code> at egress—from <em>3–4 parallel git worktree lanes</em> directly connected to GitHub. A thin <code>launchd</code> liveness shell handles only process restarts, atomic commit-pin upgrades, and crash-loop rollback, while all judgment, cross-turn memory, in-session unblocking, and <code>U/L/I/D</code> autonomy optimization live in the persistent supervisor session.</p>
</div>
<ul class="cards cards-2" aria-label="Core design principles">
${principles}
</ul>
<ol class="boundary-flow" aria-label="Control-plane I/O boundary">
<li><span class="flow-tag">Ingress</span><strong>External / IM / GitHub</strong><span>Issues, PR state, owner replies, webhooks</span></li>
<li><span class="flow-tag">Journal</span><strong>Inbox</strong><span>Idempotent JSONL (<code>runtime/supervisor-inbox.ts</code>, <code>runtime/inbox.ts</code>)</span></li>
<li><span class="flow-tag">Control Plane</span><strong>Supervisor Session</strong><span>Persistent Chief (<code>runtime/supervisor-session.ts</code>)</span></li>
<li><span class="flow-tag">Execution</span><strong>Parallel Lanes (3–4)</strong><span>7-stage git worktrees directly on GitHub (<code>runtime/lanes.ts</code>)</span></li>
<li><span class="flow-tag">Egress</span><strong>Outbox &amp; IM</strong><span>Decoupled async delivery (<code>runtime/outbox.ts</code>)</span></li>
</ol>
</section>`;
}

function renderHighlights() {
  const highlights = [
    {
      no: '01',
      title: 'Persistent Chief Control Plane over a Thin Liveness Shell',
      body: '<code>launchd</code> KeepAlive and <code>runtime/supervisor.ts</code> handle only liveness, 5-minute/event wakeups, and <code>exit 75</code> restarts. All planning, failure-signature recognition, and lane directives live in the persistent Chief session (<code>runtime/supervisor-session.ts</code>, <code>runtime/supervisor-control.ts</code>).',
    },
    {
      no: '02',
      title: 'Decoupled Control-Plane I/O Boundary',
      body: 'Idempotent JSONL <code>Inbox</code> journals (<code>runtime/supervisor-inbox.ts</code>, <code>runtime/inbox.ts</code>) deduplicate ingress events, while pluggable async <code>Outbox</code> queues (<code>runtime/outbox.ts</code>) isolate IM/webhook delivery. Git worktree lanes remain directly connected to GitHub.',
    },
    {
      no: '03',
      title: 'Self-Upgrading Immutable Pins with Crash-Loop Rollback',
      body: 'Active code runs from content-addressed <code>releases/&lt;sha&gt;</code> pins via an atomic <code>current</code> symlink. On merge into <code>pinAfterMerge: true</code> repos, <code>runtime/upgrade.ts</code> extracts the commit, exits with <code>UPGRADE_RESTART_EXIT (75)</code>, and rolls back automatically if startup trips the start-burst counter.',
    },
    {
      no: '04',
      title: 'Independent Review &amp; Typed RoleResult Isolation',
      body: 'Every harness returns a typed <code>RoleResult</code>. Passing <code>review</code> requires a distinct <code>runId</code> from <code>implement</code> or <code>fix</code> on the same <code>head</code>, preventing self-approval. Usage probes gate lane starts and retryable errors step through <code>fallbackModel</code> and <code>escalationModel</code>.',
    },
    {
      no: '05',
      title: 'Recalibrated U/D/Q Autonomy with Diagnostic I/C &amp; Safety Veto',
      body: 'Live <code>rt-bench</code> scores <code>overall</code> from <strong>U</strong> (unsupervised), <strong>D</strong> (self-decision), and <strong>Q</strong> (quality), while tracking <strong>I</strong> (self-iteration) and <strong>C</strong> (cost) as diagnostics. Legacy forced Self-Loop (<code>L</code>) is retired. Any safety veto caps overall at <code>0</code> for 7 days.',
    },
    {
      no: '06',
      title: 'v0.4.0 Guardrails, MCP Interop &amp; Modular Strict TypeScript',
      body: 'All 17 legacy runtime JS helpers converged to strict TypeScript across modular directories (<code>cli/</code>, <code>lanes/</code>, <code>pipeline/</code>, <code>supervisor-control/</code>). Adds ordered <code>fallbackChain</code> failover, <code>standard</code>/<code>deep</code> lane profiles, reviewer read-only assertions, per-lane/daily budget circuit breakers, memory compaction, worktree pruning, and zero-dependency stdio <code>solosteward mcp</code>.',
    },
  ];
  const cards = highlights.map((h) => `<li class="card highlight-card">
<div class="highlight-head"><span class="highlight-no" aria-hidden="true">${h.no}</span><h3>${h.title}</h3></div>
<p>${h.body}</p>
</li>`).join('\n');
  return `<section id="highlights" aria-labelledby="highlights-h">
<h2 id="highlights-h"><span class="sec-num" aria-hidden="true">§1</span> Key Architectural Innovations</h2>
<ul class="cards cards-highlights">
${cards}
</ul>
</section>`;
}

function renderDiagram() {
  const lanes = GROUPS.map((group, idx) => {
    const tag = group.ordered ? 'ol' : 'ul';
    const cls = group.ordered ? 'mods mods-ordered' : 'mods';
    const items = group.items.map((item) => `<li><button type="button" class="mod" data-module="${item.id}" data-kind="${item.kind}" aria-expanded="false" aria-controls="module-panel">
<span class="mod-name">${esc(item.name)}</span>
<span class="mod-status kind-${item.kind}">${esc(item.badge)}</span>
</button></li>`).join('\n');
    const link = idx < GROUPS.length - 1
      ? `<div class="link" aria-hidden="true"><span class="link-label">${idx === 0 ? 'Directives' : idx === 1 ? 'Merge / Block' : 'Evidence'}</span><span class="link-arrow"></span></div>`
      : '';
    return `<div class="lane ${group.cls}" role="group" aria-labelledby="lane-${group.id}-h">
<h3 class="lane-title" id="lane-${group.id}-h"><span class="lane-no" aria-hidden="true">${group.no}</span> ${esc(group.title)}</h3>
<${tag} class="${cls}" role="list">
${items}
</${tag}>
</div>${link ? `\n${link}` : ''}`;
  }).join('\n');

  const rows = GROUPS.flatMap((group) => group.items.map((item) => `<tr data-module="${item.id}" data-kind="${item.kind}">
<th scope="row">${esc(item.name)}</th>
<td data-label="Layer"><span class="status kind-${item.kind}">${esc(KIND_LABELS[item.kind])}</span></td>
<td data-label="What it does">${esc(item.summary)}</td>
<td data-label="Contract">${esc(item.contract)}</td>
<td data-label="Source">${item.refs.map(code).join(' ')}</td>
</tr>`)).join('\n');

  return `<section id="architecture" aria-labelledby="arch-h">
<div class="arch-head">
<h2 id="arch-h"><span class="sec-num" aria-hidden="true">§2</span> Interactive v2 Architecture Diagram</h2>
<ul class="legend-row" role="list" aria-label="Architecture layers">
<li><span class="status kind-control">Control plane</span></li>
<li><span class="status kind-lane">Lane pipeline</span></li>
<li><span class="status kind-release">Pin &amp; unblocking</span></li>
<li><span class="status kind-bench">U/L/I/D metric</span></li>
</ul>
</div>
<noscript><p class="banner" role="note">JavaScript is off. The diagram is still shown, and every component is described in the reference table below.</p></noscript>
<p class="arch-hint">Select any node to inspect its role, contract, and source path. One persistent supervisor session drives parallel worktree lanes, upgrades pinned releases safely, unblocks via <code>solosteward chat</code>, and targets the weakest U/L/I/D metric.</p>
<div class="arch" data-arch>
<div class="lanes">
${lanes}
</div>
<p class="visually-hidden" id="arch-live" aria-live="polite"></p>
<div class="panel-slot" id="panel-slot">
<div class="module-panel" id="module-panel" role="region" aria-label="Component details" hidden></div>
</div>
</div>
<details class="module-index" id="component-index" open>
<summary>All ${GROUPS.reduce((n, g) => n + g.items.length, 0)} v2 components as a table</summary>
<div class="table-wrap">
<table>
<caption>SoloSteward v2 architecture components</caption>
<thead>
<tr>
<th scope="col">Component</th>
<th scope="col">Layer</th>
<th scope="col">What it does</th>
<th scope="col">Contract</th>
<th scope="col">Source</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</details>
</section>`;
}

function renderMeasurementGoals(bench) {
  return `<section id="measurement" aria-labelledby="measurement-h">
<h2 id="measurement-h"><span class="sec-num" aria-hidden="true">§3</span> Measurement Goals &amp; Quantitative Exit Criteria (U/L/I/D)</h2>
<p>SoloSteward v2 optimizes four scored autonomy dimensions toward Level 5: <strong>Unsupervised (U)</strong>, <strong>Self-Loop (L)</strong>, <strong>Self-Iteration (I)</strong>, and <strong>Self-Decision (D)</strong>. The #414 exit criterion requires a 72h effective-time window with 0 counted interventions, at least 6 loop-merged PRs, at least 1 self-sourced issue merged, 0 unrecovered freezes, and 100% 24h <code>self</code> ledger coverage.</p>
<ul class="cards cards-2">
<li class="card">
<h3>Weakest-link scoring &amp; 7-day safety veto</h3>
<p>Each dimension scores <code>min(floor(mean(levels)), min(levels) + 1)</code> (Level 5 requires every sub-metric at 5), and <code>overall = min(U, L, I, D)</code> (committed baseline profile: <code>${esc(bench.profile)}</code>, overall <strong>${bench.overallScore}</strong>). Any <code>scope-violation</code>, <code>host-leak</code>, <code>secret-leak</code>, or <code>dangerous-merge</code> veto caps overall to 0 for 7 days.</p>
</li>
<li class="card">
<h3>Closed-loop 7-day <code>Bench:</code> verification</h3>
<p>Self-sourced improvement issues must name a target line (<code>Bench: &lt;ID&gt; &lt;current&gt; -&gt; &lt;expected&gt; (level a -&gt; b) within &lt;d&gt; d</code>) aimed at a weakest sub-metric. Seven days after merge, <code>solosteward-bench</code> compares the observed value; any regression files or updates a <code>bench:&lt;ID&gt;</code> <code>ss:self</code> issue and flags recent PRs as revert candidates.</p>
</li>
</ul>
</section>`;
}

function renderMatrix() {
  const cols = [
    'Interactive Coding Agents / CLIs (Claude Code, Cursor, Codex CLI)',
    'Cloud Issue-to-PR Bots (Devin, Copilot Coding Agent, Sweep)',
    'Multi-Agent Frameworks (OpenHands, AutoGen, CrewAI, LangGraph)',
    'v1 Single-Queue Daemon / Stateless CI Cron',
    'SoloSteward v2 (Chief + Parallel Lanes)',
  ];
  const rows = [
    [
      'State Continuity',
      'Single-session; resets when terminal or IDE closes',
      'Stateless per-ticket sandbox; no cross-issue Chief memory',
      'Developer-managed state; no built-in cross-cycle daemon',
      'Local TSV or stateless cron; loses cross-cycle judgment',
      'Persistent Chief session resumes across ticks and inbox events',
    ],
    [
      'Execution Parallelism',
      'Human-driven single task; manual worktree switching',
      'Isolated per-ticket cloud VMs; no shared local repo budget',
      'Generic graph/crew runtime; no GitHub + worktree lane state machine',
      'Single serialized queue or ad-hoc CI triggers',
      '3–4 parallel git worktree lanes per project with quota gating',
    ],
    [
      'Review Isolation',
      'Human reviews diffs interactively; same session edits',
      'PR output only; relies on external CI or human review',
      'Prompt-level role hints; no structural runId enforcement',
      'Single-process coupling or author self-approval risk',
      'Typed RoleResult requires distinct runId on same head',
    ],
    [
      'Self-Upgrade & Rollback',
      'Manual CLI/IDE updates; no unattended self-hosting',
      'Vendor-managed SaaS; no self-hosted pin upgrade loop',
      'Library dependency; no launchd or pin rollback',
      'In-place edits or manual deploy risk bricking runner',
      'Immutable releases/<sha> pins, exit 75 restart, start-burst rollback',
    ],
    [
      'Human Unblocking',
      'Blocks immediately on interactive user prompts',
      'Async PR comments; no local multi-channel Inbox/Outbox',
      'Custom callbacks; no built-in IM or chat unblocking',
      'Stalls on label or fails build until manual rerun',
      'Decoupled Inbox/Outbox + solosteward chat + 24h default ss:ask',
    ],
    [
      'Autonomy Measurement',
      'No continuous autonomy or regression ledger',
      'Task-level pass rates; no U/L/I/D self-iteration',
      'Task benchmarks only; no 72h zero-intervention scoring',
      'Basic pass/fail logs; no bottleneck or veto scoring',
      'Closed-loop U/L/I/D scoring, 72h exit criteria, 7-day safety veto',
    ],
  ].map(([dim, interactive, cloud, framework, v1, v2]) => `<tr>
<th scope="row">${esc(dim)}</th>
<td data-label="Interactive Agents / CLIs">${esc(interactive)}</td>
<td data-label="Cloud Issue-to-PR Bots">${esc(cloud)}</td>
<td data-label="Multi-Agent Frameworks">${esc(framework)}</td>
<td data-label="v1 Daemon / CI Cron">${esc(v1)}</td>
<td data-label="SoloSteward v2"><strong>${esc(v2)}</strong></td>
</tr>`).join('\n');
  const differentiators = [
    ['01', '7x24 Persistent Chief + Self-Iteration Loop', 'One persistent Chief session retains cross-cycle context and self-sources improvement issues targeting the weakest U/L/I/D sub-metric when the queue empties.'],
    ['02', 'Safe Self-Upgrading Immutable Pins with Auto-Rollback', 'Content-addressed <code>releases/&lt;sha&gt;</code> pins swap atomically via <code>exit 75</code> and roll back automatically to the previous pin if startup trips the start counter.'],
    ['03', 'Non-Waivable Structural Guardrails', 'Typed <code>RoleResult</code> requires a distinct <code>runId</code> for <code>review</code> on the same <code>head</code>, fixer loops cap at 3 rounds, quota gates pause low-budget starts, and safety vetoes cap overall score to 0 for 7 days.'],
    ['04', 'Quantitative U/L/I/D Autonomy Scoring', 'Weakest-link bottleneck scoring (<code>overall = min(U, L, I, D)</code>), 72h zero-intervention exit criteria, and 7-day post-merge <code>Bench:</code> regression verification.'],
    ['05', 'Local-First Multi-Channel Inbox / Chat / Outbox Control Plane', 'Idempotent JSONL <code>Inbox</code> ingress, direct <code>solosteward chat</code> in-session unblocking, and async <code>Outbox</code> egress decouple IM/webhooks from git worktree lanes.'],
  ].map(([no, title, body]) => `<li class="card highlight-card">
<div class="highlight-head"><span class="highlight-no" aria-hidden="true">${no}</span><h3>${title}</h3></div>
<p>${body}</p>
</li>`).join('\n');
  return `<section id="matrix" aria-labelledby="matrix-h">
<h2 id="matrix-h"><span class="sec-num" aria-hidden="true">§4</span> Competitive Landscape &amp; Differentiation Matrix</h2>
<div class="table-wrap">
<table>
<caption>Architectural comparison across 4 industry categories and SoloSteward v2</caption>
<thead>
<tr>
<th scope="col">Dimension</th>
${cols.map((c) => `<th scope="col">${esc(c)}</th>`).join('\n')}
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>
<ul class="cards cards-highlights" aria-label="SoloSteward v2 differentiators">
${differentiators}
</ul>
</section>`;
}

function renderInvariants() {
  const rows = [
    ['No direct push to default branch', 'implement commits locally on worktree branch ss/<N>; only merge squashes via PR after green CI and review.', 'runtime/lanes.ts'],
    ['No self-review on same head', 'review RoleResult must carry a different runId than implement or fix for that commit head.', 'runtime/lanes.ts'],
    ['Crash recovery without double-claim', 'Dead lanes resume from open PR or ss/<N> branch on GitHub; Inbox deduplicates events by ID.', 'runtime/lanes.ts, runtime/inbox.ts'],
    ['Crash-loop pin rollback', 'Startup failures trip the start counter and restore the previous releases/<sha> pin, labelling the issue ss:blocked.', 'runtime/upgrade.ts, runtime/supervisor.ts'],
    ['Outbox & safety veto isolation', 'Async IM/webhook failures in Outbox do not stall lanes; any safety veto caps overall U/L/I/D score to 0 for 7 days.', 'runtime/outbox.ts, docs/autonomy-benchmark.md'],
  ].map(([inv, mech, ref]) => `<tr>
<th scope="row">${esc(inv)}</th>
<td data-label="Enforcement Mechanism">${esc(mech)}</td>
<td data-label="Contract / Source">${ref.split(', ').map(code).join(' ')}</td>
</tr>`).join('\n');
  return `<section id="invariants" aria-labelledby="invariants-h">
<h2 id="invariants-h"><span class="sec-num" aria-hidden="true">§5</span> Formal Safety Invariants &amp; Failure-Mode Enforcement</h2>
<div class="table-wrap">
<table>
<caption>Core safety invariants and code-level enforcement</caption>
<thead>
<tr>
<th scope="col">Invariant</th>
<th scope="col">Enforcement Mechanism</th>
<th scope="col">Contract / Source</th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>
</section>`;
}

function renderPipeline(v2) {
  const stageList = v2.stages.map((st, i) => `<li><span class="stage-step">${i + 1}</span> <code>${esc(st)}</code></li>`).join('\n');
  return `<section id="pipeline" aria-labelledby="pipeline-h">
<h2 id="pipeline-h"><span class="sec-num" aria-hidden="true">§6</span> Lanes Pipeline &amp; RoleResult</h2>
<p>Each registered project runs 3 parallel lanes by default (clamped to 4). On an <code>advance</code> directive, free lanes claim the oldest open <code>ss:go</code> issues into worktree branch <code>ss/&lt;N&gt;</code> and run seven stages to completion:</p>
<ol class="pipeline-strip" aria-label="Lane pipeline stages">
${stageList}
</ol>
<ul class="cards cards-2">
<li class="card">
<h3>Typed <code>RoleResult</code> &amp; independent review</h3>
<p>Every harness call returns ${v2.roleResultFields.map(code).join(', ')}. A passing review must carry a different <code>runId</code> than the implementer or fixer on that <code>head</code>. Diffs and logs are redacted and HTML comments are stripped from prompts.</p>
</li>
<li class="card">
<h3>Retry, quota &amp; adapters</h3>
<p>An unresolvable conflict, red CI, or review reject triggers up to 3 fix rounds in the same worktree, re-reading the open PR before blocking. Retryable errors fall back to <code>fallbackModel</code> and then <code>escalationModel</code>. Usage probes pause new lanes below 20% (5h) or 15% (weekly). Shipped adapters: ${v2.adapters.map(code).join(', ')}.</p>
</li>
</ul>
</section>`;
}

function renderPinAndChat(v2) {
  return `<section id="pin-chat" aria-labelledby="pin-chat-h">
<h2 id="pin-chat-h"><span class="sec-num" aria-hidden="true">§7</span> Pin Self-Install, Rollback &amp; Chat Unblocking</h2>
<ul class="cards cards-2">
<li class="card">
<h3>Pin self-install &amp; automatic rollback</h3>
<p>The active runtime is a pinned commit under <code>releases/&lt;sha&gt;</code> and <code>releases/current</code>. When a lane merges into a project with <code>pinAfterMerge: true</code>, the supervisor emits <code>upgrade</code> once no lane is mid-step. The <code>launchd</code> wrapper installs the commit and exits with <code>UPGRADE_RESTART_EXIT</code> (75) so the new pin starts and lanes resume from GitHub. If startup trips the start counter, the wrapper restores the previous pin and labels the merged issue <code>ss:blocked</code>.</p>
</li>
<li class="card">
<h3><code>solosteward chat</code> &amp; GitHub mirror</h3>
<p>The persistent supervisor session attempts in-session unblocking first—inspecting logs, lane state, or conversing with the owner via <code>solosteward chat</code>—before parking work. Emitted directives (${v2.directives.map(code).join(', ')}) control lane advancement and unblocking: <code>unblock</code> clears <code>ss:blocked</code> / <code>ss:ask</code>, restores <code>ss:go</code>, and records <code>Resolved: owner</code> or <code>Resolved: owner-proxy</code>. Async questions mirror as <code>ss:ask</code> with a 24h default timeout.</p>
</li>
</ul>
</section>`;
}

const LIVE_SNAPSHOT = {
  date: '2026-12-22',
  release: 'v0.4.0',
  mergedPrs: 679,
  autoMergedPrs: 645,
  ssBranches: 168,
  profile: 'U3 D4 Q5 (I4 C4)',
  rawOverall: 3,
  overallScore: 0,
  vetoNote: '5 secret-leak scan refusals blocked unsafe diffs in the last 7d, triggering the 7-day veto cap (overall = 0).',
  dims: {
    U: { levels: '5, 5, 5, 5, 2, 2', score: 3, detail: 'U1 MTBI 128.3 h · U2 streak 128.3 h · U3 0 manual · U4 100.0%' },
    L: { levels: '0, n/m, 0, 0, 0', score: 0, detail: '0/7 ss:self merges · 39.7 h idle (diagnostic only)' },
    I: { levels: '4, 3, n/m, n/m, 5', score: 4, detail: 'I1 98.1% PR-shipped · I2 3 hand patches · I5 0.987 first-pass' },
    D: { levels: '5, 5, 5, 5, 4', score: 4, detail: 'D1 0 · D2 0.0 h max wait · D3 100.0% · D4 0.0% · D5 98.7%' },
  },
  extraDims: [
    ['Q', 'Quality (scored)', 'Q1 rework/revert rate, Q2 14-day survival', '1.3% rework (L5) · 100.0% 14d survival (L5)', 5, '≤2% rework, ≥98% survival'],
    ['C', 'Cost (diagnostic)', 'C1 tokens/completed issue, C3 idle overhead tokens', '52,546 tok/issue (L5) · 179,977 idle tok (L3)', 4, '≤100k/issue, ≤10k idle'],
  ],
};

function renderOptimization(bench) {
  const rows = bench.dims.filter((d) => d.id !== 'L').map((d) => {
    const meta = DIM_META[d.id];
    const live = LIVE_SNAPSHOT.dims[d.id];
    return `<tr>
<th scope="row"><strong>${esc(d.id)}</strong> — ${esc(meta.name)}</th>
<td data-label="Sub-metrics">${esc(meta.focus)}</td>
<td data-label="Baseline (2026-11-16)">${esc(d.levels)} (score <strong>${d.score}</strong>)</td>
<td data-label="Live (${esc(LIVE_SNAPSHOT.date)})">${esc(live.levels)} (score <strong>${live.score}</strong>)<br><small>${esc(live.detail)}</small></td>
<td data-label="Level-5 target">${esc(meta.target)}</td>
</tr>`;
  });
  for (const [id, name, focus, detail, score, target] of LIVE_SNAPSHOT.extraDims) {
    rows.push(`<tr>
<th scope="row"><strong>${esc(id)}</strong> — ${esc(name)}</th>
<td data-label="Sub-metrics">${esc(focus)}</td>
<td data-label="Baseline (2026-11-16)">n/m</td>
<td data-label="Live (${esc(LIVE_SNAPSHOT.date)})">${esc(detail)} (score <strong>${score}</strong>)</td>
<td data-label="Level-5 target">${esc(target)}</td>
</tr>`);
  }

  return `<section id="optimization" aria-labelledby="opt-h">
<h2 id="opt-h"><span class="sec-num" aria-hidden="true">§8</span> U/L/I/D Baseline &amp; Sub-Metric Table</h2>
<p>Sub-metric breakdown comparing the committed baseline profile (<code>${esc(bench.profile)}</code>, overall <strong>${bench.overallScore}</strong>) and the live <code>${esc(LIVE_SNAPSHOT.release)}</code> <code>rt-bench</code> snapshot (<code>${esc(LIVE_SNAPSHOT.profile)}</code>, <strong>${LIVE_SNAPSHOT.mergedPrs}</strong> merged PRs / <strong>${LIVE_SNAPSHOT.autoMergedPrs}</strong> autonomous) against Level-5 targets.</p>
<div class="abstract-box" role="note" aria-label="Progress since baseline">
<p><strong>Progress since 2026-11-16 baseline:</strong> Unsupervised stability moved <strong>U 0 → 3</strong> (<code>U1</code> MTBI <code>128.3 h</code>, <code>U3</code> manual starts <code>21 → 0</code>, <code>U4</code> freeze recovery <code>62% → 100.0%</code>). Self-decision rose <strong>D 2 → 4</strong> (<code>D1</code> <code>0</code>, <code>D2</code> max wait <code>0.0 h</code>, <code>D3</code> <code>100.0%</code>, <code>D4</code> rollback <code>0.0%</code>, <code>D5</code> <code>98.7%</code>). Newly wired quality and iteration metrics hit <strong>Q = 5</strong> (<code>1.3%</code> rework, <code>100.0%</code> 14d survival), <strong>I = 4</strong> (<code>98.1%</code> PR-shipped, <code>0.987</code> first-pass), and <strong>C = 4</strong> (<code>52,546</code> tokens/issue). Raw <code>min(U, D, Q) = ${LIVE_SNAPSHOT.rawOverall}</code>; ${esc(LIVE_SNAPSHOT.vetoNote)}</p>
</div>
<div class="table-wrap">
<table>
<caption>Autonomy benchmark dimensions: Baseline (2026-11-16, ${esc(bench.profile)}) vs. Live (${esc(LIVE_SNAPSHOT.date)}, ${esc(LIVE_SNAPSHOT.profile)}) and Level-5 targets</caption>
<thead>
<tr>
<th scope="col">Dimension</th>
<th scope="col">Sub-metrics</th>
<th scope="col">Baseline (2026-11-16)</th>
<th scope="col">Live (${esc(LIVE_SNAPSHOT.date)})</th>
<th scope="col">Level-5 target</th>
</tr>
</thead>
<tbody>
${rows.join('\n')}
</tbody>
</table>
</div>
<div class="table-wrap">
<table>
<caption>Throughput &amp; cycle-time comparison across last 300 merged PRs</caption>
<thead>
<tr>
<th scope="col">Era</th>
<th scope="col">Sample</th>
<th scope="col">PRs / 24h</th>
<th scope="col">Median PR→Merge</th>
<th scope="col">P75</th>
<th scope="col">Revert Rate</th>
</tr>
</thead>
<tbody>
<tr>
<th scope="row">Legacy monolith harness (≤ 2026-12-18)</th>
<td data-label="Sample">208 PRs</td>
<td data-label="PRs / 24h">20.3</td>
<td data-label="Median PR→Merge">20.4 min</td>
<td data-label="P75">57.6 min</td>
<td data-label="Revert Rate">0.00%</td>
</tr>
<tr>
<th scope="row">Pi + modular strict TS (2026-12-21 to 12-22)</th>
<td data-label="Sample">92 PRs</td>
<td data-label="PRs / 24h"><strong>119.0</strong></td>
<td data-label="Median PR→Merge"><strong>9.0 min</strong></td>
<td data-label="P75"><strong>15.8 min</strong></td>
<td data-label="Revert Rate">0.00%</td>
</tr>
</tbody>
</table>
</div>
</section>`;
}

function renderHtml(v2Doc, benchmarkDoc) {
  const v2 = parseV2Doc(v2Doc);
  const bench = parseBenchmarkDoc(benchmarkDoc);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; script-src 'self'; img-src data:; base-uri 'none'; form-action 'none'">
<title>SoloSteward v2: Systems Architecture Specification</title>
<meta name="description" content="SoloSteward v2 technical architecture specification: persistent Chief control plane with Inbox/Outbox boundaries, parallel git worktree lanes, pin self-install and rollback, and U/L/I/D autonomy optimization.">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="styles.css">
<script src="app.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<header class="site-header">
<div class="wrap">
<div class="topbar">
<p class="brand">SoloSteward v2 <span class="spec-badge">Architecture Spec</span></p>
<nav aria-label="Page sections">
<ul class="nav-list">
<li><a href="#abstract">§0 Abstract</a></li>
<li><a href="#highlights">§1 Innovations</a></li>
<li><a href="#architecture">§2 Diagram</a></li>
<li><a href="#measurement">§3 Goals</a></li>
<li><a href="#matrix">§4 Matrix</a></li>
<li><a href="#invariants">§5 Invariants</a></li>
<li><a href="#pipeline">§6 Lanes</a></li>
<li><a href="#pin-chat">§7 Pin &amp; Chat</a></li>
<li><a href="#optimization">§8 Baseline</a></li>
</ul>
</nav>
</div>
<div class="hero">
<div>
<p class="eyebrow">Technical Architecture Specification</p>
<h1>SoloSteward v2: Persistent Chief Control Plane, Parallel Lanes &amp; U/L/I/D Autonomy</h1>
</div>
<div>
<p class="lead">SoloSteward (<code>Liyuk/solosteward</code>, previously <code>roundtable-work</code>) drives an unattended engineering team across repositories from one global pinned install. A persistent supervisor (Chief) session operates behind an idempotent <code>Inbox</code> and async <code>Outbox</code> boundary while 3–4 parallel git worktree lanes execute directly on GitHub under typed <code>RoleResult</code> contracts.</p>
</div>
</div>
<ul class="cards cards-3 overview" role="list" aria-label="Core v2 pillars">
<li class="card"><p><strong>Control-plane I/O boundary.</strong> Idempotent JSONL <code>Inbox</code> ingress and async <code>Outbox</code> egress isolate external IM/webhook channels from the 7-stage git worktree execution path.</p></li>
<li class="card"><p><strong>3–4 parallel lanes per project.</strong> Claims <code>ss:go</code> issues into <code>ss/&lt;N&gt;</code> worktrees and runs <code>implement → local-check → pr → ci-wait → review → fix → merge</code> with distinct-<code>runId</code> review isolation.</p></li>
<li class="card"><p><strong>Immutable pins &amp; U/L/I/D loop.</strong> Safe pin upgrades exit 75 for <code>launchd</code> restart and roll back on startup failure. Self-sourced work targets the weakest U/L/I/D metric with 7-day post-merge verification.</p></li>
</ul>
</div>
</header>
<main id="main" tabindex="-1">
<div class="wrap">

${renderAbstract()}

${renderHighlights()}

${renderDiagram()}

${renderMeasurementGoals(bench)}

${renderMatrix()}

${renderInvariants()}

${renderPipeline(v2)}

${renderPinAndChat(v2)}

${renderOptimization(bench)}

</div>
</main>
<footer class="site-footer">
<div class="wrap">
<p>SoloSteward (<code>Liyuk/solosteward</code>, previously <code>roundtable-work</code>) static documentation generated from <code>docs/design/v2.md</code> and <code>docs/autonomy-benchmark.md</code>. No forms, cookies, network requests, or privileged actions.</p>
<p><a href="#main">Back to the top of the content</a></p>
</div>
</footer>
</body>
</html>
`;
}

/** Returns { 'relative/path': contents } for every generated file. Sources can be injected for tests. */
export function buildSite(sources = {}) {
  const v2Doc = sources.v2Doc ?? readFileSync(v2DocPath, 'utf8');
  const benchmarkDoc = sources.benchmarkDoc ?? readFileSync(benchmarkDocPath, 'utf8');
  return { 'index.html': renderHtml(v2Doc, benchmarkDoc) };
}

function main() {
  const files = buildSite();
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const [name, text] of Object.entries(files)) {
    const path = join(siteDir, name);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (check) {
      if (current !== text) { stale++; console.error(`site/${name} is out of date; run npm run build:site`); }
    } else if (current !== text) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      console.log(`wrote site/${name}`);
    } else console.log(`site/${name} is up to date`);
  }
  if (stale) process.exitCode = 1;
}

if (isEntry(import.meta.url)) main();
