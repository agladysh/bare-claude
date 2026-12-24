import { createHash } from 'node:crypto';
import { closeSync, fstatSync, ftruncateSync, openSync, readFileSync, writeSync, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { deepmerge } from 'deepmerge-ts';

// Relative, not by package name: the module is not in package.json `exports`,
// and a self-reference by name resolves through `exports` once installed.
import { cloneSessionSeed, type PublishedFile, type PublishedSeed } from './session-seed.ts';
import {
  hasCredential, readTokenFile, resolveTokenFile, tokenVariable
} from '@agladysh/bare-claude/token';

/**
 * Represents a JSON structure that can be either an object or array.
 */
export type JsonStructure = JsonObject | JsonArray

/**
 * Interface representing a JSON object with string keys and Json values.
 */
export interface JsonObject {
	[k: string]: Json
}

/**
 * Represents a JSON array containing Json values.
 */
export type JsonArray = Json[]

/**
 * Represents a JSON primitive value (string, boolean, number, or null).
 */
export type JsonPrimitive = string | boolean | number | null

/**
 * Represents any valid JSON value - either a structure (object/array) or primitive.
 */
export type Json = JsonStructure | JsonPrimitive

/**
 * Narrows an arbitrary value to a {@link JsonObject}.
 * @param v - The value to test
 * @returns True when `v` is a non-null, non-array object
 */
function isJsonObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deep-merges JSON objects left to right, so the rightmost argument wins.
 *
 * Objects merge key by key at every depth and arrays concatenate, which is the
 * `deepmerge-ts` behaviour `src/preset.ts` already relies on.
 * @param objects - The objects to merge, least significant first
 * @returns The merged object
 */
function mergeJson(...objects: JsonObject[]): JsonObject {
  const merged: unknown = deepmerge(...objects);
  if (!isJsonObject(merged)) {
    // Unreachable: deepmerge of plain objects is a plain object. Guarded
    // rather than cast, because the library's return type is not JsonObject.
    throw new Error('deep merge of JSON objects did not produce a JSON object');
  }
  return merged;
}

/**
 * Sanitizes a string for use as a filename by replacing non-alphanumeric characters with hyphens.
 * @param s - The string to sanitize
 * @returns A sanitized string safe for use as a filename
 */
function sanitizeForFilename(s: string) {
  return s.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Converts a file path to a filename suitable for filesystem use.
 * @param path - The file path to convert
 * @returns A sanitized filename, truncated with hash if too long
 */
function pathToFilename(path: string): string {
  const maxLength = 200;
  const filename = sanitizeForFilename(path);
  return filename.length <= maxLength
    ? filename
    : `${filename.slice(0, maxLength)}-${Bun.hash(path).toString(36)}`;
}

/**
 * Rejects call-to-action strings claude would misparse.
 *
 * Measured trap: a call to action starting with `-` is consumed by claude's
 * flag parser even after `--print`. On 2.1.220 that surfaces as
 * `error: unknown option` and exit 1 with empty stdout; older versions exited
 * 0 silently. Either way the run does nothing, so refuse it before spawning.
 * The workaround is to prefix the prompt, e.g. with `# `.
 * @param callToAction - The prompt about to be passed to `--print`
 */
export function assertSafeCallToAction(callToAction: string): void {
  if (callToAction.startsWith('-')) {
    throw new Error(
      'callToAction starts with "-" and claude would parse it as a flag, not a prompt. '
      + 'Prefix it, e.g. with "# ", to make it safe.'
    );
  }
}

/**
 * Markers Claude Code injects into processes it spawns, and reads back to
 * recognize itself as a child session. Inheriting them makes a bare run
 * believe it belongs to the session that launched it — it would report the
 * parent's session id and entrypoint. Auth variables are deliberately not in
 * this list: they are how a bare run authenticates.
 */
const parentSessionMarkers = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  // Observed 2026-11-27 in the environment of a Bash tool call under claude
  // 2.1.332: the parent's own inbox (socket and token), its attended flag, the
  // model and effort it gives its subagents, and its notes directory for
  // children. A spawned run is its own session, not the parent's subagent, and
  // with the socket and token it could speak as the parent.
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_SUBAGENT_EFFORT',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
];

/**
 * Claude Code's setting sources a run may load, as `--setting-sources` takes
 * them. `user` is the run's own `settings.json` in its ephemeral home, where
 * every switch of this library is written, so a run always loads it; `project`
 * and `local` are the cwd's `.claude/settings.json` and
 * `.claude/settings.local.json`, and with them its instruction files, skills,
 * subagents, hooks and `.mcp.json` (measured 2026-11-27 on 2.1.332: under
 * `user` alone none of these reached the run, and the project's deny rules did
 * not deny).
 */
export const settingSources = [ 'user', 'project', 'local' ] as const;

/** One of {@link settingSources}. */
export type SettingSource = typeof settingSources[number];

function isSettingSource(value: unknown): value is SettingSource {
  return typeof value === 'string' && settingSources.some(source => source === value);
}

/**
 * A named set of defaults for the run's kind. `worker` is the bare run:
 * instruction files, memory, skills, hooks, plugins, MCP, subagents and
 * compaction off. `root` is a session that works its project as an
 * interactive session there would: all of those on, permission mode `auto`.
 * Both load every setting source and leave effort to the configured default.
 * Options the caller gives win over the profile's.
 */
export type LaunchProfile = 'worker' | 'root';

function isLaunchProfile(value: unknown): value is LaunchProfile {
  return value === 'worker' || value === 'root';
}

/** What a {@link LaunchProfile} decides, unless the caller says otherwise. */
type ProfileDefaults = Pick<Required<LaunchOptions>,
  'permissionMode' | 'noInstructionFiles' | 'noMemory' | 'noSkills' | 'noHooks' | 'noPlugins'
  | 'noMcp' | 'noAgents' | 'noTasks' | 'noCompact'>;

const profileDefaults: Record<LaunchProfile, ProfileDefaults> = {
  worker: {
    permissionMode: 'auto',
    noInstructionFiles: true,
    noMemory: true,
    noSkills: true,
    noHooks: true,
    noPlugins: true,
    noMcp: true,
    noAgents: true,
    noTasks: false,
    noCompact: true,
  },
  root: {
    permissionMode: 'auto',
    noInstructionFiles: false,
    noMemory: false,
    noSkills: false,
    noHooks: false,
    noPlugins: false,
    noMcp: false,
    noAgents: false,
    noTasks: false,
    noCompact: false,
  },
};

/**
 * Available launcher types for spawning Claude processes.
 */
export const Launchers = {
  claude: 'claude',
  ollama: 'ollama',
} as const;

/**
 * Type representing all possible launcher values.
 */
export type Launchers = typeof Launchers;

/**
 * Type representing a single launcher key.
 */
export type Launcher = keyof Launchers;
/**
 * Operations that can be performed to modify the system prompt.
 */
type SystemPromptOp = 'appendString' | 'setString' | 'appendFile' | 'setFile';

function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

const nativeCredentialVariables = [
  'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
];
const nativeAuthVariables = [
  ...nativeCredentialVariables, 'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'ANTHROPIC_CONFIG_DIR',
];

/**
 * Who supplies the child's credential.
 *
 * - `'fallback'`: the caller's environment first; when it carries no
 *   credential, Bare Claude falls back to its own sources — the token file
 *   (see {@link LaunchOptions.tokenFile}) and, where `linkAuth` is on, the
 *   credential file it links into the ephemeral home.
 * - `'native-store'`: Claude Code reads and refreshes its own enrolled store,
 *   selected by {@link LaunchOptions.nativeStorePath}. Bare Claude reads no
 *   credential and performs no token fallback.
 * - `'caller'`: the caller owns authentication. Bare Claude reads no token
 *   file and links no credential file; the child authenticates with whatever
 *   the environment the caller built carries, or however the executable
 *   named by `claudePath` authenticates itself. A managed launcher that
 *   brings its own credential needs this: under `'fallback'` a token file
 *   would be put beside it whenever the environment lacks a credential.
 */
export type AuthMode = 'fallback' | 'caller' | 'native-store';

/** The {@link AuthMode} values, for checking one that came from untyped code. */
const authModes: readonly AuthMode[] = [ 'fallback', 'caller', 'native-store' ];

/** Narrows a value from untyped code, a JavaScript caller's for one, to an {@link AuthMode}. */
function isAuthMode(value: unknown): value is AuthMode {
  return authModes.some(mode => mode === value);
}

/**
 * What a session id may look like. It names the journal file
 * (`<sessionId>.jsonl`) inside the Claude home, so a separator or a leading
 * dot would place that file somewhere else: one leading letter or digit, then
 * letters, digits, `.`, `_` or `-`, 128 characters at most. Claude Code's own
 * ids are UUIDs, which match. Whether Claude Code accepts a non-UUID id for
 * `--resume` is not checked here.
 */
export const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * A prior session continued from memory. `value` is written whole as the new
 * run's journal: the caller has already allocated those bytes, and this route
 * spends them once more on disk.
 */
export interface InMemorySessionSeed {
  /** Session id the run resumes (`--resume`). */
  sessionId: string,

  /** The journal, in Claude Code's JSONL format. */
  value: string,
}

/**
 * A prior session continued from a journal file the caller keeps. The new
 * run's journal is a copy-on-write clone of it on the same filesystem; the
 * source is never written, and there is no byte-copy fallback. See
 * `src/session-seed.ts` for every refusal.
 */
export interface FileSessionSeed {
  /** Session id the run resumes (`--resume`). */
  sessionId: string,

  /** The prior journal: a regular, single-link file, not a symbolic link. */
  sourcePath: string,

  /** Lowercase SHA-256 hex digest the source must still have, when recorded. */
  sourceSha256?: string,
}

/** A prior session to continue: from memory, or from a journal file. */
export type SessionSeed = InMemorySessionSeed | FileSessionSeed;

/**
 * Why an output schema was refused, before anything was created or spawned:
 *
 * - `unreadable`: the file could not be read, or no file was named.
 * - `not-json`: its bytes are not UTF-8 JSON text. A byte order mark is not
 *   stripped, so a file that begins with one is refused here.
 * - `not-an-object`: it is JSON, but not a JSON object. Whether it is a valid
 *   JSON Schema is Claude Code's to judge.
 * - `conflicting-arg`: `extraArgs` also carries `--json-schema`, so the run
 *   would be given two schemas.
 */
export type OutputSchemaRefusal = 'unreadable' | 'not-json' | 'not-an-object' | 'conflicting-arg';

/** The error {@link readOutputSchema} and {@link LaunchConfig} refuse an output schema with. */
export class OutputSchemaFileError extends Error {
  /** Which refusal this is. */
  readonly reason: OutputSchemaRefusal;

  /** The schema file, absolute; null when no usable path was given. */
  readonly file: string | null;

  /**
   * @param reason - Which refusal this is
   * @param file - The schema file, absolute, or null
   * @param message - What was refused and why
   * @param options - The underlying error, when there is one
   */
  constructor(reason: OutputSchemaRefusal, file: string | null, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OutputSchemaFileError';
    this.reason = reason;
    this.file = file;
  }
}

/**
 * An output schema as read from its file, for `claude --json-schema`. The
 * text goes to Claude Code exactly as read; `bytes` and `sha256` are of those
 * bytes.
 */
export interface OutputSchema {
  /** The file, absolute. */
  file: string,

  /** The file's text, verbatim. */
  text: string,

  bytes: number,

  /** Lowercase SHA-256 hex digest of the file's bytes. */
  sha256: string,
}

/**
 * Reads an output schema file, refusing what Claude Code must not be given:
 * a file that cannot be read, is not UTF-8 JSON, or is not a JSON object.
 * Nothing about it is checked beyond that, and nothing is added to it.
 * @param file - The schema file; relative to this process's cwd
 * @returns The schema, its text verbatim
 * @throws {@link OutputSchemaFileError} with the reason
 */
export function readOutputSchema(file: string): OutputSchema {
  if (typeof file !== 'string' || file === '' || file.includes('\0')) {
    throw new OutputSchemaFileError('unreadable', null, `output schema file must be a path, got ${JSON.stringify(file)}`);
  }
  const absolute = path.resolve(file);
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(absolute);
  } catch (error) {
    throw new OutputSchemaFileError('unreadable', absolute,
      `output schema file ${absolute} cannot be read (${errorCode(error) ?? 'unknown error'})`, { cause: error });
  }
  let text: string;
  try {
    // Fatal and BOM-preserving, so the text re-encodes to exactly these bytes.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new OutputSchemaFileError('not-json', absolute, `output schema file ${absolute} is not UTF-8 text`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OutputSchemaFileError('not-json', absolute, `output schema file ${absolute} is not one JSON document`, { cause: error });
  }
  if (!isJsonObject(parsed)) {
    throw new OutputSchemaFileError('not-an-object', absolute, `output schema file ${absolute} is not a JSON object`);
  }
  return { file: absolute, text, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Whether a forwarded argument is Claude Code's own `--json-schema`, in either spelling. */
function isJsonSchemaArg(arg: string): boolean {
  return arg === '--json-schema' || arg.startsWith('--json-schema=');
}

// TODO: Support worktrees.
/**
 * Options for launching a Claude subprocess.
 */
export interface LaunchOptions {
  /**
   * Working directory for the Claude process, resolved to an absolute,
   * physical path (see {@link physicalCwd}); it must exist. Defaults to
   * process.cwd().
   */
  cwd?: string | null,

  /**
   * Claude home directory (`CLAUDE_CONFIG_DIR`) for the run, owned by the
   * caller: resolved to an absolute path, created when missing, and never
   * removed by this library, whether the run succeeds, fails or is
   * interrupted. Its `settings.json` is replaced on every spawn. Nothing here
   * stops two runs sharing a home; keeping to one live run per home is the
   * caller's. If not provided, a temporary directory is created, and
   * `dispose()` removes it.
   */
  ephemeralClaudeHomePath?: string | null,

  /**
   * A prior session to continue under its own session id, which must match
   * {@link sessionIdPattern}. Either route refuses to replace a journal
   * already at the destination, which can only happen in a caller-supplied
   * home.
   */
  customSessionData?: null | SessionSeed,

  /**
   * Launcher to use for spawning Claude. Defaults to 'claude'.
   */
  launcher?: Launcher,

  /**
   * Path to the Claude Code executable. Defaults to `claude` on `PATH`.
   * Only affects the `claude` launcher's own argv[0] — the `ollama` launcher
   * spawns `ollama`, and the `claude` in its argv names what `ollama launch`
   * runs, not a filesystem path, so this option does not reach it.
   */
  claudePath?: string,

  /**
   * Model to use for Claude. Defaults to null (uses Claude's default).
   */
  model?: null | string,

  /**
   * The kind of run, which sets the defaults of `permissionMode` and the
   * `no*` capability switches; see {@link LaunchProfile}. Defaults to
   * 'worker'. Any of those options given explicitly wins over the profile.
   */
  profile?: LaunchProfile,

  /**
   * Effort level for Claude, passed as `--effort` and written as
   * `effortLevel` in the run's settings only when given. Defaults to null:
   * neither is written, and the effort Claude Code is otherwise configured
   * with applies.
   */
  effortLevel?: null | string,

  /**
   * Permission mode for Claude. Defaults to 'auto' under both profiles.
   */
  permissionMode?: string,

  /**
   * Setting sources the run loads, as passed to `--setting-sources`; see
   * {@link settingSources}. Must include `user`, which holds this library's
   * own settings, and name each source at most once. Defaults to all three:
   * the cwd's project and local settings apply, deny rules included.
   */
  settingSources?: SettingSource[],

  /**
   * Configuration for modifying the system prompt.
   */
  changeSystemPrompt?: null | { type: SystemPromptOp, value: string },

  /**
   * Whether to disable instruction files. Defaults to true, false under the
   * root profile.
   */
  noInstructionFiles?: boolean,

  /**
   * Whether to disable memory. Defaults to true, false under the root profile.
   */
  noMemory?: boolean,

  /**
   * Whether to disable skills. Defaults to true, false under the root profile.
   */
  noSkills?: boolean,

  /**
   * Whether to disable hooks. Defaults to true, false under the root profile.
   */
  noHooks?: boolean,

  /**
   * Whether to disable plugins. Defaults to true, false under the root profile.
   */
  noPlugins?: boolean,

  /**
   * Whether to disable MCP. Defaults to true, false under the root profile.
   */
  noMcp?: boolean,

  /**
   * Whether to disable agents. Defaults to true, false under the root profile.
   */
  noAgents?: boolean,

  /**
   * Whether to disable tasks. Defaults to false under both profiles.
   */
  noTasks?: boolean,

  /**
   * Whether to disable compact. Defaults to true, false under the root profile.
   */
  noCompact?: boolean,

  /**
   * Whether to disable integrations. Defaults to true.
   */
  noIntegrations?: boolean,

  /**
   * Whether to disable housekeeping. Defaults to true.
   */
  noHousekeeping?: boolean,

  /**
   * Whether to disable the Bash tool's per-command changed-file diff by
   * writing `CLAUDE_CODE_BASH_EDIT_DIFF=0` into the settings `env`. Defaults
   * to true. Claude reads that variable before any `bashEditDiffEnabled`
   * setting, so while it is set a caller's `bashEditDiffEnabled: true` does
   * not re-enable the diff. False only omits the variable: a caller's
   * `bashEditDiffEnabled: false` (or policy) still disables the diff, and
   * otherwise Claude's own default applies.
   */
  noBashEditDiff?: boolean,

  /**
   * Whether to disable calling the mothership.
   * Defaults to false when launcher is claude, true otherwise.
   */
  noMothership?: boolean,

  /**
   * Whether to drop the inherited process environment. Defaults to false.
   * When false, everything is inherited except the parent-session markers,
   * credentials included. When true, nothing is, credentials included:
   * only `spawnOptions.env` and `extraEnv` reach the child. Neither setting
   * governs the token file — under `auth: 'fallback'` it is still read when
   * the resulting environment has no credential, from the default location
   * under `os.homedir()` if `HOME` is absent. `auth: 'caller'` is what turns
   * that off; `auth: 'native-store'` also disables token lookup.
   */
  noProcessEnv?: boolean,

  /**
   * Who supplies the child's credential; see {@link AuthMode}. Defaults to
   * `'fallback'`. `'caller'` cannot be combined with `linkAuth: true` or a
   * `tokenFile`: each would name a credential source the caller just
   * declared it owns.
   */
  auth?: AuthMode,

  /**
   * Absolute directory of an already enrolled Claude Code native credential
   * store. Required only with `auth: 'native-store'`. Sets
   * `CLAUDE_SECURESTORAGE_CONFIG_DIR` to this path and `ANTHROPIC_CONFIG_DIR`
   * to its `anthropic-profile` child; the ephemeral `CLAUDE_CONFIG_DIR` stays
   * separate. No directory, login or credential layout is inspected/created.
   * Missing login and refresh are Claude Code's responsibility. Token/API-key
   * environment variables, `tokenFile` and `linkAuth: true` are refused.
   */
  nativeStorePath?: string | null,

  /**
   * Whether to symlink the credential file from the real Claude config dir into
   * the ephemeral home, so a bare run keeps the subscription session. Only the
   * credential file is linked, never `.claude.json`, so the child cannot
   * clobber the real config, and a token refresh writes back through the link.
   * The real config dir is this process's `CLAUDE_CONFIG_DIR`, else
   * `~/.claude`.
   *
   * Platform note: this only helps where Claude Code keeps credentials in a
   * file. On macOS they live in the login keychain and there is nothing to
   * link. Use a token or an explicitly enrolled native store there. Defaults
   * to true under `auth: 'fallback'` and false under the other modes.
   */
  linkAuth?: boolean,

  /**
   * File holding the subscription token, bare and alone, read into the
   * child's `CLAUDE_CODE_OAUTH_TOKEN` at spawn time when the child's
   * environment carries neither that variable nor an alternate credential
   * (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`), and only for the `claude`
   * launcher under `auth: 'fallback'`. Null (the default) resolves it:
   * `BARE_CLAUDE_TOKEN_FILE` from the child's environment, then
   * `$XDG_CONFIG_HOME/bare-claude/oauth`, then `~/.config/bare-claude/oauth`.
   * Null does not disable the lookup; `auth: 'caller'` does. A missing file is
   * fine; an empty or unreadable one is an error. The value is never surfaced
   * anywhere.
   */
  tokenFile?: string | null,

  /**
   * Tools the run may use, as passed to `--tools`. An empty array disables all
   * tools. Note that `--allowedTools ''` does *not*: it fails open, and the
   * model still reaches the filesystem. Defaults to null (Claude's default set).
   */
  tools?: null | string[],

  /**
   * Tools the run may not use, as passed to `--disallowed-tools`.
   * `['*']` blocks everything. Defaults to null.
   */
  disallowedTools?: null | string[],

  /**
   * Extra directories the run may reach, as passed to `--add-dir`. A headless
   * run cannot read outside its cwd without these.
   */
  addDirs?: string[],

  /**
   * Passed to `claude` as `--max-budget-usd`, Claude Code's own limit in US
   * dollars. What Claude Code does when a run reaches it is not measured
   * here. Defaults to null, which passes nothing.
   */
  maxBudgetUsd?: null | number,

  /**
   * Set as `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in the settings `env`, the variable
   * Claude Code reads for the tokens the model may generate in one response.
   * Distinct from `maxOutputLength`, which concerns *tool* output going into
   * context. What Claude Code does when a response reaches it is not measured
   * here. Defaults to null, which sets nothing.
   */
  maxTokens?: null | number,

  /**
   * Set as `BASH_MAX_OUTPUT_LENGTH`, `TASK_MAX_OUTPUT_LENGTH` and
   * `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` in the settings `env`, all to
   * this one number. What Claude Code does with output beyond them is not
   * examined here. Defaults to null, which sets none of them.
   */
  maxOutputLength?: null | number,

  /**
   * A JSON Schema file the run's final answer must satisfy: the meaning
   * bare-codex gives its `--output-schema`. Read by {@link LaunchConfig},
   * before anything is created or spawned; it must be UTF-8 JSON text whose
   * value is an object. Its text, verbatim, is passed as
   * `claude --json-schema <text>`, and Claude Code enforces it. Bare Claude
   * adds nothing to the prompt and does not validate the answer again. A
   * missing or unparsable file, and `--json-schema` also in `extraArgs`, are
   * refused with an {@link OutputSchemaFileError}.
   *
   * Native reports how the schema fared in its result object, which only
   * `--output-format json` writes to stdout: pass that in `extraArgs` to read
   * it, with `readResult` from `@agladysh/bare-claude/outcome`, as a
   * `OutputSchemaOutcome`. Nothing here sets an output format. Defaults to null,
   * which passes no schema.
   */
  outputSchemaFile?: null | string,

  /**
   * Additional environment variables for the Claude *process*. Distinct from
   * `extraSettings.env`, which Claude Code applies to itself after startup.
   * See {@link spawnClaude} for where this sits in the environment precedence.
   */
  extraEnv?: Record<string, string>,

  /**
   * Additional command-line arguments to pass to Claude. Appended after every
   * flag this library derives and before the trailing `--print`.
   */
  extraArgs?: string[],

  /**
   * Additional settings deep-merged into Claude's `settings.json`, applied
   * last so a caller can override anything {@link buildSettings} derives —
   * including nested keys such as `permissions.defaultMode`, `sandbox.enabled`
   * and individual entries of the `env` block. Objects merge key by key at
   * every depth and arrays concatenate; there is no way to delete a key this
   * library writes, only to give it another value.
   */
  extraSettings?: JsonObject,

  /**
   * The call-to-action prompt to send to Claude.
   */
  callToAction: string
}

/**
 * A fully resolved {@link LaunchOptions}: every field present, every default
 * applied, and the output schema file read. This is the sole input to
 * {@link buildArgv}, {@link buildEnv} and {@link buildSettings}, so those
 * three never have to re-derive a default or touch a file.
 */
export type LaunchConfig = Required<LaunchOptions> & {
  /** `outputSchemaFile` as read; null when there is none. */
  outputSchema: OutputSchema | null,
};

/**
 * Converts LaunchOptions to a fully resolved LaunchConfig by applying defaults.
 * @param o - The launch options to convert
 * @returns A LaunchConfig with all fields resolved to non-optional values
 * @throws When `auth` is not a declared AuthMode; when native store selection
 *   is missing, relative or combined with another authentication source; when
 *   `auth: 'caller'` is combined with a credential source of Bare Claude's
 *   own, `linkAuth: true` or a `tokenFile`; when a session seed's
 *   `sessionId` does not match {@link sessionIdPattern}; and, as an
 *   {@link OutputSchemaFileError}, when `outputSchemaFile` cannot be read, is not
 *   a JSON object, or comes with `--json-schema` in `extraArgs`. The schema
 *   file is the only file this reads.
 */
export function LaunchConfig(o: LaunchOptions): LaunchConfig {
  // Checked at run time because a JavaScript caller is not held to the type,
  // and an unknown mode would otherwise turn every fallback off unannounced.
  // Only an absent mode defaults: `??` would also let a null through.
  const requested: unknown = o.auth === undefined ? 'fallback' : o.auth;
  if (!isAuthMode(requested)) {
    throw new Error(`auth must be "fallback", "caller" or "native-store", got ${JSON.stringify(requested)}`);
  }
  const auth = requested;

  const requestedProfile: unknown = o.profile === undefined ? 'worker' : o.profile;
  if (!isLaunchProfile(requestedProfile)) {
    throw new Error(`profile must be "worker" or "root", got ${JSON.stringify(requestedProfile)}`);
  }
  const profile = requestedProfile;
  const defaults = profileDefaults[profile];

  const sources: unknown = o.settingSources ?? settingSources;
  if (!Array.isArray(sources) || !sources.every(isSettingSource) || !sources.includes('user')
    || new Set(sources).size !== sources.length) {
    throw new Error(
      `settingSources must name "user" and any of "project" and "local", each once, got ${JSON.stringify(sources)}: `
      + 'the user tier is the run\'s own settings.json, where every switch of this library is written'
    );
  }

  const sessionId: unknown = o.customSessionData?.sessionId;
  if (o.customSessionData !== undefined && o.customSessionData !== null
    && (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId))) {
    throw new Error(
      `customSessionData.sessionId ${JSON.stringify(sessionId)} cannot name a journal file: `
      + 'it must be a letter or digit followed by letters, digits, ".", "_" or "-", 128 characters at most'
    );
  }

  if (auth === 'caller' || auth === 'native-store') {
    if (o.linkAuth === true) {
      throw new Error(`auth "${auth}" cannot also take linkAuth`);
    }
    if (o.tokenFile !== undefined && o.tokenFile !== null && o.tokenFile !== '') {
      throw new Error(`auth "${auth}" cannot also take a tokenFile`);
    }
  }

  const store: unknown = o.nativeStorePath ?? null;
  if (auth === 'native-store') {
    if (typeof store !== 'string' || store.trim() === '' || store.includes('\0') || !path.isAbsolute(store)) {
      throw new Error('auth "native-store" requires an absolute nativeStorePath');
    }
    if ((o.launcher ?? 'claude') !== 'claude') {
      throw new Error('auth "native-store" requires the claude launcher');
    }
    if (o.ephemeralClaudeHomePath !== undefined && o.ephemeralClaudeHomePath !== null
      && o.ephemeralClaudeHomePath !== '') {
      const home = path.resolve(o.ephemeralClaudeHomePath);
      if (containsPath(store, home) || containsPath(home, store)) {
        throw new Error('nativeStorePath and ephemeralClaudeHomePath must be separate directories, neither inside the other');
      }
    }
    const settingsEnv = o.extraSettings?.env;
    if (isJsonObject(settingsEnv) && nativeAuthVariables.some(name => name in settingsEnv)) {
      throw new Error('auth "native-store" cannot take authentication variables in extraSettings.env');
    }
    if (o.extraSettings?.apiKeyHelper !== undefined) {
      throw new Error('auth "native-store" cannot also take extraSettings.apiKeyHelper');
    }
  } else if (store !== null) {
    throw new Error('nativeStorePath requires auth "native-store"');
  }

  // Two schemas, or one native would never see, must not reach a run: the
  // conflict is refused before the file is even read.
  const schemaFile: unknown = o.outputSchemaFile ?? null;
  if (schemaFile !== null && typeof schemaFile !== 'string') {
    throw new OutputSchemaFileError('unreadable', null, `outputSchemaFile must be a path, got ${JSON.stringify(schemaFile)}`);
  }
  if (schemaFile !== null && (o.extraArgs ?? []).some(isJsonSchemaArg)) {
    throw new OutputSchemaFileError('conflicting-arg', path.resolve(schemaFile),
      'outputSchemaFile cannot be combined with --json-schema in extraArgs: the run would be given two schemas');
  }
  const outputSchema = schemaFile === null ? null : readOutputSchema(schemaFile);

  return {
    cwd: o.cwd ?? null,
    ephemeralClaudeHomePath: o.ephemeralClaudeHomePath ?? null,
    customSessionData: o.customSessionData ?? null,
    launcher: o.launcher ?? 'claude',
    claudePath: o.claudePath ?? 'claude',
    model: o.model ?? null,
    profile,
    effortLevel: o.effortLevel ?? null,
    permissionMode: o.permissionMode ?? defaults.permissionMode,
    settingSources: [ ...sources ],
    changeSystemPrompt: o.changeSystemPrompt ?? null,
    noInstructionFiles: o.noInstructionFiles ?? defaults.noInstructionFiles,
    noMemory: o.noMemory ?? defaults.noMemory,
    noSkills: o.noSkills ?? defaults.noSkills,
    noHooks: o.noHooks ?? defaults.noHooks,
    noPlugins: o.noPlugins ?? defaults.noPlugins,
    noMcp: o.noMcp ?? defaults.noMcp,
    noAgents: o.noAgents ?? defaults.noAgents,
    noTasks: o.noTasks ?? defaults.noTasks,
    noCompact: o.noCompact ?? defaults.noCompact,
    noIntegrations: o.noIntegrations ?? true,
    noHousekeeping: o.noHousekeeping ?? true,
    noBashEditDiff: o.noBashEditDiff ?? true,
    // Branches on the resolved launcher, not the raw option: omitting
    // `launcher` means `claude`, and must behave like passing it.
    noMothership: o.noMothership ?? ((o.launcher ?? 'claude') !== 'claude'),
    noProcessEnv: o.noProcessEnv ?? false,
    auth,
    linkAuth: o.linkAuth ?? auth === 'fallback',
    tokenFile: o.tokenFile ?? null,
    nativeStorePath: typeof store === 'string' ? path.normalize(store) : null,
    tools: o.tools ?? null,
    disallowedTools: o.disallowedTools ?? null,
    addDirs: o.addDirs ?? [],
    maxBudgetUsd: o.maxBudgetUsd ?? null,
    maxTokens: o.maxTokens ?? null,
    maxOutputLength: o.maxOutputLength ?? null,
    outputSchemaFile: outputSchema?.file ?? null,
    outputSchema,
    extraEnv: o.extraEnv ?? {},
    extraArgs: o.extraArgs ?? [],
    extraSettings: o.extraSettings ?? {},
    callToAction: o.callToAction,
  };
}

/**
 * Flags for each way of changing the system prompt. `--system-prompt` replaces
 * the built-in prompt; note that it does *not* suppress CLAUDE.md discovery,
 * which is what `noInstructionFiles` is for.
 */
const systemPromptFlags: Record<SystemPromptOp, string> = {
  'appendString': '--append-system-prompt',
  'appendFile': '--append-system-prompt-file',
  'setString': '--system-prompt',
  'setFile': '--system-prompt-file',
};

/**
 * Builds the complete command vector for a launch, `argv[0]` included.
 *
 * Pure: no filesystem, no clock, no environment. Every ordering constraint the
 * CLI imposes lives here, and one of them is load-bearing — `--print` and its
 * prompt are always the last two elements, because a flag after `--print` is
 * measured to be swallowed by the parser rather than treated as the prompt.
 * `extraArgs` is therefore appended just before them.
 * @param config - The resolved launch configuration
 * @param sessionId - The session id to run under; for a resumed run this is
 *   `customSessionData.sessionId`
 * @returns The command vector to hand to `Bun.spawn`
 * @throws If `config.launcher` is not a known launcher
 */
export function buildArgv(config: LaunchConfig, sessionId: string): string[] {
  if (!(config.launcher in Launchers)) {
    throw new Error(
      `Unknown launcher "${config.launcher}", known launchers are ${Object.keys(Launchers).join(', ')}`
    );
  }

  const modelFlag = config.model ? [ '--model', config.model ] : [];
  const launcherArgv: Record<Launcher, string[]> = {
    claude: [ config.claudePath, ...modelFlag ],
    // `claude` here is not a path: it is the target name `ollama launch`
    // takes, unrelated to config.claudePath, which only ever names a
    // filesystem executable. See the LaunchOptions.claudePath TSDoc.
    ollama: [ 'ollama', 'launch', 'claude', ...modelFlag, '--yes', '--' ],
  };

  const argv: string[] = [ ...launcherArgv[config.launcher] ];

  // A resumed session must be named with --resume; --session-id would ask for
  // a fresh one and collide with the transcript already on disk.
  argv.push(config.customSessionData ? '--resume' : '--session-id', sessionId);

  // Not given, not forced: the effort Claude Code is configured with applies.
  if (config.effortLevel !== null) {
    argv.push('--effort', config.effortLevel);
  }
  argv.push('--permission-mode', config.permissionMode);

  // `user` is the ephemeral home's own settings.json and always present;
  // `project` and `local` bring in the cwd's configuration, deny rules
  // included (see settingSources).
  argv.push('--setting-sources', config.settingSources.join(','));

  if (config.changeSystemPrompt) {
    argv.push(systemPromptFlags[config.changeSystemPrompt.type], config.changeSystemPrompt.value);
  }

  // TODO: This still feeds model a ton of skills
  if (config.noSkills) {
    argv.push('--disable-slash-commands');
  }

  if (config.noIntegrations) {
    // The only part of noIntegrations that is a CLI flag; the IDE half is env
    // vars, see buildSettings. Verified 2026-07-26 on 2.1.220: `--no-chrome`
    // parses, and an invented `--no-zzzchrome` is rejected with
    // `error: unknown option` plus a "Did you mean --no-chrome?" suggestion.
    argv.push('--no-chrome');
  }

  if (config.tools !== null) {
    // '' is the documented way to say "no tools"; an empty array must not
    // become a missing argument, which would swallow the next flag.
    argv.push('--tools', config.tools.join(','));
  }

  if (config.disallowedTools !== null) {
    argv.push('--disallowed-tools', config.disallowedTools.join(','));
  }

  for (const dir of config.addDirs) {
    argv.push('--add-dir', dir);
  }

  if (config.maxBudgetUsd !== null) {
    argv.push('--max-budget-usd', String(config.maxBudgetUsd));
  }

  // Claude Code 2.1.328 takes the schema inline, as JSON text, not as a path
  // (`claude --help`, 2026-11-22). The file's text goes verbatim.
  if (config.outputSchema !== null) {
    argv.push('--json-schema', config.outputSchema.text);
  }

  argv.push(...config.extraArgs);

  // Measured (thai/oracle-runtime): --print must be the last flag before the
  // prompt text. Nothing may be appended after these two.
  argv.push('--print', config.callToAction);

  return argv;
}

/**
 * Inputs {@link buildEnv} needs that are not part of a {@link LaunchConfig}.
 */
export interface EnvContext {
  /**
   * Ephemeral `CLAUDE_CONFIG_DIR` for the run. Forced into the result last and
   * cannot be overridden: redirecting the config dir is what makes a run bare.
   */
  ephemeralClaudeHomePath: string,

  /**
   * Ambient environment to inherit, minus {@link parentSessionMarkers}.
   * Defaults to `process.env`. Ignored entirely when `noProcessEnv` is set.
   * Pass an explicit value to keep the call pure.
   */
  processEnv?: Record<string, string | undefined>,

  /**
   * The caller's `spawnOptions.env`, layered above the inherited environment
   * and below `extraEnv`. Taken as given — parent-session markers are not
   * stripped from it, since a caller naming one means it.
   */
  spawnEnv?: Record<string, string | undefined>,
}

/**
 * Builds the environment of the Claude *process*.
 *
 * Distinct from the `env` block {@link buildSettings} writes into
 * `settings.json`: this one is what the child is exec'd with, that one is what
 * Claude Code applies to itself once it has read its settings.
 *
 * Layered, later wins: inherited process environment (unless `noProcessEnv`,
 * and always minus the parent-session markers), then `spawnEnv`, then
 * `extraEnv`, then `CLAUDE_CONFIG_DIR`. Native-store selection also forces its
 * two path variables and rejects conflicting token/API-key variables.
 * @param config - The resolved launch configuration
 * @param context - Run-specific values the config does not carry
 * @returns The environment to spawn the child with
 */
export function buildEnv(
  config: LaunchConfig,
  context: EnvContext
): Record<string, string | undefined> {
  const inherited: Record<string, string | undefined> = {};
  if (!config.noProcessEnv) {
    Object.assign(inherited, context.processEnv ?? process.env);
    for (const marker of parentSessionMarkers) {
      delete inherited[marker];
    }
  }

  const env: Record<string, string | undefined> = {
    ...inherited,
    ...context.spawnEnv,
    ...config.extraEnv,
    CLAUDE_CONFIG_DIR: context.ephemeralClaudeHomePath,
  };
  if (config.auth === 'native-store') {
    const conflict = nativeCredentialVariables.find(name => (env[name] ?? '') !== '');
    if (conflict !== undefined) {
      throw new Error(`auth "native-store" conflicts with ${conflict}; remove it or choose another auth mode`);
    }
    if (config.nativeStorePath === null) {
      throw new Error('auth "native-store" requires nativeStorePath');
    }
    env.CLAUDE_SECURESTORAGE_CONFIG_DIR = config.nativeStorePath;
    env.ANTHROPIC_CONFIG_DIR = path.join(config.nativeStorePath, 'anthropic-profile');
  }
  return env;
}

/**
 * Builds the `settings.json` written into the ephemeral Claude home.
 *
 * Pure: no filesystem, no clock, no environment. Claude Code ignores unknown
 * settings keys silently, so nesting matters more than it looks — every key
 * here is present in `https://json.schemastore.org/claude-code-settings.json`,
 * and that property must hold for anything added later. The one exception is
 * `syncClaudeAiSkills`: absent from schemastore on 2026-10-20, but present in
 * the settings schema of the installed claude 2.1.291 through 2.1.304, and no
 * other route reaches the same switch.
 *
 * `extraSettings` is deep-merged last and therefore wins over everything
 * below, including the `env` block.
 * @param config - The resolved launch configuration
 * @returns The settings object, ready to serialize
 */
export function buildSettings(config: LaunchConfig): JsonObject {
  const env: JsonObject = {
    CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1', // Less confusing for models.
  };

  const settings: JsonObject = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',

    // TODO: Shouldn't we have flags for these too?
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      // Verified 2026-07-26 against the settings schema and claude 2.1.220:
      // `failIfUnavailable` defaults to false, which means a host missing the
      // sandbox dependencies only logs a warning and then runs commands
      // *unsandboxed*. `autoAllowBashIfSandboxed` explicitly "only applies to
      // commands that will run sandboxed", so it evaporates in that case and
      // every Bash call falls back to a permission decision that headless
      // `--print` cannot prompt for. Failing at startup is the honest
      // outcome; Claude Code's own programmatic sandbox option does the same,
      // defaulting failIfUnavailable to true whenever enabled is true.
      failIfUnavailable: true,
    },
  };

  if (config.model) {
    settings.model = config.model;
  }

  if (config.effortLevel !== null) {
    settings.effortLevel = config.effortLevel;
  }

  // Both of these live under `permissions`, and disableBypassPermissionsMode
  // is the string 'disable', not a boolean. At the settings root they are
  // unknown keys, which Claude Code drops without a word.
  // A run that asks for bypass must not also be told that bypass is disabled;
  // extraSettings can still say so.
  settings.permissions = {
    defaultMode: config.permissionMode,
    ...(config.permissionMode === 'bypassPermissions' ? {} : { disableBypassPermissionsMode: 'disable' }),
  };

  if (config.noInstructionFiles) {
    env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  }

  if (config.noMemory) {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  }

  if (config.noSkills) {
    env.CLAUDE_CODE_DISABLE_CRON = '1';
    env.CLAUDE_CODE_DISABLE_POLICY_SKILLS = '1';
    // Read from claude 2.1.304 on 2026-10-20. `--disable-slash-commands` hides
    // skills from the run but does not gate claude.ai skill sync: a run signed
    // in with a Claude account still downloads every skill enabled on claude.ai
    // into `<home>/skills/synced/` at startup and re-syncs while it runs, so
    // each retained ephemeral home kept its own copy. Only a settings tier
    // holding `syncClaudeAiSkills: false` vetoes the sync (this file is the user
    // tier); no environment variable turns it off, and only false is honored.
    settings.syncClaudeAiSkills = false;
  }

  if (config.noHooks) {
    settings.disableAllHooks = true;
  }

  if (config.noPlugins) {
    settings.enabledPlugins = {};
  }

  if (config.noMcp) {
    settings.enableAllProjectMcpServers = false;
    settings.enabledMcpjsonServers = [];
    env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  }

  if (config.noAgents) {
    env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS = '1';
  }

  if (config.noTasks) {
    env.CLAUDE_CODE_ENABLE_TASKS = '0';
  }

  if (config.noCompact) {
    env.DISABLE_COMPACT = '1';
  }

  if (config.noIntegrations) {
    settings.disableDeepLinkRegistration = 'disable';
    // The IDE toggles are *not* settings keys. Verified 2026-07-26 against
    // 2.1.220: `autoConnectIde` and `autoInstallIdeExtension` are absent from
    // the settings schema and are read out of the global config store
    // (`.claude.json`, written by the /config panel), where they default to
    // false and true respectively. Writing them into settings.json did
    // nothing, and left extension auto-install on. These two env vars are the
    // documented route and are the values Claude Code actually checks:
    // auto-connect short-circuits on CLAUDE_CODE_AUTO_CONNECT_IDE === false,
    // and auto-install is skipped when CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL is
    // one of 1/true/yes/on.
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = 'false';
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = '1';
  }

  if (config.noHousekeeping) {
    settings.cleanupPeriodDays = 99999;
    env.DISABLE_AUTOUPDATER = '1';
    env.DISABLE_INSTALLATION_CHECKS = '1';
  }

  if (config.noBashEditDiff) {
    // Read from claude 2.1.280 on 2026-09-23 (functions U2t, qGr, X2t). When
    // the diff is enabled (by default only in `auto` and `bypassPermissions`
    // modes, behind a server-side cohort flag), each process keeps one private
    // Git store per repository it runs Bash in, under
    // `$TMPDIR/claude-<uid>/bash-edit-diff/<session>-<repo>-<random>/`. The
    // store is seeded from a copy of the repository index and updated around
    // every Bash command. Where that baseline cannot be created (observed: one
    // tracked path containing a TAB failed the index validation), the store
    // re-hashes every tracked file into new loose objects and is abandoned.
    // The reason was not recorded; a time limit is the inferred cause. A second
    // store is made, and the process stops after two failures. Abandoned
    // stores remain until Claude's own sweep removes those older than
    // min(cleanupPeriodDays, 2) days. Headless runs on one repository
    // accumulated tens of gigabytes. The diff is also cohort-dependent,
    // which makes a run less reproducible.
    //
    // The `bashEditDiffEnabled: false` settings key has the same effect but is
    // not in the schemastore schema yet, and this variable is checked before
    // it (a tri-state: 0/false/no/off), so the variable is the route used.
    env.CLAUDE_CODE_BASH_EDIT_DIFF = '0';
  }

  // If using with Anthropic models, best set to false.
  if (config.noMothership) {
    env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0'; // May kill caching on some vendors if enabled.
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'; // May kill caching with Antropic if enabled.
    env.CLAUDE_CODE_ENABLE_TELEMETRY = '0'; // May kill caching with Antropic if disabled.
  }

  if (config.maxOutputLength !== null) {
    env.TASK_MAX_OUTPUT_LENGTH = String(config.maxOutputLength);
    env.BASH_MAX_OUTPUT_LENGTH = String(config.maxOutputLength);
    env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String(config.maxOutputLength);
  }

  if (config.maxTokens !== null) {
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(config.maxTokens);
  }

  settings.env = env;

  return mergeJson(settings, config.extraSettings);
}

