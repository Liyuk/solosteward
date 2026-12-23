/** Merge tiers, action journal, and idempotent squash — D9. */
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { issueBranchName, type Settings } from './pipeline.ts';
import {
  implementerRunId,
  reviewJournalId,
  reviewPassesMergeGate,
} from './pipeline.ts';
import {
  bodyHasField,
  defaultBranchPhase as intakeDefaultBranchPhase,
  failureSignature,
  issueHasLabel,
  mergeTier,
  pathMatches,
  parseRequirementNumber,
  parseTestField,
  releaseClaimsForIssue,
  stripHtmlComments,
  usageCapSpent,
  type ForgeClient,
  type SuiteFailure,
} from './intake.ts';
import { openInbox, readJsonlJournal, type InboxRow } from './inbox.ts';
import { runJournalStep, usageShouldPause } from './pipeline.ts';

export const ACTIONS_FILE = 'actions.jsonl';

export const ACTION_KIND = {
  merge: 'merge',
  acceptRound: 'accept_round',
} as const;

export function mergeActionBody(issue: number, pull: number): Record<string, unknown> {
  return { issue, pull };
}

export function acceptRoundActionBody(requirement: number, round: number): Record<string, unknown> {
  return { requirement, round };
}

export type MergeTierName = 'auto-silent' | 'auto-notify' | 'approve-first';

export interface ForgePullRequest {
  number: number;
  headSha: string;
  headRef: string;
  draft: boolean;
  merged: boolean;
  body: string;
  mergeable?: string;
  mergeStateStatus?: string;
}

export interface ForgeCheckRun {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
  runId?: string;
  jobId?: string;
  workflowRunId?: string;
  runnerName?: string | null;
  stepsCount?: number;
}

export interface CompletionForge extends ForgeClient {
  getPullRequest(number: number): Promise<ForgePullRequest | null>;
  getPullRequestDiff(number: number): Promise<string>;
  listPullRequestFiles(number: number): Promise<string[]>;
  listCheckRuns(headSha: string): Promise<ForgeCheckRun[]>;
  listDefaultBranchCheckRuns(): Promise<ForgeCheckRun[]>;
  isDefaultBranchGreen(): Promise<boolean>;
  isPullRequestMerged(number: number): Promise<boolean>;
  squashMerge(number: number, expectedHead: string): Promise<void>;
  fileExistsOnDefaultBranch(path: string): Promise<boolean>;
  defaultBranchContains(commit: string): Promise<boolean>;
  getSquashCommitSha(pull: number, head: string): Promise<string | null>;
  prepareRevertBranch(mergeSha: string): Promise<{ branch: string; headSha: string }>;
  rerunWorkflowRun(runId: string): Promise<void>;
  getFailedCheckLog(runId: string): Promise<string>;
  listChildIssues(requirement: number): Promise<readonly { number: number; open: boolean }[]>;
  closeIssue(number: number): Promise<void>;
  createIssue(input: {
    title: string;
    body: string;
    labels: readonly string[];
  }): Promise<{ number: number }>;
  addLabels(number: number, labels: readonly string[]): Promise<void>;
}

export type SecretScanInput = { paths: readonly string[]; diff: string };
export type SecretScan = (input: SecretScanInput) => Promise<boolean>;

export interface CompletionDeps {
  workspace: string;
  settings: Settings;
  forge: CompletionForge;
  scanSecrets: SecretScan;
  requirementIssue?: number;
  enqueueComment?(issue: number, body: string): Promise<void>;
  enqueueNotice?(issue: number, body: string): Promise<void>;
}

export interface SuiteRunResult {
  exitCode: number;
  failures: SuiteFailure[];
}

export interface SuiteRunner {
  run(command: string, timeoutMs: number): Promise<SuiteRunResult>;
}

export interface AcceptanceDeps extends CompletionDeps {
  suiteRunner: SuiteRunner;
  usageSpent?: () => number;
  usagePercent?: () => Promise<number | null>;
}

export type AcceptanceOutcome = 'idle' | 'pending' | 'closed' | 'fix-filed' | 'question';

type ActionLine =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'state'; id: string; state: string; at: number };

