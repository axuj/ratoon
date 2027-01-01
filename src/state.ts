import type { Dirent } from 'node:fs'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { branchAt, branchExists } from './git.ts'
import { exec } from './shell.ts'

// ────────────────────────────────────────────────────────────── the pool
//
// A slot is a directory named `slot-N` holding a git worktree. Nothing else declares it: `list`
// reads the disk, `start` allocates from the disk, and a directory git does not know is reported as
// such — never adopted, never deleted.
//
// Whether a slot is free is read off git: `finish` and `abandon` park a slot detached, `start`
// checks a task branch out into it, so HEAD is the durable answer. What git cannot tell us lives in
// `<root>/.state/<slot>/`, one directory per slot:
//
//   from     the ref, commit and branch a recorded `start --from` named, so finish can ask how to land it
//   deferred the plugins whose `onStart` a `start --defer-setup` left for `ratoon setup`
//   busy     the pid of the command in there right now, so nobody else may touch it
//   install  fingerprint of the manifests `npmInstall()` already installed (see plugins/npm-install.ts)
//
// Nothing about the task is stored: the branch checked out in the worktree is the slot's identity,
// and a second copy of that fact could only drift from it. A name is derived when one is needed
// (`taskOf`), and a rebase that paused on a conflict is no longer a hole — git keeps the branch it
// came from in the rebase state, which `branchAt` reads.

/** A claim whose owner file cannot be read is either mid-write or residue; only age separates them. */
const CLAIM_STALE_MS = 5_000

export interface PoolSlot {
  /** the directory name, e.g. `slot-1` */
  dir: string
  path: string
  /** git knows this path as a worktree */
  worktree: boolean
  /** git still has the binding, but the directory is gone */
  missing: boolean
  /** the branch it stands on — including a rebase paused mid-flight; "" when parked */
  branch: string
  /** the ref a recorded `start --from` named, "" when the task did not name one */
  from: string
  /** that ref's commit at start, "" when the task did not name one */
  fromSha: string
  /** the branch the record belongs to, "" when there is none */
  fromBranch: string
  /** plugins whose `onStart` is still owed to `ratoon setup`; empty when nothing is deferred */
  deferred: string[]
  /** pid of the command working in it right now, 0 when none */
  claimedBy: number
}

/** `<root>/.state/<slot>` — everything about one slot that is not in the worktree itself. */
export function stateDir(root: string, dir: string): string {
  return path.join(root, '.state', dir)
}

/** ESRCH = no such process. EPERM = alive, just not ours to signal. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function claimFile(root: string, dir: string): string {
  return path.join(stateDir(root, dir), 'busy')
}

function fromFile(root: string, dir: string): string {
  return path.join(stateDir(root, dir), 'from')
}

/** ratoon 0.4.1 and earlier stored the start point in `base` without a branch column. */
function baseFile(root: string, dir: string): string {
  return path.join(stateDir(root, dir), 'base')
}

function deferredFile(root: string, dir: string): string {
  return path.join(stateDir(root, dir), 'deferred')
}

/** Write via a temp file and rename, so a reader never sees a half-written record. */
function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, content)
  renameSync(temp, file)
}

/**
 * Record the ref and commit a `start --from` named. The task was cut from that snapshot, and
 * `finish` must be told whether to land it or only the task's own changes — so the pair is kept
 * next to the task, not re-derived from git later.
 */
export function setFrom(root: string, dir: string, ref: string, sha: string, branch = ''): void {
  if (ref === '' || sha === '')
    return
  writeAtomic(fromFile(root, dir), `${ref}\t${sha}\t${branch}\n`)
  rmSync(baseFile(root, dir), { force: true })
}

export function clearFrom(root: string, dir: string): void {
  rmSync(fromFile(root, dir), { force: true })
  rmSync(baseFile(root, dir), { force: true })
}

