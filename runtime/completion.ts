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

const ACTION_KIND_VALUES = {
  merge: 'merge',
  acceptRound: 'accept_round',
} as const;

// Null prototype so inherited keys (`toString`, `constructor`) cannot resolve as action kinds.
export const ACTION_KIND: typeof ACTION_KIND_VALUES = Object.freeze(
  Object.assign(Object.create(null), ACTION_KIND_VALUES),
);

/** Format an untrusted value without invoking user toString/valueOf or throwing on Symbol. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value == null) return String(value);
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function invalidInput(label: string, value: unknown): Error {
  return new Error(`${label} is invalid (${describe(value)})`);
}

function readOwn(record: object, key: string): { value: unknown; threw: boolean } {
  try {
    if (!Object.hasOwn(record, key)) return { value: undefined, threw: false };
    return { value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { value: undefined, threw: true };
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function requireToken(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw invalidInput(label, value);
  }
  return value;
}

function requirePositiveInt(value: unknown, label: string): number {
  if (!isPositiveSafeInteger(value)) throw invalidInput(label, value);
  return value;
}

export function mergeActionBody(issue: number, pull: number): Record<string, unknown> {
  return { issue: requirePositiveInt(issue, 'issue'), pull: requirePositiveInt(pull, 'pull') };
}

export function acceptRoundActionBody(requirement: number, round: number): Record<string, unknown> {
  return {
    requirement: requirePositiveInt(requirement, 'requirement'),
    round: requirePositiveInt(round, 'round'),
  };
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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseActionLine(slice: Buffer): ActionLine {
  let raw: unknown;
  try {
    raw = JSON.parse(slice.toString('utf8'));
  } catch (err) {
    if (err instanceof SyntaxError) throw new TypeError('action record must be valid JSON');
    throw err;
  }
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
  throw new TypeError(`unknown action record type: ${describe(raw.type)}`);
}

function requireWorkspaceRoot(root: unknown): string {
  if (typeof root !== 'string' || root.trim().length === 0 || root.includes('\0')) {
    throw new TypeError('root must be a non-empty string without NUL');
  }
  return root;
}

function requireActionId(value: unknown, label: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

export function openActions(root: string) {
  const file = actionsPath(requireWorkspaceRoot(root));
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
    let encoded: string;
    try {
      encoded = JSON.stringify(record);
    } catch (err) {
      if (err instanceof TypeError || err instanceof SyntaxError) {
        throw new TypeError('action record is not serializable');
      }
      throw err;
    }
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${encoded}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  const cloneBody = (body: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(body);
    } catch {
      throw new TypeError('body must be a plain object');
    }
    for (const key of keys) {
      const read = readOwn(body, key);
      if (read.threw) throw new TypeError('body must be a plain object');
      out[key] = read.value;
    }
    return out;
  };

  const cloneRow = (entry: { id: string; kind: string; body: Record<string, unknown> }) => ({
    id: entry.id,
    kind: entry.kind,
    body: cloneBody(entry.body),
  });

  return {
    rows: () => [...rows.values()].map(cloneRow),
    row: (id: string) => {
      const key = requireActionId(id, 'id');
      const entry = rows.get(key);
      return entry ? cloneRow(entry) : undefined;
    },
    state: (id: string) => states.get(requireActionId(id, 'id')),
    append(row: { id: string; kind: string; body: Record<string, unknown> }): boolean {
      if (!isPlainObject(row)) {
        throw new TypeError('row must be a plain object');
      }
      const id = readOwn(row, 'id');
      const kind = readOwn(row, 'kind');
      const body = readOwn(row, 'body');
      if (id.threw || !isNonEmptyString(id.value)) {
        throw new TypeError('id must be a non-empty string');
      }
      if (kind.threw || !isNonEmptyString(kind.value)) {
        throw new TypeError('kind must be a non-empty string');
      }
      if (body.threw || !isPlainObject(body.value)) {
        throw new TypeError('body must be a plain object');
      }
      if (rows.has(id.value)) return false;
      const stored = { id: id.value, kind: kind.value, body: cloneBody(body.value) };
      appendLine({ type: 'row', ...stored, at: Date.now() });
      rows.set(stored.id, stored);
      return true;
    },
    setState(id: string, state: string) {
      const key = requireActionId(id, 'id');
      if (!isNonEmptyString(state)) {
        throw new TypeError('state must be a non-empty string');
      }
      if (states.get(key) === state) return;
      appendLine({ type: 'state', id: key, state, at: Date.now() });
      states.set(key, state);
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
  if (typeof pattern !== 'string' || typeof filePath !== 'string') return false;
  if (pattern.includes('\0') || filePath.includes('\0')) return false;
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

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0')) return null;
    out.push(item);
  }
  return out;
}

export async function completionTier(
  changedPaths: readonly string[],
  settings: Settings,
  existsOnBase: (path: string) => Promise<boolean>,
): Promise<MergeTierName> {
  let pathTier: MergeTierName;
  try {
    pathTier = mergeTier(changedPaths, settings);
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) return 'approve-first';
    throw err;
  }
  if (pathTier === 'approve-first') return 'approve-first';
  if (!Array.isArray(changedPaths) || !isPlainObject(settings) || typeof existsOnBase !== 'function') {
    return 'approve-first';
  }
  const merge = readOwn(settings, 'merge');
  if (merge.threw || !isPlainObject(merge.value)) return 'approve-first';
  const testGlobs = stringList(readOwn(merge.value, 'testGlobs').value);
  if (!testGlobs) return 'approve-first';
  for (const filePath of changedPaths) {
    if (typeof filePath !== 'string' || filePath.includes('\0')) return 'approve-first';
    if (!testGlobMatches(filePath, testGlobs)) continue;
    try {
      if (await existsOnBase(filePath) === true) return 'approve-first';
    } catch (err) {
      if (err instanceof TypeError || err instanceof SyntaxError) return 'approve-first';
      throw err;
    }
  }
  const silentRaw = readOwn(merge.value, 'silentPaths');
  const silentPaths = !silentRaw.threw && Array.isArray(silentRaw.value) && silentRaw.value.length > 0
    ? silentRaw.value
    : ['docs/**'];
  let allSilent = false;
  try {
    allSilent = changedPaths.every((filePath) => (
      typeof filePath === 'string' && silentPaths.some((pattern) => pathMatches(pattern, filePath))
    ));
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) return 'approve-first';
    throw err;
  }
  return allSilent ? 'auto-silent' : 'auto-notify';
}

function closesIssue(body: unknown, issueNumber: unknown): boolean {
  if (typeof body !== 'string' || body.includes('\0')) return false;
  if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return false;
  try {
    return new RegExp(`closes\\s+#${issueNumber}\\b`, 'i').test(body);
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof TypeError) return false;
    throw err;
  }
}

export function mergeRequiredCheckNames(settings: Settings): string[] {
  if (!isPlainObject(settings)) return [];
  const merge = readOwn(settings, 'merge');
  const names: string[] = [];
  if (!merge.threw && isPlainObject(merge.value)) {
    const required = readOwn(merge.value, 'requiredChecks');
    if (!required.threw && Array.isArray(required.value)) {
      for (const name of required.value) {
        if (typeof name === 'string' && name.trim().length > 0 && !name.includes('\0')) names.push(name);
      }
    }
  }
  const e2e = readOwn(settings, 'e2e');
  if (!e2e.threw && isPlainObject(e2e.value)) {
    const checkName = readOwn(e2e.value, 'checkName');
    if (!checkName.threw && typeof checkName.value === 'string' && checkName.value.trim().length > 0 && !checkName.value.includes('\0') && !names.includes(checkName.value)) {
      names.push(checkName.value);
    }
  }
  return names;
}

export { type DefaultBranchPhase, defaultBranchPhase } from './intake.ts';

function checkFields(run: unknown): { name: string; status: unknown; conclusion: unknown } | null {
  if (!isPlainObject(run)) return null;
  const name = readOwn(run, 'name');
  const status = readOwn(run, 'status');
  const conclusion = readOwn(run, 'conclusion');
  if (name.threw || status.threw || conclusion.threw || typeof name.value !== 'string') return null;
  return { name: name.value, status: status.value, conclusion: conclusion.value };
}

export function requiredChecksPass(checks: ForgeCheckRun[], required: readonly string[]): boolean {
  if (!Array.isArray(checks) || !Array.isArray(required)) return false;
  const parsed: { name: string; status: unknown; conclusion: unknown }[] = [];
  for (const check of checks) {
    const fields = checkFields(check);
    if (!fields) return false;
    parsed.push(fields);
  }
  const requiredNames: string[] = [];
  for (const name of required) {
    if (typeof name !== 'string') return false;
    requiredNames.push(name);
  }
  const byName = new Map(parsed.map((c) => [c.name, c]));
  for (const name of requiredNames) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return false;
  }
  for (const run of parsed) {
    if (requiredNames.includes(run.name)) continue;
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
  if (!isPlainObject(input)) return false;
  const issueNumber = readOwn(input, 'issueNumber');
  const branch = readOwn(input, 'branch');
  const pr = readOwn(input, 'pr');
  const checks = readOwn(input, 'checks');
  const defaultGreen = readOwn(input, 'defaultGreen');
  const secretsCleanFlag = readOwn(input, 'secretsClean');
  const reviewRow = readOwn(input, 'reviewRow');
  const implementerId = readOwn(input, 'implementerId');
  const fixerId = readOwn(input, 'fixerId');
  const tier = readOwn(input, 'tier');
  const requiredChecks = readOwn(input, 'requiredChecks');
  if ([issueNumber, branch, pr, checks, defaultGreen, secretsCleanFlag, reviewRow, implementerId, fixerId, tier, requiredChecks].some((field) => field.threw)) {
    return false;
  }
  if (!isPlainObject(pr.value)) return false;
  const draft = readOwn(pr.value, 'draft');
  const merged = readOwn(pr.value, 'merged');
  const headRef = readOwn(pr.value, 'headRef');
  const body = readOwn(pr.value, 'body');
  if (draft.threw || merged.threw || headRef.threw || body.threw) return false;
  if (draft.value || merged.value || headRef.value !== branch.value) return false;
  if (!closesIssue(body.value, issueNumber.value)) return false;
  if (!Array.isArray(checks.value) || !Array.isArray(requiredChecks.value)) return false;
  if (!requiredChecksPass(checks.value as ForgeCheckRun[], requiredChecks.value as readonly string[])) return false;
  if (defaultGreen.value !== true || secretsCleanFlag.value !== true) return false;
  try {
    if (!reviewPassesMergeGate(
      reviewRow.value as InboxRow | undefined,
      implementerId.value as string | null,
      fixerId.value as string | null,
    )) return false;
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) return false;
    throw err;
  }
  return tier.value === 'auto-silent' || tier.value === 'auto-notify';
}

export function mergeJournalId(head: string): string {
  return `merge:${requireToken(head, 'head')}`;
}

export function approveJournalId(head: string): string {
  return `approve:${requireToken(head, 'head')}`;
}

export function revertJournalId(mergeSha: string): string {
  return `revert:${requireToken(mergeSha, 'mergeSha')}`;
}

export function mergeShaJournalId(head: string): string {
  return `merge_sha:${requireToken(head, 'head')}`;
}

export function rerunJournalId(runId: string): string {
  return `rerun:${requireToken(runId, 'runId')}`;
}

export function redIncidentId(mergeSha: string): string {
  return `red_incident:${requireToken(mergeSha, 'mergeSha')}`;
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
  ctx: LoadedDeps,
  actions: ReturnType<typeof openActions>,
  phase: 'green' | 'pending' | 'red',
): Promise<RedBranchOutcome | null> {
  if (phase !== 'red') return null;
  for (const row of actions.rows()) {
    if (row.kind !== 'red_incident' || actions.state(row.id) === 'settled') continue;
    if (!isPlainObject(row.body)) continue;
    const mergeSha = readOwn(row.body, 'mergeSha');
    if (mergeSha.threw || typeof mergeSha.value !== 'string' || mergeSha.value.trim() === '' || mergeSha.value.includes('\0')) continue;
    const revId = revertJournalId(mergeSha.value);
    if (actions.state(revId) !== 'settled') continue;
    await postQuestionOnce(
      ctx,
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

type LoadedDeps = {
  root: string;
  settings: Settings;
  forge: Record<string, unknown>;
  deps: Record<string, unknown>;
};

function loadCompletionContext(deps: unknown): LoadedDeps | null {
  if (!isPlainObject(deps)) return null;
  const root = readOwn(deps, 'workspace');
  const settings = readOwn(deps, 'settings');
  const forge = readOwn(deps, 'forge');
  if (root.threw || settings.threw || forge.threw) return null;
  if (typeof root.value !== 'string' || root.value.trim() === '' || root.value.includes('\0')) return null;
  if (!isPlainObject(settings.value) || !isPlainObject(forge.value)) return null;
  return { root: root.value, settings: settings.value as unknown as Settings, forge: forge.value, deps };
}

async function callMethod(
  target: object,
  method: string,
  args: readonly unknown[],
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const read = readOwn(target, method);
  if (read.threw || typeof read.value !== 'function') return { ok: false };
  return { ok: true, value: await Reflect.apply(read.value as (...inner: unknown[]) => unknown, target, args as unknown[]) };
}

function intField(record: object, key: string): number | null {
  const read = readOwn(record, key);
  return read.threw || !isPositiveSafeInteger(read.value) ? null : read.value;
}

function strField(record: object, key: string): string | null {
  const read = readOwn(record, key);
  if (read.threw || typeof read.value !== 'string' || read.value.trim() === '' || read.value.includes('\0')) return null;
  return read.value;
}

function asPullRequest(value: unknown): ForgePullRequest | null {
  if (!isPlainObject(value)) return null;
  const number = intField(value, 'number');
  const headSha = strField(value, 'headSha');
  const headRef = strField(value, 'headRef');
  const body = readOwn(value, 'body');
  const draft = readOwn(value, 'draft');
  const merged = readOwn(value, 'merged');
  if (number == null || !headSha || !headRef) return null;
  if (body.threw || typeof body.value !== 'string' || body.value.includes('\0')) return null;
  if (draft.threw || typeof draft.value !== 'boolean' || merged.threw || typeof merged.value !== 'boolean') return null;
  const pr: ForgePullRequest = {
    number,
    headSha,
    headRef,
    body: body.value,
    draft: draft.value,
    merged: merged.value,
  };
  const mergeable = readOwn(value, 'mergeable');
  if (!mergeable.threw && typeof mergeable.value === 'string') pr.mergeable = mergeable.value;
  const mergeState = readOwn(value, 'mergeStateStatus');
  if (!mergeState.threw && typeof mergeState.value === 'string') pr.mergeStateStatus = mergeState.value;
  return pr;
}

function normalizeChecks(value: unknown): ForgeCheckRun[] | null {
  if (!Array.isArray(value)) return null;
  const out: ForgeCheckRun[] = [];
  for (const item of value) {
    const fields = checkFields(item);
    if (!fields) return null;
    if (fields.status !== 'queued' && fields.status !== 'in_progress' && fields.status !== 'completed') return null;
    const conclusion = fields.conclusion === 'success'
      || fields.conclusion === 'failure'
      || fields.conclusion === 'cancelled'
      || fields.conclusion === 'skipped'
      || fields.conclusion === 'timed_out'
      || fields.conclusion === null
      ? fields.conclusion
      : null;
    const run: ForgeCheckRun = { name: fields.name, status: fields.status, conclusion };
    if (isPlainObject(item)) {
      const runId = readOwn(item, 'runId');
      if (!runId.threw && typeof runId.value === 'string' && runId.value.length > 0 && !runId.value.includes('\0')) {
        run.runId = runId.value;
      }
    }
    out.push(run);
  }
  return out;
}

async function notifyIssue(
  deps: Record<string, unknown>,
  forge: object,
  key: 'enqueueComment' | 'enqueueNotice',
  issue: number,
  body: string,
): Promise<void> {
  const hook = readOwn(deps, key);
  if (!hook.threw && typeof hook.value === 'function') {
    await (hook.value as (n: number, b: string) => Promise<void>)(issue, body);
    return;
  }
  const addComment = readOwn(forge, 'addComment');
  if (addComment.threw || typeof addComment.value !== 'function') return;
  await (addComment.value as (n: number, b: string) => Promise<void>).call(forge, issue, body);
}

async function secretsClean(
  deps: LoadedDeps,
  prNumber: number,
  paths: readonly string[],
): Promise<boolean> {
  try {
    const diff = await callMethod(deps.forge, 'getPullRequestDiff', [prNumber]);
    if (!diff.ok || typeof diff.value !== 'string') return false;
    const scan = readOwn(deps.deps, 'scanSecrets');
    if (scan.threw || typeof scan.value !== 'function') return false;
    return await (scan.value as (input: SecretScanInput) => Promise<unknown>)({ paths, diff: diff.value }) === true;
  } catch {
    return false;
  }
}

async function readMergeSnapshot(
  ctx: LoadedDeps,
  issueNumber: number,
): Promise<MergeGateInput | null> {
  if (!isPositiveSafeInteger(issueNumber)) return null;
  let branch: string;
  try {
    branch = issueBranchName(issueNumber);
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
  const found = await callMethod(ctx.forge, 'findPullRequestForBranch', [branch]);
  if (!found.ok || !isPlainObject(found.value)) return null;
  const prNumber = intField(found.value, 'number');
  if (prNumber == null) return null;
  const prRaw = await callMethod(ctx.forge, 'getPullRequest', [prNumber]);
  if (!prRaw.ok) return null;
  const pr = asPullRequest(prRaw.value);
  if (!pr) return null;
  const filesRaw = await callMethod(ctx.forge, 'listPullRequestFiles', [pr.number]);
  if (!filesRaw.ok) return null;
  const changedPaths = stringList(filesRaw.value);
  if (!changedPaths) return null;
  const checksRaw = await callMethod(ctx.forge, 'listCheckRuns', [pr.headSha]);
  if (!checksRaw.ok) return null;
  const checks = normalizeChecks(checksRaw.value);
  if (!checks) return null;
  const greenRaw = await callMethod(ctx.forge, 'isDefaultBranchGreen', []);
  if (!greenRaw.ok) return null;
  let reviewId: string;
  try {
    reviewId = reviewJournalId(pr.headSha);
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
  const inbox = openInbox(ctx.root);
  const tier = await completionTier(changedPaths, ctx.settings, async (path) => {
    const fn = readOwn(ctx.forge, 'fileExistsOnDefaultBranch');
    if (fn.threw || typeof fn.value !== 'function') return true;
    return await (fn.value as (p: string) => Promise<unknown>).call(ctx.forge, path) === true;
  });
  return {
    issueNumber,
    branch,
    pr,
    changedPaths,
    checks,
    defaultGreen: greenRaw.value === true,
    secretsClean: await secretsClean(ctx, pr.number, changedPaths),
    reviewRow: inbox.row(reviewId),
    implementerId: implementerRunId(inbox, issueNumber),
    fixerId: latestFixerRunId(inbox, issueNumber),
    tier,
    requiredChecks: mergeRequiredCheckNames(ctx.settings),
  };
}

function latestFixerRunId(inbox: ReturnType<typeof openInbox>, issueNumber: number): string | null {
  let rows: unknown;
  try {
    rows = inbox.rows();
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
  if (!Array.isArray(rows)) return null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!isPlainObject(row)) continue;
    const id = readOwn(row, 'id');
    const kind = readOwn(row, 'kind');
    const body = readOwn(row, 'body');
    if (id.threw || kind.threw || body.threw || !isPlainObject(body.value)) continue;
    const legacy = id.value === `fixer:run:${issueNumber}`;
    if (kind.value !== 'fixer_run' && !legacy) continue;
    const issue = readOwn(body.value, 'issue');
    if (!legacy && (issue.threw || issue.value !== issueNumber)) continue;
    const runId = readOwn(body.value, 'runId');
    if (!runId.threw && typeof runId.value === 'string' && runId.value.trim().length > 0 && !runId.value.includes('\0')) {
      return runId.value;
    }
  }
  return null;
}

function releaseClaim(workspace: string, issueNumber: number): void {
  releaseClaimsForIssue(openInbox(workspace), issueNumber);
}

async function squashIfHeadMatches(
  forge: Record<string, unknown>,
  prNumber: number,
  expectedHead: string,
): Promise<boolean> {
  const liveRaw = await callMethod(forge, 'getPullRequest', [prNumber]);
  if (!liveRaw.ok) return false;
  const live = asPullRequest(liveRaw.value);
  if (!live || live.headSha !== expectedHead) return false;
  const merged = await callMethod(forge, 'squashMerge', [prNumber, expectedHead]);
  return merged.ok;
}

async function mergedFlag(forge: Record<string, unknown>, prNumber: number): Promise<boolean | null> {
  const merged = await callMethod(forge, 'isPullRequestMerged', [prNumber]);
  if (!merged.ok || typeof merged.value !== 'boolean') return null;
  return merged.value;
}

export type CompletionOutcome = 'merged' | 'approve-first' | 'refused';

export async function runCompletionMerge(
  deps: CompletionDeps,
  issueNumber: number,
): Promise<CompletionOutcome> {
  const ctx = loadCompletionContext(deps);
  if (!ctx || !isPositiveSafeInteger(issueNumber)) return 'refused';
  // Refuse only on a red default branch; pending required checks still gate merge via mergeGatesPass.
  const branchChecksRaw = await callMethod(ctx.forge, 'listDefaultBranchCheckRuns', []);
  if (!branchChecksRaw.ok) return 'refused';
  const branchChecks = normalizeChecks(branchChecksRaw.value);
  if (!branchChecks) return 'refused';
  if (intakeDefaultBranchPhase(branchChecks, mergeRequiredCheckNames(ctx.settings)) === 'red') {
    return 'refused';
  }
  const snapshot = await readMergeSnapshot(ctx, issueNumber);
  if (!snapshot) return 'refused';

  const actions = openActions(ctx.root);

  if (snapshot.tier === 'approve-first') {
    const approveId = approveJournalId(snapshot.pr.headSha);
    if (!actions.row(approveId)) {
      actions.append({
        id: approveId,
        kind: 'approve',
        body: { issue: issueNumber, head: snapshot.pr.headSha },
      });
      await notifyIssue(ctx.deps, ctx.forge, 'enqueueComment', issueNumber, APPROVE_COMMENT);
    }
    releaseClaim(ctx.root, issueNumber);
    return 'approve-first';
  }

  const mergeId = mergeJournalId(snapshot.pr.headSha);
  const mergeRow = actions.row(mergeId);
  const alreadyMerged = await mergedFlag(ctx.forge, snapshot.pr.number);
  if (alreadyMerged == null) return 'refused';
  const pendingMerge = !alreadyMerged;

  if (pendingMerge && !mergeGatesPass(snapshot)) return 'refused';
  if (!pendingMerge && !mergeRow) return 'refused';

  if (pendingMerge) {
    const fresh = await readMergeSnapshot(ctx, issueNumber);
    if (!fresh || !mergeGatesPass(fresh)) return 'refused';
    const head = fresh.pr.headSha;
    if (!actions.row(mergeId)) {
      actions.append({
        id: mergeId,
        kind: 'merge',
        body: { issue: issueNumber, head, pull: fresh.pr.number, tier: fresh.tier },
      });
    }
    const again = await readMergeSnapshot(ctx, issueNumber);
    if (!again || !mergeGatesPass(again)) return 'refused';
    const againMerged = await mergedFlag(ctx.forge, again.pr.number);
    if (againMerged == null) return 'refused';
    if (!againMerged) {
      const ok = await squashIfHeadMatches(ctx.forge, again.pr.number, again.pr.headSha);
      if (!ok) return 'refused';
      await recordSquashSha(ctx, actions, head, again.pr.number);
    }
  }

  const recorded = actions.row(mergeId);
  const recordedTier = recorded && isPlainObject(recorded.body) ? readOwn(recorded.body, 'tier') : { value: undefined, threw: false };
  const tier = (typeof recordedTier.value === 'string' ? recordedTier.value : snapshot.tier) as MergeTierName;
  if (tier === 'auto-notify') {
    if (actions.state(mergeId) !== 'executed_pending_confirmation') {
      actions.setState(mergeId, 'executed_pending_confirmation');
      await notifyIssue(ctx.deps, ctx.forge, 'enqueueNotice', issueNumber, 'SoloSteward: merge completed; pending owner confirmation.');
    }
  } else if (actions.state(mergeId) !== 'settled') {
    actions.setState(mergeId, 'settled');
  }
  releaseClaim(ctx.root, issueNumber);
  return 'merged';
}

async function recordSquashSha(
  ctx: LoadedDeps,
  actions: ReturnType<typeof openActions>,
  head: string,
  pull: number,
): Promise<void> {
  const shaRaw = await callMethod(ctx.forge, 'getSquashCommitSha', [pull, head]);
  if (!shaRaw.ok || typeof shaRaw.value !== 'string' || shaRaw.value.trim() === '' || shaRaw.value.includes('\0')) return;
  if (actions.row(mergeShaJournalId(head))) return;
  actions.append({
    id: mergeShaJournalId(head),
    kind: 'merge_sha',
    body: { head, mergeSha: shaRaw.value, pull },
  });
}

export function isCancelledOnlyRed(
  checks: ForgeCheckRun[],
  required: readonly string[],
): boolean {
  if (!Array.isArray(checks) || !Array.isArray(required) || required.length === 0) return false;
  const parsed: { name: string; status: unknown; conclusion: unknown }[] = [];
  for (const check of checks) {
    const fields = checkFields(check);
    if (!fields) return false;
    parsed.push(fields);
  }
  const requiredNames: string[] = [];
  for (const name of required) {
    if (typeof name !== 'string') return false;
    requiredNames.push(name);
  }
  const byName = new Map(parsed.map((c) => [c.name, c]));
  for (const name of requiredNames) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'cancelled') return false;
  }
  for (const run of parsed) {
    if (requiredNames.includes(run.name)) continue;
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
  forge: Record<string, unknown>,
): Promise<AttributedMerge | null | 'malformed'> {
  const shaRows = actions.rows().filter((row) => row.kind === 'merge_sha' && isPlainObject(row.body));
  if (shaRows.length === 0) return null;
  const containsFn = readOwn(forge, 'defaultBranchContains');
  if (containsFn.threw || typeof containsFn.value !== 'function') return 'malformed';
  for (let i = shaRows.length - 1; i >= 0; i -= 1) {
    const shaRow = shaRows[i];
    if (!isPlainObject(shaRow.body)) continue;
    const head = strField(shaRow.body, 'head');
    const mergeSha = strField(shaRow.body, 'mergeSha');
    const pull = intField(shaRow.body, 'pull');
    if (!head || !mergeSha || pull == null) continue;
    const contains = await callMethod(forge, 'defaultBranchContains', [mergeSha]);
    if (!contains.ok || typeof contains.value !== 'boolean') return 'malformed';
    if (!contains.value) continue;
    if (actions.state(revertJournalId(mergeSha)) === 'settled') continue;
    const mergeRow = actions.row(mergeJournalId(head));
    const issue = mergeRow && isPlainObject(mergeRow.body) ? readOwn(mergeRow.body, 'issue') : { value: undefined, threw: false };
    if (issue.threw || !isPositiveSafeInteger(issue.value)) continue;
    return { head, mergeSha, pull, issue: issue.value };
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
  ctx: LoadedDeps,
  id: string,
  reason: string,
  body: string,
): Promise<void> {
  const inbox = openInbox(ctx.root);
  if (inbox.row(id)) return;
  inbox.append({ id, kind: 'question', body: { reason } });
  const issue = readOwn(ctx.deps, 'requirementIssue');
  if (issue.threw || !isPositiveSafeInteger(issue.value)) return;
  await notifyIssue(ctx.deps, ctx.forge, 'enqueueComment', issue.value, body);
}

export type RedBranchOutcome = 'green' | 'reran' | 'reverting' | 'reverted' | 'question' | 'pending';

function asBranchPr(value: unknown): { number: number; headSha: string } | null {
  if (!isPlainObject(value)) return null;
  const number = intField(value, 'number');
  const headSha = strField(value, 'headSha');
  if (number == null || !headSha) return null;
  return { number, headSha };
}

async function finishAfterRevertMerge(
  ctx: LoadedDeps,
  revId: string,
  required: readonly string[],
  actions: ReturnType<typeof openActions>,
): Promise<RedBranchOutcome> {
  if (actions.state(revId) !== 'settled') actions.setState(revId, 'settled');
  const checksRaw = await callMethod(ctx.forge, 'listDefaultBranchCheckRuns', []);
  if (!checksRaw.ok) return 'pending';
  const checks = normalizeChecks(checksRaw.value);
  if (!checks) return 'pending';
  const phase = intakeDefaultBranchPhase(checks, required);
  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(ctx.root);
    return 'green';
  }
  if (phase === 'red') {
    await postQuestionOnce(
      ctx,
      'question:red-default-after-revert',
      'revert_did_not_heal',
      QUESTION_REVERT_UNHEALED,
    );
    return 'question';
  }
  return 'pending';
}

export async function runRedDefaultBranchRevert(deps: CompletionDeps): Promise<RedBranchOutcome> {
  const ctx = loadCompletionContext(deps);
  if (!ctx) return 'pending';
  const required = mergeRequiredCheckNames(ctx.settings);
  const defaultChecksRaw = await callMethod(ctx.forge, 'listDefaultBranchCheckRuns', []);
  if (!defaultChecksRaw.ok) return 'pending';
  const defaultChecks = normalizeChecks(defaultChecksRaw.value);
  if (!defaultChecks) return 'pending';
  const phase = intakeDefaultBranchPhase(defaultChecks, required);
  const actions = openActions(ctx.root);

  if (phase === 'green') {
    settleOpenRedIncidents(actions);
    releaseRevertClaims(ctx.root);
    return 'green';
  }

  const unhealed = await unhealedIncidentQuestion(ctx, actions, phase);
  if (unhealed) return unhealed;

  if (phase === 'pending') {
    if (isCancelledOnlyRed(defaultChecks, required)) {
      for (const run of defaultChecks) {
        if (!run.runId || !required.includes(run.name)) continue;
        const id = rerunJournalId(run.runId);
        if (actions.row(id)) continue;
        actions.append({ id, kind: 'rerun', body: { runId: run.runId, check: run.name } });
        const reran = await callMethod(ctx.forge, 'rerunWorkflowRun', [run.runId]);
        if (!reran.ok) return 'pending';
        return 'reran';
      }
    }
    return 'pending';
  }

  const attributed = await findLatestAttributedMerge(actions, ctx.forge);
  if (attributed === 'malformed') return 'pending';
  if (!attributed) {
    await postQuestionOnce(ctx, 'question:red-default', 'unattributed_red_default', QUESTION_RED_DEFAULT);
    return 'question';
  }

  const { mergeSha } = attributed;
  openRedIncident(actions, mergeSha);
  const revId = revertJournalId(mergeSha);
  const inbox = openInbox(ctx.root);
  const revertClaim = `claim:revert:${mergeSha}`;
  if (!inbox.row(revertClaim)) {
    inbox.append({ id: revertClaim, kind: 'claim', body: { revert: mergeSha } });
  }

  const suffix = `revert-${mergeSha.slice(0, 7)}`;
  const [expectedBranch, legacyBranch] = [`ss/${suffix}`, `rt/${suffix}`];
  const expectedPr = await callMethod(ctx.forge, 'findPullRequestForBranch', [expectedBranch]);
  if (!expectedPr.ok) return 'pending';
  const legacyPr = expectedPr.value == null
    ? await callMethod(ctx.forge, 'findPullRequestForBranch', [legacyBranch])
    : { ok: true as const, value: expectedPr.value };
  if (!legacyPr.ok) return 'pending';
  let revertPr = asBranchPr(expectedPr.value) ?? asBranchPr(legacyPr.value);
  const journalBeforeOpen = actions.row(revId);

  if (!revertPr) {
    if (!journalBeforeOpen) {
      actions.append({
        id: revId,
        kind: 'revert',
        body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue },
      });
    }
    const preparedRaw = await callMethod(ctx.forge, 'prepareRevertBranch', [mergeSha]);
    if (!preparedRaw.ok || !isPlainObject(preparedRaw.value)) return 'pending';
    const preparedBranch = strField(preparedRaw.value, 'branch');
    if (!preparedBranch) return 'pending';
    if (preparedBranch !== expectedBranch && preparedBranch !== legacyBranch) {
      throw new Error('prepareRevertBranch returned unexpected branch name');
    }
    const created = await callMethod(ctx.forge, 'createPullRequest', [{
      branch: preparedBranch,
      title: `Revert ${mergeSha.slice(0, 7)} after red default branch`,
      body: `Reverts recorded merge commit ${mergeSha}.`,
    }]);
    if (!created.ok) return 'pending';
    const opened = await callMethod(ctx.forge, 'findPullRequestForBranch', [preparedBranch]);
    if (!opened.ok) return 'pending';
    revertPr = asBranchPr(opened.value);
  } else if (!journalBeforeOpen) {
    actions.append({
      id: revId,
      kind: 'revert',
      body: { mergeSha, mergeHead: attributed.head, issue: attributed.issue, pull: revertPr.number },
    });
  }

  if (!revertPr) return 'pending';

  const liveRaw = await callMethod(ctx.forge, 'getPullRequest', [revertPr.number]);
  if (!liveRaw.ok) return 'pending';
  if (liveRaw.value == null) return finishAfterRevertMerge(ctx, revId, required, actions);
  if (!isPlainObject(liveRaw.value)) return 'pending';
  const liveMerged = readOwn(liveRaw.value, 'merged');
  if (!liveMerged.threw && liveMerged.value === true) {
    return finishAfterRevertMerge(ctx, revId, required, actions);
  }
  const liveNumber = intField(liveRaw.value, 'number');
  const liveHead = strField(liveRaw.value, 'headSha');
  if (liveNumber == null || !liveHead) return 'pending';

  const headChecksRaw = await callMethod(ctx.forge, 'listCheckRuns', [liveHead]);
  if (!headChecksRaw.ok) return 'pending';
  const headChecks = normalizeChecks(headChecksRaw.value);
  if (!headChecks || !requiredChecksPass(headChecks, required)) return 'pending';

  const alreadyMerged = await mergedFlag(ctx.forge, liveNumber);
  if (alreadyMerged == null) return 'pending';
  if (!alreadyMerged) {
    const ok = await squashIfHeadMatches(ctx.forge, liveNumber, liveHead);
    if (!ok) return 'pending';
  }

  return finishAfterRevertMerge(ctx, revId, required, actions);
}

const QUESTION_ACCEPT_CAP =
  'SoloSteward: requirement acceptance exhausted its round or usage budget. Owner input is required.';

export function suiteJournalId(requirement: number, round: number): string {
  return `suite:${requirePositiveInt(requirement, 'requirement')}:${requirePositiveInt(round, 'round')}`;
}

export function acceptRoundJournalId(requirement: number, round: number): string {
  return `round:${requirePositiveInt(requirement, 'requirement')}:${requirePositiveInt(round, 'round')}`;
}

export function acceptFixJournalId(requirement: number, signature: string): string {
  return `fix:${requirePositiveInt(requirement, 'requirement')}:${requireToken(signature, 'signature')}`;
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
  return `fail:${requireToken(signature, 'signature')}`;
}

export function parseSuiteState(state: string | undefined): { exitCode: number; signature: string | null } | null {
  if (typeof state !== 'string' || state.length === 0 || state.includes('\0')) return null;
  if (state === 'pass') return { exitCode: 0, signature: null };
  if (state.startsWith('fail:')) {
    const signature = state.slice(5);
    if (signature.trim().length === 0 || signature.includes('\0')) return null;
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
    .filter((row) => {
      if (row.kind !== 'suite' || !isPlainObject(row.body)) return false;
      const requirementField = readOwn(row.body, 'requirement');
      return !requirementField.threw && requirementField.value === requirement;
    })
    .map((row) => {
      const round = isPlainObject(row.body) ? readOwn(row.body, 'round') : { value: undefined, threw: true };
      return { round: round.threw ? Number.NaN : round.value, suiteId: row.id };
    })
    .filter((row): row is { round: number; suiteId: string } => (
      typeof row.round === 'number' && Number.isSafeInteger(row.round) && row.round > 0
    ))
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

async function childrenFullyClosed(forge: Record<string, unknown>, requirement: number): Promise<boolean | null> {
  const listed = await callMethod(forge, 'listChildIssues', [requirement]);
  if (!listed.ok || !Array.isArray(listed.value)) return null;
  if (listed.value.length === 0) return false;
  for (const child of listed.value) {
    if (!isPlainObject(child)) return null;
    const open = readOwn(child, 'open');
    if (open.threw || typeof open.value !== 'boolean') return null;
    if (open.value) return false;
  }
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function failureSignatureField(body: unknown, signature: unknown): boolean {
  if (typeof body !== 'string' || typeof signature !== 'string') return false;
  if (signature.includes('\0') || signature.includes('\n') || signature.includes('\r')) return false;
  try {
    return new RegExp(`^Failure-Signature:\\s*${escapeRegExp(signature)}\\s*$`, 'mi').test(body);
  } catch (err) {
    if (err instanceof SyntaxError || err instanceof TypeError) return false;
    throw err;
  }
}

function asIssueRecord(value: unknown): { number: number; body: string; labels: unknown } | null {
  if (!isPlainObject(value)) return null;
  const number = intField(value, 'number');
  if (number == null) return null;
  const body = readOwn(value, 'body');
  const labels = readOwn(value, 'labels');
  if (body.threw || labels.threw) return null;
  return {
    number,
    body: typeof body.value === 'string' ? body.value : '',
    labels: Array.isArray(labels.value) ? labels.value : [],
  };
}

async function findFixIssueNumber(
  ctx: LoadedDeps,
  requirement: number,
  signature: string,
): Promise<number | null | 'malformed'> {
  const actions = openActions(ctx.root);
  const row = actions.row(acceptFixJournalId(requirement, signature));
  const fromJournal = row && isPlainObject(row.body) ? readOwn(row.body, 'issue') : { value: undefined, threw: false };
  if (!fromJournal.threw && isPositiveSafeInteger(fromJournal.value)) return fromJournal.value;
  const listed = await callMethod(ctx.forge, 'listOpenIssues', []);
  if (!listed.ok || !Array.isArray(listed.value)) return 'malformed';
  for (const item of listed.value) {
    const issue = asIssueRecord(item);
    if (!issue) continue;
    let body = '';
    try {
      body = stripHtmlComments(issue.body);
    } catch (err) {
      if (err instanceof TypeError || err instanceof SyntaxError) continue;
      throw err;
    }
    if (!issueHasLabel(issue as never, 'ss:go') && !issueHasLabel(issue as never, 'rt:go')) continue;
    if (parseRequirementNumber(body) !== requirement) continue;
    if (failureSignatureField(body, signature)) return issue.number;
  }
  return null;
}

export function acceptanceTestLine(requirementBody: string, settings: Settings): string {
  let parsed: string | null = null;
  try {
    parsed = parseTestField(requirementBody);
  } catch (err) {
    if (!(err instanceof TypeError) && !(err instanceof SyntaxError)) throw err;
  }
  if (parsed) return parsed;
  if (!isPlainObject(settings)) return '';
  const e2e = readOwn(settings, 'e2e');
  if (e2e.threw || !isPlainObject(e2e.value)) return '';
  const command = readOwn(e2e.value, 'command');
  if (command.threw || typeof command.value !== 'string' || command.value.trim() === '' || command.value.includes('\0')) return '';
  return command.value;
}

function buildFixIssueBody(
  requirement: number,
  testLine: string,
  signature: string,
  failures: unknown,
): string {
  const list = Array.isArray(failures) ? failures : [];
  const head = list.find((item) => isPlainObject(item));
  let detail = 'suite failed';
  if (isPlainObject(head)) {
    const name = readOwn(head, 'name');
    const message = readOwn(head, 'message');
    if (!name.threw && !message.threw && typeof name.value === 'string' && typeof message.value === 'string' && message.value.length > 0) {
      detail = `${name.value}: ${message.value.split('\n')[0]}`;
    }
  }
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
  forge: Record<string, unknown>,
  actions: ReturnType<typeof openActions>,
  requirement: number,
): Promise<boolean | null> {
  const listed = await callMethod(forge, 'listOpenIssues', []);
  if (!listed.ok || !Array.isArray(listed.value)) return null;
  const open = new Set<number>();
  for (const item of listed.value) {
    const issue = asIssueRecord(item);
    if (issue) open.add(issue.number);
  }
  for (const row of actions.rows()) {
    if (row.kind !== 'accept_fix' || !isPlainObject(row.body)) continue;
    const requirementField = readOwn(row.body, 'requirement');
    const issueNum = readOwn(row.body, 'issue');
    if (requirementField.threw || issueNum.threw || requirementField.value !== requirement) continue;
    if (isPositiveSafeInteger(issueNum.value) && open.has(issueNum.value)) return true;
  }
  return false;
}

async function postAcceptQuestion(ctx: LoadedDeps, requirement: number): Promise<void> {
  await postQuestionOnce(ctx, questionAcceptId(requirement), 'accept_cap', QUESTION_ACCEPT_CAP);
  const addLabels = readOwn(ctx.forge, 'addLabels');
  if (addLabels.threw || typeof addLabels.value !== 'function') return;
  await (addLabels.value as (n: number, labels: readonly string[]) => Promise<void>).call(ctx.forge, requirement, ['ss:ask']);
}

async function usageBudgetSpent(ctx: LoadedDeps): Promise<boolean> {
  const limits = readOwn(ctx.settings, 'limits');
  if (limits.threw || !isPlainObject(limits.value)) return true;
  const capRead = readOwn(limits.value, 'usageCap');
  const cap = !capRead.threw && typeof capRead.value === 'number' && Number.isFinite(capRead.value) ? capRead.value : Number.NaN;
  const spent = readOwn(ctx.deps, 'usageSpent');
  if (!spent.threw && typeof spent.value === 'function') {
    try {
      const used = await (spent.value as () => unknown).call(ctx.deps);
      if (typeof used === 'number' && Number.isFinite(used) && Number.isFinite(cap) && used >= cap) return true;
    } catch (err) {
      if (err instanceof TypeError) return true;
      throw err;
    }
  }
  try {
    if (usageCapSpent(openInbox(ctx.root), cap)) return true;
  } catch (err) {
    if (err instanceof TypeError) return true;
    throw err;
  }
  const percentFn = readOwn(ctx.deps, 'usagePercent');
  if (percentFn.threw || typeof percentFn.value !== 'function') return false;
  try {
    const percent = await (percentFn.value as () => Promise<unknown>).call(ctx.deps);
    if (percent !== null && (typeof percent !== 'number' || !Number.isFinite(percent))) return true;
    const threshold = readOwn(limits.value, 'usagePausePercent');
    const thresholdValue = !threshold.threw && typeof threshold.value === 'number' ? threshold.value : Number.NaN;
    return usageShouldPause(percent as number | null, thresholdValue);
  } catch (err) {
    if (err instanceof TypeError || err instanceof SyntaxError) return true;
    throw err;
  }
}

function asSuiteResult(value: unknown): SuiteRunResult | null {
  if (!isPlainObject(value)) return null;
  const exitCode = readOwn(value, 'exitCode');
  const failures = readOwn(value, 'failures');
  if (exitCode.threw || failures.threw) return null;
  if (typeof exitCode.value !== 'number' || !Number.isSafeInteger(exitCode.value) || !Array.isArray(failures.value)) return null;
  const clean: SuiteFailure[] = [];
  for (const item of failures.value) {
    if (!isPlainObject(item)) continue;
    const name = readOwn(item, 'name');
    const message = readOwn(item, 'message');
    if (name.threw || message.threw || typeof name.value !== 'string' || typeof message.value !== 'string') continue;
    clean.push({ name: name.value, message: message.value });
  }
  return { exitCode: exitCode.value, failures: clean };
}

function e2eCommand(settings: Settings): { command: string; timeoutMs: number } | null {
  if (!isPlainObject(settings)) return null;
  const e2e = readOwn(settings, 'e2e');
  if (e2e.threw || !isPlainObject(e2e.value)) return null;
  const command = readOwn(e2e.value, 'command');
  const timeoutMs = readOwn(e2e.value, 'timeoutMs');
  if (command.threw || timeoutMs.threw) return null;
  if (typeof command.value !== 'string' || command.value.trim() === '' || command.value.includes('\0')) return null;
  if (typeof timeoutMs.value !== 'number' || !Number.isFinite(timeoutMs.value) || timeoutMs.value < 0) return null;
  return { command: command.value, timeoutMs: timeoutMs.value };
}

export async function runRequirementAcceptance(deps: AcceptanceDeps): Promise<AcceptanceOutcome> {
  if (!isPlainObject(deps)) return 'idle';
  const requirementRead = readOwn(deps, 'requirementIssue');
  if (requirementRead.threw) return 'idle';
  if (requirementRead.value == null) return 'idle';
  if (!isPositiveSafeInteger(requirementRead.value)) return 'idle';
  const ctx = loadCompletionContext(deps);
  if (!ctx) return 'idle';
  const requirement = requirementRead.value;

  const issueRaw = await callMethod(ctx.forge, 'getIssue', [requirement]);
  if (!issueRaw.ok) return 'idle';
  const issue = asIssueRecord(issueRaw.value);
  if (!issue || (!issueHasLabel(issue as never, 'ss:requirement') && !issueHasLabel(issue as never, 'rt:requirement'))) return 'idle';
  if (issueHasLabel(issue as never, 'ss:ask') || issueHasLabel(issue as never, 'rt:ask')) return 'idle';

  const required = mergeRequiredCheckNames(ctx.settings);
  const checksRaw = await callMethod(ctx.forge, 'listDefaultBranchCheckRuns', []);
  if (!checksRaw.ok) return 'pending';
  const checks = normalizeChecks(checksRaw.value);
  if (!checks) return 'pending';
  const phase = intakeDefaultBranchPhase(checks, required);
  if (phase !== 'green') return 'pending';
  const closed = await childrenFullyClosed(ctx.forge, requirement);
  if (closed == null) return 'pending';
  if (!closed) return 'idle';

  const actions = openActions(ctx.root);
  const inbox = openInbox(ctx.root);
  const blocked = await openAcceptFixBlocks(ctx.forge, actions, requirement);
  if (blocked == null) return 'pending';
  if (blocked) return 'idle';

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
    const e2e = e2eCommand(ctx.settings);
    const runner = readOwn(ctx.deps, 'suiteRunner');
    if (!e2e || runner.threw || !isPlainObject(runner.value)) return 'pending';
    const run = readOwn(runner.value, 'run');
    if (run.threw || typeof run.value !== 'function') return 'pending';
    try {
      await runJournalStep(
        inbox,
        { id: acceptEffectId(requirement, round), kind: 'suite_run', body: { requirement, round } },
        async () => {
          const raw = await (run.value as (command: string, timeoutMs: number) => Promise<unknown>).call(
            runner.value,
            e2e.command,
            e2e.timeoutMs,
          );
          const parsed = asSuiteResult(raw);
          if (!parsed) throw new Error('suite runner returned a malformed result');
          runResult = parsed;
          if (runResult.exitCode === 0) actions.setState(suiteId, suiteStatePass());
          else actions.setState(suiteId, suiteStateFail(failureSignature(runResult.failures)));
        },
      );
    } catch (err) {
      if (err instanceof Error && err.message === 'suite runner returned a malformed result') return 'pending';
      throw err;
    }
  }

  if (runResult.exitCode === 0) {
    await runJournalStep(
      inbox,
      { id: closeRequirementEffectId(requirement), kind: 'close_requirement', body: { requirement } },
      async () => {
        const closedIssue = await callMethod(ctx.forge, 'closeIssue', [requirement]);
        if (!closedIssue.ok) throw new Error('forge.closeIssue is unavailable');
      },
    );
    return 'closed';
  }

  const limits = isPlainObject(ctx.settings) ? readOwn(ctx.settings, 'limits') : { value: undefined, threw: true };
  const rounds = !limits.threw && isPlainObject(limits.value) ? readOwn(limits.value, 'acceptanceRounds') : { value: undefined, threw: true };
  const cap = !rounds.threw && typeof rounds.value === 'number' && Number.isFinite(rounds.value) ? rounds.value : 0;
  if (round >= cap || await usageBudgetSpent(ctx)) {
    await postAcceptQuestion(ctx, requirement);
    return 'question';
  }

  const signature = recordedSignature ?? failureSignature(runResult.failures);
  const testLine = acceptanceTestLine(issue.body, ctx.settings);
  const fixId = acceptFixJournalId(requirement, signature);
  try {
    await runJournalStep(inbox, { id: `effect:${fixId}`, kind: 'file_fix', body: { requirement, signature } }, async () => {
      let fixIssue = await findFixIssueNumber(ctx, requirement, signature);
      if (fixIssue === 'malformed') throw new Error('forge issue list is malformed');
      if (fixIssue == null) {
        const createdRaw = await callMethod(ctx.forge, 'createIssue', [{
          title: `Fix requirement #${requirement} suite (${signature.slice(0, 8)})`,
          body: buildFixIssueBody(requirement, testLine, signature, runResult.failures),
          labels: ['ss:go'],
        }]);
        const created = createdRaw.ok ? asIssueRecord(createdRaw.value) : null;
        if (!created) throw new Error('forge.createIssue returned a malformed issue');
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
  } catch (err) {
    if (err instanceof Error && !(err instanceof TypeError) && !(err instanceof SyntaxError)) {
      if (err.message === 'forge issue list is malformed' || err.message === 'forge.createIssue returned a malformed issue') {
        return 'pending';
      }
    }
    throw err;
  }

  return 'fix-filed';
}