function actionsPath(root: string): string {
  return join(root, '.roundtable', 'state', ACTIONS_FILE);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseActionLine(slice: Buffer): ActionLine {
  const raw: unknown = JSON.parse(slice.toString('utf8'));
  if (!isPlainObject(raw)) {
    throw new TypeError('action record must be a plain object');
  }
  if (raw.type === 'row') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('action row id must be a non-empty string');
    }
    if (!isNonEmptyString(raw.kind)) {
      throw new TypeError('action row kind must be a non-empty string');
    }
    if (!isPlainObject(raw.body)) {
      throw new TypeError('action row body must be a plain object');
    }
    if (!isFiniteNumber(raw.at)) {
      throw new TypeError('action row at must be a finite number');
    }
    return { type: 'row', id: raw.id, kind: raw.kind, body: raw.body, at: raw.at };
  }
  if (raw.type === 'state') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('action state id must be a non-empty string');
    }
    if (!isNonEmptyString(raw.state)) {
      throw new TypeError('action state must be a non-empty string');
    }
    if (!isFiniteNumber(raw.at)) {
      throw new TypeError('action state at must be a finite number');
    }
    return { type: 'state', id: raw.id, state: raw.state, at: raw.at };
  }
  throw new TypeError(`unknown action record type: ${String(raw.type)}`);
}

export function openActions(root: string) {
  const file = actionsPath(root);
  const rows = new Map<string, { id: string; kind: string; body: Record<string, unknown> }>();
  const states = new Map<string, string>();

  for (const line of readJsonlJournal(file, parseActionLine)) {
    if (line.type === 'row') {
      if (!rows.has(line.id)) {
        rows.set(line.id, { id: line.id, kind: line.kind, body: line.body });
      }
    } else {
      states.set(line.id, line.state);
    }
  }

  const appendLine = (record: ActionLine) => {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  const cloneRow = (entry: { id: string; kind: string; body: Record<string, unknown> }) => ({
    id: entry.id,
    kind: entry.kind,
    body: { ...entry.body },
  });

  return {
    rows: () => [...rows.values()].map(cloneRow),
    row: (id: string) => {
      const entry = rows.get(id);
      return entry ? cloneRow(entry) : undefined;
    },
    state: (id: string) => states.get(id),
    append(row: { id: string; kind: string; body: Record<string, unknown> }): boolean {
      if (!isPlainObject(row)) {
        throw new TypeError('row must be a plain object');
      }
      if (!isNonEmptyString(row.id)) {
        throw new TypeError('id must be a non-empty string');
      }
      if (!isNonEmptyString(row.kind)) {
        throw new TypeError('kind must be a non-empty string');
      }
      if (!isPlainObject(row.body)) {
        throw new TypeError('body must be a plain object');
      }
      if (rows.has(row.id)) return false;
      const stored = { id: row.id, kind: row.kind, body: { ...row.body } };
      appendLine({ type: 'row', ...stored, at: Date.now() });
      rows.set(stored.id, stored);
      return true;
    },
    setState(id: string, state: string) {
      if (!isNonEmptyString(id)) {
        throw new TypeError('id must be a non-empty string');
      }
      if (!isNonEmptyString(state)) {
        throw new TypeError('state must be a non-empty string');
      }
      if (states.get(id) === state) return;
      appendLine({ type: 'state', id, state, at: Date.now() });
      states.set(id, state);
    },
    path: file,
  };
}

function normalizeGlobPath(raw: string): string {
  let value = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (value.startsWith('./')) {
    value = value.slice(2);
  }
  return value;
}

function globMatches(pattern: string, filePath: string): boolean {
  const normalizedPattern = normalizeGlobPath(pattern);
  const normalizedFile = normalizeGlobPath(filePath);
  if (normalizedPattern.endsWith('/**')) {
    const prefix = normalizedPattern.slice(0, -3);
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalizedPattern === '**/*.test.*') {
    const base = normalizedFile.split('/').pop() ?? normalizedFile;
    return base.includes('.test.');
  }
  if (normalizedPattern === '**/*.spec.*') {
    const base = normalizedFile.split('/').pop() ?? normalizedFile;
    return base.includes('.spec.');
  }
  return normalizedFile === normalizedPattern;
}

function testGlobMatches(filePath: string, globs: readonly string[]): boolean {
  return globs.some((g) => globMatches(g, filePath));
}

export async function completionTier(
  changedPaths: readonly string[],
  settings: Settings,
  existsOnBase: (path: string) => Promise<boolean>,
): Promise<MergeTierName> {
  const pathTier = mergeTier(changedPaths, settings);
  if (pathTier === 'approve-first') return 'approve-first';
  for (const filePath of changedPaths) {
    if (!testGlobMatches(filePath, settings.merge.testGlobs)) continue;
    if (await existsOnBase(filePath)) return 'approve-first';
  }
  const silentPaths = settings.merge.silentPaths?.length
    ? settings.merge.silentPaths
    : ['docs/**'];
  const allSilent = changedPaths.every((filePath) => (
    silentPaths.some((pattern) => pathMatches(pattern, filePath))
  ));
  return allSilent ? 'auto-silent' : 'auto-notify';
}

function closesIssue(body: string, issueNumber: number): boolean {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) return false;
  return new RegExp(`closes\\s+#${issueNumber}\\b`, 'i').test(body);
}

