import type { AbandonOptions } from './cli.ts'
import type { PoolSlot } from './state.ts'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { NotMineError, PausedError, wrapError } from './errors.ts'
import { branchExists, currentBranch, park, pruneWorktrees, rebaseInProgress, revOf } from './git.ts'
import { layoutOf, resolveStartRef } from './layout.ts'
import { exec, run } from './shell.ts'
import { branchNamed, claim, claimOn, clearForResume, clearFrom, clearSlot, release, scanPool, slotForPath, taskOf } from './state.ts'

/**
 * What `abandon` freed, for a caller that asked with a locator rather than a task name. A no-op on
 * an already-free slot still names the slot: the answer to "did you let go of this directory" is
 * yes, and it is the same directory it was given.
 */
export interface AbandonResult {
  slot: string | null
  path: string | null
  task: string | null
  branch: string | null
  /** the ref was kept (`--keep-branch`), so `start --resume` can bring it back */
  keptBranch: boolean
}

/**
 * What is about to be thrown away, in the caller's language: how many commits, their subjects, and
 * the one command that brings them back. Older ones are collapsed into a count — a discard list is
 * a receipt, not a history.
 */
async function discardSummary(mainDir: string, baseBranch: string, branch: string): Promise<string> {
  const counted = await exec('git', [
    '-C',
    mainDir,
    'rev-list',
    '--count',
    `${baseBranch}..${branch}`,
  ])
  const total = Number(counted.stdout.trim())
  if (counted.status !== 0 || !Number.isFinite(total) || total === 0)
    return ''

  const logged = await exec('git', [
    '-C',
    mainDir,
    'log',
    '-n',
    '5',
    '--format=%s',
    `${baseBranch}..${branch}`,
  ])
  const subjects = logged.stdout.split('\n').map(line => line.trim()).filter(Boolean)
  const more = total > subjects.length
    ? `\n  … and ${total - subjects.length} more`
    : ''
  const listed = subjects.length > 0
    ? `\n${subjects.map(subject => `  - ${subject}`).join('\n')}${more}`
    : ''
  const noun = total === 1
    ? 'commit'
    : 'commits'
  return `discarding ${total} ${noun} (${total === 1
    ? 'it stays'
    : 'they stay'} in the reflog)${listed}`
}

/**
 * A slot is a `slot-N` directory, but callers do not know that name — they have the path `start`
 * printed or the branch it created. Both are locators: the pool is what maps them back to a slot,
 * so a path is never parsed and a name is never guessed.
 */
type Selection
  = | { kind: 'target', branch: string, slot: PoolSlot | undefined }
    | { kind: 'free', dir: string }

/** The branch is the slot's identity: a slot with no branch checked out has nothing to abandon. */
function selectionOf(slot: PoolSlot): Selection {
  return slot.branch !== ''
    ? { kind: 'target', branch: slot.branch, slot }
    : { kind: 'free', dir: slot.dir }
}

