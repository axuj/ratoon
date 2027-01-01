import type { StartOptions } from './cli.ts'
import type { PoolSlot, StateSnapshot } from './state.ts'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { NotMineError, PausedError, wrapError } from './errors.ts'
import { branchExists, branchSource, checkedOutAt, currentBranch, deleteBranchIfUnchanged, park, pruneWorktrees, revOf, standingElsewhere } from './git.ts'
import { describeHooks, loadHooks } from './hooks.ts'
import { layoutOf, resolveStartRef } from './layout.ts'
import { exec, rmrf, run } from './shell.ts'
import { branchNamed, claim, claimOn, clearDeferred, clearFrom, clearSlot, foreignSlotPaths, isFree, release, restoreState, scanPool, setDeferred, setFrom, slotForPath, snapshotState, taskOf } from './state.ts'

function message(err: unknown): string {
  return err instanceof Error
    ? err.message
    : String(err)
}

/**
 * What `start` did, for callers that need to bind to the slot instead of reading the log.
 *
 * `from` / `fromSha` are the start point this task carries to `finish` — written down only when
 * the task was cut with `--from` and not `--no-stack`. Empty means it carries none, and `finish`
 * has nothing to ask. Where the branch was cut is not reported: the caller named that ref itself.
 */
export interface StartResult {
  /** slot directory name, e.g. `slot-0` */
  slot: string
  /** absolute path of the worktree */
  path: string
  branch: string
  /** the start point this task carries to finish; "" when it carries none */
  from: string
  /** that start point's commit, full sha; "" when it carries none */
  fromSha: string
  /** the display name derived from the branch — `ratoon/x` is `x`, `t3/x` is `t3/x` */
  task: string
  /** the pool the slot lives in */
  root: string
  /** this start added the slot to the pool (`git worktree add`), rather than reusing one */
  created: boolean
  /** `--resume`: an existing branch was checked out, no branch was created */
  resumed: boolean
  /** plugins whose `onStart` this slot still owes to `ratoon setup`; `[]` when nothing is pending */
  deferred: string[]
}

/**
 * The branch a `start` names. A name with a slash is a branch and is used as it stands — that is
 * how a caller brings one of its own (`t3/abc`). A bare name is a task and gets the prefix.
 */
