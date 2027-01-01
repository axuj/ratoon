# Driving ratoon from a script

Everything on this page is about calling ratoon from another program. The commands still print for
people by default; these are the two places where a caller gets something it can act on — one JSON
object, and exit codes.

The shape below is a contract. Fields are added, never renamed or removed. Every object carries
`"protocol": 1` so a caller can tell which version of the contract it is reading.

## The model

Six words, and nothing else:

| word | what it is | what it is not |
|---|---|---|
| slot | a directory holding one git worktree, `slot-0`… | not parsed out of a path |
| branch | what that worktree stands on — the identity of the work | not guessed from a name |
| task | a display name derived from the branch (`ratoon/x` → `x`) | not stored, not a handle |
| start point | the commit a branch was cut from | not re-derived from git |
| record | that start point written to `.state/<slot>/from` | not inferred |
| deferred | plugins whose `onStart` a `start --defer-setup` left for `ratoon setup`, in `.state/<slot>/deferred` | not inferred from an install's fingerprint |

A slot is in exactly one of these states:

| state | read from | what may touch it |
|---|---|---|
| parked | no branch checked out, no claim | `start` |
| working | a branch checked out | `finish`, `abandon`, `start --resume` |
| paused | a rebase stopped: HEAD detached, the rebase state names the branch | `finish` again |
| missing | git has the binding, the directory is gone | reported only |

A working slot may also still owe `deferred` setup. It is still `working` — the branch and the
claim are what that word describes — but `finish` refuses until the record is gone.

Four rules:

1. `from` in `start --json` is the start point the task carries to `finish`. Empty means it carries
   none, and `finish` will not ask.
2. A name with a `/` is a branch and is used as it stands; a bare name is a task, built from the
   `--branch-prefix` (default `ratoon/`; `--branch-prefix feature/` restores the old habit).
   `start --resume`, `finish` and `abandon` also take a bare name that matches an existing branch
   exactly, so `finish x` finds a branch called `x` before `ratoon/x`; a resumed branch need not
   be kebab-case. Creating a new task with a bare name still requires kebab-case.
3. Nothing in the pool says a task landed. `finish` deletes the branch; to confirm, ask the target.
4. `deferred` in `status --json` is setup the slot still owes. Non-empty means `finish` refuses;
   `ratoon setup --path <slotDir>`, or running it inside the slot, is what clears it.

## As a worktree manager

A caller that owns worktree creation and deletion needs six moves. The field tables and the exit
codes are in the sections below; this is only which call to reach for.

| move | call | answer |
|---|---|---|
| create | `start <name> --from <sha> --no-stack --json` | bind `{ path, branch }`; exit 0 |
| resume | `start <branch> --resume --path <slotDir> --json` | the same directory and branch; exit 1 `nothing to resume` when the branch is gone, 3 when the path is not ours |
| probe | `status --path <slotDir> --json` | `ours`, `task`, `claimed`, `deferred`; exit 3 when it is not ours |
| setup | `ratoon setup --path <slotDir>` (or from inside the slot) | exit 0 done, 1 a plugin failed (the record stays) or the slot's worktree is missing (the owning repository must be resolvable, i.e. run from it), 2 the slot is held, 3 the path/cwd is not a slot or its owning repository cannot be resolved |
| park | `abandon --path <slotDir> --keep-branch` | slot free, ref kept for `resume`; exit 0 |
| remove | `abandon --path <slotDir>` | slot free, ref gone; exit 0, or 3 if the path is not ours |

- `task` in every object is derived from the branch, never stored: `ratoon/x` is `x`, and a branch
  with no prefix is its own name (`t3/test-chat` is `t3/test-chat`). It is a label for people —
  the branch is the handle.
- `start` never fetches. Resolve the commit first, then pass it to `--from`.
- Neither `park` nor `remove` deletes the directory — `abandon` leaves the slot parked and warm, so
  the next `create` reuses it with its `node_modules` intact.
