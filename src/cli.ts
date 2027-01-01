#!/usr/bin/env node
import type { ArgsDef } from 'citty'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { defineCommand, runMain, showUsage } from 'citty'
import { runAbandon } from './abandon.ts'
import { flagSetOf, unknownFlagMessage } from './args.ts'
import { pluginCommands, pluginDiagnostics } from './commands.ts'
import { runDeferredSetup } from './deferred.ts'
import { exitCodeOf } from './errors.ts'
import { runFinish } from './finish.ts'
import { runInit } from './init.ts'
import { runList } from './list.ts'
import { captureRuns } from './shell.ts'
import { runStart } from './start.ts'
import { describeStatus, runStatus } from './status.ts'

/**
 * A consumer that stops reading — `| head`, `| grep -m1`, a nushell pipeline that errors out —
 * closes the pipe while we are still writing. Node turns that into an *unhandled* 'error' event on
 * the socket: a raw stack trace and an immediate exit, which for `finish` lands mid-lock and used
 * to leave the pool permanently locked. Output the reader no longer wants is not something we
 * can act on, so swallow it and let the command run to completion (and release its lock).
 */
function discardBrokenPipe(err: NodeJS.ErrnoException): void {
  if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')
    return
  process.exitCode = 1
}

process.stdout.on('error', discardBrokenPipe)
process.stderr.on('error', discardBrokenPipe)

/**
 * Options are typed per command, mirroring the `args` each command declares below: a single bag
 * shared by all five would let `start` read `--into`, and would type-check handing `--skip-stack` to
 * a command that never declared it. `branchPrefix` is the one option every command takes, so it is
 * written once here and extended by the commands that add something. Each command's reader is what
 * turns argv into its own shape.
 */
export interface BranchOptions {
  branchPrefix: string
}

export interface StartOptions extends BranchOptions {
  /** where the new task is cut from; absent means the base branch */
  from?: string
  /** false only when `--no-stack` was typed: cut from `from` without recording a stack */
  stack?: boolean
  /** check out a branch that already exists instead of creating one */
  resume?: boolean
  /** with `--resume`: the slot directory to take back, rather than any free one */
  path?: string
  /** leave the `onStart` of deferrable plugins (an install) for `ratoon setup` */
  deferSetup?: boolean
  /** stdout carries one JSON object instead of the step log */
  json?: boolean
}

/**
 * `abandon` says what to discard one way: a task name, or the slot directory a caller was handed,
 * or the branch a slot is standing on. The last two are locators resolved through the pool, never
 * parsed into a task name.
 */
export interface AbandonOptions extends BranchOptions {
  task?: string
  path?: string
  branch?: string
  /** park the slot but keep the branch, so `start --resume` can bring it back */
  keepBranch?: boolean
  /** stdout carries one JSON object instead of the step log */
  json?: boolean
}

/** `setup` locates its slot by the current directory unless `--path` names one. */
export interface SetupOptions extends BranchOptions {
  /** slot directory to set up; absent means the current directory */
  path?: string
}

/** `status` answers one question about one directory, so the path is its whole input. */
export interface StatusOptions extends BranchOptions {
  path: string
  json?: boolean
}

/** A stacked task's landing is one of two readings, never both: the start point is in, or it is not. */
export type StackMode = 'include' | 'skip'

export interface FinishOptions extends BranchOptions {
  /** the branch the work lands on; absent means the main worktree's checked-out one */
  into?: string
  /** what the landing commit owns; absent for a task that was not started with `--from` */
  stackMode?: StackMode
}

/** `abandon` and `list` add no options of their own; they take exactly the common set. */

/** Every command that turns a task name into a branch needs the prefix, so every command takes it. */
const branchPrefixFlag = {
  'branch-prefix': {
    type: 'string',
    default: 'ratoon/',
    description: 'prefix a bare task name is built from',
  },
} as const satisfies ArgsDef

