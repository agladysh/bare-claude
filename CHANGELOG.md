# Changelog

## [v0.16.1] - 2026-12-25

### Fixed

- `permissionMode: 'bypassPermissions'` no longer comes with
  `disableBypassPermissionsMode: 'disable'` in the run's settings, which contradicted it. Every
  other mode still writes it, and `extraSettings.permissions` can still set it.
- The README's installation command names the current release.

## [v0.16.0] - 2026-11-27

### Changed

- **Project settings now apply to every run. This changes behaviour for every consumer.**
  `--setting-sources` was always `user`. It is now the new `settingSources` option
  (`--setting-sources`): `user`, plus any of `project` and `local`, each named once. The default
  is all three, so the cwd's `.claude/settings.json` and `.claude/settings.local.json` now apply,
  **deny rules included**, along with whatever of its instruction files, skills, subagents, hooks
  and `.mcp.json` the `no*` switches leave on. `user` is required: it is the run's own
  `settings.json`, where every switch of this library is written. Measured on claude 2.1.332,
  2026-11-27: under `user` alone, a project's deny rules did not deny, and none of its
  configuration reached the run. Pass `settingSources: ['user']` to keep the old behaviour. How a
  project's settings meet the worker's `no*` switches has not been measured. Those switches are
  written into the user tier, below the project tier.
- **Effort is no longer forced.** `effortLevel` defaults to null. `--effort` and the settings
  `effortLevel` are now written only when an effort is given, so the effort Claude Code is
  configured with applies. Before, every run got `high`. `invocation.json` records
  `effortLevel: null`, and `BriefRun.effortLevel` may be null.
- **Six more parent-session variables are stripped** from the inherited environment, beside
  `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_EXECPATH`,
  `CLAUDE_CODE_SESSION_ID`, `CLAUDE_EFFORT` and `CLAUDE_PID`:
  - `CLAUDE_CODE_MESSAGING_SOCKET`
  - `CLAUDE_CODE_MESSAGING_TOKEN`
  - `CLAUDE_CODE_SESSION_ATTENDED`
  - `CLAUDE_CODE_SUBAGENT_MODEL`
  - `CLAUDE_CODE_SUBAGENT_EFFORT`
  - `CLAUDE_CODE_CHILD_NOTES_DIR`

  A run started from inside a Claude Code session used to receive that session's inbox socket
  and token, its attended flag, its subagent model and effort, and its notes directory. A run is
  its own session. `spawnOptions.env` and `extraEnv` can still set any of them.

### Added

- **Profiles.** `profile` (`--profile`, a `LaunchProfile`) is `'worker'` (the default) or
  `'root'`. A worker keeps every bare default. A root gets what an interactive session in its
  project has:
  - instruction files, memory, skills, hooks, plugins, MCP, subagents, tasks and compaction, with
    every `no*` switch among them false;
  - `permissionMode: 'auto'`, all setting sources, and no forced effort.

  `noIntegrations`, `noHousekeeping`, `noBashEditDiff`, `noMothership`, auth and the ephemeral
  home are the same under both profiles. Any option given explicitly wins over the profile.
  `invocation.json` records `profile` and `settingSources`. Both fields are absent from older
  records. The CLI's own worker default permission mode is still `acceptEdits`, where the
  library's is `auto`. Under `--profile root` the CLI takes the profile's `auto`.
- **Measured.** On claude 2.1.332, a `profile: root` run of a nine-step fixture brief loaded:
  - the project's CLAUDE.md, skill, subagent, hooks and MCP server;
  - its effort, `low`.

  It refused both of the project's deny rules, edited, tested and committed.

### Fixed

- **Usage of the selected account.** `readUsage` (and `--usage`) reads the usage cache from
  `$CLAUDE_CONFIG_DIR/.claude.json` when `CLAUDE_CONFIG_DIR` is set, where the `claude -p /usage`
  it runs in the same environment refreshes it; it read `~/.claude.json`, another account's or a
  stale payload, under any launcher that selects an account home. `usageConfigPath` exports the
  rule.

### Added

- `spawnClaudeWithStdinPrompt` sends the exact prompt through text stdin with EOF,
  avoiding argument-size limits while retaining the existing spawn/custody path.
  The original `spawnClaude` argument route remains unchanged.
