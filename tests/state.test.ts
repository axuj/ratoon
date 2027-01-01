import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { run } from '../src/shell.ts'
import {
  claim,
  claimOn,
  clearDeferred,
  clearSlot,
  pidAlive,
  readDeferred,
  release,
  scanPool,
  setDeferred,
  setFrom,
} from '../src/state.ts'

let tmp = ''
let root = ''
let mainDir = ''

async function git(cwd: string, ...args: string[]): Promise<void> {
  await run('git', ['-C', cwd, ...args], { quiet: true })
}

/** A repository with one commit on master and no slots yet. */
async function makeRepo(): Promise<void> {
  mainDir = path.join(root, 'proj')
  mkdirSync(mainDir, { recursive: true })
  await git(mainDir, 'init', '-q', '-b', 'master')
  await git(mainDir, 'config', 'user.email', 'x@y')
  await git(mainDir, 'config', 'user.name', 'x')
  writeFileSync(path.join(mainDir, 'a.txt'), 'a\n')
  await git(mainDir, 'add', '.')
  await git(mainDir, 'commit', '-qm', 'init')
}

async function addSlot(dir = 'slot-0', branch = ''): Promise<void> {
  const slotPath = path.join(root, dir)
  if (branch) {
    await git(mainDir, 'branch', branch, 'master')
    await git(mainDir, 'worktree', 'add', '-q', slotPath, branch)
  }
  else {
    await git(mainDir, 'worktree', 'add', '-q', '--detach', slotPath, 'master')
  }
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'ratoon-state-'))
  root = path.join(tmp, 'root')
  mkdirSync(root, { recursive: true })
  await makeRepo()
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('scanPool', () => {
  it('is empty before there is a slot', async () => {
    expect(await scanPool(root, mainDir)).toEqual([])
  })

  it('reads dirs, branches and the per-slot state directory', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    await addSlot('slot-1')

    const pool = await scanPool(root, mainDir)
    expect(pool.map(s => s.dir)).toEqual(['slot-0', 'slot-1'])
    expect(pool[0]).toMatchObject({
      branch: 'ratoon/alpha',
      worktree: true,
      missing: false,
    })
    expect(pool[1]).toMatchObject({ branch: '', worktree: true })
  })

  it('ignores a task file an older pool left behind', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'task'), 'stale\n')

    const pool = await scanPool(root, mainDir)
    // the branch is the identity; a stored task name is not read, not migrated, not trusted
    expect(pool[0]!.branch).toBe('ratoon/alpha')
  })

  it('shows a directory git does not know, and a binding whose directory is gone', async () => {
    await addSlot('slot-0')
    mkdirSync(path.join(root, 'slot-1'))
    rmSync(path.join(root, 'slot-0'), { recursive: true, force: true })

    const pool = await scanPool(root, mainDir)
    expect(pool.find(s => s.dir === 'slot-0')).toMatchObject({ worktree: true, missing: true })
    expect(pool.find(s => s.dir === 'slot-1')).toMatchObject({ worktree: false, missing: false })
  })

  it('never reports a slot as claimed by a dead process', async () => {
    await addSlot('slot-0')
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'busy'), String(dead))

    const pool = await scanPool(root, mainDir)
    expect(pool[0]!.claimedBy).toBe(0)
    // residue is removed on sight, not left for someone to wonder about
    expect(existsSync(path.join(root, '.state', 'slot-0', 'busy'))).toBe(false)
  })
})

