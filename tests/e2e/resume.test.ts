import type { Repo } from '../helpers/repo.ts'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FAIL_ON_START, SPY } from '../helpers/hooks.ts'
import {
  abandon,
  commitAll,
  finish,
  gitOut,
  makeRepo,
  ratoon,
  slotBranch,
  slotDir,
  slotTask,
  start,
  writeFile,
  writeHooks,
} from '../helpers/repo.ts'

let c: Repo

beforeEach(async () => {
  c = await makeRepo()
})

afterEach(() => {
  c.dispose()
})

function commitInSlot(file: string, content: string, message: string, dir = 'slot-0'): void {
  const slot = slotDir(c, dir)
  writeFile(path.join(slot, file), content)
  gitOut(slot, 'add', file)
  gitOut(slot, 'commit', '-m', message)
}

describe('ratoon start --resume', () => {
  it('puts a kept branch back into the same slot, with no start point', async () => {
    const first = await start(c, 'comeback', ['--json'])
    expect(first.status, first.stderr).toBe(0)
    const slot = slotDir(c, 'slot-0')
    commitInSlot('work.txt', 'one\n', 'task work')

    expect((await abandon(c, 'comeback', ['--keep-branch'])).status).toBe(0)
    expect(slotTask(c)).toBe('')

    const back = await start(c, 'comeback', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slot,
      branch: 'ratoon/comeback',
      from: '',
      fromSha: '',
      task: 'comeback',
      root: c.pool,
      created: false,
      resumed: true,
      deferred: [],
    })
    // the contract: one object on stdout, nothing human
    expect(back.stdout.trimEnd().split('\n')).toHaveLength(1)
    expect(back.stdout).not.toContain('[1/3]')

    expect(slotBranch(c)).toBe('ratoon/comeback')
    expect(slotTask(c)).toBe('comeback')
    // a resume is not a new branch: the commits are still there
    expect(gitOut(slot, 'log', '-1', '--format=%s')).toBe('task work')
  })

  it('records no start point, so finish never asks how to land it', async () => {
    await start(c, 'flat')
    await abandon(c, 'flat', ['--keep-branch'])
    const back = await start(c, 'flat', ['--resume'])
    expect(back.status, back.stderr).toBe(0)
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(false)

    commitInSlot('flat.txt', 'x\n', 'work')
    const landed = await finish(c, 'flat', ['-m', 'feat: flat'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: flat')
  })

  it('--path takes back the slot it names, not the first free one', async () => {
    await start(c, 'one')
    await start(c, 'two')
    await abandon(c, 'two', ['--keep-branch'])
    await abandon(c, 'one', ['--keep-branch'])

    const back = await start(c, 'two', [
      '--resume',
      '--path',
      slotDir(c, 'slot-1'),
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      slot: 'slot-1',
      path: slotDir(c, 'slot-1'),
      branch: 'ratoon/two',
      resumed: true,
    })
    expect(slotBranch(c, 'slot-1')).toBe('ratoon/two')
    expect(slotBranch(c, 'slot-0')).toBe('')
  })

  it('takes back a named slot on a named branch — the call a tool makes', async () => {
    await start(c, 't3/abc')
    await abandon(c, 't3/abc', ['--keep-branch'])

    const result = await start(c, 't3/abc', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      branch: 't3/abc',
      resumed: true,
    })
    expect(slotBranch(c)).toBe('t3/abc')
  })

  it('a slashed name cuts that branch at --from and records it', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')

    const result = await start(c, 't3/stacked', [
      '--from',
      fork,
      '--json',
    ])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      branch: 't3/stacked',
      from: fork,
      fromSha: fork,
    })
    expect(gitOut(c.repo, 'rev-parse', 't3/stacked')).toBe(fork)
    // the record is what makes finish ask include/skip; a slashed name must not bypass it
    expect(readFileSync(path.join(c.pool, '.state', 'slot-0', 'from'), 'utf8'))
      .toBe(`${fork}\t${fork}\tt3/stacked\n`)
  })

  it('answers exit 3 when --path is not a slot of this pool', async () => {
    await start(c, 'somewhere')
    const result = await start(c, 'somewhere', [
      '--resume',
      '--path',
      path.join(c.tmp, 'elsewhere'),
      '--json',
    ])
    expect(result.status).toBe(3)
    // a locator that is not ours is not a half-written document either
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('no slot at')
  })

  it('refuses to resume a branch that does not exist', async () => {
    const result = await start(c, 'never-there', ['--resume'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('nothing to resume: branch ratoon/never-there does not exist')
  })

  it('is idempotent: a retried resume reports the same slot and touches nothing', async () => {
    await start(c, 'again')
    await abandon(c, 'again', ['--keep-branch'])
    const first = await start(c, 'again', ['--resume', '--json'])
    const second = await start(c, 'again', ['--resume', '--json'])
    expect(first.status, first.stderr).toBe(0)
    expect(second.status, second.stderr).toBe(0)
    expect(JSON.parse(second.stdout)).toEqual(JSON.parse(first.stdout))
  })

  it('refuses a branch another worktree has checked out', async () => {
    // master is checked out in the main worktree, so it cannot live in a slot as well
    const result = await start(c, 'master', ['--resume'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is checked out in another worktree')
  })

  it('keeps a kept-branch start point when another free slot comes first', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'advance.txt'), 'advance\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'kept-a', ['--from', fork])
    await start(c, 'kept-b', ['--from', 'ratoon/kept-a'])
    expect((await abandon(c, 'kept-b', ['--keep-branch'])).status).toBe(0)
    expect((await abandon(c, 'kept-a', ['--keep-branch'])).status).toBe(0)

    const back = await start(c, 'kept-b', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      slot: 'slot-1',
      branch: 'ratoon/kept-b',
      from: 'ratoon/kept-a',
      fromSha: gitOut(c.repo, 'rev-parse', 'ratoon/kept-a'),
    })
    // the other parked slot kept its own record
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(true)

    const refused = await finish(c, 'kept-b', ['-m', 'feat: kept-b'])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('ratoon/kept-b is a stack on ratoon/kept-a')
  })

  it('refuses --resume --path into a parked slot when the branch is checked out elsewhere', async () => {
    await start(c, 'one')
    expect((await abandon(c, 'one')).status).toBe(0)
    writeHooks(c, `import { writeFileSync } from 'node:fs'
import path from 'node:path'

export default [{ name: 'probe', onBeforeCheckout({ rootDir }) {
  writeFileSync(path.join(rootDir, 'hook-ran'), '')
} }]
`)
    const result = await start(c, 'master', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('is checked out in another worktree')
    expect(result.stderr).toContain('repo')
    expect(existsSync(path.join(c.pool, 'hook-ran'))).toBe(false)
    expect(slotBranch(c)).toBe('')
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'busy'))).toBe(false)
  })

  it('keeps an inherited start point when a resumed start fails', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'resume-fail', ['--from', fork])
    expect((await abandon(c, 'resume-fail', ['--keep-branch'])).status).toBe(0)
    const fromFile = path.join(c.pool, '.state', 'slot-0', 'from')
    const before = readFileSync(fromFile, 'utf8')

    writeHooks(c, FAIL_ON_START)
    const failed = await start(c, 'resume-fail', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(failed.status).toBe(1)
    expect(failed.stdout).toBe('')
    expect(readFileSync(fromFile, 'utf8')).toBe(before)

    writeHooks(c, SPY)
    const back = await start(c, 'resume-fail', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ from: fork, fromSha: fork })

    const refused = await finish(c, 'resume-fail', ['-m', 'feat: resume fail'])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('is a stack on')
  })

  it('binds a legacy two-column start point to the resumed branch and keeps it', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'legacy-from', ['--from', fork])
    expect((await abandon(c, 'legacy-from', ['--keep-branch'])).status).toBe(0)
    const file = path.join(c.pool, '.state', 'slot-0', 'from')
    writeFile(file, `${fork}\t${fork}\n`)

    const back = await start(c, 'legacy-from', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ from: fork, fromSha: fork })
    expect(readFileSync(file, 'utf8')).toBe(`${fork}\t${fork}\tratoon/legacy-from\n`)

    const refused = await finish(c, 'legacy-from', ['-m', 'feat: legacy'])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('is a stack on')
  })

  it('reads an old base record, migrates it to from, and binds its branch on resume', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'legacy-base', ['--from', fork])
    expect((await abandon(c, 'legacy-base', ['--keep-branch'])).status).toBe(0)
    const state = path.join(c.pool, '.state', 'slot-0')
    writeFile(path.join(state, 'base'), `${fork}\t${fork}\n`)
    rmSync(path.join(state, 'from'), { force: true })

    const back = await start(c, 'legacy-base', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ from: fork, fromSha: fork })
    expect(existsSync(path.join(state, 'base'))).toBe(false)
    expect(readFileSync(path.join(state, 'from'), 'utf8'))
      .toBe(`${fork}\t${fork}\tratoon/legacy-base\n`)
  })

  it('accepts an existing branch whose name is not kebab-case on --resume', async () => {
    gitOut(c.repo, 'branch', 'my_branch')
    const underscore = await start(c, 'my_branch', ['--resume', '--json'])
    expect(underscore.status, underscore.stderr).toBe(0)
    expect(JSON.parse(underscore.stdout)).toMatchObject({
      branch: 'my_branch',
      task: 'my_branch',
    })

    gitOut(c.repo, 'branch', 'v2.1')
    const dotted = await start(c, 'v2.1', ['--resume', '--json'])
    expect(dotted.status, dotted.stderr).toBe(0)
    expect(JSON.parse(dotted.stdout)).toMatchObject({ branch: 'v2.1' })

    const fresh = await start(c, 'my_branch')
    expect(fresh.status).toBe(1)
    expect(fresh.stderr).toContain('kebab-case')
  })

  it('does not report another branch\'s start point on an early resume', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'renamed-from', ['--from', fork])
    gitOut(slotDir(c, 'slot-0'), 'branch', '-m', 'ratoon/renamed-to')

    const back = await start(c, 'renamed-to', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      branch: 'ratoon/renamed-to',
      from: '',
      fromSha: '',
    })
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(false)
  })

  it('pins the missing-directory answer for --resume --path', async () => {
    await start(c, 'gone-dir')
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await start(c, 'gone-dir', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(result.status).toBe(3)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('no slot at')
  })

  it('resumes a branch that only exists on the remote, tracking it', async () => {
    const remote = path.join(c.tmp, 'remote.git')
    gitOut(c.tmp, 'init', '--bare', remote)
    gitOut(c.repo, 'remote', 'add', 'origin', remote)
    gitOut(c.repo, 'push', 'origin', 'master')
    gitOut(c.repo, 'checkout', '-b', 'feat/remote-only')
    writeFile(path.join(c.repo, 'remote.txt'), 'remote\n')
    await commitAll(c.repo, 'remote work')
    gitOut(c.repo, 'push', 'origin', 'feat/remote-only')
    gitOut(c.repo, 'checkout', 'master')
    gitOut(c.repo, 'branch', '-D', 'feat/remote-only')

    const result = await start(c, 'feat/remote-only', [
      '--resume',
      '--json',
    ])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      branch: 'feat/remote-only',
      resumed: true,
    })
    expect(slotBranch(c)).toBe('feat/remote-only')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'))
      .toBe('origin/feat/remote-only')
  })

  it('finds a custom branch name again when finish resumes a paused rebase', async () => {
    await start(c, 't3/rebased')
    const slot = slotDir(c, 'slot-0')
    writeFile(path.join(slot, 'index.js'), 'export const x = 2\n')
    gitOut(slot, 'add', 'index.js')
    gitOut(slot, 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const paused = await finish(c, 't3/rebased', ['-m', 'feat: rebased'])
    expect(paused.status, paused.stderr).toBe(2)

    // mid-rebase HEAD is detached, so the branch has to come from the rebase state — otherwise the
    // second run cannot find the slot it paused on
    writeFile(path.join(slot, 'index.js'), 'export const x = 2\n')
    gitOut(slot, 'add', 'index.js')
    const landed = await finish(c, 't3/rebased', ['-m', 'feat: rebased'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 't3/rebased')).toBe('')
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: rebased')
  })

  it('a slashed name is the branch on a fresh start, and finish finds it by that name', async () => {
    const made = await start(c, 't3/abc', ['--json'])
    expect(made.status, made.stderr).toBe(0)
    expect(JSON.parse(made.stdout)).toMatchObject({
      branch: 't3/abc',
      resumed: false,
    })
    expect(slotBranch(c)).toBe('t3/abc')

    commitInSlot('named.txt', 'n\n', 'work')
    // the label is not a handle: the branch is the name, and `ratoon/named` was never created
    const byLabel = await finish(c, 'named', ['-m', 'feat: named'])
    expect(byLabel.status).toBe(1)
    expect(byLabel.stderr).toContain('no slot is working on ratoon/named')

    const landed = await finish(c, 't3/abc', ['-m', 'feat: named'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 't3/abc')).toBe('')
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: named')
  })

  it('a slashed name ignores --branch-prefix — the name is the branch', async () => {
    const made = await start(c, 't3/abc', ['--branch-prefix', 'other/', '--json'])
    expect(made.status, made.stderr).toBe(0)
    expect(JSON.parse(made.stdout)).toMatchObject({
      branch: 't3/abc',
      task: 't3/abc',
    })
    expect(gitOut(c.repo, 'branch', '--list', 'other/t3/abc')).toBe('')
  })

  it('does not hand out a slot whose rebase is paused', async () => {
    await start(c, 'stuck')
    const slot = slotDir(c, 'slot-0')
    writeFile(path.join(slot, 'index.js'), 'export const x = 2\n')
    gitOut(slot, 'add', 'index.js')
    gitOut(slot, 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')
    expect((await finish(c, 'stuck', ['-m', 'feat: stuck'])).status).toBe(2)

    // HEAD is detached mid-rebase, but the slot still works on ratoon/stuck — it is not free
    const next = await start(c, 'intruder')
    expect(next.status, next.stderr).toBe(0)
    expect(existsSync(slotDir(c, 'slot-1'))).toBe(true)
    expect(slotBranch(c, 'slot-0')).toBe('ratoon/stuck')
    expect(slotBranch(c, 'slot-1')).toBe('ratoon/intruder')
  })

  it('finds a task after its branch was renamed', async () => {
    await start(c, 'renamed')
    commitInSlot('r.txt', 'r\n', 'work')
    gitOut(slotDir(c, 'slot-0'), 'branch', '-m', 'ratoon/renamed-again')

    // the old label went with the old branch: the branch is the handle
    const stale = await finish(c, 'renamed', ['-m', 'feat: renamed'])
    expect(stale.status).toBe(1)
    expect(stale.stderr).toContain('no slot is working on ratoon/renamed')

    const landed = await finish(c, 'renamed-again', ['-m', 'feat: renamed'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: renamed')
  })

  it('a retried resume reports the start point the slot still carries', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'stacked-once', ['--from', fork])

    // nothing was lost with the response: the record is still there, so finish will still ask
    const again = await start(c, 'stacked-once', ['--resume', '--json'])
    expect(again.status, again.stderr).toBe(0)
    expect(JSON.parse(again.stdout)).toMatchObject({
      from: fork,
      fromSha: fork,
      resumed: true,
    })
  })

  it('does not call a slot whose directory is gone "already there"', async () => {
    await start(c, 'locked-away')
    // a locked binding survives `git worktree prune`, so the directory can be gone while the slot
    // still reads as standing on its branch — a path that cannot be bound must not be reported
    gitOut(c.repo, 'worktree', 'lock', slotDir(c, 'slot-0'))
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await start(c, 'locked-away', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('locked')
  })

  it('refuses the flags that contradict each other', async () => {
    const withFrom = await start(c, 'clash', ['--resume', '--from', 'master'])
    expect(withFrom.status).toBe(1)
    expect(withFrom.stderr).toContain('--resume takes the branch where it is')

    const pathAlone = await start(c, 'clash', [
      '--path',
      slotDir(c, 'slot-0'),
    ])
    expect(pathAlone.status).toBe(1)
    expect(pathAlone.stderr).toContain('--path only applies to --resume')

    // none of the refusals created anything
    expect(gitOut(c.repo, 'branch', '--list', 't3/x')).toBe('')
  })

  it('runs the hooks on the way back in', async () => {
    await start(c, 'hooked')
    await abandon(c, 'hooked', ['--keep-branch'])
    const back = await start(c, 'hooked', ['--resume'])
    expect(back.status, back.stderr).toBe(0)
    // the step log is unchanged for people: the same three stages, with the branch named
    expect(back.stdout).toContain('[3/3] slot slot-0 ready (reused)')
    expect(back.stdout).toContain('branch  : ratoon/hooked (resumed)')
    expect(back.stdout).not.toContain('from    :')
  })

  it('passes the carried start point to hooks on a resume', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'carried-from', ['--from', fork])
    expect((await abandon(c, 'carried-from', ['--keep-branch'])).status).toBe(0)

    writeHooks(c, SPY)
    const back = await start(c, 'carried-from', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      from: fork,
      fromSha: fork,
    })
    const seen = JSON.parse(readFileSync(path.join(c.pool, 'spy.json'), 'utf8'))
    expect(seen.from).toBe(fork)
  })

  it('a missing slashed name is not prefixed onto an existing branch', async () => {
    const made = await start(c, 'ratoon/t3/missing')
    expect(made.status, made.stderr).toBe(0)
    expect(slotBranch(c)).toBe('ratoon/t3/missing')

    const landed = await finish(c, 't3/missing', ['-m', 'feat: wrong branch'])
    expect(landed.status).toBe(1)
    expect(landed.stderr).toContain('no slot is working on t3/missing')
    expect(landed.stderr).not.toContain('no slot is working on ratoon/t3/missing')
    expect(slotBranch(c)).toBe('ratoon/t3/missing')

    const dropped = await abandon(c, 't3/missing')
    expect(dropped.status).toBe(0)
    expect(dropped.stdout).toContain('t3/missing does not exist')
    expect(slotBranch(c)).toBe('ratoon/t3/missing')
  })

  it('reports a missing slashed branch by its own name in finish and abandon', async () => {
    const landed = await finish(c, 't3/absent', ['-m', 'feat: absent'])
    expect(landed.status).toBe(1)
    expect(landed.stderr).toContain('no slot is working on t3/absent')

    const dropped = await abandon(c, 't3/absent')
    expect(dropped.status).toBe(0)
    expect(dropped.stdout)
      .toContain('Nothing to abandon — t3/absent does not exist and no slot is working on t3/absent')
  })
})