- **Output schema.** `--output-schema FILE` (library: `outputSchemaFile`) gives a run the JSON
  Schema its final answer must satisfy, with bare-codex's meaning for the same option.
  - **Before the spawn.** `LaunchConfig` reads the file before anything else happens and passes
    its text verbatim as `claude --json-schema`. A file that cannot be read, is not a JSON object,
    or comes with a forwarded `--json-schema` is refused with an `OutputSchemaFileError`
    (`readOutputSchema`, `OutputSchema`, `OutputSchemaRefusal`). Claude Code enforces the schema;
    nothing is added to the prompt or re-validated.
  - **Typed outcome.** `OutputSchemaOutcome` in `@agladysh/bare-claude/outcome` has three kinds:
    `conforming`, `not-conforming` (with `errors` and `finalMessage`) and `no-final-message`,
    each with `enforcedBy` and `schemaSha256`, the digest of the schema file's bytes, or null
    where the reader was not told which schema it was. The type and field names are the sibling
    wrappers' (`OutputSchemaEnforcer`, `OutputSchemaError`, `OutputSchemaNoMessageReason`), so a
    caller reads one shape from each. It is read from the `--output-format json` result:
    `readResult(bytes, { outputSchema })`, with the schema (the spawn's new `outputSchema`) or
    `true`; `--outcome` with `--outcome-schema`; and `"outputSchema": true` on an
    `--outcome-batch` line.
  - **Custody.** A run records the schema in `invocation.json` (`outputSchema`), keeps it as
    `output-schema.json`, and is given that copy. `readCustody` and `--outcome-custody` report
    `schema`, named by the recorded digest, and a brief its classification.
  - **CLI.** Asks for `--output-format json` unless another format is forwarded, which is refused.
    A run given a schema exits 0 only for a conforming answer: 65 when native gave up on the
    schema, 66 when claude exited 0 with no structured answer. Runs without the option are
    unchanged.
  - **Not a preset field.** A schema dictates the caller's output, so a configuration file naming
    `outputSchemaFile` is refused.
  - **What is measured.** On claude 2.1.328, both the success shape and the give-up shape
    (`error_max_structured_output_retries`, `structured_output_retry_exhausted`, no `result`,
    exit 1) were observed under `--output-format json`.

### Changed

- **Verbose results are read.** Where Claude Code is verbose (its settings, or a forwarded
  `--verbose`), `--output-format json` prints an array of the run's messages with the result last
  (observed on 2.1.328). `readResult`, and through it custody, `--outcome`, `--outcome-batch`,
  `--outcome-custody` and the exit status of a schema run, now read such an array by its final
  result object instead of calling it `not-a-result`. `ResultReading.form` (`object`, `array` or
  null) says which form was read; an array that does not end in a result is still `not-a-result`.

## [v0.15.1] - 2026-10-22

### Changed

- Public contribution instructions require confidential-client scrubbing across
  published content and Git metadata, and preserve general utility for all callers.
- Session reports omit confidential client integration details. Runtime behavior
  is unchanged from 0.15.0.

## [v0.15.0] - 2026-10-22

### Fixed

- Doctor reports native-store environment conflicts as a refused invocation instead
  of throwing. Overlapping explicit native-store/run-home paths are refused.
- The SIGHUP fixture waits for initial journal creation before testing retained
  journal behavior; PID publication alone did not establish that precondition.

### Added

- Explicit `auth: native-store` with absolute `nativeStorePath` (`--native-store`)
  selects Claude Code's own enrolled store/profile while retaining ephemeral run
  configuration. No credential reads/copies or token fallback; conflicting token,
  file-link and settings sources are refused. Doctor reports selection without
  asserting login. Native multi-account refresh qualification remains open in issue1.


### Changed

- **Waiting, stopping and cleaning up.** Documentation, TSDoc and `--help` text only; no behaviour
  or API changes.
  - A new README section keeps four things apart for a caller writing a supervisor. Waiting is the
    caller's. Execution is never ended by Bare Claude on elapsed time or a count; it stops a run
    itself only when its own supervision fails. A stop is an intervention, recorded differently by
    route: a signal to the CLI, a library `StopReport`, a custody abort (`cancelled`) or custody's
    own `custody-error`. Cleanup reached while the run is still going is a stop. The section also
    says what a stop on a chosen duration amounts to for a task whose length is not known in
    advance.
  - *Ending a wait without stopping the run* describes what the library and CLI actually support.
    There is no detach. The process holding the supervisor keeps the run and returns a handle. Its
    example returns the handle only once custody has admitted the run, so it never reads an earlier
    run's directory, and it promises a completion record only where custody has written one. For
    the CLI, it separates the `bare-claude` process that supervises the run from the program that
    started it, and a stdout reader that went away (tested) from an open pipe nobody reads (not
    examined).
  - *Limits Claude Code applies* says what `maxBudgetUsd`, `maxTokens`, `maxOutputLength` and a
    forwarded `--max-turns` make Bare Claude pass or set, and why they are not completion
    conditions. They remain ordinary options.
  - **Withdrawn: unmeasured effects of those limits.** "Errors the turn rather than truncating it",
    said of `maxTokens` in the README, the `LaunchOptions` TSDoc and `--help`, and "stop the run once
    it has spent this much", said of `--max-budget-usd` in `--help` and as a "hard spend ceiling" in
    TSDoc, were never measured here. Each place now says what Bare Claude passes or sets, and that
    Claude Code's behaviour at the limit is unmeasured.
  - *Stopping a run*: the supervisor passage now concerns a supervisor that has decided to stop. Its
    `timeout -k 20 60` worked case is replaced by a stop on decision, with the same allowance of
    `--stop-grace-ms` plus 6 seconds, 16 seconds with the default grace.
  - `spawnClaude`'s supervision example now says that its `finish()` is cleanup after the exit and a
    stop before it.

### Fixed

- **`noSkills` left claude.ai skill sync running.** `--disable-slash-commands` hides skills from a
  run, but a run signed in with a Claude account still downloaded every skill enabled on claude.ai
  into its home's `skills/synced/`. `noSkills` now also writes `syncClaudeAiSkills: false`, the only
  switch Claude Code honours for this (read from claude 2.1.304). `extraSettings` still merges over
  it. The key is absent from schemastore's settings schema; the `buildSettings` TSDoc records it as
  the one exception.

## [v0.14.0] - 2026-10-16

### Added

- **Custody briefs**: `--brief`, with `--outcome-custody` or `--outcome-batch`, and `briefCustody()`
  from `@agladysh/bare-claude/custody`. A brief (`custodyBriefVersion` 1) is a compact projection of
  a `readCustody` reading, made from that reading alone and printed on one line.
  - **What it keeps.** The state; how custody ended the run; how its session began; the measured
    figures, each in its own scope (`lastCall`, `contextWindow`, `process`, `session`,
    `inheritedTotals`, `appended`); and the size and digest of stdout, stderr and the journal.
  - **What it leaves out.** The call to action; the result's text, error text and API-error text;
    stderr; `basis` and `problems` text; `extraArgs`; and the environment. Nothing else is left
    out, so a brief is not redaction: paths, session ids, model names, one-word native codes and
    the call to action's digest pass as recorded.
  - **Lineage.** In a batch, or when `predecessors` are given, each run's predecessors are sought
    among the readings given, link by link, by the digest of the bytes the run seeded and nothing
    else. Each link says what was inherited through it. A shared session id is a hint
    (`sameSession`), never a link. A run with no readable start is linked to nothing, whatever
    digest its invocation required.
  - **Batch.** Each directory is read once, at its physical path. `result` and `journal` lines are
    per-line errors, and the exit status is 0 unless the requests cannot be read.
  - **No silent `--brief`.** Without `--outcome-custody` or `--outcome-batch`, `--brief` is
    refused rather than ignored. `--help` still prints the help.
  - **Limits.**
    - `contextWindow` is `null` whenever the result's models report different windows, as
      observed of results naming an Opus and a Haiku model. Nothing compares a prompt with a
      window.
    - Costs are Claude Code's own reported dollar figures: not a bill, and not subscription usage.
    - A brief is not reception of the run's return. The return is read from the stdout file the
      brief names and checked against the digest the brief gives. A brief says nothing of whether
      the task was done, delivered, received or accepted.

  Without `--brief`, readings are printed as before.

## [v0.13.0] - 2026-10-16

### Added

- **Configuration provenance in custody.** `invocation.json` gains `configuration`. It records the
  route that chose the configuration and every file read, in the order composed: its path as
  named, the physical path (or `null` if that no longer led to the file read), and the size and
  SHA-256 of exactly the bytes parsed. It also records the presets selected at the root, and
  whether `--use` or the configuration selected them. No file's contents are recorded. The record
  holds what `runInCustody`'s caller stated, and its `scope` claims no more than that. The CLI
  states what its configuration reader read; a library caller states its own. Nothing reads those
  files again later.
- `invocation.json` gains `directory`, where custody kept the run, and `start.json` gains
  `seededJournal`: the size and SHA-256 of the bytes put in the journal before the spawn, or `null`.
  `spawnClaude()` returns the same `seededJournal`. All three record fields are additive, so
  `custodyVersion` stays 1, and records without them were written by 0.12.0.
- `readConfig()` and `readConfigFiles()` from `@agladysh/bare-claude/config` return the
  configuration with its `ConfigProvenance`. `loadConfig()` and `loadConfigFiles()` return the
  configuration alone, as before.
- **Reading a custody directory**: `--outcome-custody DIR`, a `{"id"?, "custody": DIR}` line in
  `--outcome-batch`, and `readCustody()` from `@agladysh/bare-claude/custody`.
  - **States.** The reading is versioned (`custodyReadingVersion` 1). It gives a `state`
    (`invocation-only`, `start-only`, `not-started`, `exited`, `stopped`, `custody-error`,
    `unknown` or `unreadable`), with its `basis` and `problems`.
  - **Records.** Each is typed only when its format, version and every field are as custody writes
    them; a signal name is read whichever platform wrote it. Records that disagree on the session,
    the journal or the home are `unknown`, and so is an end with no invocation or no start.
  - **Stdout.** It is labelled as written by `invocation.executable`, and nothing reads it as
    native Claude Code's. It is read as a result only when the invocation asked for JSON or the
    bytes are one; text and a run that never started are not misread as broken results. A result
    naming another session is a problem line.
  - **Journal.** It is read whole, and, after the seeded bytes, as what was appended since the
    spawn, so a continued session's inherited context-limit and API-error records are not this
    run's. Appended records naming another session are a problem line. The result is joined over
    the appended reading whenever the boundary is verified (`join.over: 'appended'`), so an
    inherited context-limit record is never this run's `join.contextLimitRecord`. Only without a
    verified boundary, as in a continued 0.12.0 directory, is it joined over the whole journal
    (`'whole'`), with the caveat that the joined segment may hold an earlier process's records:
    count a context limit as this run's only from an `'appended'` join or `journal.appended`.
  - **Changes since the completion.** Changes to stdout, stderr and the journal are reported as
    facts, and no continuation is offered.
  - **Moved or copied directories** are said to be such, and the original's journal is not read as
    the copy's.
  - **Boundaries.** Nothing is spawned or signalled, and no PID is looked up.
- **Every custody run is observed at its end.** Once the completion is written, or has failed to
  be, custody reads the directory with `readCustody`, writes `observation.json` and emits an
  `observed` event after `completed`, and the CLI prints `Claude run observed: STATE, in FILE` on
  stderr.
  - **On CLI stdout.** Of the observation, the event carries only its format, version, state,
    basis and problems, beside the directory, the file and any error. The whole reading, with the
    invocation's `extraArgs`, stays in `observation.json` and the library event.
  - **Failures.** An observation that cannot be read or written is that event's `error` and a
    stderr line. It changes neither the completion, nor what `runInCustody` resolves with, nor the
    CLI's exit status.
  - **A reading, nothing more.** It reports what the records say. It is not a receipt, not
    native attribution, and not the task done or delivered.

### Changed

- **For library callers, the observation is additive but not invisible.** `CustodyEvent` gains
  the `observed` variant, so a `switch` over `kind` that the compiler checks for exhaustiveness
  stops compiling until it handles it. An `onEvent` that treated `completed` as the last event
  now receives one more. `runInCustody` resolves only after the directory has been read and
  `observation.json` written, which includes reading stdout and the journal whole, so it resolves
  later than 0.12.0 did, by however long that takes. What it resolves with is unchanged.
- **A configuration file is read once**, through one handle opened without blocking, and parsed
  from the bytes it digests. Before, a named file was checked for existence and then read
  separately. A path that names no regular file, a FIFO included, is refused at once.
- **One configuration file named twice is refused, whatever the names**: a symbolic link to it, or
  a path through a linked directory. Before, only the same resolved path was refused, so two names
  for one root-only file composed it twice and repeated its arrays.
- `parseOutcomeRequest()` returns `OutcomeRequest | CustodyRequest | string`.
- Under custody, `Claude run custody at DIR` is printed after the observation line, still last.
- The README installs a release from its Git tag, and says the npm registry is a separate route.

## [v0.12.0] - 2026-10-16

### Added

- **Run custody**: `--custody DIR`, `custody:` in a configuration file, and `runInCustody()` from
  `@agladysh/bare-claude/custody`. One run in a fresh directory, mode 0700, every record created
  once and never rewritten: its invocation before the spawn; the spawned process's own stdout and
  stderr, byte for byte, written by it through its own descriptors; a start record after the
  spawn; and a versioned completion — how the spawned process ended (`exited`, `stopped` or
  `not-started`), the stop and its cause, its group's `readProcessGroup` reading, and the size and
  digest of each output and of the journal. Stopped through `superviseSignals`; an `AbortSignal`
  cancels. Invocation-only and start-only directories are unknown outcomes, and say so. No
  continuation is offered: an empty group does not show every writer gone, and continuing is the
  caller's to establish. Events reach the caller's code as they happen — `onEvent`, and under the
  CLI one JSON line each on stdout, which then carries nothing else — as transport, not receipt; a
  reader that goes away ends the stream, not the run. An optional `identify(pid)` records the
  caller's own reading of the process's identity; custody claims nothing from a PID. Custody's
  records hold no environment value, settings document or token; `extraArgs` are recorded as
  given, and the directory's `home/` holds what any kept Claude home holds.
- **`--config` may be given several times**, and `loadConfigFiles()` from
  `@agladysh/bare-claude/config` with `composeConfigs()` from `@agladysh/bare-claude/preset`
  compose the files in order: named presets pooled, root presets merged as presets merge. A preset
  name two files define, a root `use` in two files, and a file named twice are refused. One shared
  profile and one run's own declaration no longer have to be copied into one file. `--doctor`
  still checks one named file, and refuses several. `--outcome`, `--journal` and
  `--outcome-batch` read no configuration, so no `--config`, once or several times, changes them.

### Changed

- The README's single-file invocation example declares `quiet` and `print` in the file rather than
  on the command line, as a whole declaration should.

## [v0.11.0] - 2026-10-16

### Added

- `--outcome FILE`, `--journal FILE` and `--outcome-batch FILE|-`, and `@agladysh/bare-claude/outcome`
  (`readResult`, `readJournal`, `joinResult`, `readOutcome`, `readOutcomeFiles`,
  `parseOutcomeRequest`, `callTokens`, `isMeasuredPrompt`). They read what a finished run left,
  its `--output-format json` result and its session journal, spawning nothing; a batch reads
  many in one process.
  - **Scopes.** Each figure says its scope: the last call's prompt, the process's sums, or the
    session's cumulative totals. A count that was not recorded is `null`, not `0`.
  - **Result fields.** An error result reads as an error whatever its `subtype` says.
    `stop_reason` and `safety_stops` are carried verbatim, not interpreted. `no-error` is not
    completion or delivery.
  - **Journal.** It is split into cost-state segments, which are not processes. Each segment has
    its native versions, last measured call, API-error records and `compact_boundary` records.
  - **Joins.** A result joins a segment only on its own session, exact totals and a measured
    last call on both sides. Repeated totals are `ambiguous`, with every candidate listed; a
    different last-call prompt token total is `disagrees`. `lastCallPromptTokensAgree` compares
    counts, not prompts.

## [v0.10.0] - 2026-10-16

### Fixed

- The lifecycle contract accepts and preserves numeric subprocess signal codes as well as signal names, matching newer Bun type declarations without narrowing their result.
- **A fresh run in a cwd given through a symbolic link reported a journal that did not exist.**
  The project directory was keyed on the alias (`/tmp/…`), while Claude Code writes under the key
  of the physical directory it runs in (`/private/tmp/…`). The cwd is now made physical, by
  `physicalCwd()` (exported), before anything is created — a cwd that does not exist is refused
  there — and the spawn, the project key, the `history.jsonl` line, the CLI's `--read`/`preload`
  and its synthetic records all use it. Relative cwds still resolve against the calling
  process's cwd. A resumed run was unaffected only because Claude Code finds a resumed session by
  its id.
- `--doctor`'s `install` item failed a foreign entry in the bin directory even when `PATH`
  resolved some other `bare-claude`, contrary to the rule that any `bare-claude` on `PATH`
  satisfies it. It now warns, naming what `PATH` resolves, and fails only when nothing does.

### Changed

- **The CLI spawns `claude` in a process group of its own** (`detached`, so `setsid()`, on macOS
  and Linux) and forwards SIGTERM, SIGINT and SIGHUP: to the spawned process first, then once to
  what it left in the group, then SIGKILL to the group after `--stop-grace-ms` (10000 by default)
  or at a second signal. It then reports, keeps the home as for a failed run, and exits with
  128 plus the signal's number. Before, a signal killed the CLI alone: `claude`, and whatever a
  launcher had started under it, went on running, spending and writing the kept journal, and
  nothing was reported. A run that ends on its own is not signalled; group members it leaves are
  reported, not killed.
- **This repository's `bare-claude.yaml` has no root `use` any more.** Every run from a checkout
  read it, and its `default` preset pointed all of them at an LM Studio endpoint with its
  credential. The presets are unchanged; `--use default` restores the old behaviour.
- **`--doctor` checks the invocation a run would make.** It reads the configuration a run would
  read, merges `--use` and the flags the same way, and checks that invocation's `claudePath`,
  `cwd`, `auth` and `tokenFile`, and the environment its child would get (`noProcessEnv`,
  `extraEnv`). An invocation a run would refuse fails the `preset` item. Before, it looked only
  at the shell and three flags, so `auth: caller` in a configuration failed the doctor while the
  run proceeded, and a token in `extraEnv` went unseen.
- **`LaunchConfig` refuses an `auth` other than `'fallback'` or `'caller'`**, which an untyped
  caller could pass and which turned every fallback off without a word, and **a session id that
  cannot name a journal file** — empty, with a path separator, leading with `.` or `-`, or over
  128 characters. The configuration schema refuses the same ids.
- **`settings.json` is replaced atomically, mode 0600**: written to a private file in the home and
  renamed over the old one. It was rewritten in place at the default mode, so a run still using
  the home could read half a file — which Claude Code drops whole and silently — and any
  `extraSettings.env` was readable beyond its owner.
- **A spawn that fails after publishing a session seed takes it back**: the journal while the path
  still names the file it wrote, the `history.jsonl` line while nothing was appended after it.
  Before, a `claudePath` that did not exist left both in a caller's home, and the same invocation
  was refused as "already exists" from then on. The history line is now appended last before the
  spawn.
- **A supervisor that kills `bare-claude`'s process group no longer reaches `claude`.** Since the
  CLI spawns `claude` into a group of its own, a kill aimed at the CLI's group — `timeout -k`'s
  final SIGKILL, a job-control kill of the shell's job — ends the CLI alone, and the run goes on.
  Every run now reports `Claude process group N` on stderr as soon as it is spawned, whatever
  its home; a supervisor must either signal `bare-claude` itself and allow it at least
  `--stop-grace-ms` plus 6 seconds before any kill of its own, or signal that group directly.
- `--debug` withholds every value of `extraEnv` and `extraSettings.env`, printing its length in
  place of it and keeping its name, and prints an in-memory session journal
  (`customSessionData.value`) as its length. Everything else in the configuration is printed as
  given.
- `--doctor` no longer inspects the token file when the invocation does not resolve (an unknown
  `--use`, a contradictory option, an unreadable named configuration): the `auth` item says it was
  not checked, since the configuration that failed may be the one that declares `auth: caller`.
  Outside a Git working copy, with no configuration to read, the command line is still checked as
  before.
- New `noBashEditDiff` launch option, default `true`, sets `CLAUDE_CODE_BASH_EDIT_DIFF=0` in the
  settings `env`. Since 2.1.269, Claude Code in `auto`/`bypassPermissions` mode (for enabled
  cohorts) keeps one private Git store per process and repository under
  `$TMPDIR/claude-<uid>/bash-edit-diff/` to diff each Bash command. Where the store's baseline
  cannot be created, it re-hashes the whole tree and is abandoned. Abandoned stores remain until
  Claude's sweep of stores older than min(`cleanupPeriodDays`, 2) days. Headless runs on one
  large repository accumulated tens of gigabytes. `noBashEditDiff: false` omits the variable; see the
  README for how that composes with a caller's `bashEditDiffEnabled`.
- **`ephemeralClaudeHomePath` and `cwd` are made absolute**, and a caller's home is created when
  missing. A relative home reached the child as a relative `CLAUDE_CONFIG_DIR`, which it
  resolves against its own cwd, not the parent's; a relative `cwd` keyed the project directory
  differently from what the child saw.
- **An in-memory session seed no longer overwrites an existing journal.** It was written with a
  truncating write, harmless in a fresh temporary home and destructive in a caller's. It is now
  written exclusively, mode 0600, and the spawn rejects when a journal for that session exists.
  `history.jsonl` is appended to rather than rewritten.
- A spawn that fails before the child starts — token file, session seed, the spawn itself —
  removes the temporary home it created instead of leaking it.
- `--debug` prints the resolved configuration with the values of `CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` replaced by `<redacted>`, wherever in it they
  appear. A configuration passing a credential through `extraEnv` had it printed. Outside the
  environment blocks (above), redaction is by those three names only.
- The CLI's `--read` and `preload` resolve against the run's `cwd`, as the child does, rather
  than against the directory `bare-claude` was started in.
- Documentation: `noProcessEnv` was described as never stripping authentication variables. With
  it, nothing is inherited, credentials included; without it, credentials are inherited like
  everything else. Neither governs the token file.

### Added

- `--config FILE` and `--no-config`, and `loadConfig()` with a `ConfigSource` from
  `@agladysh/bare-claude/config`: read a named configuration file instead of `bare-claude.yaml` at
  the Git root, or none. Without them, a run from a working copy merged whatever that repository's
  file said, its credentials and endpoint included. A named file needs no Git working copy, must
  exist, and is validated the same way. `--doctor` validates the file a run would read.
- `auth` launch option, preset key and `--auth`: `'fallback'` (default, the existing behaviour) or
  `'caller'`, under which no token file is read or inspected and no credential file is linked,
  for callers whose launcher or environment owns authentication. Combined with `linkAuth: true` or
  a `tokenFile` it is refused. `--doctor --auth caller` reports the auth item as a warning that
  inspects nothing.
- `customSessionData` takes a file seed, `{ sessionId, sourcePath, sourceSha256? }`: the new
  journal is an exclusive copy-on-write clone of a retained prior journal on the same filesystem,
  with exact source checks and no byte-copy fallback. The source is never written; each side
  appends independently. The in-memory `{ sessionId, value }` route is unchanged. `--read` and
  `preload` refuse to extend a file seed. Supported on macOS and Linux only, refused elsewhere
  before anything is created: Bun 1.3.13's Windows `copyFileSync` copies bytes whatever the
  forced-clone flag says.
- `--claude-home DIR`, the CLI side of `ephemeralClaudeHomePath`: a caller's Claude home, kept
  whatever the outcome. For every home declared kept (`--claude-home`, `--verbose`, `--debug`),
  the CLI reports `Claude session journal at` on stderr as soon as the child is spawned, and
  `Claude process ended` and `Claude home kept at` when it ends.
- `@agladysh/bare-claude/lifecycle`, the supervision the CLI itself runs on, for library callers:
  - `superviseSignals()`: installed before the spawn, it turns SIGTERM, SIGINT and SIGHUP into an
    orderly stop of the attached run, holds a signal that arrives before there is a run,
    escalates to SIGKILL on a further one, and through `finish()` stops a run still going and
    waits for the stop before the caller cleans up; `stoppedBy` and `signalExitStatus()` give the
    128+n status.
  - `stopClaude()` and `processGroupState()`: the stop itself — the spawned process, then its
    process group, then SIGKILL, each bounded, signalling nothing but that process and a group
    whose id is its PID. Its `StopReport` gives the group's final state and, in
    `groupObservations`, every reading that state was decided from.
  - `readProcessGroup()` and `notPermittedRecheckMs`: a group whose signal 0 fails with EPERM is
    read again every 50 ms for up to 1 s, since on macOS a stopped run's group has been seen to
    answer EPERM for a moment before ESRCH. One that answers EPERM throughout is reported as
    `not-permitted`, never as `empty`: EPERM shows neither what is left nor whose it is.
  - `processGroup` on the value `spawnClaude` returns, set when spawned with `detached: true`.

  A signal during any stop, one `finish()` started included, hurries that same stop to SIGKILL.
  Both functions refuse a `graceMs` that is not a finite number from 0 up, and `superviseSignals`
  a `signals` list naming anything else, before any handler is installed or anything signalled.
  `release()` is refused once a run is attached.
- When `claude` exits on its own but leaves processes in its group, the CLI says they were not
  signalled and may still be running, keeps the home rather than removing it under them, and
  stops reading the child's stdout, so one holding that pipe cannot keep the CLI from exiting.
  A group that answers EPERM throughout `readProcessGroup`'s recheck is not taken for empty
  either: the CLI says it was not shown empty, signals nothing, and keeps the home.
- `--stop-grace-ms`, and the CLI-only preset field `stopGraceMs`.
- `mergeInvocation()` and `resolveInvocation()` from `@agladysh/bare-claude/preset`: one merge of
  configuration, command line and `--use`, shared by a run and `--doctor`. `runDoctor()` takes
  `use` and `overrides`.
- `SessionSeed`, `InMemorySessionSeed`, `FileSessionSeed` and `AuthMode` types; `sessionIdPattern`;
  `authMode` and `sessionIdSchema` schemas from `@agladysh/bare-claude/config`.
- The subscription token can live in a file: `~/.config/bare-claude/oauth` (under
  `XDG_CONFIG_HOME` when set), or the file named by `--token-file`, the `tokenFile` launch option
  or `BARE_CLAUDE_TOKEN_FILE`. `spawnClaude()` reads it, trimmed, into the child's
  `CLAUDE_CODE_OAUTH_TOKEN` at spawn time when the child's environment carries neither a token
  nor an alternate credential, for the `claude` launcher only. An explicit environment token
  wins; an empty or unreadable file is an error naming the path; the value reaches nothing but
  the child. The library is `@agladysh/bare-claude/token`.
- `--doctor`'s `auth` line reports the token file when the environment has no token: its path,
  a warning when its mode lets anyone but its owner read it, a failure when it is empty, and the
  file as a second route in the setup-token hint when neither is there.

## [v0.9.0] - 2026-09-11

### Added

- `--doctor`: one line per thing a run needs — bun, `claude` and its version, git, whether
  `CLAUDE_CODE_OAUTH_TOKEN` is present (never its value, with the `claude setup-token` guidance
  beneath when it is not), the `PATH` install, and the `bare-claude.yaml` a run from here would
  load, validated. Exits 1 when something required is missing. Programmatically, `runDoctor()`
  and `formatDoctorReport()` from `@agladysh/bare-claude/doctor`.
- `bun run install:user`, `install:status` and `install:uninstall`: a symlink
  `~/.local/bin/bare-claude -> bin/bare-claude.ts` (`--bin-dir` to put it elsewhere), reported as
  installed, absent or foreign. A foreign entry is never overwritten without `--force` and never
  removed. The library behind it is `@agladysh/bare-claude/install`.
- `locateConfig()` and `configFileName` from `@agladysh/bare-claude/config`: the one rule for where
  `bare-claude.yaml` is looked up, shared by the CLI and the doctor.
- `--help` now says how to authenticate a bare run and how to install and inspect the command.
- `claudePath` launch option and `--claude-path`, selecting the Claude Code executable. It also
  governs the `claude --version` probe and `--usage`. It does not apply to the `ollama` launcher,
  where `claude` names what ollama launches rather than a path.
- Tool results are attributed to the call they answer. A result is tagged `[ToolName]` only while
  more than one call is outstanding, so an ordinary call-then-result turn reads exactly as before.
- A black-box test suite driving the real CLI as a subprocess, with committed session fixtures and
  a fake `claude`, covering exit codes, the transcript, and failure paths without touching a model
- `bare-claude.yaml` is schema-validated with arktype, via `parseConfig()` from
  `@agladysh/bare-claude/config`. Unknown keys are an error. `--effort` is validated too.
- Pure, exported launch-configuration builders — `LaunchConfig()`, `buildArgv()`,
  `buildSettings()`, `buildEnv()` — so the whole flag, environment and settings matrix is
  testable without spawning a subprocess
- `TranscriptRenderer` from `@agladysh/bare-claude/display`: a renderer that owns the
  `tool_use`/`tool_result` pairing for one stream, replacing a module-global map shared by every
  consumer of the library
- Rendering for event types 2.1.220 emits that had none: `mode`, `ai-title`, `file-history-delta`,
  `agent-setting`, and the `fallback` and `image` content blocks. `custom-title` turns out to have
  no records at all, so sessions were rendering untitled.
- The `changelog` preset now preloads its own git history and carries a measured tool policy
- Typed preload descriptors — `file`, `glob`, `shell`, `ls`, `inline` — configurable as `preload`
  in a preset and available as `emitPreload()` from `@agladysh/bare-claude/preload`. Shell and
  directory listings land as real Bash tool results. `--read` now resolves through the same path,
  so both share one raw-content byte budget; an entry over budget is skipped whole rather than
  truncated.
- Typed launch options for flags callers previously could not reach: `tools`, `disallowedTools`,
  `addDirs`, `maxBudgetUsd`, `maxTokens`, and their command-line equivalents `--tools`,
  `--disallowed-tools`, `--add-dir`, `--max-budget-usd`, `--max-tokens`, plus `--effort` and
  `--max-output-length`. `--claude-arg` forwards anything else to `claude` verbatim.
- The call to action is read from stdin when no positional one is given
- `assertSafeCallToAction()`, refusing a prompt starting with `-` before spawning: `claude` parses
  it as a flag and the run does nothing
- `linkAuth` launch option, symlinking the credential file into the ephemeral config directory
- `SessionBuilder.emitAssistant()` and `emitContext()`; `emitUser()` now records the last prompt,
  so the session epilogue is real; `commit()` takes an optional budget and warns on pathological
  serialized size
- Subscription usage introspection: `--usage` on the command line, `readUsage()` from
  `@agladysh/bare-claude/usage`. Reports per-window utilization, reset times and whether
  consumption is outrunning the clock. Costs no tokens.
- `dispose()` on the value returned by `spawnClaude`, removing the ephemeral Claude home directory
  it created
- Test suite (`bun test`) and GitHub Actions CI running typecheck, tests and a packaging check
- `CLAUDE.md` agent instructions, including the measured Claude Code behaviours this project
  depends on
- Documentation: authentication — a temporary config directory does not inherit the ambient login
  session, so an explicit `CLAUDE_CODE_OAUTH_TOKEN` is required for subscription use
- Documentation: exit status of the `bare-claude` command
- Real `--help` output, replacing the one-line placeholder

### Changed

- **`sandbox.failIfUnavailable` is now `true`.** A host without sandbox support fails loudly at
  startup instead of silently running unsandboxed — where `autoAllowBashIfSandboxed` also stops
  applying, leaving a headless run needing a permission nobody can grant. This matches what Claude
  Code's own programmatic sandbox path already forces. Escape hatch:
  `extraSettings: { sandbox: { failIfUnavailable: false } }`.
- **`extraSettings` is deep-merged last**, so it can now override anything Bare Claude derives,
  rather than only the three keys it happened to reach before. Note the inverted precedence:
  `extraSettings.env.X` now beats the flag-derived value, where it used to lose.
- **`spawnOptions.env` and `spawnOptions.cwd` are honoured** instead of silently discarded.
- **Every `displayClaudeEvent` guard in `events.ts` is now a content-block guard**
  (`isBashBlock`, `isReadBlock`, …). `isSynthetic`, `isAssistant`, `isThinking` and `isUserArray`
  are gone, subsumed by `isTextBlock`; `isUser` is `isUserText`, `isToolUse` is `isToolUseBlock`,
  and `isOtherToolUse` is `isAnyToolUseBlock`.
- Tool results render with a `>` prefix on every line, not `>` then `|`.
- `SessionBuilder`'s constructor takes a sixth optional argument, `effort`, defaulting to `'high'`.
- IDE integration is disabled through `CLAUDE_CODE_AUTO_CONNECT_IDE` and
  `CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL` rather than two settings keys that do not exist. Extension
  auto-install defaults to on in Claude Code's config store, so `noIntegrations` was not
  suppressing it.
- Runs now pass `--setting-sources user`. Project and local `.claude/settings*.json` were still
  being loaded into a session that is supposed to be bare.
- The ephemeral Claude home is kept, and its path reported, when a run fails or is inspected with
  `--verbose`/`--debug`; it is removed otherwise.
- The session markers Claude Code injects into its children (`CLAUDECODE`, `CLAUDE_CODE_*`,
  `CLAUDE_PID`, `CLAUDE_EFFORT`) are stripped from the inherited environment, so a run launched
  from inside Claude Code no longer reports its parent's session id and entrypoint. Authentication
  variables are untouched.

### Fixed

- Outside a Git working copy the CLI reports the directory and why a working copy is required,
  instead of the shell helper's "Failed with exit code 128" with git's own complaint above it.
- **No transcript was rendered at all for any run without preloaded files.** `Bun.file()` caches
  its stat, so the handle taken before the subprocess created the session file reported it missing
  forever and rendering bailed out. Runs using `--read` were unaffected, because those write the
  session file before spawning.
- A `TaskUpdate` call without `status` — a partial update — rendered as nothing
- Every documented `import` example named a package that does not exist: `bare-claude` rather than
  `@agladysh/bare-claude`
- Fabricated session records claimed a usage of one token. Claude Code reads the last assistant
  record's usage back on resume — a zero input-plus-cache total means "no measurement", anything
  nonzero is believed — so every preloaded run was telling the resumed session its context was one
  token, and feeding the same number to the auto-compaction threshold. Records now carry Claude
  Code's own zero-usage shape.
- Fabricated records now match real ones on key set: `session_id` on non-sidechain records,
  `effort` on assistant records, `message.diagnostics`, `leafUuid` on `last-prompt` (which resume
  uses to pick the conversation head), and `origin`/`promptSource` on typed prompts.
- Message and tool ids are Anthropic-shaped — `msg_`/`toolu_` plus 24 base62 characters. The
  previous base64url form could contain `-` and `_`, which no real id does.
- An assistant record mixing text with a tool call, or carrying two tool calls, rendered as
  nothing at all. Rendering now dispatches per content block. A corpus sweep of 101,984 records
  afterwards found no unrecognized block and no unrecognized `assistant` or `user` record.
- Thinking blocks that carry both readable text and a signature rendered as nothing (87 of 16,503).
- Known tool calls with unexpected input — a `TaskUpdate` without `status`, a `Read` whose input
  failed to parse — matched neither their own rule nor the catch-all, and rendered as nothing.
- Preloaded `--read` files are numbered `1<tab>line` the way real Read results are. They were
  0-based and space-padded, so every line number the model saw was off by one and Claude Code
  could not strip the prefix back off.
- `noMothership` no longer defaults to disabling attribution and telemetry when `launcher` is left
  unset. It tested the raw option rather than the resolved default, so omitting `launcher` behaved
  differently from passing `claude`.
- `disableBypassPermissionsMode` and `defaultMode` are written under `permissions`, where Claude
  Code reads them, with the former as the string `disable`. At the settings root both were unknown
  keys and were silently ignored.
- Synthetic session data ends with a newline, so the subprocess' first record is no longer
  concatenated onto the last preloaded one
- Preloaded events are marked with a `<bare-claude>` model instead of `<synthetic>`, which Claude
  Code reserves for API-error messages and which made preloaded tool calls render as raw JSON
- Transcript decoding no longer corrupts multi-byte characters split across chunk boundaries
- The transcript tail reports open and read errors instead of crashing the process, and no longer
  double-prints when the subprocess exits before the tail has started
- Truncated blocks no longer render more lines than they replace, and count them correctly
- Multi-block `Edit` and `Grep` events are joined instead of rendering a stray comma
- `--launcher` is validated at parse time instead of failing later inside `spawnClaude`
- User mistakes — a refused call to action, an unknown preset or launcher — are reported as a
  message and exit 1, instead of a raw stack trace. `--debug` still shows the trace.
- `SessionBuilder.emitBash()` is no longer `async` with nothing to await, so it chains like the
  other emitters
- Exit code of the `claude` subprocess is propagated instead of always reporting success
- Subprocess output is echoed to stderr on failure instead of being discarded, so a failed launch
  reports why
- The CLI no longer hangs when the subprocess exits without ever creating a session file
- Presets listed in `use` are merged left to right as documented; previously earlier presets
  overrode later ones and inherited arrays concatenated in reverse
- `extraSettings.env` is no longer silently discarded
- The ephemeral Claude home directory is created before the session file is written into it
- `--read` failures (missing or binary file) exit nonzero instead of reporting success
- `preset` subpath is exported from `package.json`
- Type of the tool name in the unrecognized-tool event shape

## [v0.8.6] - 2026-05-05

### Added
- Print resulting configuration when `--debug` flag is used

### Fixed
- Removed CLI option defaults (no change in semantics) that were preventing boolean CLI flags in presets from working

### Changed
- Refined bare-claude.yaml for better readability

## [v0.8.5] - 2026-05-05

### Added

- Сonfiguration file and presets
- `--print` flag to print Claude Code console output
- `--read` flag now supports Git pathspec patterns
- Documentation: mention the BYOLLM (Bring Your Own LLM) keyword
- Documentation: use `--print` with `--quiet` to get only the last message
- Documentation: documented some of the assumptions Bare Claude makes
- Documentation: corrected project name to "Bare Claude" (not "bare-claude")

### Fixed

- Assistant messages are no longer truncated in the transcript

## [v0.8.4] - 2026-05-05

### Added

- `--read` flag to pre-read files
- Rudimentary SessionBuilder to create synthetic Claude Code NDJSON session data
- Permission-mode event
- SessionEvent union type
- Documentation for global installation in README.md
- Documentation for displayClaudeEvent in README.md

### Changed

- Removed inconsistent Assistant prefix from tool call events
- Graduated src/{display,events}.ts from bin/bare-claude.ts

## [v0.8.3] - 2026-05-05

- Official first release