describe('recorded start point', () => {
  it('reads a legacy base file and replaces it when a record is written', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'base'), `master\t${'b'.repeat(40)}\n`)

    const pool = await scanPool(root, mainDir)
    expect(pool[0]).toMatchObject({
      from: 'master',
      fromSha: 'b'.repeat(40),
      fromBranch: '',
    })

    setFrom(root, 'slot-0', 'master', 'c'.repeat(40), 'ratoon/alpha')
    expect(existsSync(path.join(root, '.state', 'slot-0', 'base'))).toBe(false)
    expect(readFileSync(path.join(root, '.state', 'slot-0', 'from'), 'utf8'))
      .toBe(`master\t${'c'.repeat(40)}\tratoon/alpha\n`)
  })

  it('reads a two-column from record as a record with no branch column', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'from'), `master\t${'d'.repeat(40)}\n`)

    const pool = await scanPool(root, mainDir)
    expect(pool[0]).toMatchObject({
      from: 'master',
      fromSha: 'd'.repeat(40),
      fromBranch: '',
    })

    clearSlot(root, 'slot-0')
    expect(existsSync(path.join(root, '.state', 'slot-0', 'from'))).toBe(false)
  })
})

describe('deferred setup', () => {
  it('records one plugin name per line and reads it back through the pool', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    setDeferred(root, 'slot-0', ['npmInstall', 'build'])

    expect(readFileSync(path.join(root, '.state', 'slot-0', 'deferred'), 'utf8'))
      .toBe('npmInstall\nbuild\n')
    expect((await scanPool(root, mainDir))[0]!.deferred).toEqual(['npmInstall', 'build'])
  })

  it('writes no file for an empty list, and clears one with clearDeferred', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    setDeferred(root, 'slot-0', [])
    expect(existsSync(path.join(root, '.state', 'slot-0', 'deferred'))).toBe(false)

    setDeferred(root, 'slot-0', ['npmInstall'])
    clearDeferred(root, 'slot-0')
    expect(readDeferred(root, 'slot-0')).toEqual([])
  })

  it('drops the record with the claim when the slot is freed', async () => {
    await addSlot('slot-0', 'ratoon/alpha')
    setDeferred(root, 'slot-0', ['npmInstall'])

    clearSlot(root, 'slot-0')
    expect(readDeferred(root, 'slot-0')).toEqual([])
  })
})

describe('claim', () => {
  it('is exclusive: the second attempt loses while the first is alive', () => {
    expect(claim(root, 'slot-0')).toBe(true)
    expect(claim(root, 'slot-0')).toBe(false)
    expect(claimOn(root, 'slot-0')).toBe(process.pid)
  })

  it('takes over a claim whose process is gone', () => {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'busy'), String(dead))

    expect(claim(root, 'slot-0')).toBe(true)
    expect(claimOn(root, 'slot-0')).toBe(process.pid)
  })

  it('writes only the claim — the task is the branch, not a file', () => {
    claim(root, 'slot-0')
    expect(existsSync(path.join(root, '.state', 'slot-0', 'busy'))).toBe(true)
    expect(existsSync(path.join(root, '.state', 'slot-0', 'task'))).toBe(false)
  })

  it('release keeps the recorded start point, clearSlot drops both', () => {
    claim(root, 'slot-0')
    setFrom(root, 'slot-0', 'master', 'a'.repeat(40))
    release(root, 'slot-0')
    expect(claimOn(root, 'slot-0')).toBe(0)
    expect(existsSync(path.join(root, '.state', 'slot-0', 'from'))).toBe(true)

    clearSlot(root, 'slot-0')
    expect(existsSync(path.join(root, '.state', 'slot-0', 'from'))).toBe(false)
  })

  it('does not release a claim that belongs to another process', () => {
    mkdirSync(path.join(root, '.state', 'slot-0'), { recursive: true })
    writeFileSync(path.join(root, '.state', 'slot-0', 'busy'), String(process.pid + 1))
    release(root, 'slot-0')
    expect(existsSync(path.join(root, '.state', 'slot-0', 'busy'))).toBe(true)
  })
})

describe('pidAlive', () => {
  it('knows our own pid is alive and a finished process is not', () => {
    expect(pidAlive(process.pid)).toBe(true)
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!
    expect(pidAlive(dead)).toBe(false)
  })
})