/**
 * Record the plugins whose `onStart` a `start --defer-setup` left for `ratoon setup`, one name per
 * line in plugin order. Whether an install has run is the install plugin's own fingerprint; "this
 * slot still owes setup" is what `finish` has to refuse on, and it is not derivable from git or
 * from any one plugin. An empty list is the absence of the file, never an empty file.
 */
export function setDeferred(root: string, dir: string, names: readonly string[]): void {
  const unique = names.filter((name, index) => name !== '' && names.indexOf(name) === index)
  if (unique.length === 0) {
    clearDeferred(root, dir)
    return
  }
  writeAtomic(deferredFile(root, dir), `${unique.join('\n')}\n`)
}

export function clearDeferred(root: string, dir: string): void {
  rmSync(deferredFile(root, dir), { force: true })
}

export function readDeferred(root: string, dir: string): string[] {
  try {
    return readFileSync(deferredFile(root, dir), 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line !== '')
  }
  catch {
    return []
  }
}

function readRecord(file: string): { ref: string, sha: string, branch: string } {
  try {
    const [ref = '', sha = '', branch = ''] = readFileSync(file, 'utf8').trim().split('\t')
    return {
      ref: ref.trim(),
      sha: sha.trim(),
      branch: branch.trim(),
    }
  }
  catch {
    return { ref: '', sha: '', branch: '' }
  }
}

function readFrom(root: string, dir: string): { ref: string, sha: string, branch: string } {
  const current = readRecord(fromFile(root, dir))
  if (current.ref !== '')
    return current
  return readRecord(baseFile(root, dir))
}

/** Raw record files a start is about to change, so a failed start can put them back unchanged. */
export interface StateSnapshot {
  files: Record<string, string | undefined>
}

export function snapshotState(root: string, dir: string): StateSnapshot {
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(file, 'utf8')
    }
    catch {
      return undefined
    }
  }
  return {
    files: {
      from: read(fromFile(root, dir)),
      base: read(baseFile(root, dir)),
      deferred: read(deferredFile(root, dir)),
    },
  }
}

export function restoreState(root: string, dir: string, snapshot: StateSnapshot): void {
  const entries = Object.entries(snapshot.files)
  if (entries.every(([, content]) => content === undefined))
    return
  for (const [name, content] of entries) {
    const file = path.join(stateDir(root, dir), name)
    if (content === undefined)
      rmSync(file, { force: true })
    else
      writeAtomic(file, content)
  }
}

