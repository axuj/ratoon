import type { Repo } from '../helpers/repo.ts'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  abandon as abandonCli,
  commitAll,
  finish,
  gitOut,
  gitStatus,
  makeRepo,
  ratoon,
  slotBranch,
  slotDir,
  slotTask,
  start,
  writeFile,
} from '../helpers/repo.ts'

let c: Repo

beforeEach(async () => {
  c = await makeRepo()
})

afterEach(() => {
  c.dispose()
})

function abandon(task: string, extra: string[] = []) {
  return abandonCli(c, task, extra)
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

function commitInSlot(file: string, content: string, message: string): void {
  writeFile(path.join(slotDir(c, 'slot-0'), file), content)
  gitOut(slotDir(c, 'slot-0'), 'add', file)
  gitOut(slotDir(c, 'slot-0'), 'commit', '-m', message)
}

describe('ratoon abandon', () => {
  it('discards a committed task and leaves the base alone', async () => {
    await start(c, 'dead-end')
    commitInSlot('a.txt', 'one\n', 'step one')
    commitInSlot('b.txt', 'two\n', 'step two')
    const base = gitOut(c.repo, 'rev-parse', 'master')

    const result = await abandon('dead-end')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('[1/3] abandoning ratoon/dead-end in slot-0')
    expect(result.stdout).toContain('discarding 2 commits')
    // newest first, one per line — a receipt, not a paragraph
    expect(result.stdout).toMatch(/ {2}- step two\n {2}- step one/)
    expect(result.stdout).toContain('[2/3] parking slot slot-0')
    expect(result.stdout).toContain('[3/3] freeing slot-0 and deleting ratoon/dead-end')

    // the base never moved, and no branch is left behind
    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(base)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/dead-end')).toBe('')
    expect(gitOut(c.repo, 'rev-list', '--merges', 'master')).toBe('')

    // parked and clean, exactly like a finished slot
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
    expect(slotState()).toMatchObject({ busy: false })

    // the "recover" line is a command that actually works
    const tip = result.stdout.match(/recover: git branch ratoon\/dead-end-rescued ([0-9a-f]{40})/)?.[1]
    expect(tip, result.stdout).toBeTruthy()
    gitOut(c.repo, 'branch', 'ratoon/dead-end-rescued', tip!)
    expect(gitOut(c.repo, 'show', 'ratoon/dead-end-rescued:b.txt')).toBe('two')
  })

  it('leaves the slot ready for the next task', async () => {
    await start(c, 'first-try')
    commitInSlot('a.txt', 'one\n', 'step one')
    await abandon('first-try')

    const next = await start(c, 'second-try')
    expect(next.status, `stdout:\n${next.stdout}\nstderr:\n${next.stderr}`).toBe(0)
    expect(next.stdout).toContain('[1/3] reusing free slot slot-0 for ratoon/second-try')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('ratoon/second-try')
    expect(existsSync(path.join(slotDir(c, 'slot-0'), 'a.txt'))).toBe(false)
  })

  it('drops uncommitted work instead of pausing — a discard has nothing to resolve', async () => {
    await start(c, 'messy')
    writeFile(path.join(slotDir(c, 'slot-0'), 'README.md'), 'edited\n')
    writeFile(path.join(slotDir(c, 'slot-0'), 'junk.txt'), 'junk\n')

    const result = await abandon('messy')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('dropped 2 uncommitted entries')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
    expect(existsSync(path.join(slotDir(c, 'slot-0'), 'junk.txt'))).toBe(false)
    expect(gitOut(c.repo, 'show', 'master:README.md')).toBe('# fixture')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('aborts a rebase that finish paused on, so a discard never needs a resolution', async () => {
    await start(c, 'conflicted')
    writeFile(path.join(slotDir(c, 'slot-0'), 'index.js'), 'export const x = 2\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'index.js')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task edit')
    writeFile(path.join(c.repo, 'index.js'), 'export const x = 3\n')
    await commitAll(c.repo, 'mainline edit')

    const paused = await finish(c, 'conflicted', ['-m', 'feat: conflicted'])
    expect(paused.status).toBe(2)
    const base = gitOut(c.repo, 'rev-parse', 'master')

    const result = await abandon('conflicted')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('aborted the rebase that finish paused on')
    expect(result.stdout).toContain('discarding 1 commit')
    expect(gitOut(slotDir(c, 'slot-0'), 'status')).not.toContain('rebase')
    expect(gitOut(c.repo, 'rev-parse', 'master')).toBe(base)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/conflicted')).toBe('')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('is idempotent: a second abandon says there is nothing left', async () => {
    await start(c, 'twice')
    expect((await abandon('twice')).status).toBe(0)

    const again = await abandon('twice')
    expect(again.status).toBe(0)
    expect(again.stdout).toContain('Nothing to abandon — ratoon/twice does not exist and no slot is working on twice')
    // and it does not pretend to have done anything
    expect(again.stdout).not.toContain('Done.')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/twice')).toBe('')
  })

  it('drops the branch a slot has moved away from, and leaves the slot alone', async () => {
    await start(c, 'honest')
    commitInSlot('a.txt', 'one\n', 'step one')
    gitOut(slotDir(c, 'slot-0'), 'checkout', '-b', 'side-quest')

    // the slot now works on side-quest, so `honest` is only a branch — and no slot stands on it
    const result = await abandon('honest')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/honest')).toBe('')
    // the slot itself was not touched: still on side-quest, commit intact
    expect(slotBranch(c)).toBe('side-quest')
    expect(gitOut(slotDir(c, 'slot-0'), 'log', '-1', '--format=%s')).toBe('step one')
    expect(slotState()).toMatchObject({ busy: true, task: 'side-quest' })
  })

  it('says there is nothing to abandon when the task never existed', async () => {
    const result = await abandon('never-started')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Nothing to abandon — ratoon/never-started does not exist')
  })

  it('drops the branch when no worktree holds it any more', async () => {
    await start(c, 'orphan')
    commitInSlot('a.txt', 'one\n', 'step one')
    // somebody deleted the slot directory by hand: the branch is the task's only trace
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await abandon('orphan')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/orphan')).toBe('')
  })

  it('finds the task through the slot directory a start reported', async () => {
    await start(c, 'by-path')
    commitInSlot('a.txt', 'one\n', 'step one')

    // no task name: the pool maps the path back to slot-0 and its task file
    const result = await ratoon([
      'abandon',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('[1/3] abandoning ratoon/by-path in slot-0')
    expect(result.stdout).toContain('discarding 1 commit')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/by-path')).toBe('')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('finds the task through the branch a slot is standing on', async () => {
    await start(c, 'by-branch')
    commitInSlot('a.txt', 'one\n', 'step one')

    // git prints refs with the prefix; both spellings name the same slot
    const result = await ratoon(['abandon', '--branch', 'refs/heads/ratoon/by-branch'], { cwd: c.repo })
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('[1/3] abandoning ratoon/by-branch in slot-0')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/by-branch')).toBe('')
  })

  it('says no slot at a path the pool does not know, and exits 3', async () => {
    const missing = path.join(c.repo, 'not-a-slot')
    const result = await ratoon(['abandon', '--path', missing], { cwd: c.repo })
    // 3 is the locator's answer, not a failure to retry: the path is not this pool's
    expect(result.status).toBe(3)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(`no slot at ${missing}`)
  })

  it('says no slot stands on a branch nobody has, and exits 3', async () => {
    await start(c, 'elsewhere')
    const result = await ratoon(['abandon', '--branch', 'ratoon/never-started'], { cwd: c.repo })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('no slot on branch ratoon/never-started')
    // the slot that does exist is untouched
    expect(slotState()).toMatchObject({ busy: true, task: 'elsewhere' })
  })

  it('treats a free slot as already abandoned when selected by path', async () => {
    await start(c, 'freed')
    expect((await abandon('freed')).status).toBe(0)

    const again = await ratoon([
      'abandon',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('Nothing to abandon — slot slot-0 is free.')
    expect(again.stdout).not.toContain('Done.')
  })

  it('keeps the branch with --keep-branch, so the task can come back', async () => {
    await start(c, 'kept')
    commitInSlot('a.txt', 'one\n', 'step one')
    const tip = gitOut(slotDir(c, 'slot-0'), 'rev-parse', 'HEAD')

    const result = await abandon('kept', ['--keep-branch'])
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(result.stdout).toContain('[3/3] freeing slot-0 and keeping ratoon/kept')
    // the ref survives at its tip; the slot is parked and free, exactly like a discard
    expect(gitOut(c.repo, 'rev-parse', 'ratoon/kept')).toBe(tip)
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(slotState()).toMatchObject({ busy: false })
  })

  it('clears a parked kept-branch record when abandon --branch finds no slot on the branch', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'kept-by-branch', ['--from', fork])
    expect((await abandon('kept-by-branch', ['--keep-branch'])).status).toBe(0)
    const fromFile = path.join(c.pool, '.state', 'slot-0', 'from')
    expect(existsSync(fromFile)).toBe(true)

    const kept = await ratoon([
      'abandon',
      '--branch',
      'ratoon/kept-by-branch',
      '--keep-branch',
    ], { cwd: c.repo })
    expect(kept.status, kept.stderr).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/kept-by-branch')).toContain('ratoon/kept-by-branch')
    expect(existsSync(fromFile)).toBe(true)

    const dropped = await ratoon(['abandon', '--branch', 'ratoon/kept-by-branch'], { cwd: c.repo })
    expect(dropped.status, dropped.stderr).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/kept-by-branch')).toBe('')
    expect(existsSync(fromFile)).toBe(false)
  })

  it('clears a parked kept-branch record when abandon <task> finds neither slot nor branch', async () => {
    const fork = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'later.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')
    await start(c, 'kept-by-task', ['--from', fork])
    expect((await abandon('kept-by-task', ['--keep-branch'])).status).toBe(0)
    const fromFile = path.join(c.pool, '.state', 'slot-0', 'from')
    expect(existsSync(fromFile)).toBe(true)
    gitOut(c.repo, 'branch', '-D', 'ratoon/kept-by-task')

    const result = await abandon('kept-by-task')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Nothing to abandon')
    expect(existsSync(fromFile)).toBe(false)
  })

  it('prints one JSON object with --json, and the step log goes to stderr', async () => {
    await start(c, 'json-abandon')
    commitInSlot('a.txt', 'one\n', 'step one')

    const result = await abandon('json-abandon', ['--json', '--keep-branch'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      task: 'json-abandon',
      branch: 'ratoon/json-abandon',
      keptBranch: true,
    })
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)
    expect(result.stdout).not.toContain('[1/3]')
    expect(result.stderr).toContain('[1/3] abandoning ratoon/json-abandon in slot-0')
  })

  it('reports a free slot as a no-op in JSON, with nothing to name', async () => {
    await start(c, 'gone-already')
    expect((await abandon('gone-already')).status).toBe(0)

    const again = await ratoon([
      'abandon',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(again.status, again.stderr).toBe(0)
    expect(JSON.parse(again.stdout)).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      task: null,
      branch: null,
      keptBranch: false,
    })
  })

  it('refuses a task and a locator together, and two locators together', async () => {
    await start(c, 'one-selector')

    const withTask = await ratoon([
      'abandon',
      'one-selector',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(withTask.status).toBe(1)
    expect(withTask.stderr).toContain('pass exactly one of <task>, --path <slotDir>, or --branch <ref>')

    const twoLocators = await ratoon([
      'abandon',
      '--path',
      slotDir(c, 'slot-0'),
      '--branch',
      'ratoon/one-selector',
    ], { cwd: c.repo })
    expect(twoLocators.status).toBe(1)
    expect(twoLocators.stderr).toContain('pass exactly one of <task>, --path <slotDir>, or --branch <ref>')

    // neither refusal touched the slot
    expect(slotState()).toMatchObject({ busy: true, task: 'one-selector' })
  })

  it('asks for a selector when abandon gets nothing', async () => {
    const result = await ratoon(['abandon'], { cwd: c.repo })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('missing task — pass <task>, --path <slotDir>, or --branch <ref>')
  })
})
