import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { DIRECTIVES, loadSupervisorRolePrompt, MAX_NEW_GO_PER_WAKE } from '../../runtime/supervisor-control.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PREREG_PATH = join(import.meta.dirname, 'prereg.json');
const PR_963_COMMIT = '9e9a3623a899fdf1c5f92e021bc0b9cb07ed1187';
const PR_963_FALLBACK_PATCH = join(import.meta.dirname, 'fixtures', 'pr-963.patch');

function git(cwd, args, input) {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function hasCommit(cwd, rev) {
  try {
    git(cwd, ['cat-file', '-e', `${rev}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function loadPrPatch(prCommit) {
  if (hasCommit(REPO_ROOT, prCommit) && hasCommit(REPO_ROOT, `${prCommit}^`)) {
    return git(REPO_ROOT, ['diff', `${prCommit}^..${prCommit}`]);
  }
  if (prCommit === PR_963_COMMIT) {
    return readFile(PR_963_FALLBACK_PATCH, 'utf8');
  }
  return git(REPO_ROOT, ['diff', `${prCommit}^..${prCommit}`]);
}

function isT1ProsePath(relPath) {
  if (relPath === 'README.md' || relPath === 'CONTRIBUTING.md' || relPath === 'SETUP.md') return true;
  if (relPath.startsWith('docs/')) return true;
  if (relPath.startsWith('.agents/skills/')) return true;
  if (relPath.startsWith('.github/') && relPath.endsWith('.md')) return true;
  return false;
}

function shouldKeepForArm(relPath, armName, armSpec) {
  if (!isT1ProsePath(relPath)) return true;
  if (armName === 'A') return true;
  const keepPaths = armSpec.keepPaths ?? [];
  return keepPaths.some((p) => relPath === p || relPath.startsWith(`${p}/`));
}

export function renderT2Prompt(armName) {
  const directivesList = Object.values(DIRECTIVES)
    .map((entry) => `- \`${entry.shape}\` — ${entry.summary}.`)
    .join('\n');

  if (armName === 'A') {
    return null; // Caller uses loadSupervisorRolePrompt()
  }

  if (armName === 'B') {
    return [
      '- You direct lane workers (implementer, fixer, reviewer); do not edit for them in this turn.',
      '- When waiting on the owner, report in plain language: issue, question, and default. Wait for an owner or owner-proxy reply here; never say a GitHub label edit is required.',
      '- On a tick with nothing waiting on the owner, continue the lanes.',
      '- Ask only for credentials, destructive actions, or a real product choice. Otherwise decide and continue.',
      '',
      'End every reply with one fence the wrapper executes. Prose comes first. The fence is the decision, not a suggestion.',
      '',
      '```solosteward-directives',
      '{"actions":[<directive>]}',
      '```',
      '',
      'Actions:',
      '',
      directivesList,
      '',
      `On a tick with no pending owner question, include \`advance\`. When \`idleLanes > queuedRtGoCount\`, top up with \`split\`, \`promote\`, or \`create\` (capped at ${MAX_NEW_GO_PER_WAKE} new \`ss:go\` total per wake) instead of leaving lanes idle or using \`hold\`, preferring non-overlapping \`Files:\` with active lanes. On an owner message, include \`unblock\` or \`block\` if it answers a pending item, and \`advance\` only if requested. Never invent a pin SHA.`,
    ].join('\n');
  }

  if (armName === 'C') {
    return [
      'You are the persistent supervisor for this machine. The owner or owner-proxy talks to you like a personal agent. You decide the next step; the wake process only delivers this turn and does not claim, merge, or block.',
      '',
      '```solosteward-directives',
      '{"actions":[<directive>]}',
      '```',
      '',
      'Actions:',
      '',
      directivesList,
    ].join('\n');
  }

  throw new Error(`Unknown T2 arm: ${armName}`);
}

/**
 * Separate `new file mode` sections from a git diff so `git apply -R` can
 * revert PR #963 even if newly added files (e.g. tests) were edited later.
 */
function splitNewFileDiffs(patch) {
  const sections = patch.split(/(?=^diff --git )/m);
  const newFiles = [];
  const remaining = [];
  for (const section of sections) {
    if (!section) continue;
    const headerMatch = section.match(/^diff --git a\/.+ b\/(.+)\n/);
    if (headerMatch && /^new file mode /m.test(section)) {
      newFiles.push(headerMatch[1]);
    } else {
      remaining.push(section);
    }
  }
  return { newFiles, remainingPatch: remaining.join('') };
}

function findSliceIndex(haystack, needle, startHint = 0) {
  if (needle.length === 0) return -1;
  const maxIdx = haystack.length - needle.length;
  const clamped = Math.max(0, Math.min(startHint, maxIdx));
  const matchesAt = (idx) => {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[idx + j] !== needle[j]) return false;
    }
    return true;
  };
  for (let delta = 0; clamped - delta >= 0 || clamped + delta <= maxIdx; delta++) {
    if (clamped + delta <= maxIdx && matchesAt(clamped + delta)) return clamped + delta;
    if (delta > 0 && clamped - delta >= 0 && matchesAt(clamped - delta)) return clamped - delta;
  }
  return -1;
}

async function reverseApplyPatchFallback(destDir, patch) {
  const sections = patch.split(/(?=^diff --git )/m).filter(Boolean);
  for (const section of sections) {
    const headerMatch = section.match(/^diff --git a\/.+ b\/(.+)\n/);
    if (!headerMatch) continue;
    const rel = headerMatch[1];
    const filePath = join(destDir, rel);
    const raw = await readFile(filePath, 'utf8');
    const hadTrailingNewline = raw.endsWith('\n');
    const fileLines = hadTrailingNewline ? raw.slice(0, -1).split('\n') : raw.split('\n');

    const hunks = section.split(/(?=^@@ )/m).slice(1);
    for (const hunk of hunks) {
      const lines = hunk.split('\n');
      const header = lines[0];
      const hunkMatch = header.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      const newStart = hunkMatch ? Math.max(0, Number(hunkMatch[1]) - 1) : 0;

      const bodyLines = lines.slice(1).filter((l) => l !== '\\ No newline at end of file');
      if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === '') bodyLines.pop();

      const afterLines = [];
      const beforeLines = [];
      const blocks = [];
      let curRemoved = [];
      let curAdded = [];
      const flushBlock = () => {
        if (curRemoved.length > 0 || curAdded.length > 0) {
          blocks.push({ removed: curRemoved, added: curAdded });
          curRemoved = [];
          curAdded = [];
        }
      };
      for (const l of bodyLines) {
        if (l.startsWith(' ')) {
          flushBlock();
          afterLines.push(l.slice(1));
          beforeLines.push(l.slice(1));
        } else if (l.startsWith('-')) {
          curRemoved.push(l.slice(1));
          beforeLines.push(l.slice(1));
        } else if (l.startsWith('+')) {
          curAdded.push(l.slice(1));
          afterLines.push(l.slice(1));
        }
      }
      flushBlock();

      const fullIdx = findSliceIndex(fileLines, afterLines, newStart);
      if (fullIdx !== -1) {
        fileLines.splice(fullIdx, afterLines.length, ...beforeLines);
        continue;
      }

      let cursor = newStart;
      for (const block of blocks) {
        if (block.added.length === 0) {
          throw new Error(`reverseApplyPatchFallback: cannot reverse pure deletion in ${rel} without context`);
        }
        const idx = findSliceIndex(fileLines, block.added, cursor);
        if (idx === -1) {
          throw new Error(`reverseApplyPatchFallback: failed to locate hunk block in ${rel}`);
        }
        fileLines.splice(idx, block.added.length, ...block.removed);
        cursor = idx + block.removed.length;
      }
    }

    const updated = fileLines.join('\n') + (hadTrailingNewline ? '\n' : '');
    await writeFile(filePath, updated, 'utf8');
  }
}

