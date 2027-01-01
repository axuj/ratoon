import type { SetupOptions } from './cli.ts'
import type { Layout } from './layout.ts'
import type { PoolSlot } from './state.ts'
import path from 'node:path'
import process from 'node:process'
import { NotMineError, PausedError } from './errors.ts'
import { loadHooks } from './hooks.ts'
import { layoutOf, NotRepoError } from './layout.ts'
import { claim, claimOn, clearDeferred, release, scanPool, setDeferred, slotForPath, stateDir, taskOf } from './state.ts'

/** What a `ratoon setup` run did: the slot it worked in, and the plugins whose `onStart` ran. */
export interface DeferredResult {
  slot: string
  path: string
  /** in plugin order; empty when the slot owed nothing */
  ran: string[]
}

/**
 * The slot setup works in: the `--path` given, else the directory the caller stands in. Both are
 * resolved through the pool and compared by real path, never parsed for a `slot-N` name. A directory
 * that is not a slot of this pool is exit 3, never a quiet success — a setup step that ran somewhere
 * else has to fail loudly, or the agent starts on a tree without dependencies.
 */
async function resolveSlot(opts: SetupOptions): Promise<{ layout: Layout, slot: PoolSlot }> {
  const target = opts.path ?? process.cwd()
  let layout: Layout
  if (opts.path === undefined) {
    layout = await layoutOf({ cwd: target })
  }
  else {
    // A slot is a worktree, so it can find its own pool even when the caller stands elsewhere.
    // Only "not a git directory / path gone" falls back to the caller's repository; a broken pool
    // configuration must surface as itself, not as a misleading "not a slot" exit 3.
    try {
      layout = await layoutOf({ cwd: target })
    }
    catch (err) {
      if (!(err instanceof NotRepoError))
        throw err
      try {
        layout = await layoutOf()
      }
      catch (fallbackErr) {
        if (!(fallbackErr instanceof NotRepoError))
          throw fallbackErr
        throw new NotMineError(
          `cannot tell which pool owns ${target}: the directory is gone or not a git worktree, and the current directory is not inside a git repository\n`
          + 'run from the repository that owns the slot (or enter the slot directory) and try again',
        )
      }
    }
  }
  const pool = await scanPool(layout.root, layout.mainDir)
  const slot = slotForPath(pool, target)
  if (!slot)
    throw new NotMineError(`not a slot of the pool ${layout.root}: ${target}`)
  if (slot.missing) {
    throw new Error(
      `slot ${slot.dir} is missing — its worktree directory ${slot.path} is gone\n`
      + 'nothing ran; restore it, or `git worktree prune` drops the stale binding',
    )
  }
  if (!slot.worktree)
    throw new Error(`slot ${slot.dir} is not a git worktree at ${slot.path} — nothing ran`)
  return { layout, slot }
}

/**
 * `ratoon setup` — the other half of `start --defer-setup`.
 *
 * The slot is the `--path` given, or else the directory the caller stands in, the way a lifecycle
 * hook's working directory is the slot: the plugins being run here install into that checkout, and
 * they run with it as cwd.
 *
 * Output is passed through untouched, with no `--json`: the package manager's progress and error
 * text are exactly what a caller's setup panel shows. Our own lines are the only addition.
 */
export async function runDeferredSetup(opts: SetupOptions): Promise<DeferredResult> {
  const { layout, slot } = await resolveSlot(opts)
  const { root, mainDir } = layout

  const marker = path.join(stateDir(root, slot.dir), 'deferred')
  if (slot.deferred.length === 0) {
    console.log(`\nNothing deferred — slot ${slot.dir} ${slot.branch === ''
      ? 'is free'
      : 'owes no setup'}.\n`)
    return { slot: slot.dir, path: slot.path, ran: [] }
  }
  // A parked slot cannot carry deferred setup: abandon and finish clear the record with the task.
  // One left behind is stale state, and running an install for nobody is worse than saying so.
  if (slot.branch === '') {
    throw new Error(
      `slot ${slot.dir} is free but still records deferred setup (${slot.deferred.join(', ')})\n`
      + `nothing holds that setup any more — delete ${marker} to clear it`,
    )
  }

  // The plugins run in the checkout, so no start, finish or abandon may move it underneath them.
  if (!claim(root, slot.dir)) {
    const holder = claimOn(root, slot.dir)
    throw new PausedError(
      `slot ${slot.dir} is busy (${holder
        ? `pid ${holder}`
        : 'another command'})`
        + ' — nothing was changed, run the same command again when it is done',
    )
  }

  try {
    const hooks = await loadHooks({
      rootDir: root,
      mainDir,
      slotDir: slot.path,
      branch: slot.branch,
      task: taskOf(slot.branch, opts.branchPrefix),
      from: slot.from,
    })

    // A name the hook file no longer declares can never run again. Keeping it would block `finish`
    // forever, so warn, drop those names from the record, and keep going with the rest — including
    // a plugin that still exists but no longer declares `deferrable`: it was skipped at start, so it
    // still has to run here once.
    const missing = slot.deferred.filter(name => !hooks.onStartNames.includes(name))
    let owed = slot.deferred
    if (missing.length > 0) {
      console.warn(
        `warning: deferred setup names plugins the hook file no longer declares: ${missing.join(', ')}\n`
        + `dropped ${missing.length === 1
          ? 'it'
          : 'them'} from the record`,
      )
      owed = slot.deferred.filter(name => hooks.onStartNames.includes(name))
      setDeferred(root, slot.dir, owed)
      if (owed.length === 0) {
        console.log(`\nNothing left to run — deferred setup for ${slot.dir} is cleared.\n`)
        return { slot: slot.dir, path: slot.path, ran: [] }
      }
    }

    console.log(`\n[1/2] running deferred setup in ${slot.dir} (${owed.join(', ')})\n`)
    const ran = await hooks.run('onStart', { only: owed })
    // Only a complete run clears the record; a throw above leaves every name owed, and the next
    // call reruns them. That is why a deferrable plugin has to be idempotent.
    clearDeferred(root, slot.dir)
    console.log(`\n[2/2] ${slot.dir} setup complete\n`)
    return { slot: slot.dir, path: slot.path, ran }
  }
  finally {
    release(root, slot.dir)
  }
}