/**
 * `start --defer-setup`: keep the slot, leave the slow, repeatable part of `onStart` (an install)
 * for `ratoon setup`. Declared apart for the same reason as the prefix: `defer-setup` cannot be
 * spelled without quotes, and quoting one key would quote the whole `start` definition.
 */
const deferSetupFlag = {
  'defer-setup': {
    type: 'boolean',
    description: 'leave the onStart of deferrable plugins (npmInstall) for `ratoon setup`',
  },
} as const satisfies ArgsDef

const TASK_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return String(pkg.version ?? '0.0.0')
  }
  catch {
    return '0.0.0'
  }
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

/**
 * `start` creates a branch, so the name it is given has to be one git will accept — kebab-case is
 * the shape ratoon documents and the shape `finish` can find again without a slash in it.
 *
 * `finish` and `abandon` do not validate: their argument is a branch name, and a branch may be
 * `t3/test-chat`. They resolve it instead (exact branch first, then `prefix + name`), so anything
 * that is not a branch ends in "no slot", not in a naming rule.
 */
export function validateTask(task: string, command: string): void {
  if (!TASK_NAME_RE.test(task)) {
    fail(
      `Usage: ratoon ${command} <task-name>\n`
      + `task-name must be kebab-case, e.g. ratoon ${command} add-bento-grid`,
    )
  }
}

/** The subset of citty's parsed args ratoon reads. Subcommands add their own keys. */
interface SharedArgValues {
  'from'?: string
  'stack'?: boolean
  'branch-prefix'?: string
  'branch'?: string
  'resume'?: boolean
  'into'?: string
  'include-stack'?: boolean
  'skip-stack'?: boolean
  'keep-branch'?: boolean
  'defer-setup'?: boolean
  'json'?: boolean
  'path'?: string
  [key: string]: unknown
}

/**
 * The part of citty's command context this file reads. Structural on purpose: `CommandContext<T>`
 * is parameterised by each command's own args, so no two commands share one context type.
 */
interface RunContext {
  /** argv after the command name — what the unknown-flag check inspects */
  rawArgs: string[]
  args: SharedArgValues
  cmd: { args?: unknown, meta?: unknown }
}

/** The prefix a bare task name is built from — the one option all five commands take. */
function branchOptions(args: SharedArgValues): BranchOptions {
  return {
    branchPrefix: args['branch-prefix'] ?? 'ratoon/',
  }
}

/**
 * `--from` is the branch's start point, and recording it as a stack is the default: the caller who
 * names a start point by hand is almost always building on another task, and a stack that forgot
 * the record would land as `--skip-stack` without ever saying so. `--no-stack` is for the other
 * caller — a tool that cuts from a fetched sha and will never answer finish's question.
 *
 * The switch is spelled as a negation because that is what it is. citty rewrites every `--no-X`
 * token to `X = false` before parsing, so `stack` is declared and `--no-stack` arrives as
 * `stack: false`; a flag named `no-stack` could never receive its own spelling. That rewrite also
 * means `--no-base` is not available: `base` is no longer a flag, so it is rejected by the
 * unknown-flag check rather than silently switching something else off.
 *
 * `--resume` is the third way in: the branch already exists, so there is no start point to name and
 * nothing to record. `--path` only means something there — the slot to take back.
 */
function startOptions(args: SharedArgValues): StartOptions {
  const resume = args.resume === true
  const stack = args.stack !== false
  if (resume && args.from !== undefined)
    throw new Error('--resume takes the branch where it is — --from would cut a new one')
  if (resume && args.stack !== undefined)
    throw new Error('--resume records no start point, so --stack / --no-stack has nothing to say')
  if (!resume && args.from === undefined && args.stack !== undefined) {
    throw new Error(`--${stack
      ? 'stack'
      : 'no-stack'} needs --from <ref> — there is no start point to ${stack
      ? 'record'
      : 'leave out'}`)
  }
  if (args.path !== undefined && !resume)
    throw new Error('--path only applies to --resume — a fresh task picks its own slot')
  return {
    ...branchOptions(args),
    from: args.from,
    stack,
    resume,
    path: args.path,
    deferSetup: args['defer-setup'] === true,
    json: args.json === true,
  }
}

