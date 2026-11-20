/**
 * Everything a lifecycle callback receives. While one runs, the process cwd is the slot.
 */
export interface HookContext {
  /** the pool: the slots and `.state/` — outside the project by default, movable with `ratoon.poolPath` */
  rootDir: string
  /** the repository's own working tree */
  mainDir: string
  slotDir: string
  branch: string
  task: string
  /** `start`: the ref the branch was cut from. `finish`: the branch the work lands on. */
  base: string
}

export type LifecycleHook = (ctx: HookContext) => unknown | Promise<unknown>

/** One slot as a command sees it. Read-only: a command reports on the pool, the engine owns it. */
export interface SlotView {
  dir: string
  path: string
  task: string
  branch: string
  worktree: boolean
  missing: boolean
  /** the busy / free / unknown label `ratoon list` prints */
  state: 'busy' | 'free' | 'unknown'
}

/** One extra column a plugin appends to the shared pool table. */
export interface PoolColumn {
  header: string
  cell: (slot: SlotView) => string
}

/** Facts available when a plugin declares its commands, and again when one of them runs. */
export interface PluginContext {
  /** the pool: the slots and `.state/` */
  rootDir: string
  /** the repository's own working tree */
  mainDir: string
  /** a snapshot of every slot, in pool order */
  slots: readonly SlotView[]
  /** print the pool exactly as `ratoon list` does, with `columns` appended to every row */
  renderPool: (columns: readonly PoolColumn[]) => void
}

export type CommandArgs = Record<string, string | number | boolean | string[] | undefined>

/** What a command's `run` receives: the parsed arguments together with the pool facts. */
export interface CommandRunContext extends PluginContext {
  args: CommandArgs
  rawArgs: string[]
}

/**
 * An argument definition with the same shape as the CLI's own. Declared here so a hooks file
 * needs no dependency on ratoon's packages: it runs from the project's `.ratoon/` directory.
 */
export interface PluginArgDef {
  type: 'string' | 'boolean' | 'positional' | 'enum'
  description?: string
  valueHint?: string
  alias?: string
  default?: string | boolean
  required?: boolean
  options?: string[]
}

/** One command, optionally a group. `run` is optional on a group. */
export interface PluginCommandSpec {
  description?: string
  args?: Record<string, PluginArgDef>
  subCommands?: Record<string, PluginCommandSpec>
  run?: (ctx: CommandRunContext) => unknown | Promise<unknown>
}

export type PluginCommands = Record<string, PluginCommandSpec>

/** A reusable unit of behaviour, in one ordered array per lifecycle. */
export interface Plugin {
  /** reported in failures: `plugin "thing" failed in onStart` */
  name: string
  /** `start`, before git touches the slot — it may not exist yet */
  onBeforeCheckout?: LifecycleHook
  /** `start`, after the checkout and `git clean -fd` */
  onStart?: LifecycleHook
  /** `finish`, before the dirty check */
  onFinish?: LifecycleHook
  /** extra top-level `ratoon` commands; a name already in use is skipped */
  commands?: (ctx: PluginContext) => PluginCommands | Promise<PluginCommands>
}

/**
 * `<repo>/.ratoon/hooks.ts` default-exports an array of these; an optional `<pool>/hooks.ts` is
 * loaded first and concatenated. Array order is execution order, separately for each lifecycle.
 * An empty array — or no hooks file at all — means a pure worktree pool.
 */