- A caller that wants the install to be its own visible step adds `--defer-setup` to `create` and
  runs `ratoon setup --path <slotDir>` before the agent starts. Between the two calls the slot is
  bound and the tree is checked out — only `onStart` of `deferrable` plugins is missing. See
  [`start --defer-setup`](#start---defer-setup-and-ratoon-setup).

## `start --json`

stdout carries exactly one JSON object, newline-terminated. Everything ratoon itself prints while
the command runs — the step log, hook `console.log` output, and what built-in plugins forward —
goes to stderr, so stdout can be piped straight into a JSON parser. `npmInstall()` captures the
package manager and forwards its stdout/stderr through `process.stdout`/`process.stderr`, so
`--json` redirects it to stderr as well.

Git and the other child processes ratoon launches directly are captured instead of inherited: on
success their output is discarded (not sent to either stream); on failure it is appended to the
error message on stderr. So git's own chatter never reaches stdout, but it is not echoed on stderr
either.

A custom hook is ordinary code in the same process. A child it spawns with `stdio: 'inherit'`
writes straight to the OS stdout descriptor and bypasses that redirect, which puts its output in
front of the JSON document. In a hook that runs under `--json`, capture the child's stdout (or keep
it off stdout) and forward it through `process.stdout.write(...)` instead, or keep that hook out of
json mode.

```bash
ratoon start add-banner --json > slot.json
```

```json
{
  "protocol": 1,
  "slot": "slot-1",
  "path": "D:\\xdg\\data\\ratoon\\pools\\d\\code\\app\\slot-1",
  "branch": "ratoon/add-banner",
  "from": "",
  "fromSha": "",
  "task": "add-banner",
  "root": "D:\\xdg\\data\\ratoon\\pools\\d\\code\\app",
  "created": true,
  "resumed": false,
  "deferred": []
}
```

| field | type | meaning |
|---|---|---|
| `protocol` | number | the contract version; `1` today |
| `slot` | string | slot directory name, e.g. `slot-1` |
| `path` | string | absolute path of the worktree — bind to this |
| `branch` | string | the branch checked out there |
| `from` | string | the start point the task carries to `finish`; `""` when it carries none |
| `fromSha` | string | that start point's commit, full sha; `""` when it carries none |
| `task` | string | the display name derived from `branch`: `ratoon/x` is `x`, a branch with no prefix is its own name |
| `root` | string | the pool the slot lives in |
| `created` | boolean | this start ran `git worktree add`, rather than checking out into an existing slot |
| `resumed` | boolean | `--resume`: an existing branch was checked out, none was created |
| `deferred` | string[] | plugins the slot still owes to `ratoon setup` when this start finishes; same meaning as `status --json`; `[]` when nothing is owed |

`from` is filled only when the start point was recorded — `--from` without `--no-stack`, or a
`--resume` whose slot still carries the record of the start that created it. `created: false` means
a parked slot was handed back out with its `node_modules` intact; `created: true` means this start
ran `git worktree add`, whether the directory was new or already on disk.

### Failures

The object is written only after the command succeeded. A failed start exits non-zero with an empty
stdout and the reason on stderr:

```
$ ratoon start add-banner --json > slot.json
ratoon: start failed: branch ratoon/add-banner already exists
$ wc -c < slot.json
0
```

So `stdout !== ''` and exit 0 are the two conditions for parsing. Never parse a partial document.

### Exit codes

| code | meaning |
|---|---|
| 0 | done; the object is on stdout |
| 1 | error; nothing was created, or the failure is reported on stderr |
| 2 | paused — a busy slot, or a rebase conflict in `finish`; rerunning the same command resumes |
| 3 | not ours — a `--path` / `--branch` locator that is not a slot of this pool |

stderr is not an error signal: a successful start still writes its step log there. Judge by exit
code, and read stderr only to show the user why something failed.

**One asymmetry, and it bites.** `status` is a query: when the path is not ours it still prints its
object and exits 3. Every other command leaves stdout empty on failure. So the rule is: read the
exit code first, and only then parse stdout — never "stdout is non-empty, therefore it worked".

## `start --from` and `--no-stack`

`--from <ref>` cuts the branch there and records the ref, which `finish` later turns into a
question: does the landing own that earlier work (`--include-stack`) or only this task's changes
(`--skip-stack`)? A person stacking one task on another wants that question. A tool does not: it
already resolved the commit it means, and nothing will answer for it later.

`--no-stack` says the task is not a stack. Nothing is recorded, and `finish` has nothing to ask.
`from` and `fromSha` are `""` in the reply.

```bash
ratoon start t3-ab12cd34 --from 1e57bd1 --no-stack
```

- `start` never fetches. Resolve the ref yourself — a fetched commit sha is the expected argument.
- `--no-stack` without `--from` is refused: there is no start point to leave out.
- `--include-stack` and `--skip-stack` are refused on a task with no recorded start point, in
  either direction.