/**
 * One selector, never two. Reading it here means both a missing and an over-specified call fail
 * before a slot lookup, and a `--path` is never quietly ignored because a task was also given.
 */
function abandonOptions(args: SharedArgValues): AbandonOptions {
  const task = typeof args.task === 'string' && args.task !== ''
    ? args.task
    : undefined
  const selectors = [task, args.path, args.branch].filter(value => value !== undefined)
  if (selectors.length > 1)
    throw new Error('pass exactly one of <task>, --path <slotDir>, or --branch <ref>')
  if (selectors.length === 0)
    throw new Error('missing task — pass <task>, --path <slotDir>, or --branch <ref>')
  return {
    ...branchOptions(args),
    task,
    path: args.path,
    branch: args.branch,
    keepBranch: args['keep-branch'] === true,
    json: args.json === true,
  }
}

/** `setup` may run in the current directory or be pointed at a slot from anywhere. */
function setupOptions(args: SharedArgValues): SetupOptions {
  return {
    ...branchOptions(args),
    path: args.path,
  }
}

/** `status` asks about one directory, so a missing `--path` is a usage error, not an empty answer. */
function statusOptions(args: SharedArgValues): StatusOptions {
  const given = args.path
  if (typeof given !== 'string' || given.trim() === '')
    throw new Error('status needs --path <slotDir> — the directory to ask about')
  return {
    ...branchOptions(args),
    path: given,
    json: args.json === true,
  }
}

/**
 * `--include-stack` and `--skip-stack` are two spellings of one choice, so they are narrowed to a
 * single value here rather than carried as independent booleans that can both be true. Refusing
 * both before the command runs also means the complaint does not wait for a slot lookup.
 */
function finishOptions(args: SharedArgValues): FinishOptions {
  const include = args['include-stack'] === true
  const skip = args['skip-stack'] === true
  if (include && skip)
    throw new Error('--include-stack and --skip-stack are alternatives — pass exactly one')
  const stackMode: FinishOptions['stackMode'] = include
    ? 'include'
    : skip
      ? 'skip'
      : undefined
  return {
    ...branchOptions(args),
    into: args.into,
    stackMode,
  }
}

/** `init` declares no options, so its shape is empty — and any flag is still rejected below. */
function noOptions(): Record<string, never> {
  return {}
}

/**
 * Our own errors exit 1 with a single line; a pause exits 2 and a locator that is not ours exits 3
 * (see `CodedError`).
 */
async function guard<T, O>(
  ctx: RunContext,
  read: (args: SharedArgValues, rawArgs: string[]) => O,
  run: (opts: O) => Promise<T>,
): Promise<T> {
  try {
    const unknown = unknownFlagMessage({
      rawArgs: ctx.rawArgs,
      args: ctx.cmd.args,
      command: (ctx.cmd.meta as { name?: string } | undefined)?.name ?? 'ratoon',
    })
    if (unknown !== undefined)
      throw new Error(unknown)
    return await run(read(ctx.args, ctx.rawArgs))
  }
  catch (err) {
    console.error(`\nratoon: ${err instanceof Error
      ? err.message
      : String(err)}`)
    process.exit(exitCodeOf(err))
  }
}

/** The stream's overloads collapse to one shape here; only chunk/encoding/callback are ever used. */
type StreamWrite = (chunk: string | Uint8Array, encoding?: BufferEncoding | ((err?: Error | null) => void), callback?: (err?: Error | null) => void) => boolean

