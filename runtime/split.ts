/** One superagent call turns an ss:requirement + ss:go issue into child issues. */
import { runWithPolicy, type FallbackCandidate, type HarnessAdapter } from './harness.ts';
import { issueHasLabel } from './intake.ts';
import { listedPaths, type IssueCard, type LaneForge } from './lanes.ts';
import type { ProjectConfig } from './project-config.ts';
import { postAsk, type Ask } from './ask.ts';
import type { SupervisorInbox } from './supervisor-inbox.ts';
import type { RoleResult } from './types.ts';

export type ChildSpec = { title: string; body: string; files: string[]; acceptance?: string };

function sanitizeSingleLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
}

export function parseSplitPayload(result: RoleResult): { children: ChildSpec[]; ask: Ask | null } {
  let parsed: Record<string, unknown> | null = null;
  for (const line of result.evidence) {
    try {
      const candidate: unknown = JSON.parse(line);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
        break;
      }
    } catch {
      // keep scanning evidence for a valid JSON object
    }
  }
  if (!parsed) return { children: [], ask: null };
  const rec = parsed as { children?: unknown; ask?: unknown };
  const children: ChildSpec[] = [];
  if (Array.isArray(rec.children)) {
    for (const row of rec.children) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const item = row as { title?: unknown; body?: unknown; files?: unknown; acceptance?: unknown };
      const title = sanitizeSingleLine(item.title);
      const body = typeof item.body === 'string' ? item.body.trim() : '';
      const files = Array.isArray(item.files)
        ? item.files
            .map(sanitizeSingleLine)
            .filter((file) => file.length > 0)
        : [];
      const acceptance = sanitizeSingleLine(item.acceptance);
      if (!title) continue;
      children.push(acceptance ? { title, body, files: files.slice(0, 5), acceptance } : { title, body, files: files.slice(0, 5) });
    }
  }
  let ask: Ask | null = null;
  if (rec.ask && typeof rec.ask === 'object' && !Array.isArray(rec.ask)) {
    const row = rec.ask as { question?: unknown; options?: unknown; default?: unknown; timeout?: unknown };
    const question = sanitizeSingleLine(row.question);
    const defaultOption = sanitizeSingleLine(row.default);
    const trimmedTimeout = sanitizeSingleLine(row.timeout);
    const timeout = trimmedTimeout || '24h';
    const options = Array.isArray(row.options)
      ? row.options
          .map(sanitizeSingleLine)
          .filter((option) => option.length > 0)
      : [];
    if (question && defaultOption) ask = { question, options, defaultOption, timeout };
  }
  return { children, ask };
}

export function childBody(parent: number, child: ChildSpec): string {
  const cleanFiles = [...new Set(child.files.map(sanitizeSingleLine).filter((file) => file.length > 0))];
  const fallbackFiles = [...new Set(listedPaths(child.body).map(sanitizeSingleLine).filter((file) => file.length > 0))];
  const files = (cleanFiles.length ? cleanFiles : fallbackFiles).join(', ');
  const acceptance = sanitizeSingleLine(child.acceptance);
  return [
    `Parent: #${parent}`,
    files ? `Files: ${files}` : '',
    acceptance ? `Acceptance: ${acceptance}` : '',
    child.body,
  ].filter((line) => line !== '').join('\n');
}

export async function splitOpenRequirements(input: {
  config: ProjectConfig;
  forge: LaneForge;
  harness: HarnessAdapter;
  worktree: string;
  inbox?: SupervisorInbox;
  slug?: string;
  fallbackChain?: FallbackCandidate[];
}): Promise<number> {
  let filed = 0;
  const issues = await input.forge.listIssues();
  for (const issue of issues) {
    if (issue.state !== 'open') continue;
    const hasTag = (tag: string): boolean => issueHasLabel(issue, `ss:${tag}`) || issueHasLabel(issue, `rt:${tag}`);
    if (!hasTag('requirement') || !hasTag('go')) continue;
    if (hasTag('ask') || hasTag('blocked') || input.inbox?.hasPending(issue.number, input.slug)) continue;
    const outcome = await runWithPolicy(input.harness, {
      role: 'splitter',
      prompt: splitterPrompt(issue),
      worktree: input.worktree,
      write: true,
      model: input.config.roles.splitter.model,
      effort: input.config.roles.splitter.effort,
      timeoutSec: input.config.implementTimeoutSec ?? input.config.checkTimeoutSec,
    }, {
      fallbackModel: input.config.fallbackModel,
      escalationModel: input.config.escalationModel,
      failedRounds: 0,
      fallbackChain: input.fallbackChain,
    });
    if (outcome.result.status !== 'ok') continue;
    const payload = parseSplitPayload(outcome.result);
    if (payload.ask && !payload.children.length) {
      await postAsk(input.forge, issue.number, payload.ask, {
        inbox: input.inbox,
        slug: input.slug,
        title: issue.title,
      });
      continue;
    }
    for (const child of payload.children) {
      await input.forge.createIssue({
        title: child.title,
        body: childBody(issue.number, child),
        labels: ['ss:go'],
      });
      filed += 1;
    }
    if (payload.children.length) {
      const goLabels = ['ss:go', 'rt:go'].filter((label) => issueHasLabel(issue, label));
      if (goLabels.length) await input.forge.removeLabels(issue.number, goLabels);
    }
  }
  return filed;
}

function splitterPrompt(issue: IssueCard): string {
  return [
    'Role: splitter',
    `Issue #${issue.number}`,
    'Split this requirement into small child issues. Do not implement code.',
    'Each child names the target files and is small enough for one lane.',
    'Reply with a RoleResult whose evidence[0] is JSON: {"children":[{"title":"","body":"","files":["path"]}],"ask":null}.',
    'Set ask only for an irreversible choice. ask is {"question","options","default","timeout"}.',
    issue.title,
    issue.body,
  ].join('\n\n');
}