describe('ratoon status', () => {
  it('reports an owned slot, its task and its branch', async () => {
    await start(c, 'alive')
    const result = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      protocol: 1,
      path: slotDir(c, 'slot-0'),
      slot: 'slot-0',
      task: 'alive',
      branch: 'ratoon/alive',
      claimed: false,
      deferred: [],
      ours: true,
      missing: false,
      worktree: true,
    })
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)
  })

  it('still says ours for a slot that was parked', async () => {
    await start(c, 'parked')
    expect((await abandon(c, 'parked')).status).toBe(0)

    const result = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(result.status, result.stderr).toBe(0)
    // a parked slot is still this pool's — that is what "release the slot, not the branch" means
    expect(JSON.parse(result.stdout)).toMatchObject({
      slot: 'slot-0',
      task: null,
      branch: null,
      claimed: false,
      ours: true,
    })
  })

  it('answers exit 3 for a path the pool does not own, with an object that says so', async () => {
    const elsewhere = path.join(c.tmp, 'not-a-slot')
    const result = await ratoon([
      'status',
      '--path',
      elsewhere,
      '--json',
    ], { cwd: c.repo })
    expect(result.status).toBe(3)
    expect(JSON.parse(result.stdout)).toEqual({
      protocol: 1,
      path: elsewhere,
      slot: null,
      task: null,
      branch: null,
      claimed: false,
      deferred: [],
      ours: false,
      missing: false,
      worktree: false,
    })
  })

  it('reports a binding whose directory is gone as ours, but missing', async () => {
    await start(c, 'vanished')
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      slot: 'slot-0',
      ours: true,
      missing: true,
      worktree: true,
    })
  })

  it('prints one line for a person, without --json', async () => {
    await start(c, 'human')
    const result = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe(`slot-0  idle  human  ${slotDir(c, 'slot-0')}`)
  })

  it('asks for --path when it is missing', async () => {
    const result = await ratoon(['status'], { cwd: c.repo })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('status needs --path <slotDir>')
  })
})