- `--base` is gone. It reads as an unknown option, and so does `--no-base`; there is no compatibility
  layer.

## Names: a task, or a branch

The positional is a name. A name with a slash is a branch and is used as it stands; a bare name is a
task and gets `--branch-prefix` (default `ratoon/`; every command that resolves a name takes it,
so `--branch-prefix feature/` restores the old default). `start` has no `--branch`: naming the
branch is what the positional is for.

| call | branch | start point recorded |
|---|---|---|
| `start t` | new `ratoon/t` at the base branch | no |
| `start t --from <sha>` | new `ratoon/t` at `<sha>` | yes |
| `start t --from <sha> --no-stack` | new `ratoon/t` at `<sha>` | no |
| `start t3/abc` | new `t3/abc` at the base branch | no |
| `start t3/abc --from <sha>` | new `t3/abc` at `<sha>` | **yes** — `finish` asks include/skip |
| `start t3/abc --from <sha> --no-stack` | new `t3/abc` at `<sha>` | no |
| `start t --resume` | existing `ratoon/t`, or a branch literally named `t` | no |
| `start t3/abc --resume --path <dir>` | existing `t3/abc`, into that slot | no |

`--from` always means the same thing, whichever name it is paired with: where a *new* branch is cut.
It never adopts an existing one — that is `--resume`, and the two are refused together.

A name containing a `/` is never prefixed: `t3/missing` stays `t3/missing`, not `ratoon/t3/missing`.

## `start --resume`

`--resume` is the other direction: the branch **already exists**, and this puts it back into a slot.
Nothing is created and no start point is recorded, which is why `finish` has no include/skip question
afterwards. `from` and `fromSha` are `""` in the JSON — unless the slot still carries a start point
from the `start --from` that created it (a retried `--resume`, or a branch brought back with
`abandon --keep-branch`), which this `--resume` reports as it is (a non-empty `from`, so `finish`
will ask). A record that belongs to another branch is dropped when that branch's slot is reused.

```bash
ratoon start t3/abc --resume --path D:\\...\\slot-1 --json
```

- A slashed name is the branch, exactly — including one that exists only on a remote. A bare name is
  tried as a branch of that exact name first, then as `<branch-prefix><name>`.
- A branch that only exists on a remote gets a local tracking branch of the same name; neither means
  `nothing to resume: branch X does not exist`, exit 1.
- `--path` names the slot to take back — the directory `start` reported. Without it, a free slot is
  taken (or a new one added), so the path may differ.
- A path that is not a slot of this pool exits 3; a slot on another branch exits 1; a slot
  another command holds exits 2.
- A branch another worktree has checked out is refused with that path, exit 1.
- Calling it twice is safe: the second call reports the same slot and touches nothing.
- Nothing is recorded, so the branch's own history is untouched. Whatever commits it had are still
  there; `finish` will squash from its merge base with the target.

## `start --defer-setup` and `ratoon setup`

A start is two kinds of work: the slot itself (claim, branch, checkout, notes) and the slow,
idempotent part a plugin may declare `deferrable` — today only `npmInstall()`. A caller that wants
to show the install as its own setup step splits them:

```bash
ratoon start t3/abc --from <sha> --no-stack --defer-setup --json   # slot bound, install owed
ratoon setup --path <path from the reply>                           # install, output passed through
```

```json
{
  "protocol": 1,
  "slot": "slot-1",
  "path": "D:\\...",
  "branch": "t3/abc",
  "from": "",
  "fromSha": "",
  "task": "t3/abc",
  "root": "D:\\...",
  "created": true,
  "resumed": false,
  "deferred": ["npmInstall"]
}
```

- The reply is the same shape as a plain start, and `deferred` names the plugins this slot still
  owes — the same list `status --json` reports. Without `--defer-setup`, or with no deferrable
  plugin to skip, it is `[]`. A start that lands on a slot already on that branch writes nothing
  new: it reports whatever record the slot already carried.
- Every other `onStart` plugin (notes, a file copy) still runs during `start`. The flag defers
  **only** plugins that declare `deferrable`.
