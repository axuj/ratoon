import type { Repo } from '../helpers/repo.ts'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BLOCKING_FINISH, FAIL_ON_FINISH, MARKER, TASK_FILE } from '../helpers/hooks.ts'
import {
  abandon,
  commitAll,
  finish as finishCli,
  gitOut,
  gitStatus,
  hooksLine,
  makeRepo,
  slotBranch,
  slotDir,
  slotTask,
  start,
  waitForFile,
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

function finish(task: string, extra: string[] = [], title = `feat: ${task}`) {
  return finishCli(c, task, ['-m', title, ...extra])
}

function finishUntitled(task: string) {
  return finishCli(c, task)
}

function slotState(dir = 'slot-0'): any {
  const task = slotTask(c, dir)
  const branch = slotBranch(c, dir)
  return {
    dir,
    task,
    branch,
    busy: task !== '' || branch !== '',
  }
}

function commitInSlot(dir: string, file: string, content: string, message: string): void {
  writeFile(path.join(slotDir(c, dir), file), content)
  gitOut(slotDir(c, dir), 'add', file)
  gitOut(slotDir(c, dir), 'commit', '-m', message)
}

describe('ratoon finish', () => {
  it('parks a slot whose branch merged nothing and frees it', async () => {
    await start(c, 'empty-task')
    const before = gitOut(c.repo, 'rev-parse', 'master')

    // nothing to land means nothing to title — no `-m` needed
    const result = await finishUntitled('empty-task')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[1/4] verifying ratoon/empty-task in slot-0')
    expect(result.stdout).toContain('ratoon/empty-task is already on top of master')
    expect(result.stdout).toContain('[4/4] parking slot slot-0')
    // the default hooks array is empty, so no plugin runs for either lifecycle
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (no plugins)')

    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(before)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/empty-task')).toBe('')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(slotState()).toMatchObject({ busy: false })
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('lands nothing when the task commits cancel out, instead of leaking drafts', async () => {
    await start(c, 'net-zero')
    const before = gitOut(c.repo, 'rev-parse', 'master')
    const slot = slotDir(c, 'slot-0')

    commitInSlot('slot-0', 'scratch.txt', 'work in progress\n', 'wip: try something')
    gitOut(slot, 'rm', 'scratch.txt')
    gitOut(slot, 'commit', '-m', 'wip: never mind')

    const result = await finish('net-zero')
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain(`nothing : ratoon/net-zero changes nothing on master — nothing to land`)
    expect(result.stdout).not.toContain('squashed')

    // neither the drafts nor an empty commit: the base does not move at all
    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(before)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/net-zero')).toBe('')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('prints the step log', async () => {
    writeHooks(c, MARKER)
    await start(c, 'logged-task')

    const result = await finish('logged-task')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[1/4] verifying ratoon/logged-task in slot-0')
    expect(result.stdout).toContain('[2/4] onFinish')
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (marker)')
    expect(result.stdout).toContain('[3/4] landing ratoon/logged-task on master')
    expect(result.stdout).toContain('ratoon/logged-task is already on top of master')
    expect(result.stdout).toContain('[4/4] parking slot slot-0')
    expect(result.stdout).toContain('Done. Slot parked')
  })

  it('fast-forwards committed work into the base branch', async () => {
    await start(c, 'ship-it')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')
    const head = gitOut(slotDir(c, 'slot-0'), 'rev-parse', 'HEAD')

    // title === the commit's own subject: nothing is rewritten, the sha is the one just made
    const result = await finish('ship-it', [], 'add feature')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('ratoon/ship-it is already on top of master')

    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(head)
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('lands a single commit under the title you give it, dropping the draft body', async () => {
    await start(c, 'retitled')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'wip')
    gitOut(slotDir(c, 'slot-0'), 'commit', '--amend', '-m', 'wip', '-m', 'notes from the author')

    const result = await finish('retitled', [], 'feat(a): the real title')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('  commit  : feat(a): the real title')

    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'master')).toBe('feat(a): the real title')
    expect(gitOut(c.repo, 'show', '--format=%b', '-s', 'master')).toBe('')
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('2')
  })

  it('drops a draft body even when the subject already matches the title', async () => {
    await start(c, 'same-subject')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'feat(same): final title')
    gitOut(slotDir(c, 'slot-0'), 'commit', '--amend', '-m', 'feat(same): final title', '-m', 'draft notes')

    const result = await finish('same-subject', [], 'feat(same): final title')
    expect(result.status).toBe(0)
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'master')).toBe('feat(same): final title')
    expect(gitOut(c.repo, 'show', '--format=%b', '-s', 'master')).toBe('')
  })

  it('stamps the landing time on the commit it creates', async () => {
    await start(c, 'backdated')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'wip')
    // a draft cannot smuggle its own timestamp onto the base: the landing commit is new
    gitOut(slotDir(c, 'slot-0'), 'commit', '--amend', '--no-edit', '--date', '2001-02-03T04:05:06')

    const result = await finish('backdated', [], 'feat: the real title')
    expect(result.status).toBe(0)
    const author = gitOut(c.repo, 'show', '-s', '--format=%aI', 'master')
    const committer = gitOut(c.repo, 'show', '-s', '--format=%cI', 'master')
    expect(author).toBe(committer)
    expect(author).not.toContain('2001')
  })

  it('rewrites nothing when the branch already carries the landing commit', async () => {
    const title = 'feat: already final\n\nsecond line'
    await start(c, 'already-final')
    commitInSlot('slot-0', 'a.txt', 'a\n', title)
    const branch = gitOut(c.repo, 'rev-parse', 'ratoon/already-final')

    const result = await finish('already-final', [], title)
    expect(result.status).toBe(0)
    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(branch)
  })

  it('refuses to land without a title, and says what the commits are', async () => {
    await start(c, 'untitled')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'step one')

    const result = await finishUntitled('untitled')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('finish needs a title — pass -m "<title>"')
    expect(result.stderr).toContain('ratoon finish untitled -m "<title>"')
    expect(result.stderr).toContain('commits on ratoon/untitled:\n  step one')

    // nothing was touched: branch, commit, slot and base are exactly as they were
    expect(gitOut(c.repo, 'log', '--format=%s').split('\n')).toEqual(['init'])
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/untitled')).toContain('ratoon/untitled')
    expect(slotState()).toMatchObject({ busy: true, task: 'untitled', branch: 'ratoon/untitled' })
  })

  it('rebases onto the base branch when it moved on, keeping history linear', async () => {
    await start(c, 'behind-task')
    commitInSlot('slot-0', 'feature.txt', 'from task\n', 'task work')

    // someone else lands work on the base branch while the task runs
    writeFile(path.join(c.repo, 'unrelated.txt'), 'mainline\n')
    await commitAll(c.repo, 'mainline work')

    const result = await finish('behind-task')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('master has new commits — rebasing ratoon/behind-task onto master')

    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('3')
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'master')).toBe('feat: behind-task')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('collapses a multi-commit task into a single commit on the base', async () => {
    await start(c, 'two-step')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'step one')
    commitInSlot('slot-0', 'b.txt', 'b\n', 'step two')

    const before = Number(gitOut(c.repo, 'rev-list', '--count', 'master'))
    const result = await finish('two-step')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('  commit  : feat: two-step')
    expect(result.stdout).toContain('  squashed: 2 draft commits')

    // one task, one line on the base — titled by the caller; draft messages are gone
    expect(Number(gitOut(c.repo, 'rev-list', '--count', 'master'))).toBe(before + 1)
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'master')).toBe('feat: two-step')
    expect(gitOut(c.repo, 'show', '--format=%b', '-s', 'master')).toBe('')
    expect(gitOut(c.repo, 'show', 'master:a.txt')).toBe('a')
    expect(gitOut(c.repo, 'show', 'master:b.txt')).toBe('b')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  })

  it('refuses to merge a dirty worktree and says what each kind of dirt wants', async () => {
    await start(c, 'dirty-task')
    writeFile(path.join(slotDir(c, 'slot-0'), 'scratch.txt'), 'uncommitted\n')

    const result = await finish('dirty-task')
    // exit 2 = paused, nothing changed: fix the worktree, run the same command again
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('has uncommitted changes')
    expect(result.stderr).toContain('?? scratch.txt')
    expect(result.stderr).toContain('untracked leftovers')
    expect(result.stderr).not.toContain('changes to versioned files')

    // nothing was merged and the slot is still taken
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/dirty-task')).toContain('ratoon/dirty-task')
    expect(slotState()).toMatchObject({ busy: true, task: 'dirty-task' })
  })

  it('gives a precise discard command when versioned files changed', async () => {
    await start(c, 'tracked-dirty')
    writeFile(path.join(slotDir(c, 'slot-0'), 'README.md'), 'edited\n')

    const result = await finish('tracked-dirty')
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('changes to versioned files')
    expect(result.stderr).toContain('checkout -- <file>')
    expect(result.stderr).not.toContain('checkout -- .')
    expect(result.stderr).not.toContain('untracked leftovers')
    expect(slotState()).toMatchObject({ busy: true })
  })

  it('keeps the notes out of the tree, so finish never sees them as dirt', async () => {
    writeHooks(c, TASK_FILE)
    await start(c, 'scratch-task')

    const notes = path.join(c.pool, '.state', 'slot-0', 'TASK.md')
    expect(existsSync(notes)).toBe(true)
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])

    const result = await finish('scratch-task')
    expect(result.status).toBe(0)
    // taskNotes only implements onStart, so no hook runs for finish
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (no hooks ran)')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('keeps the notes readable when finish pauses', async () => {
    writeHooks(c, TASK_FILE)
    await start(c, 'paused-notes')

    // dirt the hook does not know about: onFinish runs, then the dirty check pauses
    writeFile(path.join(slotDir(c, 'slot-0'), 'oops.txt'), 'x\n')

    const result = await finish('paused-notes')
    expect(result.status).toBe(2)

    const notes = path.join(c.pool, '.state', 'slot-0', 'TASK.md')
    expect(readFileSync(notes, 'utf8')).toContain('TASK: paused-notes')
  })

  it('runs onFinish while another task starts in another slot', async () => {
    await start(c, 'slow-hook')
    writeHooks(c, BLOCKING_FINISH)

    // the hook announces itself and then waits for us — no sleeping and hoping
    const finishing = finish('slow-hook')
    await waitForFile(path.join(c.pool, 'hook-running'))

    // still blocked: a start must not be waiting on user code in another slot
    const other = await start(c, 'meanwhile')
    expect(other.status, `stdout:\n${other.stdout}\nstderr:\n${other.stderr}`).toBe(0)
    expect(slotState('slot-1')).toMatchObject({ busy: true, task: 'meanwhile' })

    writeFile(path.join(c.pool, 'hook-release'), '')
    const done = await finishing
    expect(done.status, `stdout:\n${done.stdout}\nstderr:\n${done.stderr}`).toBe(0)
    expect(hooksLine(done.stdout)).toBe('plugins : loaded (blocking)')
    expect(slotState('slot-0')).toMatchObject({ busy: false })
  })

  it('lets only one finish into a slot — the other pauses without changing anything', async () => {
    await start(c, 'same-task')
    commitInSlot('slot-0', 'a.txt', 'one\n', 'step one')
    writeHooks(c, BLOCKING_FINISH)

    const first = finish('same-task')
    await waitForFile(path.join(c.pool, 'hook-running'))

    // the slot is claimed for the whole finish, so this one cannot get in at all
    const second = await finish('same-task')
    expect(second.status).toBe(2)
    expect(second.stderr).toMatch(/slot slot-0 is busy \(pid \d+\)/)
    expect(second.stderr).toContain('nothing was changed')
    expect(gitOut(c.repo, 'log', '--format=%s')).toBe('init')

    writeFile(path.join(c.pool, 'hook-release'), '')
    const done = await first
    expect(done.status, `stdout:\n${done.stdout}\nstderr:\n${done.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'log', '--format=%s').split('\n')).toEqual(['feat: same-task', 'init'])
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('fails before touching git state when onFinish throws', async () => {
    writeHooks(c, FAIL_ON_FINISH)
    await start(c, 'fail-finish')

    const result = await finish('fail-finish')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('plugin "boom" failed in onFinish')
    expect(result.stderr).toContain('finish boom')

    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/fail-finish')).toContain('ratoon/fail-finish')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('ratoon/fail-finish')
    expect(slotState()).toMatchObject({ busy: true, task: 'fail-finish' })
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('errors when no slot knows the task', async () => {
    const result = await finish('never-started')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('no slot is working on ratoon/never-started')
  })

  it('does not land a slot that was detached by hand', async () => {
    await start(c, 'switched-task')
    gitOut(slotDir(c, 'slot-0'), 'checkout', '--detach', 'master')

    const result = await finish('switched-task')
    expect(result.status).toBe(1)
    // the slot is on no branch, so no slot is working on that branch — the branch is the identity
    expect(result.stderr).toContain('no slot is working on ratoon/switched-task')
    // nothing was squashed or merged, and the branch is still there to land by hand
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/switched-task')).toContain('ratoon/switched-task')
    // a slot detached by hand reads as free: the documented cost of branch-as-identity
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('lands the title a retried finish was given, not the one from the paused run', async () => {
    await start(c, 'retitled')
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const paused = await finish('retitled', ['-m', 'feat: first wording'])
    expect(paused.status, paused.stderr).toBe(2)

    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    const landed = await finish('retitled', ['-m', 'feat: second wording'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    // the squash is not redone, but the message is amended before it lands
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: second wording')
    expect(landed.stdout).toContain('message updated')
  })

  it('frees the slot so the next start reuses it without reinstalling', async () => {
    await start(c, 'first-round')
    expect((await finish('first-round')).status).toBe(0)

    const second = await start(c, 'second-round')
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('[1/3] reusing free slot slot-0 for ratoon/second-round')
    expect(second.stdout).toContain('[3/3] slot slot-0 ready (reused)')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('leaves a conflicted rebase detectable rather than half-merged', async () => {
    await start(c, 'clashing-task')
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const first = await finish('clashing-task')
    expect(first.status).toBe(2)
    expect(first.stderr).toContain('git rebase')
    expect(first.stderr).toContain('run the same command again')
    expect(first.stderr).toContain(path.join(slotDir(c, 'slot-0'), 'index.js'))
    // git's own hint would say `git rebase --continue` — it must not reach the caller
    expect(first.stderr).not.toContain('hint:')

    const second = await finish('clashing-task')
    expect(second.status).toBe(2)
    expect(second.stderr).toContain('unfinished rebase detected')
    expect(second.stderr).toContain('index.js')
    expect(slotState()).toMatchObject({ busy: true, task: 'clashing-task' })
  })

  it('needs only the file edited — finish stages and completes the rebase itself', async () => {
    await start(c, 'edit-only')
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const first = await finish('edit-only')
    expect(first.status).toBe(2)

    // no `git add`, no `git rebase --continue` — just the edit an agent would make anyway
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 4\n')

    const second = await finish('edit-only')
    expect(second.status, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`).toBe(0)
    expect(second.stdout).toContain('conflicts resolved — continuing the rebase')
    expect(gitOut(c.repo, 'show', 'master:index.js')).toBe('export const x = 4')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('resumes the rebase itself once the resolutions are staged', async () => {
    await start(c, 'resolve-me')
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const first = await finish('resolve-me')
    expect(first.status).toBe(2)
    expect(first.stderr).toContain('git rebase')
    expect(first.stderr).toContain('run the same command again')

    // resolve in the slot and stage it — nobody is handed `git rebase --continue` to type
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 4\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')

    const second = await finish('resolve-me')
    expect(second.status, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`).toBe(0)
    expect(second.stdout).toContain('conflicts resolved — continuing the rebase')
    expect(second.stdout).toContain('Done. Slot parked')
    expect(gitOut(c.repo, 'show', 'master:index.js')).toBe('export const x = 4')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('collapses first, so two colliding commits still pause only once', async () => {
    await start(c, 'twice')
    commitInSlot('slot-0', 'index.js', 'export const x = 11\n', 'step one')
    commitInSlot('slot-0', 'index.js', 'export const x = 22\n', 'step two')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 33\n')
    await commitAll(c.repo, 'mainline edit')

    // the squash runs before the rebase, so only one commit is ever replayed
    const first = await finish('twice')
    expect(first.status).toBe(2)
    expect(first.stdout).toContain('  squashed: 2 draft commits')
    expect(first.stderr).toContain('while rebasing onto master')
    expect(first.stderr).toContain(path.join(slotDir(c, 'slot-0'), 'index.js'))

    // one edit is the whole round trip — no second stop, no bare `command failed (1)`
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 222\n')
    const second = await finish('twice')
    expect(second.status, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`).toBe(0)
    expect(second.stdout).toContain('conflicts resolved — continuing the rebase')
    expect(second.stdout).toContain('Done. Slot parked')

    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'master')).toBe('feat: twice')
    expect(gitOut(c.repo, 'show', '--format=%b', '-s', 'master')).toBe('')
    expect(gitOut(c.repo, 'show', 'master:index.js')).toBe('export const x = 222')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('lands on another branch and leaves the main worktree alone', async () => {
    gitOut(c.repo, 'branch', 'v2', 'master')
    await start(c, 'onto-v2')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')
    const masterBefore = gitOut(c.repo, 'rev-parse', 'master')

    const result = await finish('onto-v2', ['--into', 'v2'])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('[3/4] landing ratoon/onto-v2 on v2')
    expect(result.stdout).toContain('fast-forwarding v2 without touching the main worktree')

    // v2 moved; master, the checked-out branch and the files in the main worktree did not
    expect(gitOut(c.repo, 'show', 'v2:feature.txt')).toBe('hello')
    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(masterBefore)
    expect(gitOut(c.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('master')
    expect(existsSync(path.join(c.repo, 'feature.txt'))).toBe(false)
    expect(gitStatus(c.repo)).toEqual([])
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('rebases onto the target when that branch has moved on', async () => {
    gitOut(c.repo, 'checkout', '-b', 'v2')
    writeFile(path.join(c.repo, 'v2only.txt'), 'v2\n')
    await commitAll(c.repo, 'v2 only')
    gitOut(c.repo, 'checkout', 'master')

    await start(c, 'onto-moved')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')

    const result = await finish('onto-moved', ['--into', 'v2'])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('v2 has new commits — rebasing ratoon/onto-moved onto v2')

    // the task replays on top of v2's own commit, and stays the single commit it was
    expect(gitOut(c.repo, 'show', 'v2:v2only.txt')).toBe('v2')
    expect(gitOut(c.repo, 'show', 'v2:feature.txt')).toBe('hello')
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'v2')).toBe('feat: onto-moved')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'v2')).toBe('')

    // master is untouched — this is the whole point of --into
    expect(gitOut(c.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('master')
    expect(() => gitOut(c.repo, 'show', 'master:feature.txt')).toThrow()
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('stacks a second task on the first one, into the same branch', async () => {
    // the long-lived line the feature exists for: v2 accumulates one landing after another, and
    // the second task starts from the first landing rather than from master
    gitOut(c.repo, 'branch', 'v2', 'master')

    await start(c, 'first-line')
    commitInSlot('slot-0', 'one.txt', 'one\n', 'add one')
    expect((await finish('first-line', ['--into', 'v2'])).status).toBe(0)

    await start(c, 'second-line', ['--from', 'v2'])
    commitInSlot('slot-0', 'two.txt', 'two\n', 'add two')
    const second = await finish('second-line', ['--into', 'v2', '--skip-stack'])
    expect(second.status, second.stdout + second.stderr).toBe(0)

    // v2 carries both, newest on top, one commit each, still linear
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'v2')).toBe('feat: second-line')
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'v2~1')).toBe('feat: first-line')
    expect(gitOut(c.repo, 'show', 'v2:one.txt')).toBe('one')
    expect(gitOut(c.repo, 'show', 'v2:two.txt')).toBe('two')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'v2')).toBe('')

    // neither landing reached master or the main worktree
    expect(gitOut(c.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('master')
    expect(() => gitOut(c.repo, 'show', 'master:one.txt')).toThrow()
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('requires an explicit stack choice for a task started with --from', async () => {
    await start(c, 'base-a')
    commitInSlot('slot-0', 'base.txt', 'base\n', 'draft base')
    const child = await start(c, 'base-b', ['--from', 'ratoon/base-a'])
    commitInSlot('slot-1', 'child.txt', 'child\n', 'draft child')
    expect(child.stdout).toMatch(/from\s+: ratoon\/base-a @ [0-9a-f]{7}/)

    const missing = await finish('base-b')
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('ratoon/base-b is a stack on ratoon/base-a')
    expect(missing.stderr).toContain('--include-stack')
    expect(missing.stderr).toContain('--skip-stack')
    expect(missing.stderr).toContain('nothing was changed')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/base-b')).toContain('ratoon/base-b')
    expect(slotState('slot-1')).toMatchObject({ busy: true })

    const both = await finish('base-b', ['--include-stack', '--skip-stack'])
    expect(both.status).toBe(1)
    expect(both.stderr).toContain('are alternatives')
  })

  it('lands only the task delta when --skip-stack is chosen', async () => {
    await start(c, 'delta-a')
    commitInSlot('slot-0', 'shared.txt', 'a: 2\nb: 1\n', 'draft A')
    await start(c, 'delta-b', ['--from', 'ratoon/delta-a'])
    commitInSlot('slot-1', 'shared.txt', 'a: 3\nb: 1\n', 'draft B')

    expect((await finish('delta-a')).status).toBe(0)
    const second = await finish('delta-b', ['--skip-stack'])
    expect(second.status, second.stdout + second.stderr).toBe(0)
    expect(second.stdout).toContain('from    : ratoon/delta-a')
    expect(second.stdout).toContain('(skip-stack)')
    expect(second.stdout).not.toContain('squashed: 2 draft commits')
    expect(gitOut(c.repo, 'show', 'master:shared.txt')).toBe('a: 3\nb: 1')
    expect(gitOut(c.repo, 'show', '--stat', '--format=', 'master')).toContain('1 file changed, 1 insertion(+), 1 deletion(-)')
  })

  it('keeps an unlanded base out of the landed history with --skip-stack', async () => {
    await start(c, 'skip-a')
    commitInSlot('slot-0', 'base.txt', 'base\n', 'draft A')
    await start(c, 'skip-b', ['--from', 'ratoon/skip-a'])
    commitInSlot('slot-1', 'other.txt', 'b only\n', 'draft B')

    const result = await finish('skip-b', ['--skip-stack'])
    expect(result.status, result.stdout + result.stderr).toBe(0)

    // only B's delta: A's file and A's commit never reach master
    expect(gitOut(c.repo, 'show', 'master:other.txt')).toBe('b only')
    expect(() => gitOut(c.repo, 'show', 'master:base.txt')).toThrow()
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('2')
  })

  it('skips a base that has several draft commits', async () => {
    await start(c, 'multi-a')
    commitInSlot('slot-0', 'shared.txt', 'a: 1.5\nb: 1\n', 'draft A1')
    commitInSlot('slot-0', 'shared.txt', 'a: 2\nb: 1\n', 'draft A2')
    await start(c, 'multi-b', ['--from', 'ratoon/multi-a'])
    commitInSlot('slot-1', 'shared.txt', 'a: 3\nb: 1\n', 'draft B')

    expect((await finish('multi-a')).status).toBe(0)
    const second = await finish('multi-b', ['--skip-stack'])
    expect(second.status, second.stdout + second.stderr).toBe(0)
    expect(gitOut(c.repo, 'show', 'master:shared.txt')).toBe('a: 3\nb: 1')
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('3')
  })

  it('lands a revert of the base with --skip-stack instead of dropping it', async () => {
    await start(c, 'revert-a')
    commitInSlot('slot-0', 'shared.txt', 'a: 2\nb: 1\n', 'draft A')
    await start(c, 'revert-b', ['--from', 'ratoon/revert-a'])
    commitInSlot('slot-1', 'shared.txt', 'a: 1\nb: 1\n', 'draft B: revert')

    expect((await finish('revert-a')).status).toBe(0)
    const second = await finish('revert-b', ['--skip-stack'])
    expect(second.status, second.stdout + second.stderr).toBe(0)
    expect(second.stdout).not.toContain('nothing to land')
    expect(gitOut(c.repo, 'show', 'master:shared.txt')).toBe('a: 1\nb: 1')
  })

  it('resumes a --skip-stack landing after a rebase conflict', async () => {
    await start(c, 'resume-a')
    commitInSlot('slot-0', 'index.js', 'export const x = 2\n', 'draft A')
    await start(c, 'resume-b', ['--from', 'ratoon/resume-a'])
    commitInSlot('slot-1', 'index.js', 'export const x = 3\n', 'draft B')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 4\n')
    await commitAll(c.repo, 'mainline edit')

    const first = await finish('resume-b', ['--skip-stack'])
    expect(first.status).toBe(2)
    expect(first.stderr).toContain('while rebasing onto master')

    // the base is gone from the history by then, so the squash cannot be recomputed
    writeFile(path.join(slotDir(c, 'slot-1'), 'index.js'), 'export const x = 5\n')
    const second = await finish('resume-b', ['--skip-stack'])
    expect(second.status, second.stdout + second.stderr).toBe(0)
    expect(second.stdout).toContain('squashed before the pause')
    expect(gitOut(c.repo, 'show', 'master:index.js')).toBe('export const x = 5')
    // base + mainline edit + this landing — draft A never landed
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('3')
  })

  it('lands the base snapshot with --include-stack when the base has not landed', async () => {
    await start(c, 'whole-a')
    commitInSlot('slot-0', 'shared.txt', 'a: 2\nb: 1\n', 'draft A')
    await start(c, 'whole-b', ['--from', 'ratoon/whole-a'])
    commitInSlot('slot-1', 'shared.txt', 'a: 3\nb: 1\n', 'draft B')

    const result = await finish('whole-b', ['--include-stack'])
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain('(include-stack)')
    expect(result.stdout).toContain('squashed: 2 draft commits')
    expect(gitOut(c.repo, 'show', 'master:shared.txt')).toBe('a: 3\nb: 1')
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('2')
  })

  it('refuses --skip-stack for a task that did not name a start point', async () => {
    await start(c, 'plain-task')
    commitInSlot('slot-0', 'plain.txt', 'plain\n', 'draft')

    const result = await finish('plain-task', ['--skip-stack'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--skip-stack needs a task started with --from')
  })

  it('refuses --include-stack for a task that did not name a start point', async () => {
    await start(c, 'plain-include')
    commitInSlot('slot-0', 'plain.txt', 'plain\n', 'draft')

    const result = await finish('plain-include', ['--include-stack'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--include-stack needs a task started with --from')
  })

  it('keeps the stack record across abandon --keep-branch and resume, and --skip-stack lands only B', async () => {
    await start(c, 'kept-a')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'draft A')
    await start(c, 'kept-b', ['--from', 'ratoon/kept-a'])
    commitInSlot('slot-1', 'b.txt', 'b\n', 'draft B')
    expect((await abandon(c, 'kept-b', ['--keep-branch'])).status).toBe(0)

    const fromA = gitOut(c.repo, 'rev-parse', 'ratoon/kept-a')
    const back = await start(c, 'kept-b', [
      '--resume',
      '--path',
      slotDir(c, 'slot-1'),
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      from: 'ratoon/kept-a',
      fromSha: fromA,
    })

    const missing = await finish('kept-b')
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('ratoon/kept-b is a stack on ratoon/kept-a')
    expect(missing.stderr).toContain('--include-stack')
    expect(missing.stderr).toContain('--skip-stack')

    const skipped = await finish('kept-b', ['--skip-stack'])
    expect(skipped.status, skipped.stdout + skipped.stderr).toBe(0)
    expect(gitOut(c.repo, 'show', 'master:b.txt')).toBe('b')
    expect(() => gitOut(c.repo, 'show', 'master:a.txt')).toThrow()
  })

  it('--include-stack after abandon --keep-branch and resume lands A and B together', async () => {
    await start(c, 'inc-a')
    commitInSlot('slot-0', 'a.txt', 'a\n', 'draft A')
    await start(c, 'inc-b', ['--from', 'ratoon/inc-a'])
    commitInSlot('slot-1', 'b.txt', 'b\n', 'draft B')
    expect((await abandon(c, 'inc-b', ['--keep-branch'])).status).toBe(0)

    const back = await start(c, 'inc-b', [
      '--resume',
      '--path',
      slotDir(c, 'slot-1'),
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ from: 'ratoon/inc-a' })

    const landed = await finish('inc-b', ['--include-stack'])
    expect(landed.status, landed.stdout + landed.stderr).toBe(0)
    expect(gitOut(c.repo, 'show', 'master:a.txt')).toBe('a')
    expect(gitOut(c.repo, 'show', 'master:b.txt')).toBe('b')
    expect(gitOut(c.repo, 'rev-list', '--count', 'master')).toBe('2')
  })

  it('drops a kept start point when a fresh task reuses the parked slot', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'old-stack', ['--from', fork])
    expect((await abandon(c, 'old-stack', ['--keep-branch'])).status).toBe(0)
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(true)

    const fresh = await start(c, 'fresh-task', ['--json'])
    expect(fresh.status, fresh.stderr).toBe(0)
    expect(JSON.parse(fresh.stdout)).toMatchObject({ from: '', fromSha: '' })
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(false)
  })

  it('does not carry a kept start point onto another branch resumed into the slot', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'kept-record', ['--from', fork])
    expect((await abandon(c, 'kept-record', ['--keep-branch'])).status).toBe(0)
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(true)

    gitOut(c.repo, 'branch', 'ratoon/other', 'master')
    const back = await start(c, 'other', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      branch: 'ratoon/other',
      from: '',
      fromSha: '',
    })
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(false)
  })

  it('refuses a target another worktree is standing on, before squashing anything', async () => {
    gitOut(c.repo, 'branch', 'v2', 'master')
    gitOut(c.repo, 'worktree', 'add', path.join(c.tmp, 'v2-checkout'), 'v2')

    await start(c, 'blocked-into')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')

    const result = await finish('blocked-into', ['--into', 'v2'])
    // refused up front, not halfway: git will not move that ref, and a re-run cannot change that
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is checked out in another worktree')
    expect(result.stderr).toContain('v2-checkout')
    expect(result.stdout).not.toContain('[1/4]')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/blocked-into')).toContain('ratoon/blocked-into')
    expect(gitOut(c.repo, 'show', '--format=%s', '-s', 'ratoon/blocked-into')).toBe('add feature')
    expect(slotState()).toMatchObject({ busy: true, task: 'blocked-into' })
  })

  it('refuses --into that is not a local branch, instead of inventing one', async () => {
    // both resolve through `git rev-parse`, which is what used to be enough to pass
    gitOut(c.repo, 'tag', 'v1', 'master')
    gitOut(c.repo, 'update-ref', 'refs/remotes/origin/main', 'master')

    await start(c, 'not-a-branch')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')

    for (const ref of ['v1', 'origin/main']) {
      const result = await finish('not-a-branch', ['--into', ref])
      expect(result.status, result.stderr).toBe(1)
      expect(result.stderr).toContain(`--into needs a local branch, and ${ref} is not one`)
      expect(result.stdout).not.toContain('[1/4]')
      // nothing conjured up under that name: the tag is still only a tag
      expect(() => gitOut(c.repo, 'show-ref', '--verify', `refs/heads/${ref}`)).toThrow()
    }

    expect(gitOut(c.repo, 'show-ref', '--verify', 'refs/heads/ratoon/not-a-branch')).toContain('ratoon/not-a-branch')
    expect(slotState()).toMatchObject({ busy: true, task: 'not-a-branch' })
  })

  it('lands on --into while the main worktree is detached', async () => {
    gitOut(c.repo, 'branch', 'v2', 'master')
    const parked = gitOut(c.repo, 'rev-parse', 'HEAD')
    gitOut(c.repo, 'checkout', '--detach')

    await start(c, 'detached-main')
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')

    // no branch to name, so the default target is refused before anything is touched
    const refused = await finish('detached-main')
    expect(refused.status, refused.stderr).toBe(1)
    expect(refused.stdout).not.toContain('[1/4]')

    const landed = await finish('detached-main', ['--into', 'v2'])
    expect(landed.status, landed.stdout + landed.stderr).toBe(0)

    // the task landed, and the detached main worktree is exactly where it was
    expect(gitOut(c.repo, 'show', 'v2:feature.txt')).toBe('hello')
    expect(gitOut(c.repo, 'rev-parse', 'HEAD')).toBe(parked)
    expect(gitOut(c.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(existsSync(path.join(c.repo, 'feature.txt'))).toBe(false)
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('refuses --from, so a start flag cannot pass for a landing one', async () => {
    gitOut(c.repo, 'checkout', '-b', 'v2')
    await start(c, 'from-on-finish', ['--from', 'master'])
    commitInSlot('slot-0', 'feature.txt', 'hello\n', 'add feature')

    // the same --from a reader could copy over from `start`
    const result = await finish('from-on-finish', ['--from', 'master'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unknown option --from')

    // rejected before anything was touched: branch kept, slot still claimed
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/from-on-finish')).toContain('ratoon/from-on-finish')
    expect(() => gitOut(c.repo, 'show', 'v2:feature.txt')).toThrow()
    expect(slotState()).toMatchObject({ busy: true, task: 'from-on-finish' })
  })
})