/**
 * Represents a spawned Claude subprocess with associated metadata.
 * @template In - The type of writable stdin stream
 * @template Out - The type of readable stdout stream
 * @template Err - The type of readable stderr stream
 */
interface ClaudeSubprocess<
  In extends Bun.SpawnOptions.Writable,
  Out extends Bun.SpawnOptions.Readable,
  Err extends Bun.SpawnOptions.Readable
> {
  /** The spawned Bun subprocess */
  subprocess: Bun.Subprocess<In, Out, Err>,
  /** Absolute path to the Claude home directory, the caller's or a temporary one */
  ephemeralClaudeHomePath: string,
  /** Unique identifier for the Claude session */
  sessionId: string,
  /** Path to the project home directory within Claude home */
  projectHomePath: string,
  /** Path to the JSONL session file */
  sessionJsonlPath: string,
  /**
   * The process group the spawned process leads — its own PID — when it was
   * spawned with `spawnOptions.detached: true` on macOS or Linux; null
   * otherwise. Attach the whole value to a supervisor from `superviseSignals`
   * in `@agladysh/bare-claude/lifecycle`, or pass it to `stopClaude` there,
   * to end the run and its descendants.
   */
  processGroup: number | null,
  /**
   * The size and SHA-256 of exactly the bytes this call put in the session
   * journal before the spawn, from `customSessionData` and anything the CLI
   * preloaded into it; null when nothing was seeded. Everything after them in
   * the journal was appended once the spawn had happened.
   */
  seededJournal: { bytes: number, sha256: string } | null,
  /**
   * The output schema this run was given, as read from `outputSchemaFile`
   * (its text is the `--json-schema` passed); null without one. Pass it as
   * `readResult(bytes, { outputSchema })` from `@agladysh/bare-claude/outcome`
   * so the outcome's `schemaSha256` names it.
   */
  outputSchema: OutputSchema | null,
  /**
   * Removes the ephemeral Claude home directory, but only when spawnClaude
   * created it: a caller-supplied `ephemeralClaudeHomePath` is left alone.
   * Idempotent. Without this every spawn leaks a temporary directory.
   */
  dispose: () => Promise<void>,
};