/**
 * `--json` is a protocol, not a log: stdout carries exactly one object.
 *
 * Everything ratoon prints while the command runs is diverted to stderr, including a hook that
 * calls `console.log`; children are captured too (`captureRuns`), because git writes to stdout on
 * its own fd and would bypass the redirect. The object is written only after the command returned,
 * so a failure restores stdout and leaves it empty instead of half a document.
 *
 * `protocol` is stamped here rather than by each command: every document a caller parses says
 * which contract it was built against, and a new command cannot forget to say so.
 */
async function emitJson(run: () => Promise<unknown>): Promise<void> {
  captureRuns()
  const original = process.stdout.write as StreamWrite
  const toStderr = (...args: Parameters<StreamWrite>): boolean =>
    (process.stderr.write as unknown as StreamWrite)(...args)
  process.stdout.write = toStderr as typeof process.stdout.write
  let value: unknown
  try {
    value = await run()
  }
  finally {
    process.stdout.write = original as typeof process.stdout.write
  }
  original.call(process.stdout, `${JSON.stringify({ protocol: 1, ...value as object })}\n`)
}

const startCommand = defineCommand({
  meta: {
    name: 'start',
    description: 'allocate slot -> onBeforeCheckout -> branch -> clean -> onStart (or --resume: put an existing branch back into a slot)',
  },
  args: {
    name: {
      type: 'positional',
      required: true,
      description: 'task name (kebab-case), or a branch name containing a slash; with --resume any existing branch name, e.g. add-bento-grid / t3/abc',
    },
    from: {
      type: 'string',
      description: 'commit or ref the branch starts at; recorded as a stack unless --no-stack',
    },
    stack: {
      type: 'boolean',
      description: 'with --from: this task is a stack on that start point (the default); --no-stack for tools',
    },
    resume: {
      type: 'boolean',
      description: 'check out a branch that already exists instead of creating one (no start point is recorded)',
    },
    path: {
      type: 'string',
      description: 'with --resume: the slot directory to take back, as `ratoon start` reported it',
    },
    ...deferSetupFlag,
    json: {
      type: 'boolean',
      description: 'print one JSON object on stdout instead of the step log',
    },
    ...branchPrefixFlag,
  },
  run: ctx => guard(ctx, startOptions, async (opts) => {
    const name: string = ctx.args.name
    // A bare name creating a new task has to be kebab-case; a slashed one is a branch, and with
    // --resume a bare name may be an existing branch (`my_branch`, `v2.1`) too, so git is the
    // authority there.
    if (!opts.resume && !name.includes('/'))
      validateTask(name, 'start')
    if (opts.json)
      await emitJson(() => runStart(opts, name))
    else
      await runStart(opts, name)
  }),
})

/**
 * The other half of `start --defer-setup`. Without `--path` the slot is the directory the caller
 * stands in, the way a hook's own working directory is the slot; `--path` names it directly so a
 * caller can run setup from the repository root or anywhere else. A directory that is not a slot
 * of this pool is exit 3, never a quiet "nothing to do".
 */
const setupCommand = defineCommand({
  meta: {
    name: 'setup',
    description: 'run the onStart plugins `start --defer-setup` left for later — in the slot or --path <slotDir>',
  },
  args: {
    path: {
      type: 'string',
      description: 'slot directory to set up, as `ratoon start` reported it (defaults to the current directory)',
    },
    ...branchPrefixFlag,
  },
  run: ctx => guard(ctx, setupOptions, opts => runDeferredSetup(opts)),
})