export function mergeRequiredCheckNames(settings: Settings): string[] {
  const names = settings.merge.requiredChecks.filter((name) => name.trim().length > 0);
  const e2e = settings.e2e.checkName;
  if (e2e.trim().length > 0 && !names.includes(e2e)) names.push(e2e);
  return names;
}

export { type DefaultBranchPhase, defaultBranchPhase } from './intake.ts';

export function requiredChecksPass(checks: ForgeCheckRun[], required: readonly string[]): boolean {
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
      return false;
    }
  }
  return true;
}

export type MergeGateInput = {
  issueNumber: number;
  branch: string;
  pr: ForgePullRequest;
  changedPaths: readonly string[];
  checks: ForgeCheckRun[];
  defaultGreen: boolean;
  secretsClean: boolean;
  reviewRow: InboxRow | undefined;
  implementerId: string | null;
  fixerId: string | null;
  tier: MergeTierName;
  requiredChecks: readonly string[];
};

export function mergeGatesPass(input: MergeGateInput): boolean {
  const {
    issueNumber, branch, pr, checks, defaultGreen, secretsClean,
    reviewRow, implementerId, fixerId, tier, requiredChecks,
  } = input;
  if (pr.draft || pr.merged || pr.headRef !== branch) return false;
  if (!closesIssue(pr.body, issueNumber)) return false;
  if (!requiredChecksPass(checks, requiredChecks)) return false;
  if (!defaultGreen) return false;
  if (!secretsClean) return false;
  if (!reviewPassesMergeGate(reviewRow, implementerId, fixerId)) return false;
  if (tier !== 'auto-silent' && tier !== 'auto-notify') return false;
  return true;
}

export function mergeJournalId(head: string): string {
  return `merge:${head}`;
}

export function approveJournalId(head: string): string {
  return `approve:${head}`;
}

export function revertJournalId(mergeSha: string): string {
  return `revert:${mergeSha}`;
}

export function mergeShaJournalId(head: string): string {
  return `merge_sha:${head}`;
}

export function rerunJournalId(runId: string): string {
  return `rerun:${runId}`;
}

export function redIncidentId(mergeSha: string): string {
  return `red_incident:${mergeSha}`;
}

function settleOpenRedIncidents(actions: ReturnType<typeof openActions>): void {
  for (const row of actions.rows()) {
    if (row.kind !== 'red_incident') continue;
    if (actions.state(row.id) === 'settled') continue;
    actions.setState(row.id, 'settled');
  }
}

function openRedIncident(
  actions: ReturnType<typeof openActions>,
  mergeSha: string,
): void {
  const id = redIncidentId(mergeSha);
  if (!actions.row(id)) {
    actions.append({ id, kind: 'red_incident', body: { mergeSha } });
  }
}

async function unhealedIncidentQuestion(
  deps: CompletionDeps,
  actions: ReturnType<typeof openActions>,
  phase: 'green' | 'pending' | 'red',
): Promise<RedBranchOutcome | null> {
  if (phase !== 'red') return null;
  for (const row of actions.rows()) {
    if (row.kind !== 'red_incident' || actions.state(row.id) === 'settled') continue;
    const mergeSha = row.body.mergeSha;
    if (typeof mergeSha !== 'string') continue;
    const revId = revertJournalId(mergeSha);
    if (actions.state(revId) !== 'settled') continue;
    await postQuestionOnce(
      deps,
      'question:red-default-after-revert',
      'revert_did_not_heal',
      QUESTION_REVERT_UNHEALED,
    );
    return 'question';
  }
  return null;
}

const QUESTION_RED_DEFAULT =
  'SoloSteward: the default branch is red and no squash commit recorded by this process is on the branch. Owner input is required.';

const QUESTION_REVERT_UNHEALED =
  'SoloSteward: the revert pull request merged but the default branch is still red. No further reverts will run until owner input.';

const APPROVE_COMMENT =
  'SoloSteward: this change needs owner approval before merge. The claim slot is released for the next issue.';

