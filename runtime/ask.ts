/** Rare owner questions. One comment, four lines, default on timeout. */
import { issueHasLabel } from './intake.ts';
import type { LaneForge } from './lanes.ts';
import { DEFAULT_ASK_TIMEOUT } from './project-config.ts';
import type { SupervisorInbox } from './supervisor-inbox.ts';

export type Ask = {
  question: string;
  options: string[];
  defaultOption: string;
  timeout: string;
};

export function formatAsk(ask: Ask): string {
  const options = ask.options.length ? ask.options.join(' | ') : ask.defaultOption;
  return [
    `Question: ${ask.question}`,
    `Options: ${options}`,
    `Default: ${ask.defaultOption}`,
    `Timeout: ${ask.timeout || DEFAULT_ASK_TIMEOUT}`,
  ].join('\n');
}

export function parseAsk(body: string): Ask | null {
  const question = body.match(/^Question:\s*(.+)$/m)?.[1]?.trim();
  const options = body.match(/^Options:\s*(.+)$/m)?.[1]?.split('|').map((part) => part.trim()).filter(Boolean) ?? [];
  const defaultOption = body.match(/^Default:\s*(.+)$/m)?.[1]?.trim();
  const timeout = body.match(/^Timeout:\s*(.+)$/m)?.[1]?.trim();
  if (!question || !defaultOption || !timeout) return null;
  return { question, options, defaultOption, timeout };
}

export function timeoutMs(text: string): number {
  const match = text.trim().match(/^(\d+)\s*(h|m|s)$/i);
  if (!match) return 24 * 60 * 60 * 1000;
  const n = Number(match[1]);
  if (match[2].toLowerCase() === 'h') return n * 60 * 60 * 1000;
  if (match[2].toLowerCase() === 'm') return n * 60 * 1000;
  return n * 1000;
}

export async function postAsk(
  forge: LaneForge,
  issue: number,
  ask: Ask,
  options?: { inbox?: SupervisorInbox; slug?: string; laneId?: string; title?: string; now?: () => number },
): Promise<void> {
  await forge.comment(issue, formatAsk(ask));
  await forge.addLabels(issue, ['ss:ask']);
  options?.inbox?.enqueue({
    kind: 'ask',
    issue,
    slug: options.slug,
    laneId: options.laneId,
    title: options.title,
    ask,
    createdAt: options.now ? new Date(options.now()).toISOString() : undefined,
  });
}

export async function settleAsks(forge: LaneForge, now: number): Promise<number> {
  let settled = 0;
  for (const issue of await forge.listIssues()) {
    if (issue.state !== 'open' || (!issueHasLabel(issue, 'ss:ask') && !issueHasLabel(issue, 'rt:ask'))) continue;
    const comments = await forge.listComments(issue.number);
    const askIndex = comments.findLastIndex((comment) => parseAsk(comment.body));
    if (askIndex < 0) continue;
    const askComment = comments[askIndex];
    const ask = parseAsk(askComment.body);
    if (!ask) continue;
    const later = comments.slice(askIndex + 1).filter((comment) => !comment.body.startsWith('Question:') && !comment.body.startsWith('Resolved:') && !comment.body.startsWith('<!-- ss:') && !comment.body.startsWith('<!-- rt:'));
    if (later.length) {
      const askLabels = ['ss:ask', 'rt:ask'].filter((label) => issueHasLabel(issue, label));
      if (askLabels.length) await forge.removeLabels(issue.number, askLabels);
      settled += 1;
      continue;
    }
    const due = Date.parse(askComment.createdAt) + timeoutMs(ask.timeout);
    if (!Number.isFinite(due) || due > now) continue;
    await forge.comment(issue.number, `Resolved: default\n${ask.defaultOption}`);
    const askLabels = ['ss:ask', 'rt:ask'].filter((label) => issueHasLabel(issue, label));
    if (askLabels.length) await forge.removeLabels(issue.number, askLabels);
    if (ask.defaultOption === 'block') {
      await forge.addLabels(issue.number, ['ss:blocked']);
      const goLabels = ['ss:go', 'rt:go'].filter((label) => issueHasLabel(issue, label));
      if (goLabels.length) await forge.removeLabels(issue.number, goLabels);
    }
    settled += 1;
  }
  return settled;
}