- The record lives in `.state/<slot>/deferred`, one plugin name per line. It belongs to the task:
  `abandon` (with or without `--keep-branch`) and `finish` clear it with the slot.
  - On a normal start or resume — a fresh slot, a parked slot taken back, or a missing worktree
    rebuilt — `--defer-setup` skips the deferrable plugins and writes the record, even when the
    slot had no record before; without the flag the full `onStart` runs and any existing record is
    cleared.
  - A resume into a slot that is already on that branch is an early return: nothing runs either
    way, `--defer-setup` does not add a record, and an existing record is kept and reported in
    `deferred`.
- Until it runs, `finish` refuses with exit 1 and names the slot and the command. It is not a pause
  — rerunning `finish` changes nothing.
- **The slot is not ready for an agent until `ratoon setup` succeeded.** Take the JSON, run the
  setup step synchronously, and only then start the agent; an async setup lets it edit a tree whose
  dependencies are still missing.

`ratoon setup` locates its slot by `--path <slotDir>` (the path `start` reported, usable from the
repository root or anywhere else), or, without `--path`, by the directory it runs in — which must be
the slot itself, exactly like a lifecycle hook's working directory. A relative `--path` is resolved
against the caller's current directory. A slot path resolves through the repository that owns the
slot, so a slot of another repository is set up in that repository's own pool. Its output is
untouched — the package manager's progress and errors are printed as they are, with no `--json` — so
a caller can forward it to a setup panel.

When the slot directory itself is gone there is nothing left for git to resolve, so the owning
repository is taken from the caller's current directory. Run from inside the repository that owns
the pool and a missing directory is exit 1 (the record stays); run from outside any repository and
the owning pool cannot be resolved — exit 3, with a message saying so.

| exit | meaning |
|---|---|
| 0 | done, or the slot owed nothing — safe to call blindly |
| 1 | a plugin threw (the record stays, so the same command retries it), or the slot's worktree directory is missing or is not a git worktree (nothing ran, no record was cleared); a missing directory can only be recognised when the owning repository is resolved — run from inside that repository |
| 2 | another command holds the slot; run it again when that is done |
| 3 | the path (or current directory) is not a slot of this pool, or the path is gone and the owning repository cannot be resolved from the caller's directory — a setup that ran somewhere else is a failure, never a silent success |

A record naming a plugin the hooks file no longer declares is warned about on stderr and dropped
from the record; setup then runs the remaining plugins, and if nothing remains it clears the record
and exits 0. A recorded plugin that still exists but no longer declares `deferrable` still runs its
`onStart` once, because the start really did skip it. This is also what a `--defer-setup` start does
in a repository with no hooks file — nothing is deferred, and `ratoon setup` answers 0.

## `abandon --path` / `--branch`

`abandon` takes one locator: the task name, the slot directory that `start --json` reported, or the
branch a slot is standing on.

```bash
ratoon abandon --path D:\\xdg\\data\\ratoon\\pools\\d\\code\\app\\slot-1
ratoon abandon --branch ratoon/add-banner
```

- The path and the branch are resolved through pool state, never by parsing `slot-N` out of a path.
- Exactly one of `<task>`, `--path`, `--branch` may be given.
- A name containing a `/` is that branch as it stands; a bare name resolves to an exact branch
  first, then `<branch-prefix><name>`.
- `--path` compares canonically, so a path copied from `start`, with other separators or a trailing
  slash, still matches.
- A slot that is already free is a no-op with exit 0 — deleting twice is safe.
- An unknown path or branch is **exit 3**: `ratoon: abandon failed: no slot at <path>`. The pool does
  not own it, so rerunning will not help.
- A slot another command holds is a pause, exit 2; run the same command again when it is done.

`--keep-branch` parks the slot but leaves the ref, so `start --resume` can bring the task back. It
keeps **commits** and the recorded start point (so a stacked task still has `finish`'s
include/skip question when it returns); uncommitted edits are still discarded, and the deferred
setup record is still cleared, exactly like a plain `abandon`. A different task taking that slot
later clears or replaces the old record rather than carrying it over.

```bash
ratoon abandon --path D:\\...\\slot-1 --keep-branch
```

`abandon --json` writes one object — the same fields whether it freed something or found the slot
already free:

```json
{
  "protocol": 1,
  "slot": "slot-1",
  "path": "D:\\...\\slot-1",
  "task": "add-banner",
  "branch": "ratoon/add-banner",
  "keptBranch": true
}
```