async function secretsClean(
  deps: CompletionDeps,
  prNumber: number,
  paths: readonly string[],
): Promise<boolean> {
  try {
    const diff = await deps.forge.getPullRequestDiff(prNumber);
    return await deps.scanSecrets({ paths, diff });
  } catch {
    return false;
  }
}

async function readMergeSnapshot(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<MergeGateInput | null> {
  const branch = issueBranchName(issueNumber);
  const found = await deps.forge.findPullRequestForBranch(branch);
  if (!found) return null;
  const pr = await deps.forge.getPullRequest(found.number);
  if (!pr) return null;
  const head = pr.headSha;
  const changedPaths = await deps.forge.listPullRequestFiles(pr.number);
  const checks = await deps.forge.listCheckRuns(head);
  const defaultGreen = await deps.forge.isDefaultBranchGreen();
  const inbox = openInbox(deps.workspace);
  const reviewRow = inbox.row(reviewJournalId(head));
  const tier = await completionTier(
    changedPaths,
    deps.settings,
    (path) => deps.forge.fileExistsOnDefaultBranch(path),
  );
  const fixerId = latestFixerRunId(inbox, issueNumber);
  return {
    issueNumber,
    branch,
    pr,
    changedPaths,
    checks,
    defaultGreen,
    secretsClean: await secretsClean(deps, pr.number, changedPaths),
    reviewRow,
    implementerId: implementerRunId(inbox, issueNumber),
    fixerId,
    tier,
    requiredChecks: mergeRequiredCheckNames(deps.settings),
  };
}

function latestFixerRunId(inbox: ReturnType<typeof openInbox>, issueNumber: number): string | null {
  const rows = inbox.rows();
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const legacy = row.id === `fixer:run:${issueNumber}`;
    if (row.kind !== 'fixer_run' && !legacy) continue;
    if (!legacy && row.body.issue !== issueNumber) continue;
    if (typeof row.body.runId === 'string' && row.body.runId.length > 0) return row.body.runId;
  }
  return null;
}

function releaseClaim(workspace: string, issueNumber: number): void {
  releaseClaimsForIssue(openInbox(workspace), issueNumber);
}

async function squashIfHeadMatches(
  forge: CompletionForge,
  prNumber: number,
  expectedHead: string,
): Promise<boolean> {
  const live = await forge.getPullRequest(prNumber);
  if (!live || live.headSha !== expectedHead) return false;
  await forge.squashMerge(prNumber, expectedHead);
  return true;
}

export type CompletionOutcome = 'merged' | 'approve-first' | 'refused';

export async function runCompletionMerge(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<CompletionOutcome> {
  // Refuse only on a red default branch; pending required checks still gate merge via mergeGatesPass.
  const branchChecks = await deps.forge.listDefaultBranchCheckRuns();
  if (intakeDefaultBranchPhase(branchChecks, mergeRequiredCheckNames(deps.settings)) === 'red') {
    return 'refused';
  }
  const snapshot = await readMergeSnapshot(deps, issueNumber);
  if (!snapshot) return 'refused';

  const actions = openActions(deps.workspace);

  if (snapshot.tier === 'approve-first') {
    const approveId = approveJournalId(snapshot.pr.headSha);
    if (!actions.row(approveId)) {
      actions.append({
        id: approveId,
        kind: 'approve',
        body: { issue: issueNumber, head: snapshot.pr.headSha },
      });
      const notify = deps.enqueueComment ?? ((n, b) => deps.forge.addComment(n, b));
      await notify(issueNumber, APPROVE_COMMENT);
    }
    releaseClaim(deps.workspace, issueNumber);
    return 'approve-first';
  }

  const mergeId = mergeJournalId(snapshot.pr.headSha);
  const mergeRow = actions.row(mergeId);
  const pendingMerge = !(await deps.forge.isPullRequestMerged(snapshot.pr.number));

  if (pendingMerge && !mergeGatesPass(snapshot)) return 'refused';
  if (!pendingMerge && !mergeRow) return 'refused';

  if (pendingMerge) {
    const fresh = await readMergeSnapshot(deps, issueNumber);
    if (!fresh || !mergeGatesPass(fresh)) return 'refused';
    const head = fresh.pr.headSha;
    if (!actions.row(mergeId)) {
      actions.append({
        id: mergeId,
        kind: 'merge',
        body: { issue: issueNumber, head, pull: fresh.pr.number, tier: fresh.tier },
      });
    }
    const again = await readMergeSnapshot(deps, issueNumber);
    if (!again || !mergeGatesPass(again)) return 'refused';
    if (!(await deps.forge.isPullRequestMerged(again.pr.number))) {
      const ok = await squashIfHeadMatches(deps.forge, again.pr.number, again.pr.headSha);
      if (!ok) return 'refused';
      await recordSquashSha(deps, actions, head, again.pr.number);
    }
  }

  const recorded = actions.row(mergeId);
  const tier = (typeof recorded?.body?.tier === 'string'
    ? recorded.body.tier
    : snapshot.tier) as MergeTierName;
  if (tier === 'auto-notify') {
    if (actions.state(mergeId) !== 'executed_pending_confirmation') {
      actions.setState(mergeId, 'executed_pending_confirmation');
      const notice = deps.enqueueNotice ?? ((n, b) => deps.forge.addComment(n, b));
      await notice(issueNumber, 'SoloSteward: merge completed; pending owner confirmation.');
    }
  } else if (actions.state(mergeId) !== 'settled') {
    actions.setState(mergeId, 'settled');
  }
  releaseClaim(deps.workspace, issueNumber);
  return 'merged';
}

async function recordSquashSha(
  deps: CompletionDeps,
  actions: ReturnType<typeof openActions>,
  head: string,
  pull: number,
): Promise<void> {
  const mergeSha = await deps.forge.getSquashCommitSha(pull, head);
  if (!mergeSha || actions.row(mergeShaJournalId(head))) return;
  actions.append({
    id: mergeShaJournalId(head),
    kind: 'merge_sha',
    body: { head, mergeSha, pull },
  });
}

export function isCancelledOnlyRed(
  checks: ForgeCheckRun[],
  required: readonly string[],
): boolean {
  if (required.length === 0) return false;
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'cancelled') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
      return false;
    }
  }
  return true;
}

