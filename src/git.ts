import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { exec, run } from './shell.ts'

/** True when `ref` resolves to a commit. */
export async function refExists(repoDir: string, ref: string): Promise<boolean> {
  const result = await exec('git', [
    '-C',
    repoDir,
    'rev-parse',
    '--verify',
    '--quiet',
    `${ref}^{commit}`,
  ])
  return result.status === 0
}

export async function branchExists(mainDir: string, branch: string): Promise<boolean> {
  const result = await exec('git', [
    '-C',
    mainDir,
    'show-ref',
    '--verify',
    '--quiet',
    `refs/heads/${branch}`,
  ])
  return result.status === 0
}

/** Branch name at HEAD, or "" when the worktree is detached (a parked slot). */
export async function currentBranch(dir: string): Promise<string> {
  const result = await exec('git', [
    '-C',
    dir,
    'symbolic-ref',
    '--short',
    'HEAD',
  ])
  return result.status === 0
    ? result.stdout.trim()
    : ''
}

/** The whole message of HEAD — what a commit says now, before anything lands it. */
export async function headMessage(dir: string): Promise<string> {
  const result = await exec('git', [
    '-C',
    dir,
    'log',
    '-1',
    '--format=%B',
  ])
  return result.status === 0
    ? result.stdout.trim()
    : ''
}

/**
 * The branch a worktree is standing on, even while a rebase is stopped.
 *
 * `symbolic-ref` only answers for a checked-out branch: mid-rebase HEAD is detached at the commit
 * being rebased onto. Git keeps the branch it came from in the rebase state, which is the only
 * place that fact survives — a task with a branch name of its own would otherwise be unfindable
 * exactly when `finish` is re-run. "" when the worktree is parked and no rebase is in flight.
 */
export async function branchAt(dir: string): Promise<string> {
  const head = await currentBranch(dir)
  if (head !== '')
    return head

  for (const backend of ['rebase-merge', 'rebase-apply']) {
    const found = await exec('git', [
      '-C',
      dir,
      'rev-parse',
      '--git-path',
      `${backend}/head-name`,
    ])
    if (found.status !== 0)
      continue
    // `--git-path` answers relative to `dir` for a repository whose git dir is `.git`
    const file = found.stdout.trim()
    let name = ''
    try {
      name = readFileSync(path.resolve(dir, file), 'utf8').trim()
    }
    catch {
      continue
    }
    if (name.startsWith('refs/heads/'))
      return name.slice('refs/heads/'.length)
  }
  return ''
}

/**
 * How a branch name would resolve on checkout: `local`, `remote` (only a remote-tracking branch
 * exists, and git creates the local one), or `''` when neither does.
 *
 * `refExists` cannot answer this: it asks `rev-parse`, which does not apply checkout's
 * "remote branch of the same name" rule. A caller resuming a branch needs the same answer git
 * will reach, or it refuses a branch git would happily check out.
 */
export async function branchSource(mainDir: string, name: string): Promise<'' | 'local' | 'remote'> {
  if (await branchExists(mainDir, name))
    return 'local'

  const found = await exec('git', [
    '-C',
    mainDir,
    'for-each-ref',
    '--format=%(refname)',
    `refs/remotes/*/${name}`,
  ])
  if (found.status !== 0)
    return ''
  const refs = found.stdout.split('\n').map(line => line.trim()).filter(Boolean)
  if (refs.length > 1) {
    const names = refs.map(ref => ref.slice('refs/remotes/'.length)).join(', ')
    throw new Error(`branch ${name} exists on several remotes (${names}) — check it out by hand and delete the copy you do not want`)
  }
  return refs.length === 1
    ? 'remote'
    : ''
}

/**
 * The worktree that has `branch` checked out, or "" when none does. Git refuses to move a branch a
 * worktree is standing on, so this is asked before anything is squashed: failing later would undo
 * a squash-and-rebase that had already run.
 */
export async function checkedOutAt(mainDir: string, branch: string): Promise<string> {
  const list = await exec('git', [
    '-C',
    mainDir,
    'worktree',
    'list',
    '--porcelain',
  ])
  if (list.status !== 0)
    return ''
  let where = ''
  for (const line of list.stdout.split('\n')) {
    if (line.startsWith('worktree '))
      where = line.slice('worktree '.length).trim()
    else if (line.trim() === `branch refs/heads/${branch}`)
      return where
  }
  return ''
}

/**
 * One sentence for a branch another worktree stands on, naming where. Git will not move that
 * ref, and every caller that stops here has already changed nothing.
 */
export function standingElsewhere(ref: string, where: string): string {
  return `${ref} is checked out in another worktree (${where}) — git will not move it, nothing was landed`
}

/** Commit id for `ref`, or "" when it does not resolve. */
export async function revOf(dir: string, ref: string): Promise<string> {
  const result = await exec('git', [
    '-C',
    dir,
    'rev-parse',
    '--verify',
    '--quiet',
    `${ref}^{commit}`,
  ])
  return result.status === 0
    ? result.stdout.trim()
    : ''
}

/** The newest common ancestor of two commits, or "" when they share none. */
export async function mergeBaseOf(repoDir: string, a: string, b = 'HEAD'): Promise<string> {
  const result = await exec('git', [
    '-C',
    repoDir,
    'merge-base',
    a,
    b,
  ])
  return result.status === 0
    ? result.stdout.trim()
    : ''
}

