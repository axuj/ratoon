import type { StatusOptions } from './cli.ts'
import { layoutOf } from './layout.ts'
import { scanPool, slotForPath, taskOf } from './state.ts'

/**
 * The answer to "is this directory still mine, and what is it doing".
 *
 * `ours` is identity, not occupancy: the path resolves to a slot of this pool, whatever state that
 * slot is in. A parked slot is still ours — that is exactly what `abandon` leaves behind — so HEAD
 * is never consulted for it. Whether a command is running in it is `claimed` — named for the
 * `.state/<slot>/busy` file a live pid writes, and deliberately not `busy`: `list` prints "busy"
 * for a slot that holds any work at all, which is a different question. Which task it holds is
 * `task`; a caller that wants "mine *and* my task" compares `task` itself.
 *
 * Every "nothing" is `null`, never `""`: a free slot has no task, and a parked one has no branch.
 * A path that is not ours reports all of them as null, which is why `ours` is checked first.
 */
export interface StatusResult {
  /** the path the pool matched, as the pool spells it */
  path: string
  slot: string | null
  task: string | null
  branch: string | null
  /** a command holds the slot right now (`.state/<slot>/busy` names a live pid) */
  claimed: boolean
  ours: boolean
  /** git still has the binding, but the directory is gone */
  missing: boolean
  /** git knows this path as a worktree */
  worktree: boolean
  /** plugins whose `onStart` a `start --defer-setup` left for `ratoon setup`; empty when none */
  deferred: string[]
}

export async function runStatus(opts: StatusOptions): Promise<StatusResult> {
  const layout = await layoutOf()
  const pool = await scanPool(layout.root, layout.mainDir)
  const slot = slotForPath(pool, opts.path)
  if (!slot) {
    return {
      path: opts.path,
      slot: null,
      task: null,
      branch: null,
      claimed: false,
      ours: false,
      missing: false,
      worktree: false,
      deferred: [],
    }
  }
  return {
    path: slot.path,
    slot: slot.dir,
    task: slot.branch === ''
      ? null
      : taskOf(slot.branch, opts.branchPrefix),
    branch: slot.branch === ''
      ? null
      : slot.branch,
    claimed: slot.claimedBy !== 0,
    ours: true,
    missing: slot.missing,
    worktree: slot.worktree,
    deferred: slot.deferred,
  }
}

/** One line for a person: which slot, what state it is in, and where it is. */
export function describeStatus(result: StatusResult): string {
  const state = result.missing
    ? 'missing'
    : result.claimed
      ? 'busy'
      : 'idle'
  const holds = result.task ?? result.branch ?? '(detached)'
  const pending = result.deferred.length > 0
    ? `  (setup pending: ${result.deferred.join(', ')})`
    : ''
  return `${result.slot}  ${state}  ${holds}  ${result.path}${pending}`
}