/**
 * The directory a run happens in, as the child will see it: made absolute
 * against this process's cwd, then with every symbolic link resolved.
 *
 * Observed 2026-10-16 in a native run on macOS (Claude Code 2.1.292): spawned
 * in `/tmp/x`, an alias of `/private/tmp/x`, Claude Code wrote its journal
 * under the project key of `/private/tmp/x` and recorded that as its cwd —
 * the kernel's view, since a directory change follows links and the working
 * directory reads back physical. Keyed on the alias, the journal path this
 * library reported never existed. `spawnClaude` and the CLI's preloads both
 * resolve through here, so the spawn, the project key, the synthetic records
 * and the reported paths agree.
 * @param cwd - Absolute, or relative to this process's cwd
 * @returns The physical absolute path
 * @throws When it does not exist or cannot be resolved
 */
export async function physicalCwd(cwd: string): Promise<string> {
  const absolute = path.resolve(cwd);
  try {
    return await fs.realpath(absolute);
  } catch (error) {
    throw new Error(`cwd ${absolute} cannot be resolved (${errorCode(error) ?? 'unknown error'}); `
      + 'a run needs an existing directory to work in');
  }
}

/** Narrows a thrown value to the errno `code` a Node system error carries. */
function errorCode(error: unknown): string | null {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

/**
 * Creates the journal for an in-memory seed, exclusively and mode 0600, and
 * returns its identity. The identity is taken from the descriptor that
 * created the file, before a byte is written, so a failed write can still be
 * taken back.
 */
async function writeNewJournal(filePath: string, value: string): Promise<PublishedSeed> {
  const bytes = Buffer.from(value);
  let handle: FileHandle;
  try {
    handle = await fs.open(filePath, 'wx', 0o600);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new Error(`session journal ${filePath} already exists; a seed never overwrites one`);
    }
    throw error;
  }
  const stats = await handle.stat({ bigint: true });
  const published: PublishedFile = { path: filePath, dev: stats.dev, ino: stats.ino };
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close();
    await removeIfUnchanged(published);
    throw error;
  }
  await handle.close();
  return { ...published, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Removes a file this call published, but only while the path still names
 * that file. Resolves true when it is gone, false when something else is at
 * the path now and was left alone. Between the check and the unlink there is
 * a window no POSIX call closes; one live run per Claude home is what keeps
 * anything from using it.
 */
async function removeIfUnchanged(file: PublishedFile): Promise<boolean> {
  let now: BigIntStats;
  try {
    now = await fs.lstat(file.path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return true;
    }
    throw error;
  }
  if (!now.isFile() || now.dev !== file.dev || now.ino !== file.ino) {
    return false;
  }
  await fs.unlink(file.path);
  return true;
}

/**
 * Replaces `filePath` with `text` atomically: written to a new private file
 * in the same directory, mode 0600, then renamed over the old one. A reader
 * sees the old file or the new one, never a partial write.
 */
async function replaceFile(filePath: string, text: string): Promise<void> {
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${Bun.randomUUIDv7()}`);
  try {
    await fs.writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/** One line this call appended, and the means to take exactly that line back. */
interface HistoryLine {
  /** The file appended to. */
  path: string,

  /**
   * Truncates the file back to its length before the append, but only when
   * the append landed whole at the end and nothing was appended after it.
   * Returns whether the line is gone.
   */
  retract(): boolean,

  /** Releases the descriptor. Idempotent. */
  close(): void,
}

/**
 * Appends `line` to `filePath`, keeping the descriptor so the line can be
 * retracted through the very file it went into, whatever has been renamed
 * since. Never rewrites what was there before.
 */
function appendHistoryLine(filePath: string, line: string): HistoryLine {
  const fd = openSync(filePath, 'a', 0o600);
  let open = true;
  const close = () => {
    if (open) {
      open = false;
      closeSync(fd);
    }
  };
  try {
    const bytes = Buffer.from(line);
    const before = fstatSync(fd, { bigint: true }).size;
    const written = writeSync(fd, bytes);
    const after = fstatSync(fd, { bigint: true }).size;
    // Only a whole line, alone at the end, is provably ours to take back.
    const whole = written === bytes.length && after === before + BigInt(bytes.length);
    return {
      path: filePath,
      retract: () => {
        if (!whole || !open || fstatSync(fd, { bigint: true }).size !== after) {
          return false;
        }
        ftruncateSync(fd, Number(before));
        return true;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Spawns a Claude subprocess with the given launch options.
 *
 * The construction is factored out into {@link buildArgv}, {@link buildEnv}
 * and {@link buildSettings}, which are pure and individually testable; this
 * function resolves the config, calls them, does the filesystem work and
 * spawns. Anything that decides *what* claude is invoked with belongs in a
 * builder, not here.
 *
 * `spawnOptions` is forwarded to `Bun.spawn` except for two fields this
 * function resolves rather than passes through:
 *
 * - `cwd` — `launchOptions.cwd ?? spawnOptions.cwd ?? process.cwd()`, made
 *   absolute and physical by {@link physicalCwd}, before anything is created;
 *   one that does not exist is refused. The winner is also what the
 *   ephemeral project directory is keyed on, so the spawn cwd and the
 *   session transcript path can never disagree.
 * - `env` — layered, later wins: the inherited process environment (unless
 *   `noProcessEnv`, and always minus the parent-session markers), then
 *   `spawnOptions.env`, then `launchOptions.extraEnv`, then
 *   `CLAUDE_CONFIG_DIR`. The last is forced and not overridable: pointing the
 *   child at the ephemeral config dir is what makes the run bare.
 *
 * Before spawning, in this order: the project directory is created, the
 * credential file linked (`linkAuth`), the token file read, the session seed
 * published, `settings.json` replaced atomically (written to a private file
 * beside it, mode 0600, then renamed over it), and, for a seeded run, one
 * line appended to `history.jsonl`. If any of that or the spawn itself fails, the call
 * rejects and takes back what it published: the journal, when the file at
 * that path is still the one it wrote; the history line, when nothing was
 * appended after it; and the whole home, when this call created it. A file
 * that was replaced meanwhile is left, and the error says so.
 *
 * The spawned process is not supervised. Ending it, and anything it started,
 * is the caller's: pass `detached: true` in `spawnOptions` to give it a
 * process group of its own, and supervise it with `superviseSignals` from
 * `@agladysh/bare-claude/lifecycle`, installed before this call, as the CLI
 * does. Its exit code is the
 * spawned process's own and nothing more: it does not say whether the task
 * was done, nor that anyone has read the result.
 * @template In - The type of writable stdin stream
 * @template Out - The type of readable stdout stream
 * @template Err - The type of readable stderr stream
 * @param launchOptions - Configuration options for launching Claude
 * @param spawnOptions - Optional Bun spawn options for customizing the subprocess
 * @returns A Promise that resolves to a ClaudeSubprocess containing the spawned process and metadata
 */
export async function spawnClaude<
  In extends Bun.SpawnOptions.Writable,
  Out extends Bun.SpawnOptions.Readable,
  Err extends Bun.SpawnOptions.Readable
>(
  launchOptions: LaunchOptions,
  spawnOptions: Bun.Spawn.SpawnOptions<In, Out, Err> = {}
): Promise<ClaudeSubprocess<In, Out, Err>> {
  return spawnClaudeInternal(launchOptions, spawnOptions, false);
}

/**
 * Sends the exact call-to-action UTF-8 bytes through Claude Code's text stdin.
 *
 * The prompt is absent from argv, avoiding the operating system's argument
 * size limit. A Blob supplies all bytes and EOF without a caller-managed pipe.
 * Output, supervision, authentication and home/session custody use the same
 * spawn path as {@link spawnClaude}. Only the native `claude` launcher is
 * supported; alternate launchers retain their existing argument route.
 * @param launchOptions - The ordinary launch configuration, including the prompt
 * @param spawnOptions - Bun options other than stdin, stdio or a terminal; this route owns input
 * @returns The spawned process and the ordinary session/custody metadata
 */
export async function spawnClaudeWithStdinPrompt<
  Out extends Bun.SpawnOptions.Readable,
  Err extends Bun.SpawnOptions.Readable
>(
  launchOptions: LaunchOptions,
  spawnOptions: Omit<Bun.Spawn.SpawnOptions<Blob, Out, Err>, 'stdin' | 'stdio' | 'terminal'> = {}
): Promise<ClaudeSubprocess<Blob, Out, Err>> {
  if ('stdin' in spawnOptions || 'stdio' in spawnOptions || 'terminal' in spawnOptions) {
    throw new Error('spawnClaudeWithStdinPrompt owns stdin; omit stdin, stdio and terminal');
  }
  if (launchOptions.launcher !== undefined && launchOptions.launcher !== 'claude') {
    throw new Error('spawnClaudeWithStdinPrompt requires the native claude launcher');
  }
  if (typeof launchOptions.callToAction !== 'string') {
    throw new Error('callToAction must be a string');
  }
  if (launchOptions.extraArgs?.some(arg => arg === '--input-format' || arg.startsWith('--input-format='))) {
    throw new Error('spawnClaudeWithStdinPrompt owns --input-format text');
  }
  return spawnClaudeInternal(launchOptions, {
    ...spawnOptions,
    stdin: new Blob([ launchOptions.callToAction ]),
  }, true);
}

async function spawnClaudeInternal<
  In extends Bun.SpawnOptions.Writable,
  Out extends Bun.SpawnOptions.Readable,
  Err extends Bun.SpawnOptions.Readable
>(
  launchOptions: LaunchOptions,
  spawnOptions: Bun.Spawn.SpawnOptions<In, Out, Err>,
  promptViaStdin: boolean
): Promise<ClaudeSubprocess<In, Out, Err>> {
  const c = LaunchConfig(launchOptions);

  // Only an argv prompt can be mistaken for an option. Refuse before custody.
  if (!promptViaStdin) assertSafeCallToAction(c.callToAction);

  // Physical, because the winner keys the project directory, and the child
  // keys it on the directory it actually runs in: an alias or a relative path
  // here would report a journal the child never writes. Resolved before any
  // filesystem work, so a cwd that does not exist leaves nothing behind.
  const cwd = await physicalCwd(c.cwd ?? spawnOptions.cwd ?? process.cwd());
  const sessionId = c.customSessionData?.sessionId ?? Bun.randomUUIDv7();

  // Built before the filesystem work below for the same reason
  // assertSafeCallToAction runs first: an unknown launcher must not leave a
  // temporary directory behind.
  const cmd = buildArgv(c, sessionId);
  if (promptViaStdin) {
    // buildArgv ends with --print and the prompt. Keep print mode explicit,
    // while the input format and payload are owned by this stdin route.
    cmd.splice(-2, 2, '--input-format', 'text', '--print');
  }
  const settings = buildSettings(c);

  // An empty path would resolve to the working directory and turn it into a
  // Claude home.
  if (c.ephemeralClaudeHomePath === '') {
    throw new Error('ephemeralClaudeHomePath is empty; give a directory, or null for a temporary one');
  }

  // A caller's home is resolved here because the child resolves a relative
  // CLAUDE_CONFIG_DIR against its own cwd, not against ours.
  const ownsClaudeHome = c.ephemeralClaudeHomePath === null;
  const ephemeralClaudeHomePath = c.ephemeralClaudeHomePath === null
    ? await fs.mkdtemp(path.join(os.tmpdir(), 'bare-claude-home-'))
    : path.resolve(c.ephemeralClaudeHomePath);

  const projectHomePath = path.join(ephemeralClaudeHomePath, 'projects', pathToFilename(cwd));
  const sessionJsonlPath = path.join(projectHomePath, `${sessionId}.jsonl`)

  // What this call has published so far, so a failure can take back exactly
  // that and nothing else.
  let journal: PublishedSeed | null = null;
  let history: HistoryLine | null = null;

  let subprocess: Bun.Subprocess<In, Out, Err>;
  try {
    // Creating unconditionally to simplify watch() logic. Must complete before
    // the credential link and the session file below, and before the child
    // is spawned.
    await fs.mkdir(projectHomePath, { recursive: true, mode: 0o700 });

    // The ephemeral CLAUDE_CONFIG_DIR below leaves the child logged out. Symlink
    // — not copy — the credential file from the real config dir so no secret is
    // duplicated on disk and a refresh writes straight back through the link.
    // Only the credential file, never .claude.json.
    if (c.linkAuth && c.launcher === 'claude') {
      const realConfigDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
      for (const name of [ '.credentials.json', 'auth.json', 'credentials.json' ]) {
        const source = path.join(realConfigDir, name);
        if (await Bun.file(source).exists()) {
          try {
            await fs.symlink(source, path.join(ephemeralClaudeHomePath, name));
          } catch { /* Already linked, or something is there; either way, leave it. */ }
        }
      }
    }

    const env = buildEnv(c, { ephemeralClaudeHomePath, spawnEnv: spawnOptions.env });

    // The token file is the last resort and the last step: after buildEnv has
    // had its say, so an explicit token in any layer wins, and only here, so
    // the value exists in this process for exactly as long as the spawn takes
    // and never reaches a preset, a --debug dump or a log. Not for the ollama
    // launcher, and not beside an alternate credential: both mean the run is
    // about to talk to something other than Anthropic. Not under auth
    // 'caller' either: the caller has said where the credential comes from.
    if (c.auth === 'fallback' && c.launcher === 'claude' && !hasCredential(env)) {
      const token = await readTokenFile(resolveTokenFile(c.tokenFile, env));
      if (token !== null) {
        env[tokenVariable] = token;
      }
    }

    const seed = c.customSessionData;
    if (seed !== null) {
      if ('sourcePath' in seed) {
        // The types forbid both; a deep merge of two presets can produce it.
        if ('value' in seed) {
          throw new Error('customSessionData names both a value and a sourcePath; give one');
        }
        journal = cloneSessionSeed(seed.sourcePath, sessionJsonlPath, seed.sourceSha256);
      } else {
        journal = await writeNewJournal(sessionJsonlPath, seed.value);
      }
    }

    // Replaced, never rewritten in place: a run still using this home would
    // otherwise read a half-written file, and Claude Code drops a settings
    // file that fails validation whole and silently.
    await replaceFile(
      path.join(ephemeralClaudeHomePath, 'settings.json'),
      `${JSON.stringify(settings, null, 2)}\n`
    );

    if (seed !== null) {
      // Last before the spawn, so a refused seed or settings write leaves no
      // history behind, and appended, not written: a caller's home may already
      // hold history Claude Code wrote for earlier sessions.
      history = appendHistoryLine(path.join(ephemeralClaudeHomePath, 'history.jsonl'), `${JSON.stringify({
        display: 'bare-claude',
        pastedContents: {},
        timestamp: Date.now(),
        project: cwd,
        sessionId: seed.sessionId,
      })}\n`);
    }

    const o: Bun.Spawn.SpawnOptions<In, Out, Err> & { cmd: string[] } = {
      ...spawnOptions,
      cwd,
      cmd,
      env,
    };
    subprocess = Bun.spawn(o);
  } catch (error) {
    // Nothing was spawned, so nothing can need what this call published.
    const left: string[] = [];
    if (history !== null && !history.retract()) {
      left.push(`a line in ${history.path}, which was appended to after it`);
    }
    if (journal !== null && !await removeIfUnchanged(journal)) {
      left.push(`${journal.path}, which is no longer the file this call wrote`);
    }
    // A caller's home is theirs, whatever state this left it in.
    if (ownsClaudeHome) {
      await fs.rm(ephemeralClaudeHomePath, { recursive: true, force: true });
    }
    if (left.length > 0) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}; left in place: ${left.join('; ')}`, { cause: error });
    }
    throw error;
  } finally {
    history?.close();
  }

  // setsid() makes the spawned process lead a group whose id is its PID.
  const processGroup = spawnOptions.detached === true && process.platform !== 'win32' ? subprocess.pid : null;

  let disposed = false;

  return {
    subprocess,
    ephemeralClaudeHomePath,
    sessionId,
    projectHomePath,
    sessionJsonlPath,
    processGroup,
    seededJournal: journal === null ? null : { bytes: journal.bytes, sha256: journal.sha256 },
    outputSchema: c.outputSchema,
    dispose: async () => {
      if (disposed || !ownsClaudeHome) {
        return;
      }
      disposed = true;
      await fs.rm(ephemeralClaudeHomePath, { recursive: true, force: true });
    },
  }
}