async function selectionFrom(
  pool: PoolSlot[],
  opts: AbandonOptions,
  name: string | undefined,
  mainDir: string,
): Promise<Selection> {
  if (opts.path !== undefined) {
    const slot = slotForPath(pool, opts.path)
    // exit 3: the path is not a slot of this pool, so there is nothing to let go of here
    if (!slot)
      throw new NotMineError(`no slot at ${opts.path}`)
    return selectionOf(slot)
  }
  if (opts.branch !== undefined) {
    const wanted = opts.branch.replace(/^refs\/heads\//, '')
    const slot = pool.find(s => s.branch === wanted)
    if (slot)
      return selectionOf(slot)
    // No slot is standing on it, but the branch itself (or a parked slot's kept record) may still
    // exist: abandoning it is the same branch-only cleanup as `abandon <task>`.
    if (await branchExists(mainDir, wanted) || pool.some(s => s.branch === '' && s.fromBranch === wanted))
      return { kind: 'target', branch: wanted, slot: undefined }
    throw new NotMineError(`no slot on branch ${opts.branch}`)
  }
  // An exact branch wins; a bare name means the branch `start` would have made for it. Nothing is
  // looked up in the pool first: the branch may outlive its slot, and that is still ours to drop.
  const branch = await branchNamed(mainDir, name ?? '', opts.branchPrefix)
  return {
    kind: 'target',
    branch,
    slot: pool.find(s => s.branch === branch),
  }
}

export async function runAbandon(opts: AbandonOptions, task?: string): Promise<AbandonResult> {
  const layout = await layoutOf()
  // abandon never names a start point; it parks at the default branch (master, then main).
  const baseBranch = await resolveStartRef(undefined, layout.mainDir)
  const { root, mainDir } = layout
  const keepBranch = opts.keepBranch === true

  try {
    const pool = await scanPool(root, mainDir)
    const selection = await selectionFrom(pool, opts, task, mainDir)
    // Re-running is normal on the caller's side (a retry, or a delete that happens twice): a free
    // slot has nothing left to discard, which is a no-op, not a failure.
    if (selection.kind === 'free') {
      console.log(`\nNothing to abandon — slot ${selection.dir} is free.\n`)
      return {
        slot: selection.dir,
        path: path.join(root, selection.dir),
        task: null,
        branch: null,
        keptBranch: false,
      }
    }
    const { branch, slot } = selection
    // What a person reads: the branch with its prefix off, or the branch itself when it has none.
    const name = taskOf(branch, opts.branchPrefix)
    const hasBranch = await branchExists(mainDir, branch)
    const hasWorktree = slot !== undefined && existsSync(slot.path)

    // Re-running is normal (an agent retries blindly), so say so and touch nothing rather than
    // walking through three steps that would all be no-ops.
    if (!hasBranch && !slot) {
      clearKeptRecords(root, pool, branch)
      console.log(`\nNothing to abandon — ${branch} does not exist and no slot is working on ${name}.\n`)
      return {
        slot: null,
        path: null,
        task: name,
        branch,
        keptBranch: false,
      }
    }

    // A slot mid-discard is not a slot anyone else may touch either.
    if (slot && !claim(root, slot.dir)) {
      const holder = claimOn(root, slot.dir)
      throw new PausedError(
        `slot ${slot.dir} is busy (${holder
          ? `pid ${holder}`
          : 'another command'})`
          + ' — nothing was changed, run the same command again when it is done',
      )
    }

    try {
      return await discard({
        task: name,
        branch,
        baseBranch,
        root,
        mainDir,
        pool,
        slot,
        hasBranch,
        hasWorktree,
        keepBranch,
      })
    }
    finally {
      if (slot)
        release(root, slot.dir)
    }
  }
  catch (err) {
    // the wrapper must not turn a pause (2) or "not mine" (3) into a plain failure
    throw wrapError('abandon failed', err)
  }
}

interface DiscardContext {
  task: string
  branch: string
  baseBranch: string
  root: string
  mainDir: string
  pool: PoolSlot[]
  slot: { dir: string, path: string } | undefined
  hasBranch: boolean
  hasWorktree: boolean
  keepBranch: boolean
}

/** Drop kept-branch start points in parked slots that name `branch`. */
function clearKeptRecords(root: string, pool: PoolSlot[], branch: string): void {
  for (const slot of pool) {
    if (slot.branch === '' && slot.fromBranch === branch)
      clearFrom(root, slot.dir)
  }
}

async function discard(ctx: DiscardContext): Promise<AbandonResult> {
  const { task, branch, baseBranch, root, mainDir, pool, slot, hasBranch, hasWorktree, keepBranch } = ctx

  // No worktree holds this task any more (its directory was deleted, or a finished slot was
  // cleaned up by hand). The branch is the task's only remaining trace, so dropping it is the job.
  if (!slot) {
    console.log(`\n[1/2] no slot is working on ${task} — ${keepBranch
      ? `keeping ${branch} anyway`
      : 'dropping the branch anyway'}\n`)
    if (!keepBranch)
      await printDiscard(mainDir, baseBranch, branch)
    console.log(`\n[2/2] pruning the leftover binding, then ${keepBranch
      ? `leaving ${branch} alone`
      : `deleting ${branch}`}\n`)
    // a binding whose directory is gone still "checks out" the branch, and git refuses to delete
    // a branch a worktree has checked out — clear the residue first
    await pruneWorktrees(mainDir)
    if (!keepBranch) {
      await deleteBranch(mainDir, branch)
      clearKeptRecords(root, pool, branch)
    }
    console.log('\nDone. Base branch untouched.\n')
    return {
      slot: null,
      path: null,
      task,
      branch,
      keptBranch: keepBranch,
    }
  }

  const worktreeDir = slot.path
  console.log(`\n[1/3] abandoning ${branch} in ${slot.dir}\n`)

  // A finish that paused on a conflict left a rebase in flight. Abort it: the work is being thrown
  // away, so there is nothing to resolve, and the slot has to be back on its own branch before we
  // can park it.
  if (hasWorktree && await rebaseInProgress(worktreeDir)) {
    await run('git', ['-C', worktreeDir, 'rebase', '--abort'])
    console.log('aborted the rebase that finish paused on\n')
  }

  // Both checks come before anything is touched. The slot is ours (just claimed), but it must also
  // be on the task's branch: resetting someone else's checkout would destroy a different task's day.
  const head = hasWorktree
    ? await currentBranch(worktreeDir)
    : ''
  if (head && head !== branch)
    throw new Error(`slot ${slot.dir} is on branch ${head}, not ${branch} — nothing was changed`)

  if (hasBranch) {
    if (keepBranch) {
      const tip = await revOf(mainDir, branch)
      console.log(`keeping ${branch} at ${tip.slice(0, 7)} — the slot is parked, the branch is not touched\n`)
    }
    else {
      await printDiscard(mainDir, baseBranch, branch)
    }
  }

  if (hasWorktree) {
    const status = await exec('git', [
      '-C',
      worktreeDir,
      'status',
      '--porcelain',
      '-uall',
    ])
    const dropped = status.stdout.split('\n').filter(line => line.trim().length > 0).length
    await run('git', ['-C', worktreeDir, 'reset', '--hard'])
    // node_modules is gitignored, so `clean -fd` leaves the dependencies alone — that is the whole
    // point of parking a slot instead of deleting it
    await run('git', ['-C', worktreeDir, 'clean', '-fd'])
    if (dropped > 0) {
      console.log(`dropped ${dropped} uncommitted entr${dropped === 1
        ? 'y'
        : 'ies'}\n`)
    }
  }

  console.log(`\n[2/3] parking slot ${slot.dir} (detached at ${baseBranch}, worktree binding kept)\n`)
  if (hasWorktree)
    await park(mainDir, worktreeDir, baseBranch)
  else
    await pruneWorktrees(mainDir) // the directory is gone; git would still refuse to delete its branch

  console.log(`\n[3/3] freeing ${slot.dir} and ${keepBranch
    ? `keeping ${branch}`
    : `deleting ${branch}`}\n`)
  if (!keepBranch) {
    if (hasBranch)
      await deleteBranch(mainDir, branch)
    clearKeptRecords(root, pool, branch)
  }

  // `--keep-branch` leaves the branch and its recorded start point for `start --resume`; every
  // other abandon clears everything the slot held.
  if (keepBranch && hasBranch)
    clearForResume(root, slot.dir)
  else
    clearSlot(root, slot.dir)

  console.log('\nDone. Work discarded, base branch untouched, dependencies kept.\n')
  return {
    slot: slot.dir,
    path: worktreeDir,
    task,
    branch,
    keptBranch: keepBranch && hasBranch,
  }
}

async function printDiscard(mainDir: string, baseBranch: string, branch: string): Promise<void> {
  const summary = await discardSummary(mainDir, baseBranch, branch)
  const tip = await revOf(mainDir, branch)
  if (summary)
    console.log(`${summary}\n  recover: git branch ${branch}-rescued ${tip}\n`)
}

async function deleteBranch(mainDir: string, branch: string): Promise<void> {
  const deleted = await exec('git', ['-C', mainDir, 'branch', '-D', branch])
  if (deleted.status !== 0)
    console.warn(`warning: could not delete branch ${branch} — remove it manually (${deleted.stdout.trim()})`)
}