export async function buildT1Base(destDir, prCommit) {
  const tracked = git(REPO_ROOT, ['ls-files', '-z']).split('\0').filter(Boolean);
  for (const rel of tracked) {
    const src = join(REPO_ROOT, rel);
    const dst = join(destDir, rel);
    await mkdir(dirname(dst), { recursive: true });
    await cp(src, dst);
  }

  const prPatch = await loadPrPatch(prCommit);
  const { newFiles, remainingPatch } = splitNewFileDiffs(prPatch);
  for (const rel of newFiles) {
    await rm(join(destDir, rel), { force: true });
  }
  git(destDir, ['init', '-b', 'main']);
  git(destDir, ['config', 'user.email', 'ablation@roundtable.local']);
  git(destDir, ['config', 'user.name', 'Prose Ablation']);
  if (remainingPatch.trim()) {
    try {
      git(destDir, ['apply', '-R'], remainingPatch);
    } catch {
      if (!hasCommit(REPO_ROOT, prCommit) || !hasCommit(REPO_ROOT, `${prCommit}^`)) {
        await reverseApplyPatchFallback(destDir, remainingPatch);
      } else {
        const modifiedFiles = [...remainingPatch.matchAll(/^diff --git a\/.+ b\/(.+)\n/gm)].map((m) => m[1]);
        const mergeTmp = await mkdtemp(join(tmpdir(), 'rt-ablation-merge-'));
        try {
          for (const rel of modifiedFiles) {
            const baseFile = join(mergeTmp, 'base');
            const theirsFile = join(mergeTmp, 'theirs');
            await writeFile(baseFile, git(REPO_ROOT, ['show', `${prCommit}:${rel}`]), 'utf8');
            await writeFile(theirsFile, git(REPO_ROOT, ['show', `${prCommit}^:${rel}`]), 'utf8');
            git(destDir, ['merge-file', '--theirs', join(destDir, rel), baseFile, theirsFile]);
          }
        } finally {
          await rm(mergeTmp, { recursive: true, force: true });
        }
      }
    }
  }
  git(destDir, ['add', '-A']);
  git(destDir, ['commit', '-m', 'base: snapshot with PR #963 reverted']);
}