/** The pid a claim file names, 0 when it cannot be read (mid-write, or not a claim at all). */
function readClaim(file: string): number {
  try {
    const pid = Number(readFileSync(file, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0
      ? pid
      : 0
  }
  catch {
    return 0
  }
}

/**
 * The pid of the process holding the slot, 0 when it is free. Residue from a killed command is
 * removed on sight: the pid is the whole test, exactly as it is for any other lock here.
 */
export function claimOn(root: string, dir: string): number {
  const file = claimFile(root, dir)
  const pid = readClaim(file)
  if (pid === 0)
    return 0
  if (!pidAlive(pid)) {
    rmSync(file, { force: true })
    return 0
  }
  return pid
}

/**
 * Take a slot: an exclusive create of its `busy` file, so two commands can never both win and no
 * global lock has to exist. Returns false when somebody else holds it.
 *
 * Nothing about the task is written — the branch is the identity. A slot is therefore "in use"
 * exactly when a branch is checked out in it, which is a fact git owns.
 */
export function claim(root: string, dir: string): boolean {
  const file = claimFile(root, dir)
  mkdirSync(path.dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' })
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        return false
      const holder = readClaim(file)
      if (holder !== 0 && pidAlive(holder))
        return false
      if (holder === 0) {
        // an owner that has not finished writing yet, or residue — only age tells them apart
        try {
          if (Date.now() - statSync(file).mtimeMs < CLAIM_STALE_MS)
            return false
        }
        catch {
          continue // it vanished between the two calls: try again
        }
      }
      // Stealing is a rename with a unique target: atomic, and two thieves cannot both win — the
      // loser's rename finds nothing and loops back to read the winner's fresh claim.
      const stolen = `${file}.stale-${process.pid}-${Date.now()}`
      try {
        renameSync(file, stolen)
      }
      catch {
        continue
      }
      rmSync(stolen, { force: true })
      continue
    }
    // the claim is ours from here on
    return true
  }
  return false
}

/** Give the slot back, but keep `task`: the work is still in it, just nobody is running a command. */
export function release(root: string, dir: string): void {
  const file = claimFile(root, dir)
  if (readClaim(file) !== process.pid)
    return
  rmSync(file, { force: true })
}

/** The slot is done with this task — free again: no claim, no recorded start point, no owed setup. */
export function clearSlot(root: string, dir: string): void {
  rmSync(claimFile(root, dir), { force: true })
  clearFrom(root, dir)
  clearDeferred(root, dir)
}

/**
 * The branch and its recorded start point outlive the slot (`abandon --keep-branch`): only the
 * claim and owed setup go, so `start --resume` still knows the stack question.
 */
export function clearForResume(root: string, dir: string): void {
  rmSync(claimFile(root, dir), { force: true })
  clearDeferred(root, dir)
}

/** Real path, case-folded on Windows — git reports the long form of a path, temp dirs are 8.3. */
function realKey(file: string): string {
  try {
    const resolved = realpathSync.native(file)
    return process.platform === 'win32'
      ? resolved.toLowerCase()
      : resolved
  }
  catch {
    const resolved = path.resolve(file)
    return process.platform === 'win32'
      ? resolved.toLowerCase()
      : resolved
  }
}

interface WorktreeEntry {
  path: string
  branch: string
}

/** Every worktree git still has a binding for — one call for the whole repository. */
async function listWorktrees(mainDir: string): Promise<WorktreeEntry[]> {
  const result = await exec('git', [
    '-C',
    mainDir,
    'worktree',
    'list',
    '--porcelain',
  ])
  if (result.status !== 0)
    return []

  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | undefined
  const flush = (): void => {
    if (current)
      entries.push(current)
    current = undefined
  }
  for (const raw of result.stdout.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (line === '') {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      current = {
        path: line.slice('worktree '.length),
        branch: '',
      }
    }
    else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length)
    }
  }
  flush()
  return entries
}

/** Branch per slot name, straight from git — one call for the whole pool. */
async function worktreeBranches(root: string, mainDir: string): Promise<Map<string, WorktreeEntry>> {
  const found = new Map<string, WorktreeEntry>()
  const rootKey = realKey(root)
  for (const entry of await listWorktrees(mainDir)) {
    const dir = path.basename(entry.path)
    if (/^slot-\d+$/.test(dir) && realKey(path.dirname(entry.path)) === rootKey)
      found.set(dir, entry)
  }
  return found
}

/**
 * Busy slot worktrees git knows about but that sit outside this pool. This is what a changed
 * `ratoon.poolPath` — or a default that moved — looks like from git's side; creating a second pool
 * would strand the task checked out in them.
 *
 * A parked slot is detached and holds no task, so leaving it behind costs nothing — and refusing
 * over it would make a pool move impossible in a repository where every task is already done.
 */
export async function foreignSlotPaths(root: string, mainDir: string): Promise<string[]> {
  const rootKey = realKey(root)
  return (await listWorktrees(mainDir))
    .filter(entry => /^slot-\d+$/.test(path.basename(entry.path)))
    .filter(entry => realKey(path.dirname(entry.path)) !== rootKey)
    .filter(entry => entry.branch !== '')
    .map(entry => entry.path)
}