function branchName(opts: StartOptions, name: string): string {
  const given = name.replace(/^refs\/heads\//, '')
  return given.includes('/')
    ? given
    : `${opts.branchPrefix}${given}`
}

/**
 * The branch a `--resume` names. A slash says "this is the branch" — including one that exists only
 * on a remote, which no local lookup would find. A bare name is a task, unless a branch of exactly
 * that name already exists.
 */
async function resumableBranch(mainDir: string, name: string, branchPrefix: string): Promise<string> {
  return branchNamed(mainDir, name, branchPrefix)
}

interface RecordedStart {
  from: string
  fromSha: string
  /** written before records carried the branch column; bound to the branch when resumed */
  legacy: boolean
}

/**
 * The start point a slot still carries for `branch`. A record written for another branch is not
 * this branch's; a record without a branch name is the older two-column format, adopted by the
 * slot it is resumed from.
 */
function recordedStart(slot: PoolSlot | undefined, branch: string): RecordedStart | undefined {
  if (!slot || slot.from === '' || slot.fromSha === '')
    return undefined
  if (slot.fromBranch === branch)
    return { from: slot.from, fromSha: slot.fromSha, legacy: false }
  if (slot.fromBranch === '')
    return { from: slot.from, fromSha: slot.fromSha, legacy: true }
  return undefined
}

export async function runStart(opts: StartOptions, name: string): Promise<StartResult> {
  const layout = await layoutOf()
  const { root, mainDir } = layout
  const resume = opts.resume === true
  const branch = resume
    ? await resumableBranch(mainDir, name, opts.branchPrefix)
    : branchName(opts, name)

  // A named start point is recorded by default: naming one by hand means building on another
  // task, and finish must then be told how to land it. `--no-stack` is the tool's way of cutting
  // from a fetched sha without leaving a question behind.
  //
  // A resumed branch has no start point to name: it is already where it is, and nothing is
  // recorded — which is exactly why finish has no include/skip question to ask afterwards.
  const stacked = !resume && opts.from !== undefined && opts.stack !== false
  const from = resume
    ? ''
    : await resolveStartRef(opts.from, mainDir)
  if (!resume)
    await warnUncommittedMain(mainDir, from)

  // The ref has to be there before a slot is claimed: a missing branch is a plain failure, and a
  // branch another worktree stands on cannot be checked out twice. Whether one of *this* pool's
  // slots already has it is decided below, where the pool is read.

  // A changed ratoon.poolPath — or the default moving outside the repository — leaves git's
  // bindings in the old pool while every command looks at the new one. Refuse before creating
  // anything, while the old slots are still untouched.
  const foreign = await foreignSlotPaths(root, mainDir)
  if (foreign.length > 0) {
    throw new Error(
      `git still has ratoon slots outside ${root}:\n  ${foreign.join('\n  ')}\n`
      + `land or discard those tasks first (see \`git worktree list\`), then \`git worktree prune\`.`,
    )
  }

  // The pool itself is created on demand: an empty directory is not an installation marker.
  mkdirSync(root, { recursive: true })

  let slot: PoolSlot | undefined
  let isNew = false
  let slotWasThere = true
  let branchCreated = false
  /** git has no usable binding for the slot, so it has to be added rather than checked out */
  let bind = false
  /** where rollback parks a slot it moved: the start point, or the HEAD a resume found */
  let parkAt = from
  /** record files as they were before this start touched the slot */
  let stateSnapshot: StateSnapshot | undefined

  async function rollback(): Promise<void> {
    const target = slot
    if (!target)
      return
    const slotDir = target.path

    // Put the slot back the way we found it: parked if we moved it, deleted if we built it, and
    // free of our task either way. Only a directory this start created is ours to remove.
    if (!bind && existsSync(slotDir)) {
      try {
        if (await currentBranch(slotDir) === branch)
          await park(mainDir, slotDir, parkAt)
      }
      catch (err) {
        console.warn(`warning: could not park ${target.dir} back at ${parkAt}: ${message(err)}`)
      }
    }
    if (bind && !slotWasThere) {
      await rmrf(slotDir)
      await pruneWorktrees(mainDir)
    }
    // never touch a branch somebody else made: our own `git branch` can lose the race. A resumed
    // branch is not ours either — it was there before this command.
    if (branchCreated)
      await deleteBranchIfUnchanged(mainDir, branch, from)
    clearSlot(root, target.dir)
    // a failed start only undoes what this start wrote; an inherited start point / deferred record
    // (including a legacy `base` file) is restored exactly as it was found
    if (stateSnapshot)
      restoreState(root, target.dir, stateSnapshot)
  }

  try {
    if (!resume && await branchExists(mainDir, branch))
      throw new Error(`branch ${branch} already exists`)

    // housekeeping for deleted slot dirs — outside any claim, it is nobody's reservation
    await pruneWorktrees(mainDir)

    // Claim a slot before git touches it: an exclusive create per slot, so two starts can never
    // take the same one and no global lock has to exist. A claim is also what lets a hook run in
    // the slot safely — it is ours from here on, until `release`.
    const pool = await scanPool(root, mainDir)
    const planned = resume
      ? await resumableSlot(pool, opts, branch, mainDir)
      : undefined
    // What the task carries to finish. A resumed slot keeps a record only when it belongs to this
    // branch; a fresh start writes one only when the start point is recorded.
    let recordedFrom = ''
    let recordedFromSha = ''

    // A locator that is not ours is answered before the ref is: "no slot at <path>" (exit 3) is a
    // different thing from "that branch is gone" (exit 1), and a caller branches on the first.
    if (resume && await branchSource(mainDir, branch) === '')
      throw new Error(`nothing to resume: branch ${branch} does not exist`)

    // Already there — a retried call, or a caller that lost the answer. Report the slot it would
    // have taken and touch nothing: the branch is the whole state, and it is already checked out.
    // A binding whose directory is gone is not "already there" — it has to be built again below,
    // or the caller would get a path it cannot bind to.
    if (planned && !planned.missing && planned.branch === branch) {
      // Already there: nothing ran, so nothing new can be owed. The record is reported only when it
      // belongs to this branch — the same ownership test the resuming path below uses; a legacy
      // record is bound to the branch, and another branch's record is dropped like on reuse.
      const carried = recordedStart(planned, branch)
      if (carried?.legacy)
        setFrom(root, planned.dir, carried.from, carried.fromSha, branch)
      else if (!carried && planned.from !== '')
        clearFrom(root, planned.dir)
      return {
        slot: planned.dir,
        path: planned.path,
        branch,
        from: carried?.from ?? '',
        fromSha: carried?.fromSha ?? '',
        task: taskOf(branch, opts.branchPrefix),
        root,
        created: false,
        resumed: true,
        deferred: planned.deferred,
      }
    }

    let claimed: string | undefined
    if (planned) {
      if (!claim(root, planned.dir)) {
        const holder = claimOn(root, planned.dir)
        throw new PausedError(
          `slot ${planned.dir} is busy (${holder
            ? `pid ${holder}`
            : 'another command'})`
            + ' — nothing was changed, run the same command again when it is done',
        )
      }
      claimed = planned.dir
      console.log(`\n[1/3] resuming ${branch} in slot ${claimed}\n`)
    }
    else {
      for (const candidate of pool.filter(isFree)) {
        if (claim(root, candidate.dir)) {
          claimed = candidate.dir
          break
        }
      }
    }

    if (!claimed) {
      isNew = true
      // every name is taken, so grow the pool. Existing directories count as taken even when git
      // does not know them: a slot whose state went missing is not ours to hand out.
      let i = 0
      while (!claimed) {
        while (pool.some(s => s.dir === `slot-${i}`))
          i++
        if (claim(root, `slot-${i}`))
          claimed = `slot-${i}`
        else
          i++
      }
      console.log(`\n[1/3] creating new slot ${claimed} for ${branch}\n`)
    }
    else if (!planned) {
      console.log(`\n[1/3] reusing free slot ${claimed} for ${branch} (node_modules kept)\n`)
    }

    const slotDir = path.join(root, claimed)
    slotWasThere = existsSync(slotDir)
    const found = pool.find(s => s.dir === claimed)
    slot = found ?? {
      dir: claimed,
      path: slotDir,
      worktree: false,
      missing: !slotWasThere,
      branch: '',
      from: '',
      fromSha: '',
      fromBranch: '',
      deferred: [],
      claimedBy: process.pid,
    }
    bind = !slot.worktree || slot.missing
    stateSnapshot = snapshotState(root, claimed)

    let fromSha = ''
    if (resume) {
      // A resumed branch keeps the start point it was created with: the record belongs to the task,
      // not to the worktree. A free slot handed to another branch has nothing of its own to keep,
      // so a record that names a different branch is dropped rather than carried into this task.
      const carried = recordedStart(found, branch)
      if (carried) {
        recordedFrom = carried.from
        recordedFromSha = carried.fromSha
        if (carried.legacy)
          setFrom(root, claimed, carried.from, carried.fromSha, branch)
      }
      else {
        clearFrom(root, claimed)
      }
      if (!bind)
        parkAt = await revOf(slotDir, 'HEAD')
    }
    else {
      const created = await exec('git', ['-C', mainDir, 'branch', branch, from])
      if (created.status !== 0) {
        const detail = `${created.stdout}${created.stderr}`.trim()
        if (/already exists/i.test(detail))
          throw new Error(`branch ${branch} already exists`)
        throw new Error(`git branch ${branch} failed\n${detail}`)
      }
      branchCreated = true

      // A recorded start point is a choice the task carries to finish: keep the ref and the exact
      // commit it named, so a later finish can ask whether to land it or only the task's own
      // changes. A task without a record has no such question to answer.
      fromSha = await revOf(mainDir, branch)
      if (stacked) {
        setFrom(root, claimed, from, fromSha, branch)
        recordedFrom = from
        recordedFromSha = fromSha
      }
      else {
        clearFrom(root, claimed)
        recordedFrom = ''
        recordedFromSha = ''
      }
    }

    // Slot claimed, git has not touched it yet: the only place a hook may still see the previous
    // task's files. Outside any lock — a hook is user code. The task a plugin receives is the name
    // derived from the branch, so `taskNotes` and friends keep working without a stored copy.
    const hooks = await loadHooks({
      rootDir: root,
      mainDir,
      slotDir,
      branch,
      task: taskOf(branch, opts.branchPrefix),
      from: recordedFrom || from,
    }, {
      pendingSlot: bind && !slotWasThere,
    })
    await hooks.run('onBeforeCheckout')

    if (bind) {
      await run('git', [
        '-C',
        mainDir,
        'worktree',
        'add',
        slotDir,
        branch,
      ])
    }
    else {
      await run('git', [
        '-C',
        slotDir,
        'checkout',
        '-f',
        branch,
      ])
    }

    // drop crash residue. node_modules is gitignored so `clean -fd` leaves it alone.
    await run('git', ['-C', slotDir, 'clean', '-fd'])

    console.log('\n[2/3] onStart\n')
    // `--defer-setup` leaves the plugins that can wait (an install) for `ratoon setup`, and records
    // their names next to the task: git cannot answer "setup ran", and a retry must know what is
    // still owed. The record always matches the hooks file in force for this run: deferrable names
    // are skipped and recorded, and without the flag the full onStart runs and any old record is
    // cleared.
    const deferred = opts.deferSetup === true
      ? hooks.deferrable
      : []
    const ranHooks = await hooks.run('onStart', { skip: deferred })
    if (!hooks.present)
      console.log('no hooks.ts in the pool or the repository — skipped\n')
    if (deferred.length > 0)
      setDeferred(root, claimed, deferred)
    else
      clearDeferred(root, claimed)

    // done working in it, not done with it: the task stays on the slot and the branch says so
    release(root, claimed)

    console.log(`\n[3/3] slot ${claimed} ready (${isNew ? 'new' : 'reused'})\n`)
    const summary = resume
      ? `  branch  : ${branch} (resumed)\n  worktree: ${slotDir}\n`
      : `  branch  : ${branch}\n  worktree: ${slotDir}\n  from    : ${from} @ ${fromSha.slice(0, 7)}\n`
    const deferredLine = deferred.length > 0
      ? `  deferred: ${deferred.join(', ')} — run \`ratoon setup --path "${slotDir}"\` before using it\n`
      : ''
    console.log(`${summary}${deferredLine}  plugins : ${describeHooks(hooks.present, ranHooks, hooks.count)}\n`)

    return {
      slot: claimed,
      path: slotDir,
      branch,
      from: recordedFrom,
      fromSha: recordedFromSha,
      task: taskOf(branch, opts.branchPrefix),
      root,
      created: bind,
      resumed: resume,
      deferred,
    }
  }
  catch (err) {
    try {
      await rollback()
    }
    catch (rollbackErr) {
      console.warn(`warning: rollback incomplete: ${message(rollbackErr)}`)
    }
    throw wrapError('start failed', err)
  }
}

/**
 * The slot `--resume` may take: the one named by `--path`, else the one already standing on the
 * branch. Refusals happen here, before anything is claimed or checked out, so a caller that asked
 * for the wrong slot gets an answer instead of a half-moved worktree.
 */
async function resumableSlot(
  pool: PoolSlot[],
  opts: StartOptions,
  branch: string,
  mainDir: string,
): Promise<PoolSlot | undefined> {
  const onBranch = pool.find(s => s.branch === branch)

  let wanted: PoolSlot | undefined
  if (opts.path !== undefined) {
    wanted = slotForPath(pool, opts.path)
    if (!wanted)
      throw new NotMineError(`no slot at ${opts.path}`)
    if (wanted.branch !== '' && wanted.branch !== branch)
      throw new Error(`slot ${wanted.dir} is on ${wanted.branch}, not ${branch} — abandon that task first`)
  }

  if (wanted && onBranch && onBranch !== wanted)
    throw new Error(`branch ${branch} is already checked out in ${onBranch.dir}, not in ${wanted.dir}`)

  // Without --path, prefer a parked slot that still carries this branch's start point, so a
  // `--keep-branch` record is not stranded while another free slot is handed the branch.
  const parkedWithRecord = !wanted && !onBranch
    ? pool.find(s => isFree(s) && s.from !== '' && s.fromBranch === branch)
    : undefined
  const planned = wanted ?? onBranch ?? parkedWithRecord
  // Only a slot already standing on the branch skips this check (and returns early above): for a
  // parked slot, a missing one, or no slot at all, git's own list says whether the branch is
  // checked out somewhere else.
  if (!planned || planned.branch !== branch) {
    const elsewhere = await checkedOutAt(mainDir, branch)
    if (elsewhere !== '')
      throw new Error(standingElsewhere(branch, elsewhere))
  }
  if (planned && planned.claimedBy !== 0)
    throw busy(planned)
  return planned
}

function busy(slot: PoolSlot): PausedError {
  return new PausedError(
    `slot ${slot.dir} is busy (pid ${slot.claimedBy})`
    + ' — nothing was changed, run the same command again when it is done',
  )
}

/**
 * A slot is cut from a *commit*, so edits sitting in the main worktree do not exist in it.
 * Warn instead of refusing: starting from a clean start point is a legitimate choice.
 */
async function warnUncommittedMain(mainDir: string, from: string): Promise<void> {
  const status = await exec('git', ['-C', mainDir, 'status', '--porcelain'])
  const entries = status.stdout.split('\n').filter(line => line.trim().length > 0)
  if (entries.length === 0)
    return
  const plural = entries.length === 1
    ? 'entry'
    : 'entries'
  console.warn(`  warning : main worktree has ${entries.length} uncommitted ${plural} — the slot branches from ${from}, so they are not in it`)
}
