import type { Repo } from '../helpers/repo.ts'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFERRED, ORDERED } from '../helpers/hooks.ts'
import {
  abandon,
  finish,
  gitOut,
  makeRepo,
  ratoon,
  readRootFile,
  slotDir,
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

/**
 * `start --defer-setup` hands the slot over without the install and records the plugin names;
 * `ratoon setup` (in the slot, or `--path <slotDir>`) is the other half. The record is the only
 * thing `finish` can refuse on: an install's own fingerprint is the install's business.
 */
function deferredFile(dir = 'slot-0'): string {
  return path.join(c.pool, '.state', dir, 'deferred')
}

function stages(): string[] {
  return readRootFile(c, 'stages.log')
    .split('\n')
    .filter(line => line !== '')
}

function runSetup(dir = 'slot-0'): Promise<{ status: number, stdout: string, stderr: string }> {
  return ratoon(['setup'], {
    cwd: slotDir(c, dir),
  })
}

const NOT_DEFERRABLE = `import { appendFileSync } from 'node:fs'
import path from 'node:path'

const mark = (rootDir, label) =>
  appendFileSync(path.join(rootDir, 'stages.log'), label + String.fromCharCode(10))

export default [
  {
    name: 'install',
    onStart({ rootDir }) {
      console.log('installing dependencies')
      mark(rootDir, 'install')
    },
  },
  { name: 'notes', onStart({ rootDir }) { mark(rootDir, 'notes') } },
]
`

describe('ratoon start --defer-setup', () => {
  it('keeps the deferrable plugin for later, runs the rest, and reports it in JSON', async () => {
    writeHooks(c, DEFERRED)

    const result = await start(c, 'takes-slot', ['--defer-setup', '--json'])
    expect(result.status, result.stderr).toBe(0)

    expect(JSON.parse(result.stdout)).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      branch: 'ratoon/takes-slot',
      from: '',
      fromSha: '',
      task: 'takes-slot',
      root: c.pool,
      created: true,
      resumed: false,
      deferred: ['install'],
    })
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)

    // the ordinary plugin ran; the deferrable one did not, and is recorded
    expect(stages()).toEqual(['notes'])
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')
  })

  it('reports an empty deferred list and records nothing for a plain start', async () => {
    writeHooks(c, DEFERRED)

    const result = await start(c, 'plain-start', ['--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ deferred: [] })
    expect(stages()).toEqual(['install', 'notes'])
    expect(existsSync(deferredFile())).toBe(false)
  })

  it('records nothing when there is no hooks file to defer', async () => {
    const result = await start(c, 'no-hooks', ['--defer-setup', '--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ deferred: [] })
    expect(existsSync(deferredFile())).toBe(false)

    const ran = await runSetup()
    expect(ran.status, ran.stderr).toBe(0)
    expect(ran.stdout).toContain('Nothing deferred')
  })
})

describe('ratoon setup', () => {
  it('runs the recorded plugin, passes its output through, and clears the record', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'runs-later', ['--defer-setup'])).status).toBe(0)

    const ran = await runSetup()
    expect(ran.status, ran.stderr).toBe(0)
    expect(stages()).toEqual(['notes', 'install'])
    // a package manager's own words are the thing the caller's setup panel shows
    expect(ran.stdout).toContain('installing dependencies')
    expect(existsSync(deferredFile())).toBe(false)

    // nothing owed any more: safe to call again, and it says so instead of failing
    const again = await runSetup()
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('Nothing deferred')

    writeFile(path.join(slotDir(c, 'slot-0'), 'work.txt'), 'done\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'work.txt')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'work')
    const landed = await finish(c, 'runs-later', ['-m', 'feat: runs later'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'log', '-1', '--format=%s', 'master')).toBe('feat: runs later')
  })

  it('keeps the record and exits 1 when a plugin throws, so a retry reruns it', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'failing', ['--defer-setup'])).status).toBe(0)

    writeFileSync(path.join(c.pool, 'fail-install'), '')
    const failed = await runSetup()
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('plugin "install" failed in onStart')
    expect(failed.stderr).toContain('install boom')
    expect(existsSync(deferredFile())).toBe(true)

    rmSync(path.join(c.pool, 'fail-install'), { force: true })
    const retry = await runSetup()
    expect(retry.status, retry.stderr).toBe(0)
    expect(existsSync(deferredFile())).toBe(false)
    expect(stages()).toEqual(['notes', 'install'])
  })

  it('refuses a directory that is not a slot of the pool — exit 3', async () => {
    // the repository itself is inside no slot; answering 0 would hide a setup that never ran
    const result = await ratoon(['setup'], { cwd: c.repo })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain(`not a slot of the pool ${c.pool}: ${c.repo}`)
  })

  it('--path runs setup from the repo root or anywhere else', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'from-root', ['--defer-setup'])).status).toBe(0)

    const fromRepo = await ratoon([
      'setup',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(fromRepo.status, fromRepo.stderr).toBe(0)
    expect(fromRepo.stdout).toContain('installing dependencies')
    expect(existsSync(deferredFile())).toBe(false)

    expect((await start(c, 'from-elsewhere', ['--defer-setup'])).status).toBe(0)
    const fromElsewhere = await ratoon([
      'setup',
      '--path',
      slotDir(c, 'slot-1'),
    ], { cwd: c.tmp })
    expect(fromElsewhere.status, fromElsewhere.stderr).toBe(0)
    expect(existsSync(deferredFile('slot-1'))).toBe(false)
    expect(stages()).toEqual(['notes', 'install', 'notes', 'install'])
  })

  it('--path pointing at a non-slot directory is exit 3 with a clear message', async () => {
    const result = await ratoon([
      'setup',
      '--path',
      c.repo,
    ], { cwd: c.repo })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain(`not a slot of the pool ${c.pool}: ${c.repo}`)

    const missing = path.join(c.tmp, 'no-such-slot')
    const absent = await ratoon([
      'setup',
      '--path',
      missing,
    ], { cwd: c.repo })
    expect(absent.status).toBe(3)
    expect(absent.stderr).toContain(`not a slot of the pool ${c.pool}: ${missing}`)
  })

  it('refuses a missing slot with exit 1, running no hook and keeping the record', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'vanished', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await ratoon([
      'setup',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('slot slot-0 is missing')
    expect(existsSync(deferredFile())).toBe(true)
    expect(stages()).toEqual(['notes'])
  })

  it('exits 3 when --path is a deleted slot and the caller is outside the repository', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'outside-missing', ['--defer-setup'])).status).toBe(0)
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const result = await ratoon([
      'setup',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.tmp })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('cannot tell which pool owns')
    expect(result.stderr).toContain('not inside a git repository')
    expect(existsSync(deferredFile())).toBe(true)
  })

  it('refuses a slot directory that is not a git worktree with exit 1', async () => {
    writeFile(deferredFile(), 'install\n')
    const bogus = slotDir(c, 'slot-0')
    writeFile(path.join(bogus, 'placeholder'), '')

    const result = await ratoon(['setup', '--path', bogus], { cwd: c.repo })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is not a git worktree')
    expect(existsSync(deferredFile())).toBe(true)
  })

  it('--path accepts a relative path resolved against the caller cwd', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'relative-path', ['--defer-setup'])).status).toBe(0)
    const relative = path.relative(c.tmp, slotDir(c, 'slot-0'))

    const result = await ratoon(['setup', '--path', relative], { cwd: c.tmp })
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(deferredFile())).toBe(false)
    expect(stages()).toEqual(['notes', 'install'])
  })

  it('resolves a slot of another repository through that slot\'s own pool', async () => {
    const other = await makeRepo()
    try {
      writeHooks(other, DEFERRED)
      expect((await start(other, 'foreign', ['--defer-setup'])).status).toBe(0)

      const result = await ratoon([
        'setup',
        '--path',
        slotDir(other, 'slot-0'),
      ], { cwd: c.repo })
      expect(result.status, result.stderr).toBe(0)
      expect(existsSync(path.join(other.pool, '.state', 'slot-0', 'deferred'))).toBe(false)
      expect(readRootFile(other, 'stages.log').split('\n').filter(Boolean))
        .toEqual(['notes', 'install'])
    }
    finally {
      other.dispose()
    }
  })

  it('surfaces a broken pool configuration instead of calling it not a slot', async () => {
    gitOut(c.repo, 'config', '--local', 'ratoon.poolPath', '')
    const missing = path.join(c.tmp, 'no-such-slot')
    const result = await ratoon(['setup', '--path', missing], { cwd: c.repo })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('ratoon.poolPath is empty')
    expect(result.stderr).not.toContain('not a slot of the pool')
  })

  it('pauses with exit 2 while another command holds the slot', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'busy-slot', ['--defer-setup'])).status).toBe(0)
    writeFileSync(path.join(c.pool, '.state', 'slot-0', 'busy'), `${process.pid}\n`)

    const busy = await runSetup()
    expect(busy.status).toBe(2)
    expect(busy.stderr).toContain('slot slot-0 is busy')
    // nothing ran and nothing was forgotten
    expect(stages()).toEqual(['notes'])
    expect(existsSync(deferredFile())).toBe(true)
  })

  it('is a no-op on a slot that owes nothing', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'nothing-owed')).status).toBe(0)

    const result = await runSetup()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('owes no setup')
    expect(stages()).toEqual(['install', 'notes'])
  })

  it('drops plugin names the hook file no longer declares, warns, and runs the rest', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'partly-gone', ['--defer-setup'])).status).toBe(0)
    // simulate a rename: the record still names `ghost`, which no plugin answers to now
    writeFile(deferredFile(), 'ghost\ninstall\n')

    const result = await runSetup()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('warning')
    expect(result.stderr).toContain('ghost')
    expect(result.stderr).toContain('no longer declares')
    expect(stages()).toEqual(['notes', 'install'])
    expect(existsSync(deferredFile())).toBe(false)
  })

  it('clears the record with exit 0 when every recorded plugin is gone', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'all-gone', ['--defer-setup'])).status).toBe(0)
    writeHooks(c, ORDERED)

    const result = await runSetup()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain('warning')
    expect(result.stderr).toContain('install')
    expect(result.stdout).toContain('cleared')
    expect(existsSync(deferredFile())).toBe(false)
    expect(stages()).toEqual(['notes'])
  })

  it('still runs a recorded plugin that exists but is no longer deferrable', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'still-runs', ['--defer-setup'])).status).toBe(0)
    writeHooks(c, NOT_DEFERRABLE)

    const result = await runSetup()
    expect(result.status, result.stderr).toBe(0)
    expect(stages()).toEqual(['notes', 'install'])
    expect(existsSync(deferredFile())).toBe(false)
  })

  it('keeps only the remaining names when a plugin throws after stale names are dropped', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'partial-throw', ['--defer-setup'])).status).toBe(0)
    writeFile(deferredFile(), 'ghost\ninstall\n')
    writeFileSync(path.join(c.pool, 'fail-install'), '')

    const result = await runSetup()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('ghost')
    expect(result.stderr).toContain('install boom')
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')
    expect(stages()).toEqual(['notes'])
  })
})

