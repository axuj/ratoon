import type { HookContext, LifecycleHook, Plugin } from './types.ts'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { exists } from './shell.ts'

/**
 * The three moments a plugin can hook — the same names as the `Plugin` fields, so there is one
 * vocabulary: what a hook file declares is what the log and the errors call it.
 *
 * `onBeforeCheckout` and `onStart` are two points in one `start` process: the first before git is
 * allowed to touch the slot (the only place the previous task's files are still there), the second
 * once the checkout is clean.
 */
export type Lifecycle = 'onBeforeCheckout' | 'onStart' | 'onFinish'

/** Facts a hook file receives. Known before it is imported, so they ride on the context. */
export interface HookFacts {
  rootDir: string
  mainDir: string
  slotDir: string
  branch: string
  task: string
  /** the ref the task was cut from */
  from: string
  /** `finish` only: the branch the work is landing on */
  target?: string
}

/** Which plugins one pass runs: a deferred run names them, a start that defers skips them. */
export interface HookRunOptions {
  /** run only these plugin names, in array order — what `ratoon setup` owes */
  only?: readonly string[]
  /** run every plugin except these names, in array order — `start --defer-setup` */
  skip?: readonly string[]
}

export interface HookRunner {
  /** false when neither the pool nor the repository has a hooks.ts — every call below is a no-op */
  present: boolean
  /** Plugins the file exports: 0 when it is absent, empty, or has no usable array default. */
  count: number
  /** names of the plugins with an `onStart` — the ones `ratoon setup` can look for, in array order */
  onStartNames: string[]
  /**
   * The plugins a `start --defer-setup` may leave for `ratoon setup`: `deferrable: true` and an
   * `onStart` to defer. Nothing else can be — a plugin without the flag is part of "ready".
   */
  deferrable: string[]
  /** Run the plugins that implement `lifecycle`, in array order. Returns their names. */
  run: (lifecycle: Lifecycle, options?: HookRunOptions) => Promise<string[]>
}

/** Repository hooks: versioned, read from the main working tree. */
export function hookPath(dir: string): string {
  return path.join(dir, '.ratoon', 'hooks.ts')
}

/**
 * Two hook files may exist, and both are loaded. The pool-level one comes first: it sits at
 * `<pool>/hooks.ts` inside the ignored pool, so it is a machine-local override that never enters
 * version control. The repository's `.ratoon/hooks.ts` follows. It is read from the main working
 * tree only — a team may commit it to share the config, but the copy a slot checks out is never
 * consulted, so the file that runs is the one being edited.
 */
export function hookFiles(rootDir: string, mainDir: string): string[] {
  const candidates = [
    path.join(rootDir, 'hooks.ts'),
    hookPath(mainDir),
  ].map(file => path.resolve(file))
  return Array.from(new Set(candidates)).filter(exists)
}

/**
 * The `plugins:` line every command prints. Three states all read as "nothing happened", and each
 * prints differently: no hooks file, a file that enables nothing, and plugins that do not implement
 * this lifecycle — the first two are what a user who just ran `init` is looking at. The last one
 * must not read as "not loaded": the hooks file was imported fine.
 */
export function describeHooks(present: boolean, ran: readonly string[], count: number): string {
  if (!present)
    return 'none'
  if (count === 0)
    return 'loaded (no plugins)'
  return ran.length
    ? `loaded (${ran.join(', ')})`
    : 'loaded (no hooks ran)'
}

function stack(err: unknown): string {
  if (err instanceof Error && err.stack)
    return err.stack
  return String(err)
}

/**
 * A hook's working directory is the slot: relative `node:fs` paths and the commands it spawns all
 * land there without threading a path through. If the slot cannot be entered the hook must not run
 * somewhere else; the previous cwd is always restored. `allowMissing` is only for a start before
 * `git worktree add`, where a brand-new slot directory deliberately does not exist yet.
 */
async function withSlotCwd<T>(slotDir: string, fn: () => Promise<T>, allowMissing = false): Promise<T> {
  const previous = process.cwd()
  let moved = false
  try {
    process.chdir(slotDir)
    moved = true
  }
  catch (err) {
    if (!allowMissing) {
      throw new Error(`cannot enter slot ${slotDir}: ${err instanceof Error
        ? err.message
        : String(err)}`)
    }
  }
  try {
    return await fn()
  }
  finally {
    if (moved) {
      try {
        process.chdir(previous)
      }
      catch {}
    }
  }
}

/** Options internal to start's brand-new slot path, not part of what a hook declares. */
export interface LoadHooksOptions {
  /** the slot directory does not exist until `git worktree add` runs after onBeforeCheckout */
  pendingSlot?: boolean
}

/**
 * Import every hooks file once and concatenate their plugin arrays, pool-level first. Loading
 * happens outside the slot claim; the caller decides when to `run()` a lifecycle.
 */
export async function loadHooks(facts: HookFacts, loadOptions: LoadHooksOptions = {}): Promise<HookRunner> {
  const files = hookFiles(facts.rootDir, facts.mainDir)
  const inert: HookRunner = {
    present: false,
    count: 0,
    onStartNames: [],
    deferrable: [],
    run: async () => [],
  }
  if (files.length === 0)
    return inert

  const ctx: HookContext = { ...facts }

  const plugins = await withSlotCwd(facts.slotDir, async (): Promise<Plugin[] | undefined> => {
    const all: Plugin[] = []
    let declared = false
    for (const file of files) {
      let mod: Record<string, unknown>
      try {
        mod = await import(pathToFileURL(file).href)
      }
      catch (err) {
        throw new Error(`hooks failed to load (${file}):\n${stack(err)}`)
      }
      // No array default → the file contributes nothing. The shape is `satisfies Plugin[]`'s job:
      // Node strips types instead of checking them, so typecheck is the only place it is enforced.
      const candidate = mod.default
      if (Array.isArray(candidate)) {
        declared = true
        all.push(...candidate as Plugin[])
      }
    }
    return declared
      ? all
      : undefined
  }, loadOptions.pendingSlot === true)

  // present but idle: the file exists, nothing in it runs
  if (!plugins) {
    return {
      present: true,
      count: 0,
      onStartNames: [],
      deferrable: [],
      run: async () => [],
    }
  }

  return {
    present: true,
    count: plugins.length,
    onStartNames: plugins.filter(plugin => plugin.onStart !== undefined).map(plugin => plugin.name),
    deferrable: plugins
      .filter(plugin => plugin.deferrable === true && plugin.onStart !== undefined)
      .map(plugin => plugin.name),
    async run(lifecycle, options = {}) {
      const only = options.only === undefined
        ? undefined
        : new Set(options.only)
      const skip = new Set(options.skip ?? [])
      const entries: { by: string, fn: LifecycleHook }[] = []
      for (const plugin of plugins) {
        const fn = plugin[lifecycle]
        if (!fn)
          continue
        // `only` is the whole list, so a name it does not carry is never run — `skip` only subtracts
        if (only !== undefined
          ? !only.has(plugin.name)
          : skip.has(plugin.name)) {
          continue
        }
        entries.push({ by: plugin.name, fn })
      }
      if (entries.length === 0)
        return []

      await withSlotCwd(facts.slotDir, async () => {
        for (const entry of entries) {
          try {
            await entry.fn(ctx)
          }
          catch (err) {
            // the stack points into whichever file defines this plugin — name it either way
            throw new Error(`plugin "${entry.by}" failed in ${lifecycle}:\n${stack(err)}`)
          }
        }
      }, loadOptions.pendingSlot === true && lifecycle === 'onBeforeCheckout')
      return entries.map(entry => entry.by)
    },
  }
}