type AttributedMerge = {
  head: string;
  mergeSha: string;
  pull: number;
  issue: number;
};

async function findLatestAttributedMerge(
  actions: ReturnType<typeof openActions>,
  forge: CompletionForge,
): Promise<AttributedMerge | null> {
  const shaRows = actions.rows().filter((row) => row.kind === 'merge_sha');
  for (let i = shaRows.length - 1; i >= 0; i -= 1) {
    const shaRow = shaRows[i];
    const head = shaRow.body.head;
    const mergeSha = shaRow.body.mergeSha;
    const pull = shaRow.body.pull;
    if (typeof head !== 'string' || typeof mergeSha !== 'string' || typeof pull !== 'number') {
      continue;
    }
    if (!(await forge.defaultBranchContains(mergeSha))) continue;
    if (actions.state(revertJournalId(mergeSha)) === 'settled') continue;
    const mergeRow = actions.row(mergeJournalId(head));
    const issue = mergeRow?.body?.issue;
    if (typeof issue !== 'number') continue;
    return { head, mergeSha, pull, issue };
  }
  return null;
}

function releaseRevertClaims(workspace: string): void {
  const inbox = openInbox(workspace);
  for (const row of inbox.rows()) {
    if (row.kind === 'claim' && row.id.startsWith('claim:revert:') && !inbox.applied(row.id)) {
      inbox.markApplied(row.id);
    }
  }
}

async function postQuestionOnce(
  deps: CompletionDeps,
  id: string,
  reason: string,
  body: string,
): Promise<void> {
  const inbox = openInbox(deps.workspace);
  if (inbox.row(id)) return;
  inbox.append({ id, kind: 'question', body: { reason } });
  const issue = deps.requirementIssue;
  if (issue == null) return;
  const notify = deps.enqueueComment ?? ((n, b) => deps.forge.addComment(n, b));
  await notify(issue, body);
}

export type RedBranchOutcome = 'green' | 'reran' | 'reverting' | 'reverted' | 'question' | 'pending';

async function finishAfterRevertMerge(
  deps: CompletionDeps,
  revId: string,
  required: readonly string[],
  actions: ReturnType<typeof openActions>,
): Promise<RedBranchOutcome> {
  if (actions.state(revId) !== 'settled') actions.setState(revId, 'settled');
  const phase = intakeDefaultBranchPhase(await deps.forge.listDefaultBranchCheckRuns(), required);
  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(deps.workspace);
    return 'green';
  }
  if (phase === 'red') {
    await postQuestionOnce(
      deps,
      'question:red-default-after-revert',
      'revert_did_not_heal',
      QUESTION_REVERT_UNHEALED,
    );
    return 'question';
  }
  return 'pending';
}

