import type { LifecycleHook, Plugin } from '../types.ts'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'

export interface CopyLocalFilesOptions {
  /**
   * Paths relative to the main working tree. Each is copied to the same path inside a slot.
   * A missing source is skipped, so the same hooks file works on a machine that has none.
   */
  files: readonly string[]
}

/** Which of these paths the project ignores — the only ones safe to place in a worktree. */
function ignoredAmong(slotDir: string, files: readonly string[]): Set<string> {
  if (files.length === 0)
    return new Set()
  try {
    const out = execFileSync('git', [
      '-C',
      slotDir,
      'check-ignore',
      '-z',
      '--stdin',
    ], {
      input: `${files.join('\0')}\0`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    return new Set(out.split('\0').filter(Boolean))
  }
  catch {
    return new Set() // exit 1 = none ignored
  }
}

/**
 * Carry gitignored, machine-specific files into every slot.
 *
 * A slot is a git worktree, so it holds only committed files: `.env.local`,
 * `android/local.properties` and the like are simply absent, and every new checkout would have to
 * be filled in by hand. Whatever the main working tree has gets copied on `ratoon start`, after
 * the checkout and clean, so a command behaves the same in a slot as in the main tree.
 *
 * The main working tree is the only owner: every `start` refreshes the slot's copy. A value that
 * differs per task belongs in the branch or an environment variable, not in a file this plugin
 * would have to guess about.
 *
 * Only ignored files are copied. A tracked one would be overwritten, and a merely untracked one
 * would leave the slot dirty — `finish` refuses a dirty tree. Anything the project does not
 * ignore is skipped with a warning rather than allowed to break a later `finish`.
 */
export function copyLocalFiles(options: CopyLocalFilesOptions): Plugin {
  const files = options.files

  const onStart: LifecycleHook = (ctx) => {
    const ignored = ignoredAmong(ctx.slotDir, files)
    for (const relative of files) {
      const from = path.join(ctx.mainDir, relative)
      const to = path.join(ctx.slotDir, relative)
      if (!existsSync(from) || !statSync(from).isFile())
        continue
      if (!ignored.has(relative)) {
        console.warn(`[copyLocalFiles] ${relative} is not gitignored — skipped, it would make the slot dirty\n`)
        continue
      }
      mkdirSync(path.dirname(to), { recursive: true })
      copyFileSync(from, to)
      console.log(`[copyLocalFiles] ${relative}\n`)
    }
  }

  return { name: 'copyLocalFiles', onStart }
}