const finishCommand = defineCommand({
  meta: {
    name: 'finish',
    description: 'verify -> onFinish -> squash into one commit (title from -m) -> rebase onto the target -> fast-forward it -> park detached -> delete branch -> free slot',
  },
  args: {
    'task': {
      type: 'positional',
      required: true,
      description: 'task name, or a branch name containing a slash, e.g. add-bento-grid / t3/abc',
    },
    'message': {
      type: 'string',
      alias: 'm',
      description: 'title of the landing commit — the squash subject, like a PR title (required when the branch has commits)',
    },
    'into': {
      type: 'string',
      description: 'branch to land on, instead of the one checked out in the main worktree (e.g. a long-lived v2 branch)',
    },
    'include-stack': {
      type: 'boolean',
      description: 'for a stacked task: land the start point and the task as one commit',
    },
    'skip-stack': {
      type: 'boolean',
      description: 'for a stacked task: land only the task\'s own changes, not what it was cut from',
    },
    ...branchPrefixFlag,
  },
  run: ctx => guard(ctx, finishOptions, async (opts) => {
    const task: string = ctx.args.task
    await runFinish(opts, task, (ctx.args.message ?? '').trim())
  }),
})

const abandonCommand = defineCommand({
  meta: {
    name: 'abandon',
    description: 'discard a task: abort a paused rebase, drop its commits and dirt, park the slot, delete the branch (--keep-branch keeps it), free it',
  },
  args: {
    'task': {
      type: 'positional',
      required: false,
      description: 'task name, or a branch name containing a slash, e.g. add-bento-grid / t3/abc',
    },
    'path': {
      type: 'string',
      description: 'slot directory to abandon, as `ratoon start` reported it',
    },
    'branch': {
      type: 'string',
      description: 'branch a slot has checked out, instead of a task name',
    },
    'keep-branch': {
      type: 'boolean',
      description: 'park the slot but keep the branch, so `start --resume` can bring it back',
    },
    'json': {
      type: 'boolean',
      description: 'print one JSON object on stdout instead of the step log',
    },
    ...branchPrefixFlag,
  },
  run: ctx => guard(ctx, abandonOptions, async (opts) => {
    if (opts.json)
      await emitJson(() => runAbandon(opts, opts.task))
    else
      await runAbandon(opts, opts.task)
  }),
})

const statusCommand = defineCommand({
  meta: {
    name: 'status',
    description: 'say whether a directory is still a slot of this pool, and what it holds',
  },
  args: {
    path: {
      type: 'string',
      description: 'slot directory to ask about, as `ratoon start` reported it',
    },
    json: {
      type: 'boolean',
      description: 'print one JSON object on stdout instead of a line',
    },
    ...branchPrefixFlag,
  },
  run: ctx => guard(ctx, statusOptions, async (opts) => {
    const result = await runStatus(opts)
    if (opts.json)
      await emitJson(async () => result)
    else if (result.ours)
      console.log(describeStatus(result))
    // not ours: the exit code is the answer, and saying "no" on stdout would read like data
    if (!result.ours)
      process.exitCode = 3
  }),
})

const listCommand = defineCommand({
  meta: {
    name: 'list',
    description: 'show the slot table (busy / task / checked-out branch)',
  },
  args: branchPrefixFlag,
  run: ctx => guard(ctx, branchOptions, opts => runList(opts)),
})

const initCommand = defineCommand({
  meta: {
    name: 'init',
    description: 'create the optional hook toolbox: hooks.ts, types and starter plugins (slots work without it)',
  },
  run: ctx => guard(ctx, noOptions, () => runInit()),
})

/** The engine's own commands. Plugin commands are merged in at runtime, never into this table. */
export const builtInCommands = {
  init: initCommand,
  start: startCommand,
  setup: setupCommand,
  finish: finishCommand,
  abandon: abandonCommand,
  status: statusCommand,
  list: listCommand,
}

/** `main()` records its argv so `subCommands` can decide whether plugins need to be loaded. */
let currentRawArgs: string[] = []

/**
 * Importing a hooks file runs its top-level code with the caller's cwd, not the slot cwd a
 * lifecycle hook gets. Keep that to the argv paths that need plugin commands — help, an unknown
 * command, or one of the plugin's own names — so the built-in commands behave as before.
 */
