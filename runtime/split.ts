/** One superagent call turns an rt:requirement + rt:go issue into child issues. */
import { runWithPolicy, type FallbackCandidate, type HarnessAdapter } from './harness.ts';
import { issueHasLabel } from './intake.ts';
import { listedPaths, type IssueCard, type LaneForge } from './lanes.ts';
import type { ProjectConfig } from './project-config.ts';
import { postAsk, type Ask } from './ask.ts';
import type { SupervisorInbox } from './supervisor-inbox.ts';
import type { RoleResult } from './types.ts';

export type ChildSpec = { title: string; body: string; files: string[]; acceptance?: string };

export function parseSplitPayload(result: RoleResult): { children: ChildSpec[]; ask: Ask | null } {
  const raw = result.evidence.find((line) => line.trim().startsWith('{')) ?? result.evidence[0] ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { children: [], ask: null };
  }
  if (!parsed || typeof parsed !== 'object') return { children: [], ask: null };
  const rec = parsed as { children?: unknown; ask?: unknown };
  const children: ChildSpec[] = [];
  if (Array.isArray(rec.children)) {
    for (const row of rec.children) {
      if (!row || typeof row !== 'object') continue;
      const item = row as { title?: unknown; body?: unknown; files?: unknown };
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      const body = typeof item.body === 'string' ? item.body.trim() : '';
      const files = Array.isArray(item.files) ? item.files.filter((file): file is string => typeof file === 'string' && file.length > 0) : [];
      if (!title) continue;
      children.push({ title, body, files: files.slice(0, 5) });
    }
  }
  let ask: Ask | null = null;
  if (rec.ask && typeof rec.ask === 'object') {
    const row = rec.ask as { question?: unknown; options?: unknown; default?: unknown; timeout?: unknown };
    const question = typeof row.question === 'string' ? row.question : '';
    const defaultOption = typeof row.default === 'string' ? row.default : '';
    const timeout = typeof row.timeout === 'string' ? row.timeout : '24h';
    const options = Array.isArray(row.options) ? row.options.filter((option): option is string => typeof option === 'string') : [];
    if (question && defaultOption) ask = { question, options, defaultOption, timeout };
  }
  return { children, ask };
}

export function childBody(parent: number, child: ChildSpec): string {
  const files = child.files.length ? child.files.join(', ') : listedPaths(child.body).join(', ');
  const acceptance = child.acceptance?.trim() ?? '';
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