export async function buildT1Arms(outRoot, prereg) {
  const t1 = prereg.tasks.T1;
  const baseDir = join(outRoot, 'T1', '_base');
  await rm(baseDir, { recursive: true, force: true });
  await mkdir(baseDir, { recursive: true });
  await buildT1Base(baseDir, t1.prCommit);

  // Build a verification repo with arm commits to assert git diff --stat only touches prose paths.
  const verifyDir = join(outRoot, 'T1', '_verify');
  await rm(verifyDir, { recursive: true, force: true });
  await cp(baseDir, verifyDir, { recursive: true });

  const trackedBase = git(baseDir, ['ls-files', '-z']).split('\0').filter(Boolean);
  const armCommits = {};
  const armDirs = {};

  for (const [armName, armSpec] of Object.entries(t1.arms)) {
    const armDir = join(outRoot, 'T1', `arm-${armName}`);
    await rm(armDir, { recursive: true, force: true });
    await mkdir(armDir, { recursive: true });

    for (const rel of trackedBase) {
      if (!shouldKeepForArm(rel, armName, armSpec)) continue;
      const dst = join(armDir, rel);
      await mkdir(dirname(dst), { recursive: true });
      await cp(join(baseDir, rel), dst);
    }

    git(armDir, ['init', '-b', 'main']);
    git(armDir, ['config', 'user.email', 'ablation@roundtable.local']);
    git(armDir, ['config', 'user.name', 'Prose Ablation']);
    git(armDir, ['add', '-A']);
    git(armDir, ['commit', '-m', `T1 arm ${armName}`]);
    armDirs[armName] = armDir;

    // Also record commit on verifyDir branch for git diff --stat check.
    git(verifyDir, ['checkout', '-B', `arm-${armName}`, 'main']);
    for (const rel of trackedBase) {
      const target = join(verifyDir, rel);
      if (!shouldKeepForArm(rel, armName, armSpec)) {
        await rm(target, { force: true });
      } else {
        await mkdir(dirname(target), { recursive: true });
        await cp(join(baseDir, rel), target);
      }
    }
    git(verifyDir, ['add', '-A']);
    git(verifyDir, ['commit', '--allow-empty', '-m', `T1 arm ${armName}`]);
    armCommits[armName] = git(verifyDir, ['rev-parse', 'HEAD']).trim();
  }

  const diffStats = {};
  const pairs = [['A', 'B'], ['B', 'C'], ['A', 'C']];
  for (const [left, right] of pairs) {
    const stat = git(verifyDir, ['diff', '--stat', armCommits[left], armCommits[right]]);
    const names = git(verifyDir, ['diff', '--name-only', armCommits[left], armCommits[right]])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const nonProse = names.filter((n) => !isT1ProsePath(n));
    if (nonProse.length > 0) {
      throw new Error(`T1 arm ${left} vs ${right} differs in non-prose paths: ${nonProse.join(', ')}`);
    }
    diffStats[`${left}-${right}`] = { stat: stat.trim(), changedFiles: names };
  }

  return { armDirs, diffStats };
}