function needsPluginCommands(rawArgs: string[]): boolean {
  const first = rawArgs[0]
  if (first === undefined || first.startsWith('-'))
    return true
  return !(first in builtInCommands)
}

/** Plugin discovery failures are diagnostics, not usage text: report them on stderr. */
const reportUsage: typeof showUsage = async (cmd, parent) => {
  await showUsage(cmd, parent)
  for (const line of pluginDiagnostics())
    console.error(`ratoon: ${line}`)
}

export const cli = defineCommand({
  meta: {
    name: 'ratoon',
    version: version(),
    description: 'Parallel git worktrees for long-running tasks and agents',
  },
  subCommands: async () => ({
    ...(needsPluginCommands(currentRawArgs)
      ? await pluginCommands(Object.keys(builtInCommands))
      : {}),
    ...builtInCommands,
  }),
})

/** The command that declares `flag`, or `undefined` when none does. Reads the same definitions citty does. */
function commandDeclaring(flag: string): string | undefined {
  for (const [name, command] of Object.entries(builtInCommands)) {
    const def: unknown = command.args
    if (typeof def !== 'object' || def === null)
      continue
    if (flagSetOf(def as ArgsDef).known.has(flag))
      return name
  }
}

/**
 * Options follow the command: `ratoon start t --from X`, not `ratoon --from X start t`.
 *
 * citty parses what precedes the command name on the root command and never hands it down, so a
 * leading option either vanishes into a value nobody reads or swallows the command name itself
 * (`Unknown command X`). Both lie about what happened, so refuse the order instead of rewriting it.
 */
export function leadingOptionError(rawArgs: string[]): string | undefined {
  const first = rawArgs[0]
  if (first === undefined || !first.startsWith('-') || first === '--')
    return undefined
  if (/^--?(?:h|help|v|version)$/.test(first))
    return undefined
  const [name = '', inline] = first.split('=')
  const owner = commandDeclaring(name.replace(/^-+/, ''))
  if (owner === undefined)
    return `${name} is not an option of any command`
  return `${name} is a \`${owner}\` option and goes after the command\n`
    + `try: ratoon ${owner} <task> ${first}${inline === undefined
      ? ' <value>'
      : ''}`
}

/**
 * The compiled CLI runs on whatever Node the user has, so an old one fails late and cryptically —
 * `ERR_UNKNOWN_FILE_EXTENSION` while importing `.ratoon/hooks.ts`, which says nothing about the
 * version. Decide from the version string here, before any command touches the disk.
 */
export function nodeVersionError(current: string): string | undefined {
  const major = Number.parseInt(current.replace(/^v/, '').split('.')[0] ?? '', 10)
  if (!Number.isFinite(major) || major >= 26)
    return undefined
  return `ratoon requires Node >= 26 (found ${current.startsWith('v')
    ? current
    : `v${current}`})`
}

export async function main(rawArgs = process.argv.slice(2)): Promise<void> {
  const tooOld = nodeVersionError(process.versions.node)
  if (tooOld) {
    console.error(tooOld)
    process.exitCode = 1
    return
  }
  const misplaced = leadingOptionError(rawArgs)
  if (misplaced) {
    console.error(`\nratoon: ${misplaced}`)
    process.exitCode = 1
    return
  }
  currentRawArgs = rawArgs
  await runMain(cli, { rawArgs, showUsage: reportUsage })
}

// Entry guard: `nub src/cli.ts <cmd>` runs this file directly; importing it (tests) must not.
if (isDirectRun(import.meta.url)) {
  void main().catch((err) => {
    console.error(`\nratoon: ${err instanceof Error
      ? err.message
      : String(err)}`)
    process.exit(exitCodeOf(err))
  })
}

function isDirectRun(self: string): boolean {
  const argv1 = process.argv[1]
  if (!argv1)
    return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(self))
  }
  catch {
    return path.resolve(argv1) === fileURLToPath(self)
  }
}
