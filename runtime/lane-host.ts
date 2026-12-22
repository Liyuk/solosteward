/** Adapts the production GitHub and git clients to the lane interfaces. */
import { createForgeClient } from './forge-github.ts';
import { createGitClient } from './git-github.ts';
import type { CheckCard, LaneForge, LaneGit } from './lanes.ts';

export async function createLaneServices(
  checkout: string,
  worktreesRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ forge: LaneForge; git: LaneGit }> {
  const gh = await createForgeClient({ workspace: checkout, env });
  const git = await createGitClient({ workspace: checkout, env, worktreesRoot });
  const laneGit: LaneGit = {
    ensureWorktree: (issue, branch) => git.ensureWorktree(issue, branch),
    removeWorktree: (issue, branch) => git.removeWorktree(issue, branch),
    pruneWorktrees: (activeIssues) => git.pruneWorktrees(activeIssues),
    head: (worktree) => git.head(worktree),
    ahead: (worktree, baseRef) => git.ahead(worktree, baseRef),
    changedFiles: (worktree, baseRef) => git.changedFiles(worktree, baseRef),
    commitAll: (worktree, message) => git.commitAll(worktree, message),
    diff: (worktree, baseRef) => git.diffRange(worktree, baseRef),
    pushLane: (branch, worktree) => git.pushLaneBranch(branch, worktree),
    updateFromDefault: (worktree) => git.updateFromDefault(worktree),
    status: (worktree) => git.status(worktree),
    porcelainStatus: (worktree) => git.porcelainStatus(worktree),
    restoreClean: (worktree, head) => git.restoreClean(worktree, head),
  };
  const laneForge: LaneForge = {
    listIssues: () => gh.listIssueCards(),
    addLabels: (issue, labels) => gh.addLabels(issue, labels),
    removeLabels: (issue, labels) => gh.removeLabels(issue, labels),
    comment: (issue, body) => gh.addComment(issue, body),
    listComments: (issue) => gh.listComments(issue),
    closeIssue: (issue) => gh.closeIssue(issue),
    async findPull(branch) {
      const hit = await gh.findPullRequestForBranch(branch);
      if (!hit) return null;
      const pr = await gh.getPullRequest(hit.number);
      return {
        number: hit.number,
        branch,
        headSha: pr?.headSha ?? hit.headSha,
        merged: pr?.merged ?? false,
        body: pr?.body ?? '',
        ...(pr?.mergeable != null ? { mergeable: pr.mergeable } : {}),
        ...(pr?.mergeStateStatus != null ? { mergeStateStatus: pr.mergeStateStatus } : {}),
      };
    },
    openPull: (input) => gh.createPullRequest(input),
    async checks(sha) {
      const runs = await gh.listCheckRuns(sha);
      return runs.map((run): CheckCard => ({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        runId: run.runId,
        ...(run.jobId !== undefined ? { jobId: run.jobId } : {}),
        ...(run.workflowRunId !== undefined ? { workflowRunId: run.workflowRunId } : {}),
        ...(run.runnerName !== undefined ? { runnerName: run.runnerName } : {}),
        ...(run.stepsCount !== undefined ? { stepsCount: run.stepsCount } : {}),
      }));
    },
    failedLog: (runId) => gh.getFailedCheckLog(runId),
    rerunWorkflowRun: (runId) => gh.rerunWorkflowRun(runId),
    merge: (pr) => gh.squashMergeEmpty(pr),
    defaultBranch: () => git.defaultBranchName(),
    defaultHead: () => gh.defaultBranchHead(),
    createIssue: (input) => gh.createIssue(input),
    diff: (pr) => gh.getPullRequestDiff(pr),
  };
  return { forge: laneForge, git: laneGit };
}