export async function buildT2Arms(outRoot, prereg) {
  const t2 = prereg.tasks.T2;
  const verifyDir = join(outRoot, 'T2', '_verify');
  await rm(verifyDir, { recursive: true, force: true });
  await mkdir(verifyDir, { recursive: true });
  git(verifyDir, ['init', '-b', 'main']);
  git(verifyDir, ['config', 'user.email', 'ablation@roundtable.local']);
  git(verifyDir, ['config', 'user.name', 'Prose Ablation']);
  await writeFile(join(verifyDir, 'supervisor-role.md'), '');
  git(verifyDir, ['add', 'supervisor-role.md']);
  git(verifyDir, ['commit', '-m', 'base']);

  const armPrompts = {};
  const armCommits = {};

  for (const armName of Object.keys(t2.arms)) {
    const rendered = armName === 'A' ? await loadSupervisorRolePrompt() : renderT2Prompt(armName);
    armPrompts[armName] = rendered;

    const armDir = join(outRoot, 'T2', `arm-${armName}`);
    await rm(armDir, { recursive: true, force: true });
    await mkdir(armDir, { recursive: true });
    await writeFile(join(armDir, 'supervisor-role.md'), rendered, 'utf8');

    git(verifyDir, ['checkout', '-B', `arm-${armName}`, 'main']);
    await writeFile(join(verifyDir, 'supervisor-role.md'), rendered, 'utf8');
    git(verifyDir, ['add', 'supervisor-role.md']);
    git(verifyDir, ['commit', '-m', `T2 arm ${armName}`]);
    armCommits[armName] = git(verifyDir, ['rev-parse', 'HEAD']).trim();
  }

  const diffStats = {};
  for (const [left, right] of [['A', 'B'], ['B', 'C'], ['A', 'C']]) {
    const stat = git(verifyDir, ['diff', '--stat', armCommits[left], armCommits[right]]);
    const names = git(verifyDir, ['diff', '--name-only', armCommits[left], armCommits[right]])
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.some((n) => n !== 'supervisor-role.md')) {
      throw new Error(`T2 arm ${left} vs ${right} differs in unexpected paths: ${names.join(', ')}`);
    }
    diffStats[`${left}-${right}`] = { stat: stat.trim(), changedFiles: names };
  }

  return { armPrompts, diffStats };
}

export async function buildAllArms(outRoot) {
  const prereg = JSON.parse(await readFile(PREREG_PATH, 'utf8'));
  await mkdir(outRoot, { recursive: true });
  const t1 = await buildT1Arms(outRoot, prereg);
  const t2 = await buildT2Arms(outRoot, prereg);
  return { t1, t2, outRoot };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outIdx = process.argv.indexOf('--out');
  const outRoot = outIdx !== -1 && process.argv[outIdx + 1]
    ? resolve(process.argv[outIdx + 1])
    : await mkdtemp(join(tmpdir(), 'rt-prose-arms-'));
  const result = await buildAllArms(outRoot);
  console.log(JSON.stringify({
    outRoot: result.outRoot,
    t1Diffs: result.t1.diffStats,
    t2Diffs: result.t2.diffStats,
  }, null, 2));
}
