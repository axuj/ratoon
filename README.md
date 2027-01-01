# ratoon

[![npm](https://img.shields.io/npm/v/ratoon)](https://www.npmjs.com/package/ratoon)
[![ci](https://img.shields.io/github/actions/workflow/status/axuj/ratoon/ci.yml?branch=master)](https://github.com/axuj/ratoon/actions/workflows/ci.yml)

A worktree **slot pool** for git. Two tasks at once usually means two clones and two cold
installs — or a stash dance in one worktree. ratoon gives each task a slot instead: a worktree
outside the project tree, landed as exactly one commit, kept warm for the next task.

The name is the agronomic one: after a harvest the *ratoon* (regrowth) springs from the same root
system, which is exactly what a slot does.

```
ratoon start <task>                 claim a slot, create ratoon/<task>, run the hooks
ratoon start <branch>               a name with a slash is the branch itself, e.g. t3/abc
ratoon start <task> --from <ref>    start at a commit, recorded as a stack finish will ask about
ratoon start <task> --from <ref> --no-stack
                                    start at a commit, nothing recorded — for tools
ratoon start <task> --json          one JSON object on stdout, for a tool binding the slot
ratoon start <task> --defer-setup   take the slot now, leave the install for `ratoon setup`
ratoon setup --path <slotDir>       run that deferred setup, from anywhere (or run it in the slot)
ratoon finish <task> -m <title>     squash the task into one commit, park the slot
ratoon finish <task> --into <branch> land on another branch, leaving the main worktree alone
ratoon abandon <task>               throw the work away, keep the slot
ratoon abandon --path <slotDir>     the same, locating the slot by its directory or branch
ratoon abandon <task> --keep-branch park it but keep the branch, so it can come back
ratoon start <task> --resume        put that branch back into a slot (--path to insist on the directory)
ratoon status --path <slotDir>      is this directory still a slot of this pool, and what does it owe?
ratoon list                         show the pool
ratoon init                         optional: generate the hook toolbox
```

`<task>` is a bare name and gets the prefix; a name with a slash is the branch as it stands. Both
forms work on `start`, `finish` and `abandon` — the branch is the handle, the task is its label.

## Why

- **A pool, not a pile of clones.** With plain worktrees you pick the directory, name the branch,
  and remember which one is free. Here the pool tracks that, and `finish` parks the slot instead of
  deleting it — the next `start` switches branches in the same warm worktree.
- **One task, one commit.** Commit inside the slot as often as you like — `wip`, `try this`,
  `ok that was dumb` — `finish` squashes them all and lands your `-m` verbatim. Nothing else
  reaches the base, and undoing a task is `git revert <sha>`.
- **Parallel by construction.** A slot is a directory plus one claim file, so several tasks — or
  several agents — start at once instead of queueing; `finish` lands them one at a time.
- **Hooks are read from the project, never from the slot.** `.ratoon/hooks.ts` carries the install
  and build steps every task needs, and the engine always reads it from the main working tree — so
  an edit there takes effect on the next `start`, even when a slot has an older copy checked out.
  Commit it (and the plugins you wrote) when a team should share it; a `<pool>/hooks.ts` adds
  plugins for one pool only.
- **No remote, no surprises.** It never fetches, pulls or pushes: the base ref is local, and moving
  it is your call.

## Quick start

**For an agent** — the workflow rules live in the skill, not in `--help`:

```bash
npx skills add axuj/ratoon --skill ratoon -g        # global: a slot is a separate worktree
npx skills add axuj/ratoon@v0.2.1 --skill ratoon -g # same version as your CLI
```

Install it globally. A slot is a worktree cut from a commit, so a project-level install reaches the
agent only when it is committed — an untracked one sits in the main tree and in no slot.

Already depend on ratoon in the project? The same `SKILL.md` ships in the npm tarball, so
`npx skills experimental_sync -y` links it from `node_modules` instead of fetching from GitHub.
That is project-level too, with the same caveat: commit the link, or install globally instead.

**Everyone** — the CLI, then a first task:

```bash
npm i -g ratoon                            # Node >= 26
cd your-repo
ratoon start add-banner                    # prints the slot path — edit, commit and test there
```

`start` works in any git repository with no setup, and puts nothing in the project: the pool lives
outside it.

`ratoon init` is optional: it writes the hook toolbox (`.ratoon/hooks.ts`, `types.ts` and the
starter plugins). The default array is empty — a repository with no project-specific steps is a
complete worktree pool. Two starters are worth adding: `npmInstall()` installs dependencies in a
cold slot and skips a warm one, and `copyLocalFiles({ files })` carries machine-specific files the
project ignores (`.env.local`, `android/local.properties`) into every slot. `types.ts` is the hook
contract; `ratoon <command> --help` is the reference for flags.

`npmInstall()` is also the one plugin that declares itself `deferrable`. A caller that wants the
install to be its own visible step — an editor showing a setup panel, say — runs
`ratoon start <task> --defer-setup`, takes the slot, and then runs `ratoon setup --path <slotDir>`
(or runs `ratoon setup` with the slot as cwd). Everything else the hooks file does still runs
during `start`; the names left over are recorded next to the slot, `start --json` and `status --json`
report them as `deferred`, and `finish` refuses until `ratoon setup` succeeds. A plain `start` never
defers anything.

It also gives those files an editor project of their own — `.ratoon/tsconfig.json` and a private
`.ratoon/package.json` — because a project tsconfig does not collect dot-directories, so an editor
would otherwise open the hooks in an inferred project without `node:fs`. The config names
`@types/node`; `init` installs nothing, so the editor reports TS2688 there until you run
`cd .ratoon && npm i`. Nothing at runtime needs it — Node only strips the types — so install when
you start writing plugins and want completions. That manifest is for editor types alone; whatever
a hook imports at runtime belongs in the project's dependencies.

The Node >= 26 floor comes from those hooks: they are `.ts` files the CLI imports directly, and Node
runs them by stripping the types as it loads — no build step, no `ts-node`, no loader to configure.

`.ratoon/` is local state, not project content, and `init` keeps it out of git with one rule —
`.ratoon/*` — written to this clone's `.git/info/exclude`. No tracked file changes, so `git status`
stays clean. To version the toolbox instead, force the files in
(`git add -f .ratoon/hooks.ts .ratoon/plugins`) and commit.

Every command also works from inside the repository or a slot — `ratoon list` in `your-repo/src`
finds the pool — so there is no need to `cd` back out to see it.

A bare task name is kebab-case (`add-banner`): it becomes the branch `<prefix><name>` (`ratoon/add-banner`
by default) and is validated before any git command runs instead of failing inside git afterwards. A
name with a slash is a branch and is taken as it stands (`t3/abc`), so a tool can bring its own
naming; git is the authority on whether that ref name is valid. The prefix is `--branch-prefix`
(default `ratoon/`) on every command that resolves a name — `--branch-prefix feature/` keeps the
old `feature/` habit.

By default the pool lives outside the project, one directory per repository under a single base:
`$XDG_DATA_HOME/ratoon/pools`, or `~/.local/share/ratoon/pools` when that variable is unset — the
same convention `nub` and `opencode` follow, Windows included. Each repository mirrors itself under
it, so `D:/code/app` becomes `<base>/d/code/app`, and `ratoon list` prints the exact path. Nothing
in the project records it: the location is derived from the repository path, so a moved repository
simply mirrors itself somewhere else.

`ratoon init` is the only command that puts files in the project, and they all sit under `.ratoon/`:

```
your-repo/
├─ .ratoon/
│  ├─ hooks.ts          # the one file with all project-specific logic
│  ├─ plugins/          # starter plugins — none enabled by default
│  ├─ types.ts          # Plugin / LifecycleHook / HookContext
│  ├─ tsconfig.json     # the toolbox as its own editor project
│  └─ package.json      # private manifest, for @types/node if you install it
└─ ... the project's own package.json and tsconfig, untouched

<base>/d/code/your-repo/
├─ slot-0/ …            # worktrees, created by the first `start`
└─ .state/<slot>/       # claims, start record, deferred setup, install fingerprints
```

One repository, one pool — every command finds it through git, from the repository, a subdirectory
or a slot, with no flags. `start` puts nothing in the project: `git status` and `git add -A` never
see the slots, and no test runner, type checker or IDE index walks into a second copy of it.

`.ratoon/` holds the hook toolbox, and the slots live in the pool; never copy, archive or cache
either place as a whole — copy the individual files. Do not run `git clean -fdx` in the main
worktree: it deletes everything in `.ratoon/` — the hook toolbox, which is ignored and
therefore untracked — and `start` then runs with no hooks. `ratoon init` rebuilds the toolbox.

A pool inside the project is ordinary untracked content, and every test runner, `tsc` and IDE index
walks the slots.

To put the checkouts somewhere else — a faster disk, for example — name a base directory instead:

```bash
git config --local  ratoon.poolPath D:/worktree   # one repository
git config --global ratoon.poolPath D:/worktree   # every repository on this machine
```

Each repository lands under its own mirrored path — `D:/code/app` becomes `D:/worktree/d/code/app`,
`C:/Users/you/proj` becomes `D:/worktree/c/Users/you/proj` — so a single base serves every project
without two of them sharing slots. Slots and their `.state/` move together; hooks and starter
plugins stay in `.ratoon/`.

The key is read through git (local over global), so a slot finds its pool without a flag, and
`ratoon list` prints the path and the config file that set it. The base is used as written, and
`start` writes nothing into the project. It still refuses to build a second pool while git has
worktree bindings in another one.

The hooks are optional. Delete `.ratoon/hooks.ts` and the repository is a plain worktree pool:
allocate, branch, clean, squash, rebase, merge, park.

## Plugin commands

A plugin can add commands to the CLI. `Plugin.commands(ctx)` returns a table of command names —
each entry may carry `args`, nested `subCommands` and a `run(ctx)`, and the factory may be async.
A command declares only the flags it reads; `run` receives the parsed args plus a read-only snapshot
of the pool (`rootDir`, `mainDir`, `slots`) and `renderPool(columns)`. `renderPool` prints the pool
in exactly the shape `ratoon list` uses — the pool header, one row per slot (busy, free and unknown
alike), the status labels and the summary — and each column appends one cell. A plugin therefore
needs no dependency on ratoon's own packages and cannot drift from the engine's table.

Commands are discovered by loading `.ratoon/hooks.ts` and `<pool>/hooks.ts`. The engine does that
only for `--help`, an unknown command, or a name the plugins own; `start`, `setup`, `finish`,
`abandon`, `status`, `list` and `init` never load hooks for discovery. Help and usage errors do, so keep side effects
out of a hooks file's top level and put them in a command's `run`. A name already used by the
engine or an earlier plugin is skipped with a line on stderr, and a hooks file that fails to load
costs only its own commands — never the built-in ones.

## What landing looks like

`finish` runs four steps — verify, run the finish hooks, land, park. The output starts at the last
two:

```
$ ratoon finish add-banner -m "feat(ui): add the banner"

[3/4] landing ratoon/add-banner on master

  commit  : feat(ui): add the banner
  squashed: 3 draft commits

[4/4] parking slot slot-0 (detached at master, worktree binding kept)
```

The message is an input, never derived: `finish` requires `-m` once the branch has commits and
lands it byte for byte. A branch with several commits collapses into that one commit; the branch's
own messages are discarded.

Parking leaves the slot detached at `master`: the branch is dropped, the worktree and its
`node_modules` stay.

## Landing somewhere else

`finish` lands on the branch the main worktree has checked out. `--into` names a different one:

```bash
ratoon finish port-dialog --into v2 -m "feat: port the dialog"
```

The task is squashed, rebased onto `v2`, and `v2` is fast-forwarded — while the main worktree keeps
its branch, its files and its uncommitted edits. Nothing is merged into the checked-out branch.

`--into` takes a local branch. A tag or `origin/v2` is refused rather than turned into a branch of
that name.

That is what makes a second long-lived line workable. `main` keeps shipping, `v2` keeps growing, and
a task lands on either without moving the main worktree between them — no stashing, no switching
back and forth, no second checkout to babysit.

Two limits come from git, not from ratoon:

- **The target only moves forward.** The task is rebased onto the target before it lands, so the
  update is a fast-forward by construction. If something else landed on the target in between,
  `finish` pauses with exit 2 and the same command reconciles.
- **The target must not be checked out in another worktree.** Git will not move a branch a worktree
  has open. `finish` refuses before squashing anything and names that worktree.

## Stacking one task on another

`--from` starts a task at another task's commit instead of the base branch, and records it as a
stack:

```bash
ratoon start review --from ratoon/add-banner   # review starts where add-banner got to
```

It is a copy of that work in a new slot, not a link — the new branch carries the other task's
drafts. `finish` makes you choose what the landing commit owns: `--skip-stack` lands only this
task's changes, `--include-stack` lands the start point and the task as one commit. The choice is
required and never inferred. `--from` needs a committed checkpoint: uncommitted work in the other
slot is invisible, and the flag only says where a branch *starts*.

A tool that resolved its own start point does not want that question, so `--no-stack` records
nothing:

```bash
ratoon start t3-ab12cd34 --from 1e57bd1 --no-stack   # cut there, nothing to answer at finish
```

## Driving it from a script

`start --json` prints one object on stdout and nothing else; the human log goes to stderr, and a
failed start leaves stdout empty. `abandon` also takes a slot path or a branch instead of a task
name, and `status --path` answers whether a directory is still a slot of this pool. Fields, exit
codes and the create/park/resume sequence are in [docs/scripting.md](docs/scripting.md).

## Development

```bash
nub run demo        # throwaway repo in ./ratoon-demo, pool outside it under XDG_DATA_HOME
nub run typecheck   # tsc --noEmit
nub run lint        # eslint
nub run test        # unit + real-git end-to-end suites
```

`nub run demo` prints the commands to run inside the generated repo. They invoke this checkout's
`src/cli.ts` directly, so the demo works without installing ratoon globally. Install globally
(`npm i -g .`) only when you want the `ratoon` command on your PATH.

## License

[MIT](LICENSE)