export async function runRedDefaultBranchRevert(deps: CompletionDeps): Promise<RedBranchOutcome> {
  const required = mergeRequiredCheckNames(deps.settings);
  const defaultChecks = await deps.forge.listDefaultBranchCheckRuns();
  const phase = intakeDefaultBranchPhase(defaultChecks, required);
  const actions = openActions(deps.workspace);

  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(deps.workspace);
    return 'green';
  }

  const unhealed = await unhealedIncidentQuestion(deps, actions, phase);
  if (unhealed) return unhealed;

  if (phase === 'pending') {
    if (isCancelledOnlyRed(defaultChecks, required)) {
      for (const run of defaultChecks) {
        if (!run.runId || !required.includes(run.name)) continue;
        const id = rerunJournalId(run.runId);
        if (actions.row(id)) continue;
        actions.append({ id, kind: 'rerun', body: { runId: run.runId, check: run.name } });
        await deps.forge.rerunWorkflowRun(run.runId);
        return 'reran';
      }
    }
    return 'pending';
  }

  const attributed = await findLatestAttributedMerge(actions, deps.forge);
  if (!attributed) {
    await postQuestionOnce(deps, 'question:red-default', 'unattributed_red_default', QUESTION_RED_DEFAULT);
    return 'question';
  }

  const { mergeSha } = attributed;
  openRedIncident(actions, mergeSha);
  const revId = revertJournalId(mergeSha);
  const inbox = openInbox(deps.workspace);
  const revertClaim = `claim:revert:${mergeSha}`;
  if (!inbox.row(revertClaim)) {
    inbox.append({ id: revertClaim, kind: 'claim', body: { revert: mergeSha } });
  }

  const suffix = `revert-${mergeSha.slice(0, 7)}`;
  const [expectedBranch, legacyBranch] = [`ss/${suffix}`, `rt/${suffix}`];
  let revertPr = (await deps.forge.findPullRequestForBranch(expectedBranch)) ?? (await deps.forge.findPullRequestForBranch(legacyBranch));
  const journalBeforeOpen = actions.row(revId);

  if (!revertPr) {
    if (!journalBeforeOpen) {
      actions.append({
        id: revId,
        kind: 'revert',
        body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue },
      });
    }
    const prepared = await deps.forge.prepareRevertBranch(mergeSha);
    if (prepared.branch !== expectedBranch && prepared.branch !== legacyBranch) throw new Error('prepareRevertBranch returned unexpected branch name');
    await deps.forge.createPullRequest({
      branch: prepared.branch,
      title: `Revert ${mergeSha.slice(0, 7)} after red default branch`,
      body: `Reverts recorded merge commit ${mergeSha}.`,
    });
    revertPr = await deps.forge.findPullRequestForBranch(prepared.branch);
  } else if (!journalBeforeOpen) {
    actions.append({
      id: revId,
      kind: 'revert',
      body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue, pull: revertPr.number },
    });
  }

  if (!revertPr) return 'pending';

  const live = await deps.forge.getPullRequest(revertPr.number);
  if (!live || live.merged) {
    return finishAfterRevertMerge(deps, revId, required, actions);
  }

  const headChecks = await deps.forge.listCheckRuns(live.headSha);
  if (!requiredChecksPass(headChecks, required)) return 'pending';

  if (!(await deps.forge.isPullRequestMerged(live.number))) {
    const ok = await squashIfHeadMatches(deps.forge, live.number, live.headSha);
    if (!ok) return 'pending';
  }

  return finishAfterRevertMerge(deps, revId, required, actions);
}

const QUESTION_ACCEPT_CAP =
  'SoloSteward: requirement acceptance exhausted its round or usage budget. Owner input is required.';

export function suiteJournalId(requirement: number, round: number): string {
  return `suite:${requirement}:${round}`;
}

export function acceptRoundJournalId(requirement: number, round: number): string {
  return `round:${requirement}:${round}`;
}

export function acceptFixJournalId(requirement: number, signature: string): string {
  return `fix:${requirement}:${signature}`;
}

function acceptEffectId(requirement: number, round: number): string {
  return `effect:${suiteJournalId(requirement, round)}`;
}

function questionAcceptId(requirement: number): string {
  return `question:accept:${requirement}`;
}

function closeRequirementEffectId(requirement: number): string {
  return `close:requirement:${requirement}`;
}

export function suiteStatePass(): string {
  return 'pass';
}

export function suiteStateFail(signature: string): string {
  return `fail:${signature}`;
}