function bySlotName(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

/** Every slot: what is on disk, what git knows about it, and what its state directory says. */
export async function scanPool(root: string, mainDir: string): Promise<PoolSlot[]> {
  const known = await worktreeBranches(root, mainDir)

  const names = new Set<string>()
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  }
  catch (err) {
    // a pool that does not exist yet has no slots, and saying so beats an ENOENT from readdir
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      throw err
    entries = []
  }
  for (const entry of entries) {
    if (entry.isDirectory() && /^slot-\d+$/.test(entry.name))
      names.add(entry.name)
  }
  // a binding whose directory was deleted still belongs to this pool — reporting it is what
  // lets `finish` say "the worktree is gone" instead of "there is no such task"
  for (const dir of known.keys())
    names.add(dir)

  const slots: PoolSlot[] = []
  for (const dir of [...names].sort(bySlotName)) {
    const slotPath = path.join(root, dir)
    const worktree = known.get(dir)
    const { ref: from, sha: fromSha, branch: fromBranch } = readFrom(root, dir)
    slots.push({
      dir,
      path: slotPath,
      worktree: worktree !== undefined,
      missing: !existsSync(slotPath),
      // `branchAt` is the whole answer, not just git's checked-out branch: a rebase stopped on a
      // conflict leaves HEAD detached, and the slot is still working on the branch it came from.
      // A binding whose directory is gone has only the worktree list's word left.
      branch: worktree
        ? (await branchAt(slotPath) || worktree.branch)
        : '',
      from,
      fromSha,
      fromBranch,
      deferred: readDeferred(root, dir),
      claimedBy: claimOn(root, dir),
    })
  }
  return slots
}

/** The slots ratoon may hand out: real worktrees, parked, with nobody in them. */
export function isFree(slot: PoolSlot): boolean {
  return slot.worktree && !slot.missing && !slot.branch && slot.claimedBy === 0
}

/**
 * The display name of the work in a branch: the branch with its prefix taken off, or the branch
 * itself when it does not carry one. Derived on demand, never stored — `ratoon/x` is task `x`,
 * and a branch a tool named `t3/test-chat` is its own name.
 */
export function taskOf(branch: string, branchPrefix = 'ratoon/'): string {
  return branchPrefix !== '' && branch.startsWith(branchPrefix)
    ? branch.slice(branchPrefix.length)
    : branch
}

/**
 * The branch a command name means. A slash says the name *is* the branch; a bare name is an exact
 * branch when one exists, otherwise the branch `start` would have made for that task name. Nothing
 * is guessed from the pool — a caller may name a branch no slot has yet, and the answer is still
 * a branch name.
 */
export async function branchNamed(mainDir: string, name: string, branchPrefix: string): Promise<string> {
  const given = name.replace(/^refs\/heads\//, '')
  if (given.includes('/'))
    return given
  return await branchExists(mainDir, given)
    ? given
    : `${branchPrefix}${given}`
}

/**
 * The slot whose directory is `given`. A path is compared through `realKey`, so a caller that
 * quotes it from `start` — or spells it with another separator, a trailing slash or an 8.3 name —
 * still finds the slot. It is never parsed for a `slot-N` name: the directory is a locator, and
 * the pool is what says which slot it belongs to.
 */
export function slotForPath(pool: PoolSlot[], given: string): PoolSlot | undefined {
  const key = realKey(given)
  return pool.find(slot => realKey(slot.path) === key)
}

/** One line per slot — the pool an error message can show without a JSON dump. */
export function poolSummary(pool: PoolSlot[]): string {
  if (pool.length === 0)
    return '  (no slots yet)'
  return pool.map((slot) => {
    if (slot.missing)
      return `  ${slot.dir}  missing (git still has the binding — \`git worktree prune\` clears it)`
    if (!slot.worktree)
      return `  ${slot.dir}  not a git worktree (left alone)`
    if (slot.branch) {
      return `  ${slot.dir}  busy: ${slot.branch}${slot.claimedBy
        ? ` (pid ${slot.claimedBy})`
        : ''}`
    }
    return `  ${slot.dir}  free`
  }).join('\n')
}
