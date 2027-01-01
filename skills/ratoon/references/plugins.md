# Writing a plugin

A plugin is one object in the array `.ratoon/hooks.ts` default-exports. `.ratoon/types.ts` next to
it is the contract; this page is the short version.

## What a plugin can do

- `onBeforeCheckout(ctx)` — `start`, once the slot is claimed and **before git touches the
  directory**. The only moment you can read what the previous task left there, and the last moment
  to clear something that would block git (a dev server, a lock). On a brand-new slot the directory
  does not exist yet.
- `onStart(ctx)` — `start`, after the checkout and `git clean -fd`. Where installs, builds and
  per-task files belong.
- `onFinish(ctx)` — `finish`, before the dirty check.
- `commands(ctx)` — adds top-level commands to `ratoon` itself.
- `deferrable: true` on the plugin — marks `onStart` as expensive and idempotent (an install), so
  `start --defer-setup` leaves it for `ratoon setup`; `finish` refuses until setup has run.

Array order is execution order, independent for each lifecycle:

```
ratoon start : engine(claim) → onBeforeCheckout → engine(branch → clean) → onStart
ratoon finish: engine(locate → claim) → onFinish → engine(land)
```

## Commands

Every key `commands()` returns becomes a top-level subcommand, and a name already used by the
engine or an earlier plugin is skipped with a line on stderr. A command declares the flags it reads
and may nest `subCommands`; `run(ctx)` receives the parsed `args` plus a read-only snapshot of the
pool (`rootDir`, `mainDir`, `slots`).

To print a listing, call `renderPool([{ header, cell }])`: it renders the same table `ratoon list`
uses, and each column appends one `cell(slot)` string. A plugin therefore cannot drift from the
engine's table.

## Files a plugin writes

`statePath(ctx, name)` (in `plugins/shared.ts`) → `<pool>/.state/<slot>/<name>`: notes, logs,
locks, fingerprints. Nothing goes inside the worktree — `finish` refuses a dirty tree and `start`
cleans one.

## Shape

A factory that takes options and returns a `Plugin`, so the array stays readable:

```ts
export function thing(options: Options = {}): Plugin {
  return {
    name: 'thing',
    onStart(ctx) { /* ... */ },
  }
}
```

`name` is not cosmetic: a failure is reported as `plugin "thing" failed in onStart`.

The hooks file is a module, loaded once per command, so a module-level `let` is how two callbacks
share state inside one process.

## Enabling and reloading

Add the call to `.ratoon/hooks.ts`. Hooks are read from the main working tree, never from a slot,
so an edit takes effect on the next `start`. `init` only writes missing files: a copied plugin is
yours to edit, and deleting it before `init` is how you take a newer copy.

## Examples

`.ratoon/plugins/` — `npm-install.ts` is a lifecycle hook with options; `task-notes.ts` adds a
`commands()` entry with a `renderPool` column, which is the shape to copy for a command;
`copy-local-files.ts` carries gitignored local files into each slot.