`task` and `branch` are `null` only when the locator named a slot that was already free (a `--path`
pointing at a parked slot): there was no task on it to name, while `slot` and `path` still name
that slot. When the task name resolved to a branch that never existed (for example
`abandon never-started --json`), `task` and `branch` are the names you asked about and `slot` and
`path` are `null`. The exit code is the answer that matters; the object only names what it let go
of.

## `status --path`

The one question a caller needs before reusing a directory: *is this still mine?*

```bash
ratoon status --path D:\\...\\slot-1 --json
```

```json
{
  "protocol": 1,
  "path": "D:\\...\\slot-1",
  "slot": "slot-1",
  "task": "add-banner",
  "branch": "ratoon/add-banner",
  "claimed": false,
  "ours": true,
  "missing": false,
  "worktree": true,
  "deferred": []
}
```

| field | type | meaning |
|---|---|---|
| `path` | string | the path the pool matched |
| `slot` | string \| null | slot directory name |
| `task` | string \| null | the name derived from `branch`; `null` when parked |
| `branch` | string \| null | the branch it is on; `null` when parked |
| `claimed` | boolean | a command holds the slot right now (the `.state/<slot>/busy` file names a live pid) |
| `ours` | boolean | the path is a slot of this pool |
| `missing` | boolean | git has the binding, but the directory is gone |
| `worktree` | boolean | git knows this path as a worktree |
| `deferred` | string[] | plugins whose `onStart` a `start --defer-setup` left for `ratoon setup`; `[]` when nothing is owed |

- `deferred` non-empty means the slot is bound but its setup has not run: `finish` refuses, and
  `ratoon setup --path <slotDir>` (or running setup in that directory) is what clears it. An empty
  array is always safe to treat as "nothing to run".
- `ours` is identity, not occupancy: a parked slot is still ours. `claimed` and `task` say what it is
  doing, so "mine *and* my task" is `ours && task === <mine>`. The field is `claimed`, not `busy`:
  `ratoon list` prints "busy" for any slot that holds work, which is a different question.
- Not ours: exit 3, and the object still comes back with `ours: false` and nulls. Unlike `start`,
  a failed query answers on stdout — check the exit code first, then parse.
- Without `--json` it prints one line, with the owed setup appended when there is any:
  `slot-1  idle  add-banner  D:\...\slot-1` or
  `slot-1  idle  add-banner  D:\...\slot-1  (setup pending: npmInstall)`.

## Retries

| situation | result |
|---|---|
| `abandon` on an already-free slot | exit 0, nothing touched |
| `abandon --path` / `--branch` for a slot this pool does not own | exit 3, nothing touched — a locator asserts "this is mine" |
| `start` for a task whose branch exists | exit 1; pick another task name, or `--resume` it |
| `start --resume` for a branch that is gone | exit 1; there is nothing to bring back |
| `start --resume --path` for a path this pool does not own | exit 3 |
| `finish` paused on a rebase conflict | exit 2; rerun once the files are edited |
| `finish` paused because the slot is busy | exit 2; rerun when the other command finishes |
| `finish` while setup is deferred | exit 1; run `ratoon setup --path <slotDir>`, then finish again |
| `ratoon setup` after it already succeeded | exit 0, "nothing deferred" |
| `ratoon setup` after a plugin failed | exit 1; the record stays, so the same command retries |
| `ratoon setup` with recorded names no longer in the hooks file | exit 0; warning on stderr, stale names dropped, remaining plugins run |
| `ratoon setup` in a directory or `--path` that is not a slot | exit 3, nothing ran |
| `ratoon setup --path` for a slot whose worktree is missing or not a git worktree, run from the repository that owns the pool | exit 1, nothing ran and the record stays |
| `ratoon setup --path` after the slot directory was deleted, run from outside any repository | exit 3 — the owning pool cannot be resolved; run from inside the owning repository and the same call is the missing-slot exit 1 above |
| `finish` after it already succeeded | exit 1 `no slot is working on <branch>` — the branch is gone |
| `abandon <name>` for a name that never existed | exit 0, nothing touched — a name says "make sure it is not running" |

A `finish` that paused squashed before it stopped, so the landing commit already exists. Rerunning
with a different `-m` **amends** it: the last title you pass is the one that lands. The squash itself
is not redone, and the recorded start point is unchanged.

Nothing in the pool says a task *landed*: a successful `finish` deletes the branch and parks the
slot, which is the same shape `abandon` leaves behind. To confirm a landing, look at the target —
`git log -1 <target>` — not at `status`.