export function parseSuiteState(state: string | undefined): { exitCode: number; signature: string | null } | null {
  if (!state) return null;
  if (state === 'pass') return { exitCode: 0, signature: null };
  if (state.startsWith('fail:')) {
    const signature = state.slice(5);
    if (signature.trim().length === 0) return null;
    return { exitCode: 1, signature };
  }
  return null;
}

function suiteRowsForRequirement(
  actions: ReturnType<typeof openActions>,
  requirement: number,
): { round: number; suiteId: string }[] {
  return actions
    .rows()
    .filter((row) => row.kind === 'suite' && row.body.requirement === requirement)
    .map((row) => ({ round: row.body.round as number, suiteId: row.id }))
    .filter((row) => Number.isSafeInteger(row.round) && row.round > 0)
    .sort((a, b) => a.round - b.round);
}

type AcceptRoundPlan =
  | { mode: 'run'; round: number }
  | { mode: 'resume'; round: number; result: SuiteRunResult; signature: string | null };

function planAcceptRound(
  actions: ReturnType<typeof openActions>,
  inbox: ReturnType<typeof openInbox>,
  requirement: number,
): AcceptRoundPlan {
  const suites = suiteRowsForRequirement(actions, requirement);
  for (const { round, suiteId } of suites) {
    const effectId = acceptEffectId(requirement, round);
    const parsed = parseSuiteState(actions.state(suiteId));
    if (!inbox.applied(effectId)) {
      if (parsed) {
        return {
          mode: 'resume',
          round,
          result: parsed.exitCode === 0
            ? { exitCode: 0, failures: [] }
            : { exitCode: 1, failures: [] },
          signature: parsed.signature,
        };
      }
      return { mode: 'run', round };
    }
    if (parsed && parsed.exitCode !== 0 && parsed.signature) {
      const fixId = acceptFixJournalId(requirement, parsed.signature);
      if (!inbox.applied(`effect:${fixId}`)) {
        return { mode: 'resume', round, result: { exitCode: 1, failures: [] }, signature: parsed.signature };
      }
    }
  }
  const last = suites[suites.length - 1]?.round ?? 0;
  return { mode: 'run', round: last + 1 };
}