/** True when `ancestor` is reachable from `descendant`. */
export async function isAncestor(repoDir: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await exec('git', [
    '-C',
    repoDir,
    'merge-base',
    '--is-ancestor',
    ancestor,
    descendant,
  ])
  return result.status === 0
}

/** Detach a slot at `at` while keeping the worktree binding — this is what "parked" means. */
export async function park(mainDir: string, slotDir: string, at: string): Promise<void> {
  await run('git', [
    '-C',
    slotDir,
    'checkout',
    '--detach',
    at,
  ], { cwd: mainDir })
}

/**
 * True while a rebase is stopped mid-flight in `worktreeDir` — either on a conflict, or paused
 * because the last `--continue` found nothing staged. `finish` resumes it; `abandon` aborts it.
 */
export async function rebaseInProgress(worktreeDir: string): Promise<boolean> {
  const gitDir = await exec('git', [
    '-C',
    worktreeDir,
    'rev-parse',
    '--absolute-git-dir',
  ])
  if (gitDir.status !== 0)
    return false
  const dir = gitDir.stdout.trim()
  return existsSync(path.join(dir, 'rebase-merge')) || existsSync(path.join(dir, 'rebase-apply'))
}

/**
 * Collapse every commit between `from` and HEAD into a single one, in place: `reset --soft` back to
 * `from`, then commit what the index already holds.
 *
 * `from` is the caller's chosen boundary, not a merge base: a stacked task must say whether its
 * landing includes the base snapshot, and the squash must start exactly there.
 *
 * Deliberately avoids `git merge --squash`: that runs a real merge in the main repository and, on
 * a conflict, leaves an index with no `MERGE_HEAD` — nothing to `--abort`, nothing to resume, and a
 * re-run conflicts again. A soft reset never merges, so it cannot conflict at all, and it runs in
 * the slot where the worktree is the one being edited.
 *
 * **The title is never derived.** A PR's title comes from the form, not from the commits, and so
 * does this one: the caller passes it, verbatim. The branch's own messages are drafts and are
 * dropped — `-m` is the whole landing message, not just its subject. Everything that survives is
 * therefore re-created, so the landing commit is stamped with the landing time: keeping a draft's
 * timestamp would put a non-monotonic date in the base's history. The one exception is a branch
 * that already carries the landing commit — one commit, that exact message — because a re-run
 * after a paused or failed finish must not rewrite work into a new sha.
 *
 * A branch whose commits add up to no tree change has nothing to land: its commits are dropped —
 * itself a no-op, since the tree already equals `from` — rather than landing draft messages
 * that carry no content, or an empty commit that would be pure noise.
 *
 * Returns how many commits the branch had (0 = nothing to land, 1 = kept or replaced, 2+ =
 * collapsed), which is what the step log reports.
 */
export async function squashCommits(repoDir: string, from: string, message: string): Promise<number> {
  if (from === '')
    return 0

  const count = await exec('git', [
    '-C',
    repoDir,
    'rev-list',
    '--count',
    `${from}..HEAD`,
  ])
  if (count.status !== 0)
    return 0
  const before = Number(count.stdout.trim())
  if (before <= 0)
    return 0

  // Commits that cancel each other out leave no tree difference. Drop them: a task with no net
  // change has nothing to land, and `reset --hard` to `from` is lossless — the trees are
  // already identical. Landing them instead would put draft commits on the base; landing an empty
  // commit would be noise. This has to run before the rewrite below, so one empty commit gets the
  // same treatment as ten.
  const diff = await exec('git', [
    '-C',
    repoDir,
    'diff',
    '--quiet',
    from,
    'HEAD',
  ])
  if (diff.status === 0) {
    await run('git', ['-C', repoDir, 'reset', '--hard', from])
    return 0
  }
  if (diff.status !== 1)
    throw new Error(`git diff --quiet ${from}..HEAD failed (${diff.status})\n${diff.stdout.trimEnd()}`)

  // The branch may already carry the landing commit — one commit whose whole message is already
  // what the caller passed. Nothing to do then: same bytes, same sha. `%B` is subject and body
  // together, so a multi-line title compares as one string too.
  if (before === 1) {
    const existing = await exec('git', [
      '-C',
      repoDir,
      'log',
      '-1',
      '--format=%B',
    ])
    if (existing.stdout.trim() === message.trim())
      return 1
  }

  await run('git', ['-C', repoDir, 'reset', '--soft', from])
  await run('git', ['-C', repoDir, 'commit', '-m', message])
  return before
}

/**
 * Force-deletes `branch`, but only when it still points at the same commit as `at`.
 * Setup/finish rollbacks run before any user commit, so "unchanged from the start point" is the
 * proof that nothing is being thrown away.
 */
export async function deleteBranchIfUnchanged(mainDir: string, branch: string, at: string): Promise<boolean> {
  const [branchRev, atRev] = await Promise.all([
    revOf(mainDir, branch),
    revOf(mainDir, at),
  ])
  if (!branchRev || !atRev || branchRev !== atRev)
    return false
  const result = await exec('git', ['-C', mainDir, 'branch', '-D', branch])
  return result.status === 0
}

export async function pruneWorktrees(mainDir: string): Promise<void> {
  await run('git', ['-C', mainDir, 'worktree', 'prune'])
}
