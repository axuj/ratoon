import type { Repo } from '../helpers/repo.ts'
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BLOCKING_ALLOCATE, COPY_LOCAL, FAIL_ON_START, FAILING_PLUGIN, INSTALL, MARKER, NOISY, ORDERED, TASK_FILE } from '../helpers/hooks.ts'
import {
  commitAll,

  finish,
  gitOut,
  gitStatus,
  hooksLine,
  installDeps,
  makeRepo,
  parkSlot,
  ratoon,
  readRootFile,
  slotBranch,
  slotDir,
  slotDirs,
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

function stageLog(): string[] {
  return readRootFile(c, 'stages.log').split('\n').filter(Boolean)
}

function stateFile(): string {
  return path.join(c.pool, '.state', 'slot-0', 'install')
}

describe('ratoon start', () => {
  it('allocates a slot, branches, and prints the summary', async () => {
    const result = await start(c, 'alpha')
    expect(result.status).toBe(0)

    expect(result.stdout).toContain('[3/3] slot slot-0 ready (new)')
    expect(result.stdout).toContain('branch  : ratoon/alpha')
    expect(result.stdout).toContain(`worktree: ${slotDir(c, 'slot-0')}`)
    expect(result.stdout).toContain('from    : master')
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (no plugins)')

    expect(slotDirs(c)).toEqual(['slot-0'])
    expect(slotTask(c)).toBe('alpha')
    expect(slotBranch(c)).toBe('ratoon/alpha')

    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/alpha')).toContain('ratoon/alpha')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('prints one JSON object with --json — no step log, no summary, no hint', async () => {
    // The shape is a contract (docs/scripting.md), and this assertion is what keeps it honest:
    // a field may be added here, never renamed or dropped without changing that page too.
    const result = await start(c, 'json-task', ['--json'])
    expect(result.status, result.stderr).toBe(0)

    const parsed = JSON.parse(result.stdout)
    expect(parsed).toEqual({
      protocol: 1,
      slot: 'slot-0',
      path: slotDir(c, 'slot-0'),
      branch: 'ratoon/json-task',
      from: '',
      fromSha: '',
      task: 'json-task',
      root: c.pool,
      created: true,
      resumed: false,
      deferred: [],
    })
    expect(result.stdout).not.toContain('[1/3]')
    expect(result.stdout).not.toContain('branch  :')
    // the one object is the whole document, newline-terminated
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)
  })

  it('reports a reused slot in JSON without claiming a directory was created', async () => {
    await start(c, 'json-first')
    parkSlot(c)

    const result = await start(c, 'json-second', ['--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      slot: 'slot-0',
      task: 'json-second',
      created: false,
    })
  })

  it('keeps a hook\'s stdout off the JSON document', async () => {
    writeHooks(c, NOISY)

    const result = await start(c, 'json-quiet', ['--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(() => JSON.parse(result.stdout)).not.toThrow()
    expect(result.stdout).not.toContain('noisy hook output')
    // not lost either: human text belongs on stderr while the document is being built
    expect(result.stderr).toContain('noisy hook output')
  })

  it('keeps npmInstall output off the JSON document', async () => {
    writeFile(path.join(c.repo, 'marker.lock'), '')
    await commitAll(c.repo, 'add fake lockfile')
    writeHooks(c, `import { npmInstall } from './plugins/npm-install.ts'

export default [npmInstall({
  managers: [['marker.lock', 'node']],
  args: ['-e', 'console.log("CHILD-LEAK")'],
})]
`)

    const result = await start(c, 'json-install', ['--json'])
    expect(result.status, result.stderr).toBe(0)
    expect(() => JSON.parse(result.stdout)).not.toThrow()
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1)
    expect(result.stdout).not.toContain('CHILD-LEAK')
    // forwarded output stays visible on stderr instead of being dropped
    expect(result.stderr).toContain('CHILD-LEAK')
  })

  it('leaves stdout empty when a JSON start fails', async () => {
    await start(c, 'occupier')
    parkSlot(c)
    writeHooks(c, FAIL_ON_START)

    const result = await start(c, 'victim', ['--json'])
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('plugin "boom" failed in onStart')
  })

  it('--from records the start point by default, so finish asks how to land it', async () => {
    const forkPoint = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'after.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')

    const result = await start(c, 'from-old', ['--from', forkPoint])
    expect(result.status, result.stderr).toBe(0)
    expect(gitOut(c.repo, 'rev-parse', 'ratoon/from-old')).toBe(forkPoint)
    // naming a start point by hand is the stacked case, so it is written down
    expect(readFileSync(path.join(c.pool, '.state', 'slot-0', 'from'), 'utf8'))
      .toBe(`${forkPoint}\t${forkPoint}\tratoon/from-old\n`)

    writeFile(path.join(slotDir(c, 'slot-0'), 'task.txt'), 'work\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'task.txt')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task work')

    // a record is a question, never a guess: finish refuses until it is answered
    const guessed = await finish(c, 'from-old', ['-m', 'feat: from old'])
    expect(guessed.status).toBe(1)
    expect(guessed.stderr).toContain('--skip-stack')

    const landed = await finish(c, 'from-old', ['-m', 'feat: from old', '--skip-stack'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/from-old')).toBe('')
  })

  it('--no-stack cuts there and leaves finish nothing to ask', async () => {
    const forkPoint = gitOut(c.repo, 'rev-parse', 'master')
    writeFile(path.join(c.repo, 'after.txt'), 'later\n')
    await commitAll(c.repo, 'advance main')

    const result = await start(c, 'tool-cut', ['--from', forkPoint, '--no-stack'])
    expect(result.status, result.stderr).toBe(0)
    expect(gitOut(c.repo, 'rev-parse', 'ratoon/tool-cut')).toBe(forkPoint)
    expect(existsSync(path.join(c.pool, '.state', 'slot-0', 'from'))).toBe(false)

    writeFile(path.join(slotDir(c, 'slot-0'), 'task.txt'), 'work\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'task.txt')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'task work')

    // no record, so no choice is demanded
    const landed = await finish(c, 'tool-cut', ['-m', 'feat: tool cut'])
    expect(landed.status, `stdout:\n${landed.stdout}\nstderr:\n${landed.stderr}`).toBe(0)
  })

  it('reports the recorded start point in the JSON shape', async () => {
    const forkPoint = gitOut(c.repo, 'rev-parse', 'master')
    const result = await start(c, 'from-json', ['--from', forkPoint, '--json'])
    expect(result.status, result.stderr).toBe(0)

    expect(JSON.parse(result.stdout)).toMatchObject({
      from: forkPoint,
      fromSha: forkPoint,
    })
  })

  it('reports no start point when --no-stack was given', async () => {
    const forkPoint = gitOut(c.repo, 'rev-parse', 'master')
    const result = await start(c, 'tool-json', [
      '--from',
      forkPoint,
      '--no-stack',
      '--json',
    ])
    expect(result.status, result.stderr).toBe(0)

    // cut there, but carrying nothing: finish has no question, and the reply says so
    expect(JSON.parse(result.stdout)).toMatchObject({
      from: '',
      fromSha: '',
    })
  })

  it('refuses --base, the flag --from replaced', async () => {
    const result = await start(c, 'old-name', ['--base', 'master'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unknown option --base')
    expect(slotDirs(c)).toEqual([])
  })

  it('refuses --no-base, which citty reads as base = false', async () => {
    const result = await start(c, 'old-switch', ['--from', 'master', '--no-base'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('unknown option --no-base')
    expect(slotDirs(c)).toEqual([])
  })

  it('refuses --no-stack without a start point to leave out', async () => {
    const result = await start(c, 'nothing-to-skip', ['--no-stack'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--no-stack needs --from <ref>')
    expect(slotDirs(c)).toEqual([])
  })

  it('reads the hooks from the main working tree — the slot carries no copy', async () => {
    writeHooks(c, MARKER)
    const result = await start(c, 'hooked')

    expect(existsSync(path.join(c.repo, '.ratoon', 'hooks.ts'))).toBe(true)
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (marker)')
    // `.ratoon/` is gitignored local state, so the base commit — and therefore the slot — has none
    expect(existsSync(path.join(slotDir(c, 'slot-0'), '.ratoon'))).toBe(false)
    expect(slotTask(c)).toBe('hooked')
  })

  it('ignores a committed copy in the slot — hooks always come from the main worktree', async () => {
    // a team that shares the config tracks the file despite `.ratoon/*`
    writeHooks(c, 'export default [{ name: \'from-slot\', onStart() {} }]\n')
    gitOut(c.repo, 'add', '-f', '.ratoon/hooks.ts')
    gitOut(c.repo, 'commit', '-m', 'share hooks')

    // the main working tree keeps a different, uncommitted version
    writeHooks(c, MARKER)
    const result = await start(c, 'shared-hooks')

    expect(result.status, result.stderr).toBe(0)
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (marker)')
    // the slot checked out the committed copy, and it is not what ran
    expect(readFileSync(path.join(slotDir(c, 'slot-0'), '.ratoon', 'hooks.ts'), 'utf8')).toContain('from-slot')
  })

  it('starts from inside the repository, resolving the pool through git', async () => {
    const result = await ratoon(['start', 'from-inside'], { cwd: c.repo })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`worktree: ${slotDir(c, 'slot-0')}`)
    expect(slotTask(c)).toBe('from-inside')
  })

  it('runs the array in order — that is the only ordering rule', async () => {
    writeHooks(c, ORDERED)
    const result = await start(c, 'ordered')

    expect(hooksLine(result.stdout)).toBe('plugins : loaded (alpha, beta)')
    expect(stageLog()).toEqual(['A', 'B'])
  })

  it('reports a lifecycle as untouched when no plugin implements it', async () => {
    writeHooks(c, `export default [{ name: 'only-finish', onFinish() {} }]\n`)
    const result = await start(c, 'only-finish')
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (no hooks ran)')
  })

  it('warns that uncommitted work in the main worktree is not in the slot', async () => {
    const result = await start(c, 'dirty-main')

    expect(result.status).toBe(0)
    // makeRepo commits the fixture, so this run is clean
    expect(result.stderr).not.toContain('uncommitted')

    writeFile(path.join(c.repo, 'README.md'), 'edited in main\n')
    const second = await start(c, 'dirty-main-again')
    expect(second.stderr).toContain('main worktree has')
    expect(second.stderr).toContain('not in it')
  })

  it('lets the built-in install plugin own dependencies: install, skip, reinstall', async () => {
    // the only case here that proves a real install: the committed lockfile makes the fingerprint
    // stable, so the second start can genuinely skip
    await installDeps(c)
    writeHooks(c, INSTALL)

    const first = await start(c, 'first-round')
    expect(hooksLine(first.stdout)).toBe('plugins : loaded (npmInstall)')
    expect(existsSync(path.join(slotDir(c, 'slot-0'), 'node_modules', 'tiny'))).toBe(true)

    const state = stateFile()
    expect(existsSync(state)).toBe(true)
    const afterFirst = readFileSync(state, 'utf8')
    const mtimeAfterFirst = statSync(state).mtimeMs

    // nothing changed — the plugin must not touch its state file
    parkSlot(c)
    await start(c, 'second-round')
    expect(readFileSync(state, 'utf8')).toBe(afterFirst)
    expect(statSync(state).mtimeMs).toBe(mtimeAfterFirst)

    // the manifest changes in the main repo, so the fingerprint no longer matches
    const pkgPath = path.join(c.repo, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    pkg.description = 'bumped'
    writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    await commitAll(c.repo, 'bump manifest')
    parkSlot(c)
    await start(c, 'third-round')
    expect(readFileSync(state, 'utf8')).not.toBe(afterFirst)
  })

  it('does nothing install-shaped for a non-JS project', async () => {
    c.dispose()
    c = await makeRepo({ withPackageJson: false })
    writeHooks(c, INSTALL)

    await start(c, 'plain')
    expect(existsSync(stateFile())).toBe(false)
    expect(existsSync(path.join(slotDir(c, 'slot-0'), 'node_modules'))).toBe(false)
  })

  it('writes the task notes outside the worktree, so the tree stays clean', async () => {
    writeHooks(c, TASK_FILE)
    const result = await start(c, 'progress')

    expect(hooksLine(result.stdout)).toBe('plugins : loaded (taskNotes)')
    const notes = path.join(c.pool, '.state', 'slot-0', 'TASK.md')
    expect(readFileSync(notes, 'utf8')).toContain('TASK: progress')
    expect(result.stdout).toContain('notes   :')
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('carries a gitignored local file into the slot, leaving the tree clean', async () => {
    writeHooks(c, COPY_LOCAL)
    writeFile(path.join(c.repo, '.env.local'), 'SECRET=1\n')
    appendFileSync(path.join(c.repo, '.git', 'info', 'exclude'), '\n.env.local\n')

    const result = await start(c, 'local-env')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('[copyLocalFiles] .env.local')
    expect(readFileSync(path.join(slotDir(c, 'slot-0'), '.env.local'), 'utf8')).toBe('SECRET=1\n')
    // the copied file is ignored, so it is neither dirt nor a commit candidate
    expect(gitStatus(slotDir(c, 'slot-0'))).toEqual([])
  })

  it('shows hook output next to the step log', async () => {
    writeHooks(c, NOISY)

    const result = await start(c, 'noisy')
    expect(result.status).toBe(0)

    expect(result.stdout).toContain('noisy hook output')
    expect(result.stdout).toContain('[3/3] slot slot-0 ready (new)')
  })

  it('rolls back a NEW slot when onStart throws', async () => {
    await start(c, 'occupier')
    writeHooks(c, FAIL_ON_START)

    const result = await start(c, 'victim')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('plugin "boom" failed in onStart')
    expect(result.stderr).toContain('start boom')

    expect(slotDirs(c)).toEqual(['slot-0'])
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/victim')).toBe('')
    expect(slotTask(c)).toBe('occupier')
  })

  it('rolls back a REUSED slot when onStart throws', async () => {
    await start(c, 'occupier')
    parkSlot(c)
    writeHooks(c, FAIL_ON_START)

    const result = await start(c, 'victim')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('plugin "boom" failed in onStart')

    expect(slotTask(c)).toBe('')
    expect(gitOut(c.repo, 'branch', '--list', 'ratoon/victim')).toBe('')
    // parked back at the base ref instead of being left on a dead branch
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', 'HEAD')).toBe(gitOut(c.repo, 'rev-parse', 'master'))
  })

  it('rolls back — and names the plugin — when a plugin throws', async () => {
    await start(c, 'occupier')
    parkSlot(c)
    writeHooks(c, FAILING_PLUGIN)

    const result = await start(c, 'victim')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('plugin "exploder" failed in onStart')
    expect(result.stderr).toContain('plugin boom')

    expect(slotTask(c)).toBe('')
    expect(gitOut(slotDir(c, 'slot-0'), 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  })

  it('gives two concurrent starts two different slots', async () => {
    const [a, b] = await Promise.all([
      start(c, 'first'),
      start(c, 'second'),
    ])
    expect(a.status).toBe(0)
    expect(b.status).toBe(0)

    expect(slotDirs(c)).toEqual(['slot-0', 'slot-1'])
    expect([
      slotTask(c, 'slot-0'),
      slotTask(c, 'slot-1'),
    ].sort()).toEqual(['first', 'second'])
    expect([
      slotBranch(c, 'slot-0'),
      slotBranch(c, 'slot-1'),
    ].sort())
      .toEqual(['ratoon/first', 'ratoon/second'])
  })

  it('runs onBeforeCheckout outside the lock, so another task can claim a slot meanwhile', async () => {
    writeHooks(c, BLOCKING_ALLOCATE)

    const first = start(c, 'slow-claim')
    await waitForFile(path.join(c.pool, 'hook-running'))

    // the first start is still inside its hook — the claim is over, so this must not wait for it
    const second = await start(c, 'meanwhile')
    expect(second.status, `stdout:\n${second.stdout}\nstderr:\n${second.stderr}`).toBe(0)
    // slot-0 is claimed but not created yet (the hook runs before git touches it), so the second
    // start had to grow the pool — the point is that it did not wait for the first one
    expect(slotDirs(c)).toEqual(['slot-1'])

    writeFile(path.join(c.pool, 'hook-release'), '')
    const done = await first
    expect(done.status, `stdout:\n${done.stdout}\nstderr:\n${done.stderr}`).toBe(0)
    expect(done.stdout).toContain('[3/3] slot slot-0 ready (new)')
    expect(slotDirs(c)).toEqual(['slot-0', 'slot-1'])
  })

  it('refuses to start a task whose branch already exists', async () => {
    await start(c, 'dupe')

    const again = await start(c, 'dupe')
    expect(again.status).toBe(1)
    expect(again.stderr).toContain('branch ratoon/dupe already exists')
    expect(slotDirs(c)).toHaveLength(1)
  })

  it('onBeforeCheckout reads the slot as the previous task left it', async () => {
    writeHooks(c, `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export default [{
  name: 'probe',
  onBeforeCheckout({ slotDir, rootDir }) {
    const manifest = path.join(slotDir, 'package.json')
    writeFileSync(path.join(rootDir, 'seen.txt'), existsSync(manifest) ? readFileSync(manifest, 'utf8') : 'missing')
  },
}]
`)

    // 1) 槽里把 manifest 定成 0.1.0，落进主线
    await start(c, 'old')
    const slotPkg = path.join(slotDir(c, 'slot-0'), 'package.json')
    writeFile(slotPkg, '{ "name": "demo", "version": "0.1.0" }\n')
    gitOut(slotDir(c, 'slot-0'), 'add', 'package.json')
    gitOut(slotDir(c, 'slot-0'), 'commit', '-m', 'v0')
    await finish(c, 'old', ['-m', 'feat: old'])

    // 2) 主线前进到 1.0.0 —— 槽停在 finish 时的 base，磁盘上还是 0.1.0
    writeFile(path.join(c.repo, 'package.json'), '{ "name": "demo", "version": "1.0.0" }\n')
    await commitAll(c.repo, 'bump main')

    // 3) 复用槽：钩子在 git 改写之前跑，必须读到旧的
    const result = await start(c, 'new')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)
    expect(readRootFile(c, 'seen.txt')).toContain('0.1.0')

    // …而 start 结束后，槽里已经是主线的 1.0.0
    expect(readFileSync(slotPkg, 'utf8')).toContain('1.0.0')
  })

  it('prints the step log', async () => {
    writeHooks(c, MARKER)
    const result = await start(c, 'logged')

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[1/3] creating new slot slot-0 for ratoon/logged')
    expect(result.stdout).toContain('[2/3] onStart')
    expect(result.stdout).toContain('[3/3] slot slot-0 ready (new)')
    expect(hooksLine(result.stdout)).toBe('plugins : loaded (marker)')
  })

  it('never deletes a worktree just because its state went missing', async () => {
    await start(c, 'alpha')
    writeFile(path.join(slotDir(c, 'slot-0'), 'uncommitted.txt'), 'live work\n')

    // The realistic way a slot's state disappears: `.state/` is deleted or restored from an old
    // backup. The worktree is still on ratoon/alpha with uncommitted work in it, and nothing may
    // reuse, park or delete it on the strength of a missing file.
    rmSync(path.join(c.pool, '.state', 'slot-0'), { recursive: true, force: true })

    const result = await start(c, 'beta')
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0)

    // beta went to the next free *name*, and alpha's slot is exactly as it was left
    expect(result.stdout).toContain('[1/3] creating new slot slot-1 for ratoon/beta')
    expect(readFileSync(path.join(slotDir(c, 'slot-0'), 'uncommitted.txt'), 'utf8')).toBe('live work\n')
    expect(slotBranch(c, 'slot-0')).toBe('ratoon/alpha')
    expect(slotDirs(c)).toEqual(['slot-0', 'slot-1'])
  })
})