async function childrenFullyClosed(forge: CompletionForge, requirement: number): Promise<boolean> {
  const children = await forge.listChildIssues(requirement);
  return children.length > 0 && children.every((child) => !child.open);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function failureSignatureField(body: string, signature: string): boolean {
  return new RegExp(`^Failure-Signature:\\s*${escapeRegExp(signature)}\\s*$`, 'mi').test(body);
}

async function findFixIssueNumber(
  deps: AcceptanceDeps,
  requirement: number,
  signature: string,
): Promise<number | null> {
  const actions = openActions(deps.workspace);
  const row = actions.row(acceptFixJournalId(requirement, signature));
  const fromJournal = row?.body?.issue;
  if (typeof fromJournal === 'number') return fromJournal;
  const issues = await deps.forge.listOpenIssues();
  for (const issue of issues) {
    const body = stripHtmlComments(issue.body);
    if (!issueHasLabel(issue, 'ss:go') && !issueHasLabel(issue, 'rt:go')) continue;
    if (parseRequirementNumber(body) !== requirement) continue;
    if (failureSignatureField(body, signature)) return issue.number;
  }
  return null;
}

export function acceptanceTestLine(requirementBody: string, settings: Settings): string {
  return parseTestField(requirementBody) ?? settings.e2e.command;
}

function buildFixIssueBody(
  requirement: number,
  testLine: string,
  signature: string,
  failures: SuiteFailure[],
): string {
  const head = failures[0];
  const detail = head?.message ? `${head.name}: ${head.message.split('\n')[0]}` : 'suite failed';
  return [
    `Requirement: #${requirement}`,
    'Expected: requirement suite passes on the default branch',
    `Test: ${testLine}`,
    `Failure-Signature: ${signature}`,
    '',
    `Suite failure: ${detail}`,
  ].join('\n');
}

async function openAcceptFixBlocks(
  forge: CompletionForge,
  actions: ReturnType<typeof openActions>,
  requirement: number,
): Promise<boolean> {
  const open = new Set((await forge.listOpenIssues()).map((issue) => issue.number));
  for (const row of actions.rows()) {
    if (row.kind !== 'accept_fix' || row.body.requirement !== requirement) continue;
    const issueNum = row.body.issue;
    if (typeof issueNum === 'number' && open.has(issueNum)) return true;
  }
  return false;
}

async function postAcceptQuestion(deps: AcceptanceDeps, requirement: number): Promise<void> {
  const qId = questionAcceptId(requirement);
  await postQuestionOnce(deps, qId, 'accept_cap', QUESTION_ACCEPT_CAP);
  await deps.forge.addLabels(requirement, ['ss:ask']);
}

async function usageBudgetSpent(deps: AcceptanceDeps): Promise<boolean> {
  const cap = deps.settings.limits.usageCap;
  if (deps.usageSpent && deps.usageSpent() >= cap) return true;
  if (usageCapSpent(openInbox(deps.workspace), cap)) return true;
  if (deps.usagePercent) {
    return usageShouldPause(await deps.usagePercent(), deps.settings.limits.usagePausePercent);
  }
  return false;
}

export async function runRequirementAcceptance(deps: AcceptanceDeps): Promise<AcceptanceOutcome> {
  const requirement = deps.requirementIssue;
  if (requirement == null) return 'idle';

  const issue = await deps.forge.getIssue(requirement);
  if (!issue || (!issueHasLabel(issue, 'ss:requirement') && !issueHasLabel(issue, 'rt:requirement'))) return 'idle';
  if (issueHasLabel(issue, 'ss:ask') || issueHasLabel(issue, 'rt:ask')) return 'idle';

  const required = mergeRequiredCheckNames(deps.settings);
  const phase = intakeDefaultBranchPhase(await deps.forge.listDefaultBranchCheckRuns(), required);
  if (phase === 'red') return 'pending';
  if (phase !== 'green') return 'pending';
  if (!(await childrenFullyClosed(deps.forge, requirement))) return 'idle';

  const actions = openActions(deps.workspace);
  const inbox = openInbox(deps.workspace);
  if (await openAcceptFixBlocks(deps.forge, actions, requirement)) return 'idle';

  const plan = planAcceptRound(actions, inbox, requirement);
  const round = plan.round;
  const suiteId = suiteJournalId(requirement, round);
  const roundId = acceptRoundJournalId(requirement, round);
  if (!actions.row(suiteId)) {
    actions.append({ id: suiteId, kind: 'suite', body: { requirement, round } });
  }
  if (!actions.row(roundId)) {
    actions.append({ id: roundId, kind: 'accept_round', body: { requirement, round } });
  }

  let runResult: SuiteRunResult = { exitCode: 0, failures: [] };
  let recordedSignature: string | null = plan.mode === 'resume' ? plan.signature : null;

  if (plan.mode === 'resume') {
    runResult = plan.result;
  } else {
    await runJournalStep(
      inbox,
      { id: acceptEffectId(requirement, round), kind: 'suite_run', body: { requirement, round } },
      async () => {
        runResult = await deps.suiteRunner.run(
          deps.settings.e2e.command,
          deps.settings.e2e.timeoutMs,
        );
        if (runResult.exitCode === 0) actions.setState(suiteId, suiteStatePass());
        else actions.setState(suiteId, suiteStateFail(failureSignature(runResult.failures)));
      },
    );
  }

  if (runResult.exitCode === 0) {
    await runJournalStep(
      inbox,
      { id: closeRequirementEffectId(requirement), kind: 'close_requirement', body: { requirement } },
      async () => {
        await deps.forge.closeIssue(requirement);
      },
    );
    return 'closed';
  }

  const cap = deps.settings.limits.acceptanceRounds;
  if (round >= cap || await usageBudgetSpent(deps)) {
    await postAcceptQuestion(deps, requirement);
    return 'question';
  }

  const signature = recordedSignature ?? failureSignature(runResult.failures);
  const testLine = acceptanceTestLine(issue.body, deps.settings);
  const fixId = acceptFixJournalId(requirement, signature);
  await runJournalStep(inbox, { id: `effect:${fixId}`, kind: 'file_fix', body: { requirement, signature } }, async () => {
    let fixIssue = await findFixIssueNumber(deps, requirement, signature);
    if (fixIssue == null) {
      const created = await deps.forge.createIssue({
        title: `Fix requirement #${requirement} suite (${signature.slice(0, 8)})`,
        body: buildFixIssueBody(requirement, testLine, signature, runResult.failures),
        labels: ['ss:go'],
      });
      fixIssue = created.number;
    }
    if (!actions.row(fixId)) {
      actions.append({
        id: fixId,
        kind: 'accept_fix',
        body: { requirement, signature, issue: fixIssue },
      });
    }
  });

  return 'fix-filed';
}