describe('the deferred record belongs to the task', () => {
  it('lets finish refuse while setup is owed, naming the slot and the command', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'owed', ['--defer-setup'])).status).toBe(0)

    const refused = await finish(c, 'owed', ['-m', 'feat: owed'])
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('deferred setup')
    expect(refused.stderr).toContain('install')
    expect(refused.stderr).toContain(`ratoon setup --path "${slotDir(c, 'slot-0')}"`)
    // a refusal is not a discard: the task is still on the slot
    expect(gitOut(slotDir(c, 'slot-0'), 'symbolic-ref', '--short', 'HEAD')).toBe('ratoon/owed')
  })

  it('shows the debt in status, and drops it once ratoon setup ran', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'reported', ['--defer-setup'])).status).toBe(0)

    const json = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(json.status, json.stderr).toBe(0)
    expect(JSON.parse(json.stdout)).toMatchObject({
      deferred: ['install'],
    })

    const human = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
    ], { cwd: c.repo })
    expect(human.stdout.trim())
      .toBe(`slot-0  idle  reported  ${slotDir(c, 'slot-0')}  (setup pending: install)`)

    expect((await runSetup()).status).toBe(0)

    const after = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(JSON.parse(after.stdout)).toMatchObject({ deferred: [] })
  })

  it('a resume into a slot that still owes setup reports the record and keeps it', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'still-owing', ['--defer-setup'])).status).toBe(0)

    const again = await start(c, 'still-owing', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--defer-setup',
      '--json',
    ])
    expect(again.status, again.stderr).toBe(0)
    expect(JSON.parse(again.stdout)).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      branch: 'ratoon/still-owing',
      from: '',
      fromSha: '',
      task: 'still-owing',
      root: c.pool,
      created: false,
      resumed: true,
      deferred: ['install'],
    })
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')
    expect((await runSetup()).status).toBe(0)
  })

  it('does not record setup on a resume into a slot that is already there and owes nothing', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'plain')).status).toBe(0)
    expect(existsSync(deferredFile())).toBe(false)

    // the branch is already checked out in that slot, so this is the "already there" answer:
    // nothing ran, so --defer-setup must not mark the ready slot as owing setup
    const back = await start(c, 'plain', [
      '--resume',
      '--path',
      slotDir(c, 'slot-0'),
      '--defer-setup',
      '--json',
    ])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      slot: 'slot-0',
      branch: 'ratoon/plain',
      resumed: true,
      deferred: [],
    })
    expect(existsSync(deferredFile())).toBe(false)

    const status = await ratoon([
      'status',
      '--path',
      slotDir(c, 'slot-0'),
      '--json',
    ], { cwd: c.repo })
    expect(JSON.parse(status.stdout)).toMatchObject({ deferred: [] })

    writeFile(path.join(slotDir(c, 'slot-0'), 'work.txt'), 'done\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'work.txt')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'work')
    const landed = await finish(c, 'plain', ['-m', 'feat: plain'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
  })

  it('forgets the debt when abandon discards the task', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'dropped', ['--defer-setup'])).status).toBe(0)
    expect(existsSync(deferredFile())).toBe(true)

    expect((await abandon(c, 'dropped')).status).toBe(0)
    expect(existsSync(deferredFile())).toBe(false)
    // a free slot with no record owes nothing, so a blind call is still safe
    expect((await runSetup()).status).toBe(0)
  })

  it('a resume into a parked slot with --defer-setup skips and records deferrable plugins with no prior record', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'parked-defer')).status).toBe(0)
    expect(stages()).toEqual(['install', 'notes'])
    expect(existsSync(deferredFile())).toBe(false)
    expect((await abandon(c, 'parked-defer', ['--keep-branch'])).status).toBe(0)

    const back = await start(c, 'parked-defer', ['--resume', '--defer-setup', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      deferred: ['install'],
    })
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')
    expect(stages()).toEqual(['install', 'notes', 'notes'])
  })

  it('abandon --keep-branch clears the debt, and a resume without --defer-setup runs the full onStart', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'keep-clears-debt', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    expect(existsSync(deferredFile())).toBe(true)
    expect((await abandon(c, 'keep-clears-debt', ['--keep-branch'])).status).toBe(0)
    expect(existsSync(deferredFile())).toBe(false)

    const back = await start(c, 'keep-clears-debt', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ deferred: [] })
    expect(existsSync(deferredFile())).toBe(false)
    expect(stages()).toEqual(['notes', 'install', 'notes'])
  })

  it('a resume without --defer-setup into a slot already on the branch keeps the record and runs nothing', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'active-owed', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])

    const back = await start(c, 'active-owed', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      deferred: ['install'],
    })
    expect(existsSync(deferredFile())).toBe(true)
    expect(stages()).toEqual(['notes'])
  })

  it('a resume that rebuilds a missing slot with --defer-setup keeps deferring and rewrites the record', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'missing-keep', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    expect(existsSync(deferredFile())).toBe(true)
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const back = await start(c, 'missing-keep', ['--resume', '--defer-setup', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      deferred: ['install'],
    })
    expect(existsSync(deferredFile())).toBe(true)
    expect(stages()).toEqual(['notes', 'notes'])
  })

  it('keeps a deferred record when a resume that rebuilds a missing slot fails', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'resume-fail-deferred', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    writeHooks(c, `export default [{ name: 'boom', onBeforeCheckout() { throw new Error('resume boom') } }]
`)
    const failed = await start(c, 'resume-fail-deferred', ['--resume', '--json'])
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('resume boom')
    expect(existsSync(deferredFile())).toBe(true)
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')

    writeHooks(c, DEFERRED)
    const back = await start(c, 'resume-fail-deferred', ['--resume', '--defer-setup', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      deferred: ['install'],
    })
  })

  it('recomputes deferred from the current hooks when rebuilding a missing slot', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'changed-hooks', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('install\n')
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    writeHooks(c, `import { appendFileSync } from 'node:fs'
import path from 'node:path'

const mark = (rootDir, label) =>
  appendFileSync(path.join(rootDir, 'stages.log'), label + String.fromCharCode(10))

export default [
  { name: 'install', onStart({ rootDir }) { mark(rootDir, 'install') } },
  { name: 'notes', onStart({ rootDir }) { mark(rootDir, 'notes') } },
  { name: 'build', deferrable: true, onStart({ rootDir }) { mark(rootDir, 'build') } },
]
`)
    const back = await start(c, 'changed-hooks', ['--resume', '--defer-setup', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({
      deferred: ['build'],
    })
    expect(readRootFile(c, path.join('.state', 'slot-0', 'deferred'))).toBe('build\n')
    // install is no longer deferrable, so it runs now; build is newly deferred and skipped
    expect(stages()).toEqual(['notes', 'install', 'notes'])
  })

  it('a resume that rebuilds a missing slot without --defer-setup runs the full onStart and clears the old record', async () => {
    writeHooks(c, DEFERRED)
    expect((await start(c, 'missing-clear', ['--defer-setup'])).status).toBe(0)
    expect(stages()).toEqual(['notes'])
    expect(existsSync(deferredFile())).toBe(true)
    rmSync(slotDir(c, 'slot-0'), { recursive: true, force: true })

    const back = await start(c, 'missing-clear', ['--resume', '--json'])
    expect(back.status, back.stderr).toBe(0)
    expect(JSON.parse(back.stdout)).toMatchObject({ deferred: [] })
    expect(existsSync(deferredFile())).toBe(false)
    expect(stages()).toEqual(['notes', 'install', 'notes'])
  })
})
